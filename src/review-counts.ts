import { REVIEW_ID } from "./security";

export interface ReviewCounts {
  /** Knihovny, u kterých je potřeba rozhodnout o dopadu. */
  to_review: number;
  /** Jednotlivá neodložená hlášení včetně těch, která po nasazení čekají na kontrolu. */
  open_advisories: number;
}

// Starší souhrn přenáší jen počet knihoven. Po příchodu indexu bereme v úvahu
// i novější rozhodnutí člověka. Při výpadku čtení zachováme rozpracované nálezy.
export function reviewQuery(db: D1Database, project?: string) {
  const q = db.prepare(`SELECT p.id project_id,
    CASE WHEN s.project_id IS NOT NULL THEN
      count(DISTINCT CASE WHEN f.severity='review' AND f.impact='unknown'
        AND f.phase NOT IN ('prepared','deployed') THEN json_extract(f.evidence,'$.package') END)
    ELSE coalesce(t.value,0) END to_review,
    count(f.id) open_advisories
    FROM projects p
    LEFT JOIN security_scans s ON s.project_id=p.id
    LEFT JOIN enabled_checks t ON t.project_id=p.id AND t.check_id=? AND t.source='hub-security'
    LEFT JOIN enabled_findings f ON f.project_id=p.id AND f.kind='advisory' AND f.closed_at IS NULL
      AND f.archived_at IS NULL AND f.revisit_at IS NULL
    WHERE p.active=1 ${project === undefined ? "" : "AND p.id=?"} GROUP BY p.id`);
  return project === undefined ? q.bind(REVIEW_ID) : q.bind(REVIEW_ID, project);
}

export function reviewIndex(rows: D1Result) {
  const out = new Map<string, ReviewCounts>();
  for (const { project_id, to_review, open_advisories } of rows.results as (ReviewCounts & { project_id: string })[])
    out.set(project_id, { to_review, open_advisories });
  return out;
}
