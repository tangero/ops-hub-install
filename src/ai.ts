import { checkOrigins, rangeLoader, MAX_IPS, originLabel, VERIFIABLE, type OriginSummary } from "./ai-origin";
import { webScopes, pathConstraints, type PathScope } from "./registry";
import { applyReport } from "./report";
import {
  AI_BOTS,
  CRAWL_CONTROL,
  PROBE_PATHS,
  PURPOSES,
  PURPOSE_NAMES,
  isProbe,
  matchBot,
  type AiBot,
  type Purpose,
} from "./ai-bots";
import { TRAFFIC_INTERVAL_MIN, addDays, czDay, postJson, saveSeries, type DayValue } from "./traffic";
import type { CheckDetail, ReportCheck } from "./types";

/**
 * Konektor `ai` (SPEC §4, „AI roboti“): kdo z AI robotů web čte, ze statistik Cloudflare. Do webu se nic nepřidává.
 * Zónu si hub najde sám podle adresy webu, web mimo Cloudflare se prostě neměří.
 */
export const AI_SOURCE = "hub-ai";
export const AI_AREA = "AI roboti";
export const AI_INTERVAL_MIN = TRAFFIC_INTERVAL_MIN;
export const READS = "ai.reads.";
export const BLOCKED = "ai.blocked";
const CHECK_ID = "ai.roboti";
const API = "https://api.cloudflare.com/client/v4";
/**
 * Cloudflare volí hrubost vzorku podle objemu dat v dotazu: za 28 dní počítal po desítkách a malému webu vyšla nula.
 * Starší dny drží metric_daily, proto stačí posledních 7.
 */
const QUERY_DAYS = 7;
// Provozní pojistka pro malé weby. Nejde o statistickou záruku přesnosti.
const COARSE_INTERVAL = 10;
const MIN_COARSE_SAMPLES = 100;
const TOP_PATHS = 10;
/** S rezervou, protože se z nich ještě vyřadí skenery. */
const MAX_PATHS = 100;

export interface Zone {
  id: string;
  name: string;
}

/** Nejdelší shoda: kurzy.example.cz může mít vlastní zónu vedle example.cz. */
export function zoneFor(host: string, zones: Zone[]): Zone | null {
  return (
    zones
      .filter((z) => host === z.name || host.endsWith(`.${z.name}`))
      .sort((a, b) => b.name.length - a.name.length)[0] ?? null
  );
}

const hostsOf = (host: string) => (host.startsWith("www.") ? [host, host.slice(4)] : [host, `www.${host}`]);

interface Group {
  count: number;
  confidence?: { count: { sampleSize: number } };
  dimensions: {
    date?: string;
    userAgent?: string;
    edgeResponseStatus?: number;
    clientRequestPath?: string;
    clientIp?: string;
  };
}
const isServed = (s: number) => s >= 200 && s < 300;
const isBlocked = (s: number) => s === 401 || s === 403 || s === 429;

export interface BotStats {
  bot: AiBot;
  reads: number;
  blocked: number;
}
export interface AiData {
  reads: Record<Purpose, DayValue[]>;
  blocked: DayValue[];
  bots: BotStats[];
}

/** Graf se řídí přesnou částí User-Agent. Původ ani skutečné přečtení stránky z ní nepoznáme. */
export function chartRows(all: Group[], end: string) {
  const start = addDays(end, 1 - QUERY_DAYS);
  const stats = new Map<string, { name: string; ai: boolean; all: number; ok: number; redirects: number }>();
  for (const { count, dimensions: d } of all) {
    if (!d.date || d.date < start || d.date > end) continue;
    const agent = CRAWL_CONTROL.find((b) => d.userAgent?.includes(b.match));
    if (!agent) continue;
    const name =
      agent.name === "meta-externalagent"
        ? "Meta-ExternalAgent"
        : agent.name === "meta-externalfetcher"
          ? "Meta-ExternalFetcher"
          : agent.name;
    const row = stats.get(name) ?? { name, ai: "purpose" in agent, all: 0, ok: 0, redirects: 0 };
    row.all += count;
    const status = d.edgeResponseStatus ?? 0;
    if (isServed(status)) row.ok += count;
    if (status >= 300 && status < 400) row.redirects += count;
    stats.set(name, row);
  }
  return [...stats.values()].sort((a, b) => b.all - a.all || a.name.localeCompare(b.name));
}

