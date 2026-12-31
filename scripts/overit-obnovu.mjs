#!/usr/bin/env node
// Jen nové lokální D1 v dočasných složkách. Nastavení, klíče a aplikace vlastníka se nenačtou.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
    access: (...args) => spawnSync(process.execPath,[join(root,"scripts/obnova-pristupu.mjs"),...args],
      {cwd:base, env, encoding:"utf8",stdio:["ignore","pipe","pipe"]}),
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
  fallback.migrate(files.slice(0, files.indexOf("0031_cost_breakdown.sql")));
  fallback.execute(`INSERT INTO costs VALUES('2026-12','GitHub Actions','demo','USD',2,3,'${at}','zkouška')`);
  fallback.execute(
    `INSERT INTO sources(project_id,source,interval_min,last_seen_at) VALUES('a','hub-vercel-billing',1440,'${at}')`,
  );
  fallback.migrate(files);
  const upgraded = fallback.snapshot();
  assert.equal(upgraded.costs[0].amount, 2);
  assert.equal(upgraded.costs[0].detail, null);
  const vercel = upgraded.sources.find((s) => s.source === "hub-vercel-billing");
  assert.equal(vercel.last_seen_at, at);
  assert.equal(vercel.empty_billing_period, null);
  assert.equal(upgraded.findings.length, 1);
  console.log("Obnovená historie pokračuje a původní verzi lze znovu migrovat.");
  recovery(primary);
} finally {
  rmSync(temp, { recursive: true });
}

