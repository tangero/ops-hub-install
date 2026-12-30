import type { CheckState } from "./types";

interface SourceRow {
  project_id: string;
  source: string;
  interval_min: number;
  last_seen_at: string | null;
  last_sample_at: string | null;
  registered_at: string | null;
  failures: number;
  silent_state: CheckState | null;
}

/**
 * Ticho po zdrojích (SPEC §6): čas vzorku + 2 × interval < now → syntetická kontrola
 * `<source>:silent` ve stavu fail. Zdroj, který nikdy nic neposlal, dostane dvě období od registrace.
 * Zapisuje jen při změně stavu.
 */
export async function checkSilence(db: D1Database, now: Date): Promise<number> {
  const nowIso = now.toISOString();
  const { results } = await db
    .prepare(
      `SELECT s.project_id, s.source, s.interval_min, s.last_seen_at, s.last_sample_at, s.registered_at, s.failures, c.state AS silent_state
       FROM sources s
       JOIN projects p ON p.id = s.project_id AND p.active = 1
       LEFT JOIN checks_current c ON c.project_id = s.project_id AND c.check_id = s.source || ':silent' WHERE s.source NOT IN (SELECT source FROM paused_sources)`,
    )
    .all<SourceRow>();
  const updates: D1PreparedStatement[] = [];
  for (const s of results) {
    let state: CheckState;
    let message: string;
    const last = s.last_sample_at ?? s.last_seen_at ?? s.registered_at;
    const ageMs = last ? now.getTime() - Date.parse(last) : null;
    if (ageMs !== null && ageMs > 2 * s.interval_min * 60_000) {
      state = "fail";
      message = s.last_seen_at
        ? `ticho ${Math.round(ageMs / 60_000)} min, očekáváno nejvýš ${2 * s.interval_min} min`
        : "zdroj zatím nic neposlal";
    } else if (s.failures >= 2) {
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
    const checkId = `${s.source}:silent`;
    // Mezi načtením a dávkou mohl zdroj zaniknout, změnit interval nebo dodat nový vzorek.
    updates.push(
      db
        .prepare(
          `INSERT INTO checks_current
           (project_id, check_id, source, area, state, message, observed_at, changed_at, written_at)
         SELECT ?, ?, 'hub', 'ticho', ?, ?, ?, ?, ?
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
  if (!updates.length) return 0;
  return (await db.batch(updates)).filter((r) => r.meta.changes > 0).length;
}