// U dalších jmen rozpoznaných pouze hubem neslibujeme řádek v přehledu poskytovatele.
const EXTRA = new Set([
  "Amzn-SearchBot",
  "YouBot",
  "anthropic-ai",
  "cohere-ai",
  "Diffbot",
  "AI2Bot",
  "Timpibot",
  "omgili",
]);

function comparison(rows: ReturnType<typeof chartRows>): CheckDetail[] {
  const sections: CheckDetail[] = [];
  for (const kind of ["ai", "extra", "search"]) {
    const lines = rows
      .filter((r) => (!r.ai ? "search" : EXTRA.has(r.name) ? "extra" : "ai") === kind)
      .map((r) => `${r.name} · 2xx ${r.ok} · 3xx ${r.redirects} · celkem ${r.all}`);
    if (lines.length)
      sections.push({
        title:
          kind === "ai"
            ? "AI Crawl Control · před odečtením skenerů"
            : kind === "extra"
              ? "Další AI roboti · před odečtením skenerů"
              : "Běžné vyhledávače · mimo součet AI",
        lines,
      });
  }
  return sections;
}

/** Řady obsahují odpovědi 2xx po odečtení skenerů. Odmítnuté požadavky vedeme zvlášť. */
export function parseCounts(all: Group[], probes: Group[], end: string): AiData {
  const days = Array.from({ length: QUERY_DAYS }, (_, i) => addDays(end, i - QUERY_DAYS + 1));
  const daily = new Map<string, number>(),
    bots = new Map<AiBot, BotStats>();
  const add = (groups: Group[], sign: 1 | -1) => {
    for (const { count, dimensions: d } of groups) {
      const bot = AI_BOTS.find((b) => d.userAgent?.includes(b.match)),
        status = d.edgeResponseStatus ?? 0;
      if (!bot || !d.date || (!isServed(status) && !isBlocked(status))) continue;
      const key = `${isServed(status) ? bot.purpose : "blocked"} ${d.date}`;
      daily.set(key, (daily.get(key) ?? 0) + sign * count);
      if (d.date <= addDays(end, -QUERY_DAYS) || d.date > end) continue;
      const s = bots.get(bot) ?? { bot, reads: 0, blocked: 0 };
      s[isServed(status) ? "reads" : "blocked"] += sign * count;
      bots.set(bot, s);
    }
  };
  add(all, 1);
  add(probes, -1);
  // Oba dotazy jsou odhady ze vzorku, rozdíl může vyjít těsně pod nulu.
  const series = (k: string) => days.map((day) => ({ day, value: Math.max(0, daily.get(`${k} ${day}`) ?? 0) }));
  return {
    reads: { user: series("user"), search: series("search"), training: series("training") },
    blocked: series("blocked"),
    bots: [...bots.values()]
      .map((s) => ({ ...s, reads: Math.max(0, s.reads), blocked: Math.max(0, s.blocked) }))
      .filter((s) => s.reads || s.blocked)
      .sort((a, b) => b.reads + b.blocked - a.reads - a.blocked),
  };
}

export interface AiSummary {
  day: string;
  last7: number;
  prev7: number | null;
  change_pct: number | null;
  blocked7: number;
  purposes: {
    purpose: Purpose;
    name: string;
    last7: number;
    prev7: number | null;
    change_pct: number | null;
    share: number;
    days: DayValue[];
  }[];
}

