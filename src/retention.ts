import type { Env } from "./types";
import { firstSearchWeek, searchKinds } from "./gsc";
import { localTime } from "./traffic";

const DAY = 86_400_000;

export async function cleanup(env: Env, now: Date) {
  const db = env.DB;
  const before = (days: number) => new Date(+now - days * DAY).toISOString();
  const cut = before(90);
  const year = before(365);
  const kinds = searchKinds(env);
  const costMonth = new Date(Date.UTC(now.getUTCFullYear()-2, now.getUTCMonth(), 1)).toISOString().slice(0,7);
  await db.batch([
    db.prepare(
      "UPDATE digest_state SET pending=NULL WHERE pending IS NOT NULL AND json_extract(pending,'$.day')<? AND (lease IS NULL OR lease_until<=?)",
    ).bind(localTime(now, "Europe/Prague").day, now.toISOString()),
    db.prepare("DELETE FROM account_events WHERE observed_at < ?").bind(cut),
    db.prepare("DELETE FROM usage_hourly WHERE hour < ?").bind(cut),
    db.prepare("DELETE FROM metric_archive WHERE day < ?").bind(cut.slice(0, 10)),
    db.prepare("DELETE FROM check_events WHERE at < ?").bind(cut),
    db.prepare("DELETE FROM alerts WHERE closed_at IS NOT NULL AND closed_at < ?").bind(cut),
    db.prepare("DELETE FROM metric_daily WHERE day < ?").bind(before(399).slice(0,10)),
    db.prepare("DELETE FROM costs WHERE period < ?").bind(costMonth),
    db.prepare("DELETE FROM deployments WHERE deployed_at < ?").bind(year),
    db.prepare("DELETE FROM admin_events WHERE at < ?").bind(year),
    db.prepare("DELETE FROM sessions WHERE expires_at<=?").bind(+now),
    db.prepare("DELETE FROM passkey_used WHERE expires_at<=?").bind(+now),
    db.prepare("DELETE FROM mcp_tokens WHERE expires_at<=?").bind(+now),
    db.prepare("DELETE FROM mcp_grants WHERE expires_at<=? OR NOT EXISTS (SELECT 1 FROM mcp_tokens t WHERE t.grant_id=mcp_grants.id)").bind(+now),
    // Platí i v den, kdy se Google vůbec neozve nebo už chybí pověření.
    db.prepare(`DELETE FROM top_items WHERE kind NOT IN ('query','page')
      OR (kind='query' AND (?=0 OR week<?)) OR (kind='page' AND (?=0 OR week<?))
      OR NOT EXISTS (SELECT 1 FROM projects p WHERE p.id=top_items.project_id AND p.active=1 AND p.gsc_property IS NOT NULL)`)
      .bind(+kinds.includes("query"), firstSearchWeek("query",now), +kinds.includes("page"), firstSearchWeek("page",now)),
    db.prepare("UPDATE checks_current SET details=NULL WHERE source='hub-gsc' AND details IS NOT NULL"),
    // Záznam o výmazu a výmaz samotný jsou jeden zápis. Při dalším otevření
    // lze uložit nový posudek, aniž bychom smazali čerstvá rozhodnutí.
    db.prepare(`INSERT OR REPLACE INTO forgotten_findings(finding_id,project_id,first_seen,through_revision,erased_at)
      SELECT id,project_id,first_seen,revision,? FROM findings f
      WHERE coalesce(closed_at,archived_at) < ? AND updated_at < ?
      AND NOT EXISTS (SELECT 1 FROM forgotten_findings x
        WHERE x.finding_id=f.id AND x.project_id=f.project_id AND x.first_seen=f.first_seen
        AND x.through_revision>=f.revision)`).bind(now.toISOString(),year,year),
  ]);
  return "ok";
}
