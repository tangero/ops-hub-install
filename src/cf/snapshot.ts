import type { Context } from "./client";
export async function readSnapshot<T>(ctx: Context, resource: string, kind: string) {
  const old = await ctx.db
    .prepare("SELECT data FROM account_snapshots WHERE project_id=? AND resource=? AND kind=?")
    .bind(ctx.id, resource, kind)
    .first<{ data: string }>();
  return old ? (JSON.parse(old.data) as T) : null;
}
export async function snapshot(ctx: Context, resource: string, kind: string, next: unknown) {
  const { db, id, now } = ctx;
  const json = JSON.stringify(next),
    at = now.toISOString();
  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO account_events(project_id,resource,kind,observed_at,data)
     SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM account_snapshots WHERE project_id=? AND resource=? AND kind=? AND (data=? OR observed_at>?))`,
      )
      .bind(id, resource, kind, at, json, id, resource, kind, json, at),
    db
      .prepare(
        `INSERT INTO account_snapshots VALUES(?,?,?,?,?) ON CONFLICT(project_id,resource,kind)
      DO UPDATE SET data=excluded.data,observed_at=excluded.observed_at WHERE data<>excluded.data AND observed_at<=excluded.observed_at`,
      )
      .bind(id, resource, kind, at, json),
  ]);
}
