// Dva skutečné místní repozitáře. Náhrada npm kontroluje pořadí příkazů bez účtů a bez nasazení.
import { it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
let dir: string, src: string, client: string;
const env = () => ({
  PATH: process.env.PATH,
  HOME: dir,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_TERMINAL_PROMPT: "0",
  GITHUB_TOKEN: "klíč-pro-test",
  CLOUDFLARE_API_TOKEN: "klíč-pro-test",
  INIT_CWD: client,
  npm_execpath: join(dir, "npm.mjs"),
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Pokus", "-c", "user.email=test@example.org", ...args], {
    cwd,
    encoding: "utf8",
    env: env(),
  }).trim();
const save = (root: string, path: string, value: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), value);
};
const read = (cwd: string, file: string) => readFileSync(join(cwd, file), "utf8");
const revision = (root: string) => git(root, "rev-parse", "HEAD");
const commit = (updated = true) => {
  git(src, "add", "-A");
  if (updated) {
    const listed = git(src, "ls-files")
      .split("\n")
      .filter((x) => x !== ".ops-hub-export");
    save(src, ".ops-hub-export", "abcdef123 security-watch 012abcdef\n" + listed.join("\n") + "\n");
    git(src, "add", ".ops-hub-export");
  }
  git(src, "commit", "-qm", "Vydání");
};
const run = (...opts: string[]) => {
  const result = spawnSync(process.execPath, ["scripts/aktualizace.mjs", ...opts], {
    cwd: client,
    env: env(),
    encoding: "utf8",
    timeout: 10000,
  });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  expect(output).not.toContain("klíč-pro-test");
  return { code: result.status, output };
};
const calls = () => (existsSync(join(dir, "log")) ? read(dir, "log").trim().split("\n") : []);
const production = 'database_id = "11111111-2222-4333-8444-555555555555"\nREGISTRY_REPO = "demo/hlidac"\n';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ops-update-"));
  src = join(dir, "zdroj");
  client = join(dir, "kopie");
  git(dir, "init", "-b", "main", "-q", "zdroj");
  save(
    src,
    "scripts/aktualizace.mjs",
    readFileSync(fileURLToPath(new URL("../scripts/aktualizace.mjs", import.meta.url)), "utf8"),
  );
  save(src, ".gitignore", "weby.yml\nwrangler.toml\n.dev.vars\ncloudflare.json\n.wrangler/\n*.muj\n");
  save(src, "README.md", "První vydání");
  commit();
  git(dir, "clone", "-q", "zdroj", "kopie");
  save(
    dir,
    "npm.mjs",
    String.raw`import {appendFileSync,existsSync,writeFileSync,readFileSync} from "node:fs";
 const cmd=process.argv.slice(2).join(" ");
 appendFileSync(process.env.HOME+"/log",cmd+"\n");
 if(cmd==="test"){
   const root=process.env.HOME;
   const content=readFileSync("README.md","utf8");
   const hasSettings=[".dev.vars","weby.yml","wrangler.toml","cloudflare.json",".wrangler"].some(f=>existsSync(f));
   const hasTokens=!!(process.env.GITHUB_TOKEN||process.env.CLOUDFLARE_API_TOKEN||process.env.INIT_CWD===root+"/kopie");
   writeFileSync(root+"/test.json",JSON.stringify({content,hasSettings,hasTokens,dir:process.cwd()}));
   if(existsSync(root+"/chyba")) process.exit(1);
   if(existsSync(root+"/uzivatel")) writeFileSync(root+"/kopie/weby.yml","nový web");
   if(existsSync(root+"/uprava")) writeFileSync(root+"/kopie/README.md","poznámka");
 }`,
  );
  save(client, "wrangler.toml", 'database_id = ""');
  save(client, "weby.yml", "můj seznam");
  save(client, ".dev.vars", "klíč-pro-test");
  save(client, "cloudflare.json", "můj účet");
  save(src, "README.md", "Druhé vydání");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
