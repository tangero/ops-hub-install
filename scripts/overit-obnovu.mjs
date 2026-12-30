#!/usr/bin/env node
// Jen nové lokální D1 v dočasných složkách. Nastavení, klíče a aplikace vlastníka se nenačtou.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("..", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "ops-d1-"));
const files = readdirSync(join(root, "migrations"))
  .filter((f) => f.endsWith(".sql"))
  .sort();
const original = files.slice(0, 5);
const env = {
  HOME: temp,
  PATH: process.env.PATH,
  CI: "true",
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_HIDE_BANNER: "true",
};
function database(dir) {
  const base = join(temp, dir);
  const config = join(base, "wrangler.json");
  mkdirSync(join(base, "migrations"), { recursive: true });
  writeFileSync(
    config,
    JSON.stringify({
      name: "zkouska",
      compatibility_date: "2026-12-01",
      d1_databases: [
        {
          binding: "DB",
          database_name: "zkouska",
          database_id: "11111111-2222-4333-8444-555555555555",
          migrations_dir: "migrations",
        },
      ],
    }),
  );
  const run = (...args) =>
    execFileSync(
      process.execPath,
      [join(root, "node_modules/wrangler/bin/wrangler.js"), "d1", ...args, "--local", "--config", config],
      { cwd: base, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    );
  const query = (command) => JSON.parse(run("execute", "DB", "--json", "--command", command));
  return {
    migrate(names) {
      for (const f of names) copyFileSync(join(root, "migrations", f), join(base, "migrations", f));
      run("migrations", "apply", "DB", "--force");
      const rows = query("SELECT name FROM d1_migrations ORDER BY id")[0].results;
      assert.deepEqual(
        rows.map((row) => row.name),
        names,
      );
    },
    execute: query,
    dump: (path) => run("export", "DB", "--output", path, "--compatibility", "d1"),
    import: (path) => run("execute", "DB", "--file", path),
    snapshot: () => {
      const tables = query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
      )[0].results;
      const statements = tables.map(({ name }) => {
        assert.match(name, /^[a-z0-9_]+$/);
        return "SELECT * FROM " + name + " ORDER BY rowid";
      });
      const rows = query(["PRAGMA quick_check", "PRAGMA foreign_key_check", ...statements].join(";"));
      assert.deepEqual(rows[0].results, [{ quick_check: "ok" }]);
      assert.deepEqual(rows[1].results, []);
      return Object.fromEntries(tables.map(({ name }, i) => [name, rows[i + 2].results]));
    },
  };
}
const at = "2026-12-29T04:30:00.000Z";
const seed = `INSERT INTO projects(id,name,url,updated_at) VALUES('a','demo.example.org','https://demo.example.org/','${at}');
INSERT INTO push_tokens(project_id,token_sha256,created_at) VALUES('a','${"a".repeat(64)}','${at}');
INSERT INTO metric_daily VALUES('a','traffic.visits','2026-12-28',123);
INSERT INTO metric_daily VALUES('a','ai.reads.user','2026-12-28',456);
INSERT INTO checks_current(project_id,check_id,source,state,observed_at,changed_at,written_at) VALUES('a','queue','push','fail','${at}','${at}','${at}');
INSERT INTO check_events(project_id,check_id,to_state,at) VALUES('a','queue','fail','${at}');
INSERT INTO alerts(project_id,check_id,opened_at,last_notified_at) VALUES('a','queue','${at}','${at}');`;
function restore(db, name) {
  const original = db.snapshot();
  const target = database(name);
  const path = join(temp, name + ".sql");
  db.dump(path);
  assert.ok(readFileSync(path, "utf8").includes("demo.example.org"));
  target.import(path);
  assert.deepEqual(target.snapshot(), original);
  console.log(
    "Ověřený návrat do samostatné místní D1 (" + name + "). Počet porovnaných tabulek",
    Object.keys(original).length,
  );
  return target;
}
try {
  assert.equal(original.at(-1), "0005_declared_sources.sql");
  assert.ok(files.indexOf("0006_bridge.sql") === 5 && files.indexOf("0006_findings.sql") === 6);
  const primary = database("prvni");
  primary.migrate(original);
  primary.execute(seed);
  const fallback = restore(primary, "pred");
  primary.migrate(files);
  const after = primary.snapshot();
  assert.equal(after.findings.length, 1);
  assert.equal(after.alerts.length, 1);
  assert.equal(after.deliveries.length, 1);
  assert.equal(after.metric_archive[0].value, 456);
  assert.equal(after.metric_daily[0].value, 123);
  assert.equal(after.push_tokens.length, 1);
  console.log("Ověřeno pořadí a převod z 0005. Celkový počet migrací", files.length);
  const restored = restore(primary, "po");
  restored.execute(
    "UPDATE checks_current SET state='unknown',changed_at='2026-12-29T04:31:00.000Z' WHERE check_id='queue'",
  );
  const pending = restored.snapshot();
  assert.equal(pending.alerts[0].closed_at, null);
  assert.equal(pending.findings[0].gap_since, "2026-12-29T04:31:00.000Z");
  restored.execute("UPDATE checks_current SET state='ok',changed_at='2026-12-29T04:32:00.000Z' WHERE check_id='queue'");
  const ok = restored.snapshot();
  assert.equal(ok.alerts[0].closed_at, "2026-12-29T04:32:00.000Z");
  assert.equal(ok.findings[0].phase, "verified");
  assert.equal(ok.check_events.length, 3);
  assert.equal(ok.finding_events.length, 3);
  fallback.migrate(files);
  assert.equal(fallback.snapshot().findings.length, 1);
  console.log("Obnovená historie pokračuje a původní verzi lze znovu migrovat.");
} finally {
  rmSync(temp, { recursive: true });
}
