import { measureAddress } from "./web-probe";
export { healthCheck, uptimeCheck } from "./web-probe";
import { displayLink } from "./redact";
import { applyReport, type SampleGuard } from "./report";
import type { ReportCheck } from "./types";

/**
 * Konektor `web` (SPEC §4): hub sám ověří dostupnost webu (`url`), očekávaný text, rychlost odpovědi a kontrolu zdraví (`health_url`).
 * Web kvůli tomu nic neposílá ani nemění.
 */
export const WEB_SOURCE = "hub-web";
export const WEB_INTERVAL_MIN = 15;
export const SLOW_MS = 5000;
/** Minuta rezervy, cron nezačíná na sekundu přesně. */
const SLOW_FAIL_MS = 59 * 60_000;
/** Workers pustí nejvýš šest požadavků čekajících na hlavičky, další řadí do fronty. Čekání v ní by se počítalo do odezvy webu. */
export const MAX_PARALLEL = 6;

function queue(limit: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(job: () => Promise<T>): Promise<T> => {
    if (running >= limit) await new Promise<void>((go) => waiting.push(go));
    else running++;
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

/** Rozběhlé zpomalení. `fast` = první rychlá odpověď po potvrzeném zpomalení už přišla. */
export interface Slow {
  since: string;
  confirmed: number;
  fast: number;
}
/** Začátek i konec potřebují dvě odpovědi po sobě. Výpadek není odpověď, stav se při něm nemění. */
export function nextSlow(prev: Slow | null, slow: boolean, now: Date): Slow | null {
  if (!slow) return prev?.confirmed && !prev.fast ? { ...prev, fast: 1 } : null;
  // Osamocená pomalá odpověď z doby před delší mezerou nic nedokládá, počítáme znovu.
  if (!prev || (!prev.confirmed && +now - Date.parse(prev.since) > 2 * WEB_INTERVAL_MIN * 60_000))
    return { since: now.toISOString(), confirmed: 0, fast: 0 };
  return { ...prev, confirmed: 1, fast: 0 };
}
/**
 * Zprávy se během zpomalení nemění, jinak by se kontrola zapisovala při každém měření.
 * Poplach otevře jen pomalá odpověď. První rychlá nechá stav (`before`), jaký byl.
 */
function speedCheck(url: string, ms: number, limit: number, slow: Slow | null, before: string | null, now: Date): ReportCheck {
  const base = { id: "hub.web.speed", area: "web", link: displayLink(url, true), value: ms, unit: "ms" };
  const mez = String(limit / 1000).replace(".", ",") + " s";
  if (!slow?.confirmed) return { ...base, state: "ok", message: `Odezva je v pořádku, mez je ${mez}` };
  return (slow.fast ? before === "fail" : +now - Date.parse(slow.since) >= SLOW_FAIL_MS)
    ? { ...base, state: "fail", message: `Web už aspoň hodinu odpovídá déle než ${mez}` }
    : { ...base, state: "warn", message: `Web dvakrát po sobě odpověděl déle než za ${mez}` };
}
function saveSlow(db: D1Database, id: string, slow: Slow | null, guard: SampleGuard) {
  return slow
    ? db
        .prepare(
          `INSERT INTO web_slow(project_id,since,confirmed,fast) SELECT ?,?,?,? WHERE ${guard.sql}
           ON CONFLICT(project_id) DO UPDATE SET since=excluded.since,confirmed=excluded.confirmed,fast=excluded.fast`,
        )
        .bind(id, slow.since, slow.confirmed, slow.fast, ...guard.args)
    : db.prepare(`DELETE FROM web_slow WHERE project_id=? AND ${guard.sql}`).bind(id, ...guard.args);
}

interface Row {
  id: string;
  url: string | null;
  health_url: string | null;
  expected_text: string | null;
  slow_ms: number | null;
  since: string | null;
  confirmed: number;
  fast: number;
  speed: string | null;
}

/** `only` změří jediný web hned po přidání nebo změně nastavení, jinak se měří všechny. `meter` sčítá požadavky ven. */
export async function runWebConnector(db: D1Database, now: Date, only: string | null = null, meter = { requests: 0 }): Promise<string> {
  const { results } = await db
    .prepare(
      `SELECT p.id,p.url,p.health_url,p.expected_text,p.slow_ms,s.since,s.confirmed,s.fast,
         (SELECT c.state FROM checks_current c WHERE c.project_id=p.id AND c.check_id='hub.web.speed') speed
       FROM projects p LEFT JOIN web_slow s ON s.project_id=p.id
       WHERE p.active = 1 AND (p.url IS NOT NULL OR p.health_url IS NOT NULL) AND (?1 IS NULL OR p.id = ?1)`,
    )
    .bind(only)
    .all<Row>();
  const inLine = queue(MAX_PARALLEL);
  await Promise.all(
    results.map(async (p) => {
      const [page, health] = await Promise.all([
        p.url ? inLine(() => measureAddress(p.url!, false, p.expected_text)) : null,
        p.health_url ? inLine(() => measureAddress(p.health_url!, true)) : null,
      ]);
      meter.requests += (page?.requests ?? 0) + (health?.requests ?? 0);
      const checks = [page?.check, page?.text, health?.check].filter((c) => !!c);
      const prev: Slow | null = p.since ? { since: p.since, confirmed: p.confirmed, fast: p.fast } : null;
      let slow = prev;
      // Při výpadku se rychlost neposuzuje. Otevřené zpomalení počká na další odpověď.
      if (p.url && typeof page?.ms === "number") {
        const limit = p.slow_ms ?? SLOW_MS;
        slow = nextSlow(prev, page.ms > limit, now);
        // Web, který se nikdy nezpomalil, tuhle kontrolu nemá a nestojí žádný zápis.
        if (slow?.confirmed || p.speed) checks.push(speedCheck(p.url, page.ms, limit, slow, p.speed, now));
      }
      await applyReport(
        db,
        { schema: "ops-hub/report@1", project: p.id, source: WEB_SOURCE, checks },
        now,
        WEB_INTERVAL_MIN,
        {
          rewriteOnMessage: true,
          scope: { column: "url", key: p.url, health: p.health_url, text: p.expected_text },
          onSample: (guard) => (JSON.stringify(slow) === JSON.stringify(prev) ? [] : [saveSlow(db, p.id, slow, guard)]),
        },
      );
    }),
  );
  return `${results.length} webů`;
}