// Vyhrazená zkouška vrací starší zálohu až po odebrání přístupu.
// Do testované D1 se musí promítnout novější záznamy z oddělené evidence.
function recovery(current) {
  const d = "2026-12-30T07:00:00.000Z";
  const list = (ids, paused=[]) => JSON.stringify({
    weby:ids.map(id => ({id,name:id+".example.org"})),paused:paused.map(id => ({id,name:id+".example.org"})),
  });
  const sql = join(temp,"pred-odebranim.sql");
  const file = join(temp,"evidence.json");
  const names = ["a","b","c","d","e"], kept = ["a","d","e"];
  current.execute(`INSERT INTO passkeys VALUES('puvodni','stary',-7,'hub.example.org','Zrušený','${at}',NULL),
    ('ponechat','verejny',-7,'hub.example.org','Platný','${at}',NULL);
    INSERT INTO sessions VALUES('otisk-relace','puvodni',4102444800000);
    INSERT INTO passkey_used VALUES('vyzva',4102444800000);
    INSERT INTO passkey_secret VALUES(1,'klic-vyzvy');
    INSERT INTO mcp_grants VALUES('g','klient','Agent','https://agent.example.com/','https://hub.example.org/v1/mcp','hub:status','*',0,4102444800000,NULL);
    INSERT INTO mcp_tokens VALUES('otisk-agenta','g','refresh',NULL,4102444800000,NULL);
    INSERT INTO passkey_codes VALUES('${"1".repeat(64)}','recovery','hub.example.org',4102444800000,NULL);
    INSERT INTO top_items VALUES('a','query','2026-12-21',1,'testovaci-dotaz',3,5);
    UPDATE findings SET note='odstranena-poznamka',revision=revision+1 WHERE id=1;
    INSERT INTO metric_daily VALUES('a','traffic.visits','2000-01-01',9876);
    UPDATE metric_daily SET day=date('now','-2 days') WHERE value=123;
    INSERT INTO site_list VALUES(1,'${list(names)}',1,'${at}');
    ${names.slice(1).map(id => `INSERT INTO projects(id,name,url,updated_at) VALUES('${id}','${id}.example.org','https://${id}.example.org/','${at}');
    INSERT INTO push_tokens VALUES('${id}','${id.repeat(64)}','${at}',NULL);`).join("\n")}`);
  const job = (n) => "hub-job-" + String(n).repeat(12);
  current.execute([1, 2, 3].map(n =>
    `INSERT INTO watched_jobs VALUES('${job(n)}','a','Úloha ${n}',60,'${String(n + 6).repeat(64)}','${at}');`).join("\n"));
  current.dump(sql);
  current.execute(`DELETE FROM watched_jobs WHERE id='${job(2)}';
    UPDATE watched_jobs SET token_sha256='${"6".repeat(64)}' WHERE id='${job(3)}';
    DELETE FROM sessions;
    DELETE FROM mcp_grants;
    DELETE FROM passkeys WHERE id='puvodni';
    UPDATE passkey_codes SET used_at=1798599000000;
    INSERT INTO passkey_codes VALUES('${"2".repeat(64)}','setup','hub.example.org',4102444800000,1798599000000);
    UPDATE site_list SET body='${list(kept,["b"])}',revision=2,updated_at='${d}';
    UPDATE projects SET active=0,updated_at='${d}' WHERE id='b';
    INSERT INTO retired_projects VALUES('c','${d}');
    DELETE FROM push_tokens WHERE project_id='a';
    UPDATE push_tokens SET token_sha256='${"f".repeat(64)}',rotated_at='${d}' WHERE project_id='d';
    DELETE FROM top_items;
    INSERT INTO forgotten_findings SELECT id,project_id,first_seen,revision,'${d}' FROM findings WHERE id=1;`);
  const saved = current.access("ulozit",file);
  assert.equal(saved.status,0,saved.stderr);
  assert.equal(current.access("ulozit",file).status,1);
  const text = readFileSync(file,"utf8");
  for (const hidden of ["otisk-relace","klic-vyzvy","testovaci-dotaz","odstranena-poznamka","puvodni",
    "verejny","example.org","a".repeat(64),"e".repeat(64),"f".repeat(64),"7".repeat(64),"6".repeat(64)])
    assert.ok(!text.includes(hidden) && !saved.stdout.includes(hidden) && !saved.stderr.includes(hidden));
  const tag = JSON.parse(text).checksum.slice(0,16);
  const old = database("navrat-opravneni");
  old.import(sql);
  const invalid = join(temp,"zmenena-evidence.json");
  writeFileSync(invalid,text.replace('"version":1','"version":2'),{mode:0o600});
  assert.equal(old.access("nahled",invalid).status,1);
  assert.equal(old.access("nahled",file).status,0);
  assert.equal(old.access("uplatnit",file,"--potvrdit=ne").status,1);
  assert.equal(old.snapshot().sessions.length,1);
  const result = old.access("uplatnit",file,"--potvrdit="+tag);
  assert.equal(result.status,0,result.stderr);
  const after = old.snapshot();
  for (const table of ["sessions","passkey_used","passkey_secret","top_items","recovery_request","mcp_grants","mcp_tokens"])
    assert.equal(after[table].length,0,table);
  assert.equal(after.passkey_codes.length,2);
  assert.ok(after.passkey_codes.every(c => c.used_at || c.expires_at===0));
  assert.deepEqual(after.passkeys.map(p=>p.id),["ponechat"]);
  assert.deepEqual(after.push_tokens.map(p=>p.project_id),["e"]);
  // Zrušená úloha se nevrátí, u vyměněné přestane platit stará adresa.
  assert.deepEqual(after.watched_jobs.map(j=>[j.id,j.token_sha256]),[[job(1),"7".repeat(64)],[job(3),null]]);
  assert.deepEqual(after.retired_projects.map(p=>p.project_id),["c"]);
  assert.deepEqual(after.projects.filter(p=>p.active).map(p=>p.id).sort(),kept);
  assert.deepEqual(JSON.parse(after.site_list[0].body),JSON.parse(list(kept,["b"])));
  assert.ok(!JSON.stringify(after).includes("odstranena-poznamka"));
  assert.equal(after.metric_daily.length,1);
  assert.equal(after.metric_daily[0].value,123);
  console.log("Po návratu D1 zůstává odebraný přístup neplatný, výmazy a pauza platí, správci zůstalo ověřené zařízení.");
}
