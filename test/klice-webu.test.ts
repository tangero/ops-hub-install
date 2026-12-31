import { afterEach, beforeEach, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  copyFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { sha256Hex } from "../src/auth";
let dir: string, db: DatabaseSync;
const path = (...names: string[]) => join(dir, ...names);
const local = () => path(".wrangler");
const files = () =>
  readdirSync(local(), { recursive: true })
    .map(String)
    .filter((n) => n.endsWith(".txt"))
    .map((n) => join(local(), n));
const run = (...inputs: string[]) => {
  const r = spawnSync(process.execPath, [path("scripts", "issue-token.mjs"), ...inputs], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, NODE_NO_WARNINGS: "1" },
    encoding: "utf8",
  });
  return { code: r.status, msg: r.stdout + r.stderr };
};
const read = () => db.prepare("SELECT project_id,token_sha256,rotated_at FROM push_tokens").all();
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ops-klic-"));
  db = new DatabaseSync(path("test.sqlite"));
  for (const f of readdirSync("migrations").sort()) db.exec(readFileSync(join("migrations", f), "utf8"));
  db.exec(
    "INSERT INTO projects(id,name,active,updated_at) VALUES('web','web',1,'2026-01-01'),('stary','stary',0,'2026-01-01')",
  );
  mkdirSync(local());
  mkdirSync(path("scripts"));
  for (const f of ["issue-token.mjs", "konfigurace.mjs", "vyradit-web.mjs"]) copyFileSync(resolve("scripts", f), path("scripts", f));
  const bin = path("node_modules", "wrangler", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "wrangler.js"),
    String.raw`
 const sqlite=require("node:sqlite");
 const args=process.argv.slice(2);
 const db=new sqlite.DatabaseSync("test.sqlite");
 if(args.slice(0,3).join(" ")!=="d1 execute DB" || !args.includes("--command"))process.exit(1);
 const statement=db.prepare(args[args.indexOf("--command")+1]);
 if (require("node:fs").existsSync("uncertain")){ console.error("citlivý výstup příkazu");process.exit(1); }
 const results=statement.all();
 console.log(JSON.stringify([{results,success:true,meta:{changes:results.length}}]));
 `,
  );
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true });
});
it("platí právě vydaný klíč aktivního webu, výměna vyžaduje volbu a hodnota není v terminálu", async () => {
  const initial = run("web");
  expect(initial.code).toBe(0);
  expect(files()).toHaveLength(1);
  const token = readFileSync(files()[0], "utf8").trim();
  expect(token).toMatch(/^[a-zA-Z0-9_-]{43}$/);
  expect(initial.msg).not.toContain(token);
  if (process.platform !== "win32") expect(statSync(files()[0]).mode & 0o777).toBe(0o600);
  expect(read()).toEqual([{ project_id: "web", token_sha256: await sha256Hex(token), rotated_at: null }]);
  expect(run("web", "--remote").code).toBe(1);
  expect(files()).toHaveLength(1);
  expect(read()[0].token_sha256).toBe(await sha256Hex(token));
  const second = run("web", "--remote", "--obnovit");
  expect(second.code).toBe(0);
  const tokens = files().map((p) => readFileSync(p, "utf8").trim());
  expect(new Set(tokens).size).toBe(2);
  const next = tokens.find((x) => x !== token)!;
  expect(second.msg).not.toContain(next);
  expect(read()[0].token_sha256).toBe(await sha256Hex(next));
  expect(read()[0].rotated_at).not.toBeNull();
});
it("odmítne vynechaný web, neznámou volbu, účet i neplatnou obnovu bez vytvoření klíče", () => {
  for (const args of [
    ["web", "--remtoe"],
    ["web", "--obnovit"],
    ["web", "--remote", "--remote"],
    ["stary"],
    ["jiny"],
    ["account:cloudflare:x"],
  ]) {
    expect(run(...args).code).toBe(1);
  }
  expect(files()).toEqual([]);
  expect(read()).toEqual([]);
});
it("nenásleduje odkaz místo místního adresáře a nezveřejní výstup neúspěšného příkazu", () => {
  writeFileSync(path("uncertain"), "");
  const err = run("web");
  expect(err.code).toBe(1);
  expect(err.msg).not.toContain("citlivý výstup");
  expect(files()).toHaveLength(1);
  rmSync(local(), { recursive: true });
  mkdirSync(path("mimo"));
  symlinkSync(path("mimo"), local(), process.platform === "win32" ? "junction" : "dir");
  expect(run("web").code).toBe(1);
  expect(readdirSync(path("mimo"))).toEqual([]);
});

it("trvale vyřadí jen pozastavený web a pouze po výslovném potvrzení stejného ID", () => {
  const remove = (...args:string[]) => spawnSync(process.execPath,[path("scripts","vyradit-web.mjs"),"web",...args],
    {cwd:dir,env:{PATH:process.env.PATH,HOME:dir,NODE_NO_WARNINGS:"1"},encoding:"utf8"});
  expect(run("web").code).toBe(0);
  expect(remove("--potvrdit=web").status).toBe(1);
  db.exec("UPDATE projects SET active=0 WHERE id='web'");
  expect(remove("--potvrdit=jiny").status).toBe(1);
  expect(remove().stdout).toContain("Náhled");
  expect(read()).toHaveLength(1);
  expect(remove("--potvrdit=web").status).toBe(0);
  expect(read()).toHaveLength(0);
  expect(remove("--potvrdit=web").status).toBe(1);
  expect(() => db.exec("UPDATE projects SET active=1 WHERE id='web'")).toThrow("vyřazené ID");
  expect(db.prepare("SELECT action FROM admin_events ORDER BY id").all()).toEqual([
    {action:"push_issue"}, {action:"push_revoke"}, {action:"retire"},
  ]);
});