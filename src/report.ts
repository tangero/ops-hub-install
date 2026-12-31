import { reservedCheck } from "./check-id.ts";
import { displayLink, safeError } from "./redact";
import { calendarDay, timestamp } from "./time";
import { STATES, type CheckState, type Report, type ReportCheck } from "./types";
import { BOT_METRICS, saveMetrics, type BotMetric, type MetricValue } from "./bots";

// U ručně zaslaného odkazu už validateReport ponechala jen původ.
// Pouze dva konkrétní odkazy generované konektory vyžadují parametry nebo fragment.
function checkLink(source: string, input?: string) {
  if (!input) return undefined;
  const base = displayLink(input, true);
  if (!base) return undefined;
  if (source === "hub-ga4" && /^https:\/\/analytics\.google\.com\/analytics\/web\/#\/p\d+\/reports\/intelligenthome$/.test(input))
    return input;
  if (source === "hub-matomo" && base.endsWith("/index.php") && input.startsWith(base) &&
      /^\?module=CoreHome&action=index&idSite=\d+&period=day&date=yesterday$/.test(input.slice(base.length)))
    return input;
  return base;
}

export const MAX_BODY_BYTES = 32 * 1024;
export const MAX_CHECKS = 100;
/** Beze změny stavu se řádek přepíše nejdřív po 6 h (SPEC §5: zápisy jen při změně). */
export const REWRITE_AFTER_MS = 6 * 3600_000;
/** Zdroj, který registr nezná, dostane denní interval, aby jednorázové reporty nehlásily ticho. */
export const DEFAULT_INTERVAL_MIN = 1440;

export const MAX_METRICS = 100;
/** Starší čísla web neopravuje; den dopředu kvůli časovému pásmu. */
const METRIC_MAX_AGE_DAYS = 40;

const ID_RE = /^[a-z0-9][a-z0-9._:-]{0,79}$/;

export type ValidationResult = { ok: true; report: Report } | { ok: false; errors: string[] };

function str(v: unknown, max: number): string | undefined {
  // Před uložením ukryj i údaj, který by řez omezující délku zprávy rozřízl.
  return typeof v === "string" ? safeError(v, undefined, max) : undefined;
}

function validLink(value: unknown) {
  if (typeof value !== "string" || !/^https:\/\/[^/?#]/i.test(value) || /[\u0000-\u0020\\\u007f]/.test(value))
    return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}
function validateMetrics(v: unknown, now: Date, errors: string[]): MetricValue[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_METRICS) {
    errors.push(`metrics musí být pole, nejvýš ${MAX_METRICS} položek`);
    return [];
  }
  const today = Date.parse(now.toISOString().slice(0, 10));
  const seen = new Set<string>();
  return v.map((m, i) => {
    const o = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
    if (!BOT_METRICS.includes(o.metric as BotMetric)) errors.push(`metrics[${i}].metric: neznámá metrika`);
    const at = calendarDay(o.day) ? Date.parse(o.day) : NaN;
    if (!(at <= today + 86_400_000 && at >= today - METRIC_MAX_AGE_DAYS * 86_400_000))
      errors.push(`metrics[${i}].day: YYYY-MM-DD, nejvýš 40 dní zpět`);
    if (typeof o.metric === "string" && typeof o.day === "string") {
      const key = o.metric + " " + o.day;
      if (seen.has(key)) errors.push(`metrics[${i}]: stejná metrika je pro tento den uvedena víckrát`);
      seen.add(key);
    }
    if (typeof o.value !== "number" || !Number.isSafeInteger(o.value) || o.value < 0)
      errors.push(`metrics[${i}].value: musí být nezáporné celé číslo`);
    else if (o.metric === "bots.enforce" && o.value > 1) errors.push(`metrics[${i}].value: režim je 0 nebo 1`);
    return { metric: o.metric as BotMetric, day: o.day as string, value: o.value as number };
  });
}

export function validateReport(body: unknown, now = new Date()): ValidationResult {
  const errors: string[] = [];
  if (!body || typeof body !== "object") return { ok: false, errors: ["tělo musí být JSON objekt"] };
  const b = body as Record<string, unknown>;
  if (b.schema !== "ops-hub/report@1") errors.push("schema musí být ops-hub/report@1");
  if (typeof b.project !== "string" || !ID_RE.test(b.project)) errors.push("project: chybí nebo neplatné id");
  if (typeof b.source !== "string" || !ID_RE.test(b.source)) errors.push("source: chybí nebo neplatné id");
  else if (/^hub(?:$|[.:-])/.test(b.source)) errors.push("source: vyhrazeno pro hub");
  if (!Array.isArray(b.checks)) errors.push("checks musí být pole");
  else if (b.checks.length > MAX_CHECKS) errors.push(`checks: nejvýš ${MAX_CHECKS} položek`);

  const sent_at = timestamp(b.sent_at, now);
  if (b.sent_at !== undefined && !sent_at) errors.push("sent_at: ISO čas s časovým pásmem");
  const checks: ReportCheck[] = [];
  if (Array.isArray(b.checks) && b.checks.length <= MAX_CHECKS) {
    b.checks.forEach((c, i) => {
      if (!c || typeof c !== "object") return void errors.push(`checks[${i}]: musí být objekt`);
      const o = c as Record<string, unknown>;
      if (typeof o.id !== "string" || !ID_RE.test(o.id)) errors.push(`checks[${i}].id: neplatné`);
      else if (reservedCheck(o.id)) errors.push(`checks[${i}].id: vyhrazeno pro hub`);
      if (!STATES.includes(o.state as CheckState)) errors.push(`checks[${i}].state: ok|warn|fail|unknown`);
      if (o.value !== undefined && (typeof o.value !== "number" || !Number.isFinite(o.value)))
        errors.push(`checks[${i}].value: musí být číslo`);
      if (o.link !== undefined && !validLink(o.link)) errors.push(`checks[${i}].link: jen https URL`);
      const observed_at = timestamp(o.observed_at, now);
      if (
        o.observed_at !== undefined &&
        (!observed_at || (sent_at && Date.parse(observed_at) > Date.parse(sent_at) + 300_000))
      )
        errors.push(`checks[${i}].observed_at: ISO čas s časovým pásmem`);
      checks.push({
        id: o.id as string,
        state: o.state as CheckState,
        area: str(o.area, 40),
        value: o.value as number | undefined,
        unit: str(o.unit, 20),
        message: str(o.message, 250),
        link: typeof o.link === "string" ? displayLink(o.link) : undefined,
        observed_at,
      });
    });
    const ids = new Set<string>();
    for (const c of checks) {
      if (ids.has(c.id)) errors.push(`checks: duplicitní id ${c.id}`);
      ids.add(c.id);
    }
  }
  const metrics = validateMetrics(b.metrics, now, errors);
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    report: {
      schema: "ops-hub/report@1",
      project: b.project as string,
      source: b.source as string,
      sent_at,
      checks,
      metrics,
    },
  };
}

/** Oblast kontroly: explicitní `area`, jinak první část id (`api.health` → `api`). */
export function areaOf(c: { id: string; area?: string }): string {
  return c.area ?? c.id.split(/[.:]/)[0];
}

interface CurrentRow {
  check_id: string;
  state: CheckState;
}

export interface SampleGuard {
  sql: string;
  args: (string | number | null)[];
}
type Scope =
  | { column: "ga4_property" | "matomo_site_id" | "gsc_property" | "ai_scope" | "scope"; key: string | null }
  | { column: "repo"; key: string | null; definitionScope?: string }
  | { column: "url"; key: string | null; health?: string | null; text?: string | null };

export interface ApplyResult {
  written: number;
  transitions: number;
  rejected?: 401 | 404;
}

/**
 * Uloží report. Řádek kontroly se přepíše jen při změně stavu nebo po 6 h,
 * přechod stavu jde do check_events a do alertů. Čas příjmu se drží v sources.
 * Samostatný čas pozorování ukládáme u každého novějšího vzorku, aby pozdější přenos
 * starého výsledku nemohl potvrdit zotavení.
 */
export async function applyReport(
  db: D1Database,
  report: Report,
  now: Date,
  intervalMin = DEFAULT_INTERVAL_MIN,
  /** Zapsat hned i změněnou zprávu nebo vysvětlení. Jen pro zdroje, kterým se mění zřídka. */
  {
    rewriteOnMessage = false,
    // Dílčí výsledek lze zobrazit, ale nestačí k uzavření již otevřeného nálezu.
    holdRecovery = false,
    before = [] as D1PreparedStatement[],
    missing = "",
    // Volitelný zdroj bez seznamu kontrol, např. zatím chybějící definice.
    waiting = false,
    error = "",
    measuredAt = "",
    retryReading = false,
    pushHash = "",
    // Otisk tajné adresy pravidelné úlohy. Ověří se ve stejné dávce jako klíč webu.
    jobHash = "",
    scope = undefined as Scope | undefined,
    onSample = undefined as ((guard: SampleGuard) => D1PreparedStatement[]) | undefined,
  } = {},
): Promise<ApplyResult> {
  const nowIso = now.toISOString();
  const unknown = report.checks.filter((c) => c.state === "unknown");
  const failed =
    error ||
    (unknown.length && unknown.every((c) => !c.waiting) && unknown.length === report.checks.length
      ? "Kontrola nedodala čitelný výsledek"
      : "");
  // Čekání bez jediného měření není porucha ani doklad úspěšného čtení.
  const onlyWaiting =
    waiting || (report.checks.length > 0 && report.checks.every((c) => c.state === "unknown" && c.waiting));
  const gaps = missing || unknown.map((c) => c.id).join(", ");
  const first = failed ? "error" : gaps ? "partial" : "ok";
  const observed =
    report.checks.length && report.checks.every((c) => c.observed_at)
      ? report.checks
          .map((c) => c.observed_at!)
          .sort()
          .at(-1)
      : undefined;
  const supplied = observed ?? report.sent_at;
  const sample = measuredAt || supplied || nowIso;
  // Rozhodnutí, zda měření přijmout, i porovnání předchozího stavu patří do jedné
  // transakce. Mezi načtením stavu a zápisem tak nemůže proběhnout jiný report.
  const allowed: SampleGuard = {
    sql: `NOT EXISTS (SELECT 1 FROM sources s WHERE s.project_id=? AND s.source=? AND (
       s.last_seen_at>? OR
       (s.last_sample_at>? AND (s.last_error IS NULL OR ?=0))))`,
    args: [report.project, report.source, nowIso, sample, retryReading ? 1 : 0],
  };
  if (scope) {
    // Identifikátor sloupce je zvolen konektorem, hodnota z registru je jen parametr.
    const web = scope.column === "url" && "health" in scope;
    allowed.sql += ` AND EXISTS (SELECT 1 FROM projects p WHERE p.id=? AND p.active=1 AND p.${scope.column} IS ?${web ? " AND p.health_url IS ? AND p.expected_text IS ?" : ""})`;
    allowed.args.push(report.project, scope.key);
    if (web) allowed.args.push(scope.health ?? null, scope.text ?? null);
    if (scope.column === "repo" && scope.definitionScope) {
      allowed.sql += " AND EXISTS (SELECT 1 FROM definition_scope WHERE id=1 AND selection=?)";
      allowed.args.push(scope.definitionScope);
    }
  }
  // Klíč mezitím mohl správce vyměnit nebo web vyřadit. Stav i odpověď
  // odvozujeme ze stejné dávky jako všechny zápisy včetně denních metrik.
  const authorized = `EXISTS(SELECT 1 FROM ${jobHash ? "watched_jobs" : "push_tokens"} t WHERE t.project_id=? AND t.token_sha256=?)`;
  const active = "EXISTS(SELECT 1 FROM projects p WHERE p.id=? AND p.scope='web' AND p.active=1)";
  const secret = pushHash || jobHash;
  const credentials = [report.project, secret, report.project];
  if (secret) {
    allowed.sql += ` AND ${authorized} AND ${active}`;
    allowed.args.push(...credentials);
  }
  const push = !/^hub(?:$|[.:-])/.test(report.source);
  // Jeden čas může mít několik dílčích zpráv. Metriky a údaje zdroje přijmeme
  // jen jednou. Kontroly z webu posuzujeme jednotlivě podle času každé z nich.
  const guard: SampleGuard = supplied
    ? {
        sql: allowed.sql + " AND NOT EXISTS (SELECT 1 FROM sources WHERE project_id=? AND source=? AND last_sample_at=?)",
        args: [...allowed.args, report.project, report.source, sample],
      }
    : allowed;
  const checkGuard = push ? allowed : guard;
  const stmts = [...before, ...(onSample?.(guard) ?? [])];
  if (secret)
    stmts.push(
      db
        .prepare(`SELECT CASE WHEN NOT ${authorized} THEN 401 WHEN NOT ${active} THEN 404 END rejected`)
        .bind(...credentials),
    );
  const implicit: Record<string, string> = Object.create(null);
  const initial = stmts.length;
  if (report.checks.length)
    stmts.push(db.prepare("SELECT check_id,state FROM checks_current WHERE project_id=?").bind(report.project));
  const rewriteBefore = new Date(now.getTime() - REWRITE_AFTER_MS).toISOString();
  for (const c of report.checks) {
    const details = report.source !== "hub-gsc" && c.details?.length
      ? JSON.stringify(c.details.map(d => ({ title: d.title, lines: d.lines, link: displayLink(d.link ?? "", true) })))
      : null;
    // Při stejném stavu a společném čase se kontrola po dobu 6 h nepřepisuje.
    // Později přijatý vlastní čas proto porovnáme i se vzorkem u zdroje.
    if (push && !c.observed_at) implicit[c.id] = sample;
    const perCheck = push && !!(supplied || c.observed_at);
    // Druhá část ve stejném čase už nepřepisuje zdroj. Zapamatujeme proto
    // čas i u nezměněné kontroly, aby ji nepřepsala starší obálka či kopie.
    const extraSample = perCheck && !c.observed_at;
    // Předchozí pokles se mohl týkat právě chybějícího kanálu.
    // Vazbu na otevřený nález kontrolujeme až uvnitř transakce.
    const keep = holdRecovery && c.state === "ok";
    const state = keep
      ? `CASE WHEN EXISTS (SELECT 1 FROM findings WHERE project_id=? AND fingerprint='check:'||?
            AND archived_at IS NULL AND closed_at IS NULL) THEN 'unknown' ELSE ? END`
      : "?";
    stmts.push(
      db
        .prepare(
          `INSERT INTO checks_current
        (project_id,check_id,source,area,state,value,unit,message,link,details,observed_at,changed_at,written_at)
       SELECT ?,?,?,?,${state},?,?,?,?,?,?,?,? WHERE ${checkGuard.sql}
       ON CONFLICT(project_id,check_id) DO UPDATE SET
         source=excluded.source,area=excluded.area,state=excluded.state,value=excluded.value,
         unit=excluded.unit,message=excluded.message,link=excluded.link,details=excluded.details,
         observed_at=excluded.observed_at,
         changed_at=CASE WHEN checks_current.state=excluded.state THEN checks_current.changed_at ELSE excluded.changed_at END,
         written_at=excluded.written_at
       WHERE checks_current.written_at<=excluded.written_at
         AND (checks_current.observed_at<excluded.observed_at OR (?=0 AND checks_current.observed_at=excluded.observed_at))
         ${
           perCheck
             ? `AND excluded.observed_at>coalesce((SELECT json_extract(s.implicit_samples,?) FROM sources s
           WHERE s.project_id=excluded.project_id AND s.source=excluded.source),'')`
             : ""
         }
         AND (checks_current.state<>excluded.state OR checks_current.written_at<=? OR ?=1
           ${extraSample ? `OR EXISTS (SELECT 1 FROM sources s WHERE s.project_id=excluded.project_id
              AND s.source=excluded.source AND s.last_sample_at=excluded.observed_at)` : ""}
           OR (?=1 AND (checks_current.message IS NOT excluded.message OR checks_current.details IS NOT excluded.details)))`,
        )
        .bind(
          report.project,
          c.id,
          report.source,
          areaOf(c),
          ...(keep ? [report.project, c.id] : []),
          c.state,
          c.value ?? null,
          c.unit ?? null,
          c.message ?? null,
          checkLink(report.source, c.link) ?? null,
          details,
          c.observed_at ?? (retryReading ? nowIso : sample),
          nowIso,
          nowIso,
          ...checkGuard.args,
          perCheck || c.observed_at ? 1 : 0,
          ...(perCheck ? [`$."${c.id}"`] : []),
          rewriteBefore,
          c.observed_at ? 1 : 0,
          rewriteOnMessage ? 1 : 0,
        ),
    );
  }
  if (report.metrics?.length) stmts.push(saveMetrics(db, report.project, report.metrics, guard));
  // Opakované čtení stejného podkladu ani rychlý pokus konektoru nepřidají druhou chybu.
  // Při každém pokusu však aktualizujeme čas a výsledek čtení. Použijeme interval z minulé zprávy.
  const repeated = `last_error IS NOT NULL AND (last_sample_at=excluded.last_sample_at OR
     (source LIKE 'hub-%' AND strftime('%Y-%m-%dT%H:%M:%fZ',failure_counted_at,'+'||interval_min||' minutes')>excluded.last_seen_at))`;
  // Čas zdroje změníme až po všech příkazech, které se podle něj řídí.
  stmts.push(
    db
      .prepare(
        `INSERT INTO sources(project_id,source,interval_min,last_seen_at,last_error,first_attempt_at,first_result,last_ok_at,last_complete_at,failures,missing,last_sample_at,implicit_samples,failure_counted_at)
     SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${guard.sql}
     ON CONFLICT(project_id,source) DO UPDATE SET
       last_seen_at=excluded.last_seen_at,
       interval_min=CASE WHEN declared=1 THEN interval_min ELSE excluded.interval_min END,
       first_attempt_at=coalesce(first_attempt_at,excluded.first_attempt_at),first_result=coalesce(first_result,excluded.first_result),
       last_ok_at=coalesce(excluded.last_ok_at,last_ok_at),last_complete_at=coalesce(excluded.last_complete_at,last_complete_at),
       last_error=excluded.last_error,missing=excluded.missing,last_sample_at=excluded.last_sample_at,
       implicit_samples=CASE WHEN excluded.implicit_samples IS NULL THEN implicit_samples ELSE json_patch(coalesce(implicit_samples,'{}'),excluded.implicit_samples) END,
       failures=CASE WHEN excluded.last_error IS NULL THEN 0
                     WHEN ${repeated} THEN failures ELSE failures+1 END,
       failure_counted_at=CASE WHEN excluded.last_error IS NULL THEN NULL
                     WHEN ${repeated} THEN failure_counted_at ELSE excluded.failure_counted_at END`,
      )
      .bind(
        report.project,
        report.source,
        intervalMin,
        nowIso,
        failed.slice(0, 250) || null,
        nowIso,
        first,
        failed || onlyWaiting ? null : sample,
        failed || gaps || onlyWaiting ? null : sample,
        failed ? 1 : 0,
        gaps.slice(0, 500) || null,
        sample,
        Object.keys(implicit).length ? JSON.stringify(implicit) : null,
        failed && !push ? nowIso : null,
        ...guard.args,
      ),
  );
  if (holdRecovery && report.checks.length)
    stmts.push(db.prepare("SELECT check_id,state FROM checks_current WHERE project_id=?").bind(report.project));
  const applied = await db.batch(stmts);
  if (secret) {
    const { rejected } = applied[initial - 1].results[0] as unknown as { rejected: 401 | 404 | null };
    if (rejected) return { written: 0, transitions: 0, rejected };
  }
  if (!report.checks.length) return { written: 0, transitions: 0 };
  const previous = new Map((applied[initial].results as unknown as CurrentRow[]).map((r) => [r.check_id, r.state]));
  const written = report.checks.filter((_, i) => applied[initial + 1 + i].meta.changes > 0);
  const effective = holdRecovery
    ? new Map((applied.at(-1)!.results as unknown as CurrentRow[]).map((r) => [r.check_id, r.state]))
    : null;
  return {
    written: written.length,
    transitions: written.filter((c) => previous.get(c.id) !== (effective?.get(c.id) ?? c.state)).length,
  };
}