it("aktualizuje jen na navazující vydání, místní režim nezavolá nasazení ani GitHub", () => {
  commit();
  const res = run();
  expect(res.code, res.output).toBe(0);
  expect(revision(client)).toBe(revision(src));
  expect(read(client, ".dev.vars")).toBe("klíč-pro-test");
  expect(read(client, "weby.yml")).toBe("můj seznam");
  expect(read(client, "cloudflare.json")).toBe("můj účet");
  expect(calls()).toEqual([
    "ci --ignore-scripts",
    "run typecheck",
    "test",
    "ci --ignore-scripts",
    "run instalace -- --mistni",
  ]);
  const trace = JSON.parse(read(dir, "test.json"));
  expect(trace).toMatchObject({ content: "Druhé vydání", hasSettings: false, hasTokens: false });
  expect(existsSync(trace.dir)).toBe(false);
  save(client, "wrangler.toml", production);
  expect(run("--mistni").code).toBe(0);
  expect(calls().at(-1)).toBe("run instalace -- --mistni");
  expect(run().code).toBe(0);
  expect(calls().slice(-6)).toEqual([
    "ci --ignore-scripts",
    "run typecheck",
    "test",
    "ci --ignore-scripts",
    "run bezpecnost",
    "run vydat",
  ]);
}, 18000);
it.each([
  ".dev.vars",
  "cloudflare.json",
  "weby.yml",
  "wrangler.toml",
  ".wrangler/test",
  "bezpecnost/pravidla/navrh.yml",
])("zastaví se před pokusem o nahrazení místního souboru %s", (file) => {
  const first = revision(client);
  save(src, file, "jiný");
  git(src, "add", "-f", "--", file);
  commit();
  expect(run().code).toBe(1);
  expect(revision(client)).toBe(first);
  expect(read(client, ".dev.vars")).toBe("klíč-pro-test");
  expect(calls()).toEqual([]);
});
it("přijme vzor klíče pro tlačítko, jiné soubory .dev.vars.* dál ne", () => {
  save(src, ".dev.vars.example", 'WRITE_TOKEN=""');
  git(src, "add", "-f", ".dev.vars.example");
  commit();
  expect(run().code).toBe(0);
  expect(read(client, ".dev.vars.example")).toContain("WRITE_TOKEN");
  expect(read(client, ".dev.vars")).toBe("klíč-pro-test");
  const updated = revision(client);
  save(src, ".dev.vars.production", "x");
  git(src, "add", "-f", ".dev.vars.production");
  commit();
  expect(run().code).toBe(1);
  expect(revision(client)).toBe(updated);
}, 18000);
it("přijme šablonu tlačítka wrangler.jsonc a místní wrangler.toml nechá být", () => {
  save(src, "wrangler.jsonc", '{"name":"ops-hub"}');
  commit();
  save(client, "wrangler.toml", production);
  const res = run();
  expect(res.code, res.output).toBe(0);
  expect(read(client, "wrangler.jsonc")).toContain("ops-hub");
  expect(read(client, "wrangler.toml")).toBe(production);
  expect(calls().at(-1)).toBe("run vydat");
}, 18000);
it("nepřepíše ani neznámý ignorovaný soubor uživatele", () => {
  const first = revision(client);
  save(client, "zapis.muj", "soukromý");
  save(src, "zapis.muj", "šablona");
  git(src, "add", "-f", "zapis.muj");
  commit();
  expect(run().code).toBe(1);
  expect(read(client, "zapis.muj")).toBe("soukromý");
  expect(revision(client)).toBe(first);
  expect(calls()).toEqual([]);
});
it("nerozběhne vydání s neúplným seznamem", () => {
  save(src, "cizi", "navíc");
  commit(false);
  expect(run().output).toContain("seznamu");
  expect(calls()).toEqual([]);
});
it("při selhání testů zachová původní kód a zastaví se před hlídačem i nasazením", () => {
  const first = revision(client);
  commit();
  save(client, "wrangler.toml", production);
  save(dir, "chyba", "ano");
  expect(run().code).toBe(1);
  expect(calls()).toEqual(["ci --ignore-scripts", "run typecheck", "test"]);
  expect(revision(client)).toBe(first);
  expect(read(client, "README.md")).toBe("První vydání");
  expect(read(client, ".dev.vars")).toBe("klíč-pro-test");
  const trace = JSON.parse(read(dir, "test.json"));
  expect(trace).toMatchObject({ content: "Druhé vydání", hasSettings: false, hasTokens: false });
  expect(existsSync(trace.dir)).toBe(false);
});
it.each(["uzivatel", "uprava"])("nepřepisuje souběžnou změnu v průběhu zkoušky (%s)", (flag) => {
  const first = revision(client);
  commit();
  save(dir, flag, "ano");
  expect(run().code).toBe(1);
  expect(revision(client)).toBe(first);
  expect(read(client, "weby.yml")).toBe(flag === "uzivatel" ? "nový web" : "můj seznam");
  expect(read(client, "README.md")).toBe(flag === "uprava" ? "poznámka" : "První vydání");
  expect(calls()).toEqual(["ci --ignore-scripts", "run typecheck", "test"]);
});
it("odmítne vydání bez vyloučení klíčů z gitu ještě před sloučením", () => {
  const first = revision(client);
  save(src, ".gitignore", "weby.yml\nwrangler.toml\ncloudflare.json\n");
  commit();
  expect(run().code).toBe(1);
  expect(revision(client)).toBe(first);
  expect(read(client, ".dev.vars")).toBe("klíč-pro-test");
  expect(calls()).toEqual([]);
});
it.skipIf(process.platform === "win32")("neinstaluje závislosti do odkazu na cizí složku", () => {
  const first = revision(client);
  mkdirSync(join(dir, "jine"));
  symlinkSync(join(dir, "jine"), join(client, "node_modules"), "dir");
  commit();
  expect(run().code).toBe(1);
  expect(revision(client)).toBe(first);
  expect(calls()).toEqual([]);
});
it("nepřepíše místní změny ani vlastní commit", () => {
  const first = revision(client);
  save(client, "README.md", "úprava");
  commit();
  expect(run().code).toBe(1);
  expect(read(client, "README.md")).toBe("úprava");
  expect(revision(client)).toBe(first);
  git(client, "commit", "-qam", "Místní změna");
  expect(run().output).toContain("vlastní změny");
  expect(calls()).toEqual([]);
});
it.skipIf(process.platform === "win32")("odmítne i vydání obsahující odkaz", () => {
  symlinkSync("README.md", join(src, "link"));
  commit();
  expect(run().code).toBe(1);
  expect(calls()).toEqual([]);
});