/** Z řádků metric_daily; `null`, když se web neměří. */
export function summarizeAi(rows: { metric: string; day: string; value: number }[]): AiSummary | null {
  const of = (metric: string) =>
    rows
      .filter((r) => r.metric === metric)
      .sort((a, b) => (a.day < b.day ? -1 : 1))
      .map(({ day, value }) => ({ day, value }));
  const sum = (d: DayValue[]) => d.reduce((s, x) => s + x.value, 0);
  const contiguous = (days: DayValue[], n: number) =>
    days.length >= n && days.at(-n)!.day === addDays(days.at(-1)!.day, 1 - n);
  const change = (last: number, prev: number | null) => (prev ? Math.round(((last - prev) / prev) * 100) : null);
  const all = PURPOSES.map((purpose) => {
    const days = of(READS + purpose).slice(-30),
      last7 = sum(days.slice(-7)),
      prev7 = contiguous(days, 14) ? sum(days.slice(-14, -7)) : null;
    return { purpose, name: PURPOSE_NAMES[purpose], last7, prev7, change_pct: change(last7, prev7), days };
  });
  const day = all[0].days.at(-1)?.day;
  if (
    !day ||
    ![...all.map((p) => p.days), of(BLOCKED)].every((series) => series.at(-1)?.day === day && contiguous(series, 7))
  )
    return null;
  const last7 = all.reduce((s, p) => s + p.last7, 0);
  const prev7 = all.every((p) => p.prev7 !== null) ? all.reduce((s, p) => s + p.prev7!, 0) : null;
  return {
    day,
    last7,
    prev7,
    change_pct: change(last7, prev7),
    blocked7: sum(of(BLOCKED).slice(-7)),
    purposes: all.map((p) => ({ ...p, share: last7 ? Math.round((100 * p.last7) / last7) : 0 })),
  };
}

const num = (n: number) => String(Math.round(n));

function details(bots: BotStats[], origin: OriginSummary, paths: Group[] | null): CheckDetail[] {
  const line = ({ bot, reads, blocked }: BotStats) =>
    [`${bot.name}: ${num(reads)}`, blocked && `odmítnuto ${num(blocked)}`, reads > 0 && originLabel(origin, bot.name)]
      .filter(Boolean)
      .join(", ");
  const by = PURPOSES.map((p) => ({ p, list: bots.filter((s) => s.bot.purpose === p) })).filter((x) => x.list.length);
  return [
    ...by.map(({ p, list }) => ({
      title: `${PURPOSE_NAMES[p][0].toUpperCase()}${PURPOSE_NAMES[p].slice(1)} za ${QUERY_DAYS} dní`,
      lines: list.map(line),
    })),
    ...(paths?.length
      ? [
          {
            title: `Stránky, na které se lidé ptají, za ${QUERY_DAYS} dní`,
            lines: paths.map((g) => `${(g.dimensions.clientRequestPath ?? "").slice(0, 120)}: ${num(g.count)}`),
          },
        ]
      : []),
  ];
}

const uaFilter = (bots: { match: string }[]) => ({ OR: bots.map((b) => ({ userAgent_like: `%${b.match}%` })) });
const pathFilter = { OR: PROBE_PATHS.map((p) => ({ clientRequestPath_like: p })) };
const served = { edgeResponseStatus_geq: 200, edgeResponseStatus_lt: 300 };

const QUERY = (
  fields: string,
) => `query ($zone: string!, ${[...new Set(fields.match(/\$\w+/g))].map((v) => `${v}: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject!`).join(", ")}) {
  viewer { zones(filter: { zoneTag: $zone }) { ${fields} } } }`;
const groups = (alias: string, limit: number, dimensions: string, sample = false) => {
  const confidence = sample ? "confidence(level: 0.95) { count { sampleSize } }" : "";
  const fields = dimensions ? `dimensions { ${dimensions} }` : "";
  return `${alias}: httpRequestsAdaptiveGroups(limit: ${limit}, orderBy: [count_DESC], filter: $${alias}) { count ${confidence} ${fields} }`;
};

/** Jeden požadavek za týden, při hrubém vzorku ještě jeden za dvě kratší období. */
function countsQuery(period: Record<string, unknown>, suffix = "", sample = true) {
  const dims = "date userAgent edgeResponseStatus";
  const total = "total" + suffix,
    all = "all" + suffix,
    probes = "probes" + suffix;
  return {
    fields: [groups(total, 1, "", sample), groups(all, 10000, dims, sample), groups(probes, 10000, dims)].join(" "),
    filters: {
      [total]: period,
      [all]: { ...period, ...uaFilter(CRAWL_CONTROL) },
      [probes]: { ...period, AND: [uaFilter(AI_BOTS), pathFilter] },
    },
  };
}

