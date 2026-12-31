import { REFUSED } from "./domains";
import { jobMessage } from "./jobs";
import type { CheckState } from "./types";

interface SourceRow {
  project_id: string;
  source: string;
  interval_min: number;
  last_seen_at: string | null;
  last_sample_at: string | null;
  registered_at: string | null;
  failures: number;
  last_error: string | null;
  silent_state: CheckState | null;
  job: string | null;
}

/**
 * Ticho po zdrojích (SPEC §6): čas vzorku + 2 × interval < now → syntetická kontrola
 * `<source>:silent` ve stavu fail. Zdroj, který nikdy nic neposlal, dostane dvě období od registrace.
 * Zapisuje jen při změně stavu. Se `source` posoudí jen tento zdroj.
 */
export async function checkSilence(db: D1Database, now: Date, source?: string): Promise<number> {
  const nowIso = now.toISOString();
  const query = db.prepare(
      `SELECT s.project_id, s.source, s.interval_min, s.last_seen_at, s.last_sample_at, s.registered_at, s.failures, s.last_error, c.state AS silent_state, j.name AS job
       FROM sources s
       JOIN projects p ON p.id = s.project_id AND p.active = 1
       LEFT JOIN checks_current c ON c.project_id = s.project_id AND c.check_id = s.source || ':silent'
       LEFT JOIN watched_jobs j ON j.id = s.source WHERE s.source NOT IN (SELECT source FROM paused_sources)${source ? " AND s.source=?" : ""}`,
  );
  const { results } = await (source ? query.bind(source) : query).all<SourceRow>();
  const updates: D1PreparedStatement[] = [];
  for (const s of results) {
    let state: CheckState;
    let message: string;
    const last = s.last_sample_at ?? s.last_seen_at ?? s.registered_at;
    const ageMs = last ? now.getTime() - Date.parse(last) : null;
    // Domény čekají ve frontě registru i několik hodin, denní rezerva stačí. Datum konce se mění po dnech.
    const domains = s.source === "hub-domains";
    const limit = Math.max(2 * s.interval_min, domains ? 1440 : 0);
    // Omezení počtu dotazů obvykle brzy pomine. Po pěti odmítnutích (asi tři dny) už je to skutečná mezera.
    const tolerated = domains && s.last_error?.startsWith(REFUSED) ? 5 : 2;
    if (ageMs !== null && ageMs > limit * 60_000) {
      state = "fail";
      message = s.last_seen_at
        ? `ticho ${Math.round(ageMs / 60_000)} min, očekáváno nejvýš ${limit} min`
        : "zdroj zatím nic neposlal";
    } else if (s.failures >= tolerated) {
      state = "fail";
      message = `Zdroj opakovaně nedodal výsledek (${s.failures} pokusů). Zkontroluj přístup v přehledu měření.`;
    } else if (s.failures > 0) {
      state = "unknown";
      message = "Čtení zdroje se nepodařilo.";
    } else if (!s.last_seen_at) {
      state = "unknown";
      message = "zdroj zatím nic neposlal";
    } else {
      state = "ok";
      message = "zdroj posílá";
    }
    if (state === s.silent_state) continue;
    if (s.job) message = jobMessage(s.job, s.interval_min, state, !!s.last_seen_at);
    const checkId = `${s.source}:silent`;
    // Mezi načtením a dávkou mohl zdroj zaniknout, změnit interval nebo dodat nový vzorek.
    updates.push(
      db
        .prepare(
          `INSERT INTO checks_current
           (project_id, check_id, source, area, state, message, observed_at, changed_at, written_at)
         SELECT ?, ?, 'hub', ?, ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM sources s JOIN projects p ON p.id=s.project_id AND p.active=1
           WHERE s.project_id=? AND s.source=? AND s.interval_min=?
             AND s.last_seen_at IS ? AND s.last_sample_at IS ? AND s.registered_at IS ?
             AND s.failures=? AND s.source NOT IN (SELECT source FROM paused_sources)
         )
         ON CONFLICT (project_id, check_id) DO UPDATE SET state = excluded.state, message = excluded.message,
           observed_at = excluded.observed_at, changed_at = excluded.changed_at, written_at = excluded.written_at
         WHERE checks_current.written_at<=excluded.written_at AND checks_current.state<>excluded.state`,
        )
        .bind(
          s.project_id,
          checkId,
          s.job ? "úlohy" : "ticho",
          state,
          message,
          nowIso,
          nowIso,
          nowIso,
          s.project_id,
          s.source,
          s.interval_min,
          s.last_seen_at,
          s.last_sample_at,
          s.registered_at,
          s.failures,
        ),
    );
  }
  if (source) return updates.length ? (await db.batch(updates)).reduce((n, r) => n + r.meta.changes, 0) : 0;
  // Lhůta i nový vzorek se posoudí v téže transakci jako zápis. Při tichu
  // celého zdroje stačí jeho stávající upozornění. Jednotlivé dřívější mezery
  // však ukončí až jejich vlastní čerstvé výsledky.
  const due = "strftime('%Y-%m-%dT%H:%M:%fZ',max(r.since,r.measured),'+'||(2*r.interval_min)||' minutes')<?";
  updates.push(
    db.prepare(`UPDATE checks_current SET state='unknown',message='Chybí měření',value=NULL,unit=NULL,
        details=NULL,link=NULL,changed_at=?,written_at=?
      WHERE state='ok' AND written_at<=? AND (project_id,check_id) IN
        (SELECT project_id,check_id FROM required_samples r WHERE r.state='ok' AND ${due})`)
      .bind(nowIso, nowIso, nowIso, nowIso),
    db.prepare(`INSERT INTO checks_current(project_id,check_id,source,area,state,message,observed_at,changed_at,written_at)
      SELECT r.project_id,'hub:missing:'||r.check_id,r.source,'ticho','fail','Chybí měření '||r.check_id,?,?,?
      FROM required_samples r WHERE ${due}
        AND strftime('%Y-%m-%dT%H:%M:%fZ',r.source_at,'+'||(2*r.source_interval)||' minutes')>=?
        AND NOT EXISTS(SELECT 1 FROM checks_current c WHERE c.project_id=r.project_id AND c.check_id='hub:missing:'||r.check_id)`)
      .bind(nowIso, nowIso, nowIso, nowIso, nowIso),
    db.prepare(`UPDATE checks_current SET state='ok',message='Měření obnoveno',observed_at=?,changed_at=?,written_at=?
      WHERE state='fail' AND written_at<=? AND (project_id,check_id) IN
        (SELECT project_id,'hub:missing:'||check_id FROM required_samples r
         WHERE r.state IN ('ok','warn','fail') AND r.measured>=r.since
           AND strftime('%Y-%m-%dT%H:%M:%fZ',r.measured,'+'||(2*r.interval_min)||' minutes')>=?)`)
      .bind(nowIso, nowIso, nowIso, nowIso, nowIso),
    db.prepare("DELETE FROM checks_current WHERE state='ok' AND (project_id,check_id) IN (SELECT project_id,'hub:missing:'||check_id FROM required_checks)"),
  );
  const applied = await db.batch(updates);
  return applied.slice(0, -1).reduce((count, result) => count + result.meta.changes, 0);
}
