// Minimální D1 nad node:sqlite pro testy: skutečné SQL migrace, bez Miniflare.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

class Stmt {
  constructor(private db: DatabaseSync, readonly sql: string, readonly params: unknown[] = []) {}
  bind(...p: unknown[]) { return new Stmt(this.db, this.sql, p); }
  private norm() { return this.params.map((v) => (v === undefined ? null : v)) as (string | number | null)[]; }
  async first<T>() { return (this.db.prepare(this.sql).get(...this.norm()) as T) ?? null; }
  async all<T>() { return { results: this.db.prepare(this.sql).all(...this.norm()) as T[], success: true }; }
  async run() { const r = this.db.prepare(this.sql).run(...this.norm()); return { success: true, meta: { changes: Number(r.changes) } }; }
  exec() {
    return /^\s*(SELECT|WITH)/i.test(this.sql)
      ? { results: this.db.prepare(this.sql).all(...this.norm()), success: true }
      : { results: [], success: true, meta: {changes:Number(this.db.prepare(this.sql).run(...this.norm()).changes)} };
  }
}

export function makeDb(): D1Database {
  const db = new DatabaseSync(":memory:");
  const dir = join(import.meta.dirname, "..", "migrations");
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  return {
    prepare: (sql: string) => new Stmt(db, sql),
    batch: async (stmts: Stmt[]) => {
      db.exec("BEGIN");
      try {
        const out = stmts.map((s) => s.exec());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  } as unknown as D1Database;
}
