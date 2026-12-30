import { applyReport, type SampleGuard } from "./report";
import { readJson } from "./http";
import { calendarWeek } from "./time";
import {
  FROM,
  GROUPS,
  GROUP_NAMES,
  sourceDetails,
  sourceSeries,
  summarizeSources,
  type SourceData,
  type SourceSummary,
} from "./sources";
import type { ReportCheck } from "./types";

/**
 * Návštěvnost společná pro konektory `ga4` a `matomo` (SPEC §4): denní řada do `metric_daily` a kontrola propadu.
 * Konektor jen načte dny jednoho webu, zbytek je tady.
 */
export const VISITS = "traffic.visits";
export const ENGAGED = "traffic.engaged";
export const TRAFFIC_AREA = "návštěvnost";
/** Včerejšek se dopočítává i během dne, proto víckrát denně. Zapisují se jen změněné hodnoty. */
export const TRAFFIC_INTERVAL_MIN = 360;
export const HISTORY_DAYS = 90;

const MAX_DROP = 0.5;
/** Na malých webech je skok o polovinu i den bez návštěvy běžný. */
const MIN_WEEK_FOR_DROP = 100;
const MIN_WEEK_FOR_ZERO = 35;

export interface DayValue {
  day: string;
  value: number;
}
export interface TrafficSummary {
  day: string; // poslední úplný den, ne nutně včerejšek
  last_day: number;
  days_covered: number;
  last7: number;
  prev7: number | null; // null: méně než 14 dní dat
  change_pct: number | null;
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Součet známých dnů v týdnu, změna jen proti celému předchozímu týdnu. */
export function summarize(series: DayValue[]): TrafficSummary | null {
  const week = calendarWeek(series);
  return week ? { ...week, last_day: series.at(-1)!.value } : null;
}

export function localTime(now: Date, timeZone: string): { day: string; hour: number; minute: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: parts.minute };
}

/** Poslední úplný den: včerejšek, ale až od hodiny, kdy ho má zdroj spočítaný. */
export function lastCompleteDay(now: Date, timeZone: string, fromHour: number): string {
  const { day, hour } = localTime(now, timeZone);
  return addDays(day, hour >= fromHour ? -1 : -2);
}

/** Souvislá řada od prvního dne s návštěvou do `end`; chybějící den je nula. */
export function fillDays(byDay: Map<string, number>, end: string): DayValue[] {
  const first = [...byDay]
    .filter(([, v]) => v > 0)
    .map(([d]) => d)
    .sort()[0];
  const out: DayValue[] = [];
  for (let day = first; day && day <= end; day = addDays(day, 1)) out.push({ day, value: byDay.get(day) ?? 0 });
  return out;
}

export const czDay = (day: string) => `${Number(day.slice(8))}. ${Number(day.slice(5, 7))}.`;

/** Která skupina ubrala nejvíc návštěv; prázdné, když žádná neubyla. */
function biggestLoss(sources: SourceSummary[]): string {
  const loss = (s: SourceSummary) => (s.prev7 ?? 0) - s.last7;
  const worst = sources.reduce((a, b) => (loss(b) > loss(a) ? b : a));
  return loss(worst) > 0 ? `Největší úbytek: ${GROUP_NAMES[worst.group]} ${worst.prev7} → ${worst.last7}. ` : "";
}

export function evaluate(
  name: string,
  visits: DayValue[],
  engaged: DayValue[],
  sources: SourceSummary[] | null = null,
): Pick<ReportCheck, "state" | "value" | "unit" | "message" | "waiting"> {
  const s = summarize(visits);
  if (!s) return { state: "unknown", waiting: true, message: `${name} zatím nemá žádná data` };
  const usual = s.prev7 ?? 0;
  const zero = s.last_day === 0 && usual >= MIN_WEEK_FOR_ZERO;
  const drop = usual >= MIN_WEEK_FOR_DROP && s.last7 <= usual * MAX_DROP;
  const search = sources?.find((x) => x.group === "search");
  const searchDrop = !!search && (search.prev7 ?? 0) >= MIN_WEEK_FOR_DROP && search.last7 <= search.prev7! * MAX_DROP;
  const why =
    drop && sources
      ? biggestLoss(sources)
      : searchDrop
        ? `Velký propad z vyhledávačů: ${search.prev7} → ${search.last7}. `
        : "";
  const change =
    s.change_pct === null ? "" : `, ${s.change_pct > 0 ? "+" : ""}${s.change_pct} % proti předchozím 7 dnům`;
  const involved = engaged.length ? `, z toho se zapojilo ${summarize(engaged)!.last7}` : "";
  const days = s.days_covered;
  const range = days === 7 ? "7 dní" : days + " ze 7 dní";
  const unit = days === 1 ? "1 den" : days <= 4 ? days + " dny" : days + " dní";
  const facts = `${czDay(s.day)} ${s.last_day}, ${range} ${s.last7}${involved}${change} (${name})`;
  return {
    state: zero || drop || searchDrop ? "warn" : "ok",
    value: s.last7,
    unit: "návštěv / " + unit,
    message: `${zero ? "Žádná návštěva, možná neběží měření. " : drop ? "Velký propad. " : ""}${why}${facts}`,
  };
}