function readCounts(response: Record<string, Group[]>, suffix = "", from?: string, to?: string) {
  const total = response["total" + suffix],
    all = response["all" + suffix],
    probes = response["probes" + suffix];
  if (
    !Array.isArray(total) || total.length > 1 ||
    !Array.isArray(all) || all.length >= 10000 ||
    !Array.isArray(probes) || probes.length >= 10000
  )
    throw new Error("Neúplná data AI robotů, starší hodnoty zůstávají.");
  const validCount = (g: Group) => Number.isSafeInteger(g?.count) && g.count >= 0;
  const valid = (g: Group) =>
    validCount(g) &&
    typeof g.dimensions?.userAgent === "string" &&
    typeof g.dimensions.date === "string" &&
    /^\d{4}-\d\d-\d\d$/.test(g.dimensions.date) &&
    (!from || g.dimensions.date >= from) &&
    (!to || g.dimensions.date <= to) &&
    Number.isInteger(g.dimensions.edgeResponseStatus);
  if (!total.every(validCount) || !all.every(valid) || !probes.every(valid))
    throw new Error("Nesrozumitelná data AI robotů.");
  return { total, all, probes };
}

/** Počet pozorování poskytuje Cloudflare, z kulatých čísel ho nelze odvodit.
 * Velký počet běžných vyhledávačů nesmí zakrýt chybějící vzorek AI. */
function sampleOf({ total, all }: ReturnType<typeof readCounts>) {
  const relevant = all.filter(
    ({ count, dimensions: d }) =>
      count > 0 &&
      (isServed(d.edgeResponseStatus!) || isBlocked(d.edgeResponseStatus!)) &&
      AI_BOTS.some((bot) => d.userAgent!.includes(bot.match)),
  );
  // Jestli vzorek neobsahuje žádného robota, lze zkontrolovat jen celý provoz.
  let estimate = 0;
  let observed = 0;
  for (const g of relevant.length ? relevant : total) {
    const n = g.confidence?.count?.sampleSize;
    if (n === undefined || !Number.isSafeInteger(n) || n < 0 || n > g.count || (g.count > 0 && !n))
      throw new Error("Neplatná velikost vzorku Cloudflare.");
    estimate += g.count;
    observed += n;
  }
  return { coarse: estimate >= COARSE_INTERVAL * observed, samples: relevant.length ? observed : 0 };
}

