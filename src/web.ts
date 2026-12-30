import { measureAddress } from "./web-probe";
export { healthCheck, uptimeCheck } from "./web-probe";
import { applyReport } from "./report";

/**
 * Konektor `web` (SPEC §4): hub sám ověří dostupnost webu (`url`) a jeho kontrolu zdraví (`health_url`).
 * Web kvůli tomu nic neposílá ani nemění.
 */
export const WEB_SOURCE = "hub-web";
export const WEB_INTERVAL_MIN = 15;

/** `only` změří jediný web hned po přidání, jinak se měří všechny. */
export async function runWebConnector(db: D1Database, now: Date, only: string | null = null): Promise<string> {
  const { results } = await db
    .prepare(
      "SELECT id, url, health_url FROM projects WHERE active = 1 AND (url IS NOT NULL OR health_url IS NOT NULL) AND (?1 IS NULL OR id = ?1)",
    )
    .bind(only)
    .all<{ id: string; url: string | null; health_url: string | null }>();
  await Promise.all(
    results.map(async (p) => {
      const checks = await Promise.all([
        p.url ? measureAddress(p.url, false).then((r) => r.check) : null,
        p.health_url ? measureAddress(p.health_url, true).then((r) => r.check) : null,
      ]);
      await applyReport(
        db,
        {
          schema: "ops-hub/report@1",
          project: p.id,
          source: WEB_SOURCE,
          checks: checks.filter((c) => c !== null),
        },
        now,
        WEB_INTERVAL_MIN,
        { rewriteOnMessage: true, scope: { column: "url", key: p.url, health: p.health_url } },
      );
    }),
  );
  return `${results.length} webů`;
}