class RetryableError extends Error {}

/** POST s JSON odpovědí; výpadek sítě a 5xx se jednou zopakuje. `describe` smí z těla chyby vybrat jen bezpečný text. */
export async function postJson(
  url: string,
  init: RequestInit,
  describe: (body: unknown) => string = () => "",
): Promise<unknown> {
  const once = async () => {
    let r: Response;
    try {
      // Bez přesměrování, aby token neodešel na jinou adresu.
      r = await fetch(url, { ...init, method: "POST", redirect: "manual", signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new RetryableError("Spojení se službou selhalo.");
    }
    const result = await readJson(r, r.ok ? 8 * 1024 * 1024 : 32768);
    if (r.ok) {
      if ("error" in result) throw new RetryableError("Neplatná nebo příliš velká odpověď.");
      return result.body;
    }
    const reason =
      describe("body" in result ? result.body : null) ||
      (r.status === 403 ? "bez práva ke čtení" : r.status === 401 ? "neplatné přihlášení" : "");
    const message = `HTTP ${r.status} ${reason}`.trim().slice(0, 300);
    throw r.status >= 500 ? new RetryableError(message) : new Error(message);
  };
  try {
    return await once();
  } catch (e) {
    if (e instanceof RetryableError) return once();
    throw e;
  }
}

/** Při doplnění historie zachováme i dny, které jsme už změřili z podrobnějších dat. */
export function saveSeries(
  db: D1Database,
  projectId: string,
  metric: string,
  series: DayValue[],
  guard: SampleGuard,
  mode: "fill" | "refresh" = "refresh",
): D1PreparedStatement {
  const conflict = mode === "fill" ? "NOTHING" : "UPDATE SET value = excluded.value WHERE metric_daily.value <> excluded.value";
  return db
    .prepare(
      `INSERT INTO metric_daily (project_id, metric, day, value)
       SELECT ?, ?, json_extract(value, '$.day'), json_extract(value, '$.value') FROM json_each(?) WHERE ${guard.sql}
       ON CONFLICT (project_id, metric, day) DO ${conflict}`,
    )
    .bind(projectId, metric, JSON.stringify(series), ...guard.args);
}

export interface TrafficData {
  visits: DayValue[];
  engaged?: DayValue[];
  end: string;
  note?: string;
}
/** Zdroje se čtou zvlášť, jejich chyba nesmí shodit návštěvnost. */
export type SourcesResult = SourceData | { error: string };
export interface TrafficProvider {
  name: string;
  source: string;
  column: "ga4_property" | "matomo_site_id";
  link: (key: string) => string;
  /** Přihlášení jednou za běh, pak čtení po webech. */
  connect: () => Promise<{
    visits: (key: string) => Promise<TrafficData>;
    sources: (key: string, end: string) => Promise<SourceData>;
  }>;
}

export async function runTraffic(db: D1Database, p: TrafficProvider, now: Date): Promise<string> {
  // Web, kterému registr zdroj odebral, by jinak hlásil ticho.
  const gone = `project_id NOT IN (SELECT id FROM projects WHERE active = 1 AND ${p.column} IS NOT NULL)`;
  const silent = `${p.source}:silent`;
  await db.batch([
    db.prepare(`DELETE FROM sources WHERE source = ? AND ${gone}`).bind(p.source),
    db.prepare(`DELETE FROM checks_current WHERE (source = ? OR check_id = ?) AND ${gone}`).bind(p.source, silent),
    db.prepare(`DELETE FROM alerts WHERE closed_at IS NULL AND check_id = ? AND ${gone}`).bind(silent),
  ]);
  const { results } = await db
    .prepare(
      `SELECT p.id,p.${p.column} AS key, (
        SELECT min(day) FROM metric_daily m WHERE m.project_id=p.id AND m.metric=? AND m.day>=? AND m.value>0
      ) AS first FROM projects p WHERE p.active=1 AND p.${p.column} IS NOT NULL`,
    )
    .bind(VISITS, addDays(now.toISOString().slice(0, 10), 2 - HISTORY_DAYS))
    .all<{ id: string; key: string; first: string | null }>();
  if (!results.length) return `žádný web nemá ${p.column}`;

  // Výjimka poskytovatele může obsahovat i cizí HTML nebo text vrácený API.
  const reason = (e: unknown) => {
    const text = e instanceof Error ? e.message : "";
    const status = text.match(/^HTTP \d{3}/)?.[0];
    if (status)
      return (
        status + (status === "HTTP 403" ? " bez práva ke čtení" : status === "HTTP 401" ? " neplatné přihlášení" : "")
      );
    if (text.startsWith("GOOGLE_SA_JSON")) return "neplatný klíč servisního účtu";
    if (text.includes("Spojení se službou")) return "spojení se službou selhalo";
    return "neúplná nebo neplatná data";
  };
  const connection = p.connect();
  const loaded = await Promise.all(
    results.map(async (web) => {
      try {
        const read = await connection;
        const data = await read.visits(web.key);
        let sources: SourcesResult;
        try {
          sources = await read.sources(web.key, data.end);
          const populated = new Set(sources.byDay.filter((x) => x.visits > 0).map((x) => x.day));
          // Součet podle kanálů se kvůli odhadům GA4 může mírně lišit od celku.
          // Pokud u dne s provozem chybějí veškeré kanály, nepřidělujeme jim nuly.
          if (data.visits.some((x) => x.value > 0 && !populated.has(x.day)))
            sources = { error: "chybí rozpad některých dnů" };
        } catch (e) {
          sources = { error: reason(e) };
        }
        return { web, data, sources };
      } catch (e) {
        return { web, error: reason(e) };
      }
    }),
  );
  const failed = loaded.filter((l) => !l.data);
  await Promise.all(
    loaded.map(async ({ web, data, sources, error }) => {
      const base = { id: "traffic.visits", area: TRAFFIC_AREA, link: p.link(web.key) };
      const rowsToSave: [string, DayValue[]][] = [];
      let check: ReportCheck;
      const partial = !!(web.first && (!data?.visits.length || data.visits[0].day > web.first));
      if (!data) {
        check = { ...base, state: "unknown", message: `${p.name} nejde přečíst: ${error}` };
      } else if (partial) {
        check = {
          ...base,
          state: "unknown",
          message: `${p.name} nevrátil dříve dostupné dny. Ponecháváme předchozí měření.`,
        };
      } else {
        const { visits, engaged = [] } = data;
        const series = sources && "byDay" in sources ? sourceSeries(sources.byDay, visits) : null;
        if (visits.length) {
          rowsToSave.push([VISITS, visits]);
          if (engaged.length) rowsToSave.push([ENGAGED, engaged]);
          if (series) for (const g of GROUPS) rowsToSave.push([FROM + g, series[g]]);
        }
        const rows = series ? GROUPS.flatMap((g) => series[g].map((d) => ({ ...d, metric: FROM + g }))) : [];
        check = { ...base, ...evaluate(p.name, visits, engaged, summarizeSources(visits, rows)) };
        if (sources && "error" in sources) check.message += `. Zdroje návštěv nejdou přečíst: ${sources.error}`;
        else if (sources) check.details = sourceDetails(sources.top);
        if (data.note) check.message += ". " + data.note;
      }
      await applyReport(
        db,
        { schema: "ops-hub/report@1", project: web.id, source: p.source, checks: [check] },
        now,
        TRAFFIC_INTERVAL_MIN,
        {
          scope: { column: p.column, key: web.key },
          onSample: (guard) => rowsToSave.map(([metric, series]) => saveSeries(db, web.id, metric, series, guard)),
          holdRecovery: !!sources && "error" in sources,
          rewriteOnMessage: true,
          missing: partial ? "dříve dostupné dny" : data?.visits.length && sources && "error" in sources ? "zdroje návštěv" : "",
          error: !data ? error : partial ? "Neúplná řada návštěvnosti" : "",
        },
      );
    }),
  );
  // Úloha se zopakuje po 15 minutách. Mezitím má každý web vlastní záznam o chybě.
  if (failed.length === loaded.length) throw new Error(`${p.name}: ${failed[0].error}`);
  return `${loaded.length - failed.length} webů${failed.length ? `, nepřečteno: ${failed.map((f) => f.web.id).join(", ")}` : ""}`;
}