export function runAiConnector(db: D1Database, token: string, now: Date, optional = false): Promise<string> {
  const auth = { Authorization: `Bearer ${token.trim()}`, "Content-Type": "application/json" };
  const firstError = (b: unknown) => (b as { errors?: { message?: string }[] } | null)?.errors?.[0]?.message ?? "";

  const listZones = async (): Promise<Zone[]> => {
    const out: Zone[] = [];
    for (let page = 1; page <= 10; page++) {
      const r = await fetch(`${API}/zones?per_page=50&page=${page}`, {
        headers: auth,
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      const b = (await r.json().catch(() => null)) as {
        success?: boolean;
        result?: Zone[];
        result_info?: { total_pages?: number };
      } | null;
      if (!r.ok || !b?.success || !Array.isArray(b.result))
        throw new Error(`Cloudflare: HTTP ${r.status} ${firstError(b)}`.trim().slice(0, 300));
      if ((b.result_info?.total_pages ?? 1) > 10) throw new Error("Neúplný seznam zón Cloudflare.");
      out.push(...b.result.map(({ id, name }) => ({ id, name })));
      if (page >= (b.result_info?.total_pages ?? 1)) break;
    }
    return out;
  };
  const perform = async (
    zone: string,
    fields: string,
    filters: Record<string, unknown>,
  ): Promise<Record<string, Group[]>> => {
    const b = (await postJson(
      `${API}/graphql`,
      { headers: auth, body: JSON.stringify({ query: QUERY(fields), variables: { zone, ...filters } }) },
      firstError,
    )) as { data?: { viewer?: { zones?: Record<string, Group[]>[] } } | null; errors?: unknown[] | null } | null;
    // Chyba dotazu přichází s HTTP 200.
    if (b?.errors?.length) throw new Error(firstError(b).slice(0, 300) || "chyba dotazu");
    const z = b?.data?.viewer?.zones?.[0];
    if (!z) throw new Error("nečekaná odpověď Cloudflare");
    return z;
  };

  return (async () => {
    const zones = await listZones();
    // Klíč z tlačítka vkládá i ten, kdo weby v Cloudflare nemá. To není chyba.
    const hadZones = () =>
      db
        .prepare(
          "SELECT 1 FROM checks_current c JOIN projects p ON p.id=c.project_id WHERE p.active=1 AND c.source=? LIMIT 1",
        )
        .bind(AI_SOURCE)
        .first();
    if (!zones.length && optional && !(await hadZones())) return "Klíč nevidí žádnou doménu v Cloudflare, AI roboty není kde měřit.";
    if (!zones.length) throw new Error("token nevidí žádnou doménu, chybí mu Zone → Zone → Read");
    const { results } = await db
      .prepare("SELECT id, url,ai_scope FROM projects WHERE active = 1 AND url IS NOT NULL")
      .all<{ id: string; url: string; ai_scope: string | null }>();
    const scopes = webScopes(results);
    const webs = results
      .map((w) => ({ ...w, host: new URL(w.url).hostname.toLowerCase() }))
      .map((w) => ({ ...w, zone: zoneFor(w.host, zones) }));
    const end = addDays(now.toISOString().slice(0, 10), -1);
    const loadRanges = rangeLoader();

    // Jen u webů s původní řadou doplníme po změně metodiky při každém běhu
    // jeden další týden. Ani při chybě nepoužijeme dřívější definici pro srovnání.
    const history = await db
      .prepare(
        `SELECT a.project_id, min(a.day) AS oldest,
      (SELECT min(d.day) FROM metric_daily d WHERE d.project_id=a.project_id AND d.metric='ai.reads.user') AS until_day
      FROM metric_archive a WHERE a.metric='ai.reads.user' AND a.origin LIKE 'ai:v1:%'
        AND a.day BETWEEN ? AND ? GROUP BY a.project_id`,
      )
      .bind(addDays(end, -27), addDays(end, -7))
      .all<{ project_id: string; oldest: string; until_day: string | null }>();
    const restore = new Map(history.results.map((r) => [r.project_id, r]));

    const read = async (id: string, host: string, zone: Zone, scope: PathScope) => {
      const constraints = pathConstraints(scope);
      // Aplikujeme na všechny výběry včetně adres, skenerů, cest i celkového provozu.
      const query = (zone: string, fields: string, filters: Record<string, unknown>) =>
        perform(
          zone,
          fields,
          constraints.length
            ? Object.fromEntries(
                Object.entries(filters).map(([k, v]) => {
                  const filter = v as { AND?: unknown[] };
                  return [k, { ...filter, AND: [...(filter.AND ?? []), ...constraints] }];
                }),
              )
            : filters,
        );
      const common = {
        clientRequestPath_neq: "/robots.txt",
        requestSource: "eyeball",
        clientRequestHTTPHost_in: hostsOf(host),
      };
      const base = { ...common, date_geq: addDays(end, 1 - QUERY_DAYS), date_leq: end };
      const ipFields = ["ips", "scans"].map((a) => groups(a, MAX_IPS, "userAgent clientIp")).join(" ");
      const pathFields = groups("paths", MAX_PATHS, "clientRequestPath");
      const addressFilters = {
        ips: { ...base, ...served, ...uaFilter(VERIFIABLE) },
        scans: { ...base, ...served, AND: [uaFilter(VERIFIABLE), pathFilter] },
      };
      const pathFilters = { paths: { ...base, ...served, ...uaFilter(AI_BOTS.filter((b) => b.purpose === "user")) } };
      const countWeek = async (through: string) => {
        const week = { ...common, date_geq: addDays(through, 1 - QUERY_DAYS), date_leq: through };
        const { fields, filters } = countsQuery(week, "", through === end);
        // Běžně šest výběrů v jediném HTTP požadavku. Chybějící právo na
        // doplňkovou dimenzi nesmí vyřadit hlavní časovou řadu.
        const basic = () => query(zone.id, fields, filters);
        const counts =
          through === end
            ? await query(zone.id, [fields, ipFields, pathFields].join(" "), {
                ...filters,
                ...addressFilters,
                ...pathFilters,
              }).catch((e) => {
                if (/quota|rate.?limit|HTTP (?:401|429|5\d\d)|Spojení se službou/i.test(String(e))) throw e;
                return basic();
              })
            : await basic();
        const measured = readCounts(counts);
        if (!measured.total[0]?.count) return null;
        let { all, probes } = measured;
        const weekSample = through === end ? sampleOf(measured) : null;
        if (weekSample?.coarse) {
          // Z jednoho pozorování vzniká odhad alespoň deseti požadavků.
          // Obě části mají vlastní filtr, hranice dní jsou včetně.
          const first = { ...week, date_leq: addDays(through, -4) };
          const second = { ...week, date_geq: addDays(through, -3) };
          const a = countsQuery(first, "A");
          const b = countsQuery(second, "B");
          const split = await query(zone.id, a.fields + " " + b.fields, { ...a.filters, ...b.filters });
          const left = readCounts(split, "A", first.date_geq, first.date_leq);
          const right = readCounts(split, "B", second.date_geq, second.date_leq);
          const parts = [left, right];
          const samples = parts.map(sampleOf);
          if (
            parts.some((p) => !p.total[0]?.count) ||
            samples.some((s) => s.coarse && s.samples < MIN_COARSE_SAMPLES) ||
            (weekSample.samples > 0 && samples.every((s) => !s.samples))
          )
            throw new Error("Vzorek Cloudflare je příliš řídký nebo neúplný. Předchozí hodnoty zůstávají.");
          all = left.all.concat(right.all);
          probes = left.probes.concat(right.probes);
        }
        return { data: parseCounts(all, probes, through), all, extras: counts };
      };
      const current = await countWeek(end);
      if (!current) return null;
      const old = restore.get(id);
      const olderEnd =
        old?.until_day && old.until_day < base.date_geq ? addDays(old.until_day, -1) : addDays(end, -QUERY_DAYS);
      const older =
        old && olderEnd >= old.oldest ? (olderEnd < addDays(end, -21) ? addDays(end, -21) : olderEnd) : null;
      // Podrobnosti jsou navíc: když je tarif nedovolí, počty platí dál.
      const optional = (fields: string, filters: Record<string, unknown>) =>
        query(zone.id, fields, filters).catch(() => null);
      const active = current.data.bots.filter((b) => b.reads > 0).map((b) => b.bot);
      const verify = active.filter((b) => VERIFIABLE.includes(b));
      const asked = active.filter((b) => b.purpose === "user");
      const [ips, paths, history, ranges] = await Promise.all([
        verify.length
          ? "ips" in current.extras || "scans" in current.extras
            ? current.extras
            : optional(ipFields, addressFilters)
          : null,
        asked.length ? ("paths" in current.extras ? current.extras : optional(pathFields, pathFilters)) : { paths: [] },
        older ? countWeek(older).catch(() => null) : null,
        loadRanges(verify),
      ]);
      const origin = checkOrigins(current.data.bots, ips?.ips, ips?.scans, ranges);
      const pages =
        Array.isArray(paths?.paths) &&
        paths.paths.every(
          (g) => typeof g?.dimensions?.clientRequestPath === "string" && Number.isSafeInteger(g.count) && g.count >= 0,
        )
          ? paths.paths.filter((g) => !isProbe(g.dimensions.clientRequestPath!)).slice(0, TOP_PATHS)
          : null;
      const missing = [
        older && !history && "starší týden po změně měření",
        origin.missing,
        !pages && "navštívené stránky",
      ]
        .filter(Boolean)
        .join(", ");
      return {
        missing,
        chart: chartRows(current.all, end),
        data: current.data,
        history: history?.data,
        origin,
        paths: pages,
      };
    };

    // Rozpisy dle adres mohou mít tisíce řádků. V paměti současně držíme dvě zóny.
    const selected = webs.filter((w) => w.zone);
    const loaded = [];
    for (let i = 0; i < selected.length; i += 2) {
      loaded.push(
        ...(await Promise.all(
          selected.slice(i, i + 2).map(async (w) => {
            try {
              return { w, result: await read(w.id, w.host, w.zone!, scopes.get(w.id)!) };
            } catch (e) {
              return { w, error: String(e instanceof Error ? e.message : e) };
            }
          }),
        )),
      );
    }
    const failed = loaded.filter((l) => l.error !== undefined);

    // Prázdný výsledek po úspěšném měření může znamenat i ztrátu oprávnění.
    const known = new Set(
      (
        await db
          .prepare("SELECT project_id FROM sources WHERE source=? AND last_ok_at IS NOT NULL")
          .bind(AI_SOURCE)
          .all<{ project_id: string }>()
      ).results.map((x) => x.project_id),
    );
    const measured = loaded.filter((l) => l.error !== undefined || l.result || known.has(l.w.id));
    for (const w of webs)
      if (!w.zone && known.has(w.id)) measured.push({ w, error: "Klíč už nevidí dříve měřenou zónu." });
    const keep = JSON.stringify(measured.map((l) => l.w.id)),
      gone = "project_id NOT IN (SELECT value FROM json_each(?))",
      silent = `${AI_SOURCE}:silent`;
    await db.batch([
      db.prepare(`DELETE FROM sources WHERE source = ? AND ${gone}`).bind(AI_SOURCE, keep),
      db
        .prepare(`DELETE FROM checks_current WHERE (source = ? OR check_id = ?) AND check_id NOT LIKE 'hub.expiry:%' AND ${gone}`)
        .bind(AI_SOURCE, silent, keep),
      db
        .prepare(`UPDATE alerts SET closed_at = ? WHERE closed_at IS NULL AND check_id = ? AND ${gone}`)
        .bind(now.toISOString(), silent, keep),
    ]);
    await Promise.all(
      measured.map(async ({ w, result, error }) => {
        const base = { id: CHECK_ID, area: AI_AREA };
        let check: ReportCheck;
        const series: [string, DayValue[], "fill" | "refresh"][] = [];
        const scope = scopes.get(w.id)!;
        if (!result) {
          check = {
            ...base,
            state: "unknown",
            message: `Statistiky Cloudflare nejdou přečíst: ${error || "chybějí požadavky dříve měřeného webu"}`.slice(
              0,
              500,
            ),
          };
        } else {
          const { reads, blocked, bots } = result.data;
          for (const data of [result.history, result.data])
            if (data) {
              const mode = data === result.history ? "fill" : "refresh";
              for (const p of PURPOSES) series.push([READS + p, data.reads[p], mode]);
              series.push([BLOCKED, data.blocked, mode]);
            }
          const rows = [
            ...PURPOSES.flatMap((p) => reads[p].map((d) => ({ ...d, metric: READS + p }))),
            ...blocked.map((d) => ({ ...d, metric: BLOCKED })),
          ];
          const s = summarizeAi(rows)!;
          check = {
            ...base,
            state: "ok",
            value: s.last7,
            unit: "2xx / 7 dní",
            message: `AI robotům web za 7 dní vrátil ${num(s.last7)} odpovědí 2xx (${s.purposes.map((p) => `${p.name} ${num(p.last7)}`).join(", ")}), odmítnuto ${num(s.blocked7)}. Do ${czDay(s.day)} UTC, odhad Cloudflare bez /robots.txt a vybraných cest skenerů.`,
            details: [
              ...details(bots, result.origin, result.paths),
              ...comparison(result.chart),
              ...(scope.prefix || scope.exclude.length
                ? [
                    {
                      title: "Rozsah měření na společné doméně",
                      lines: [
                        "Započítaná cesta " + (scope.prefix || "/") + " a její podstránky.",
                        ...scope.exclude.map((p) => "Samostatně se měří " + p + " a její podstránky."),
                      ],
                    },
                  ]
                : []),
            ],
          };
        }
        await applyReport(
          db,
          { schema: "ops-hub/report@1", project: w.id, source: AI_SOURCE, checks: [check] },
          now,
          AI_INTERVAL_MIN,
          {
            scope: { column: "ai_scope", key: w.ai_scope },
            onSample: (guard) => series.map(([metric, days, mode]) => saveSeries(db, w.id, metric, days, guard, mode)),
            missing: result?.missing ?? "",
            rewriteOnMessage: true,
          },
        );
      }),
    );
    if (loaded.length && failed.length === loaded.length)
      throw new Error(`Cloudflare: ${failed[0].error}`.slice(0, 300));
    const outside = webs.filter((w) => !measured.some((l) => l.w.id === w.id)).map((w) => w.id);
    const gaps = measured.filter((l) => !l.result);
    return [
      `${measured.length - gaps.length} webů`,
      gaps.length && `nepřečteno: ${gaps.map((f) => f.w.id).join(", ")}`,
      outside.length && `bez měření v dostupných zónách: ${outside.join(", ")}`,
    ]
      .filter(Boolean)
      .join(", ");
  })();
}
