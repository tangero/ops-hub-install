// Kopie vzniká stejně jako u tlačítka: jeden commit bez historie, bez .github, s vlastním ID databáze.
import { it as test, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = "scripts/aktualizace-kopie.mjs";
// Skript běží jen na GitHubu. Testy ale pouští i aktualizace z terminálu, a tu nesmí zastavit
// Windows (náhrada gh je skript pro sh) ani Git před 2.40 (merge-tree bez --merge-base).
const [major, minor] = execFileSync("git", ["--version"], { encoding: "utf8" }).match(/\d+/g)!.map(Number);
const it = test.skipIf(process.platform === "win32" || major! < 2 || (major === 2 && minor! < 40));
let dir: string, src: string, copy: string, origin: string;
const env = () => ({
  PATH: join(dir, "bin") + delimiter + process.env.PATH,
  HOME: dir,
  GIT_CONFIG_NOSYSTEM: "1",
  OPS_HUB_ZDROJ: src,
  GH_LOG: join(dir, "gh.log"),
  GITHUB_REPOSITORY: "uzivatel/hub",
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
const config = (id: string, extra = "") =>
  `{\n  // Šablona\n  "name": "ops-hub",\n  "main": "src/button.ts",\n${extra}  "keep_vars": true,\n  "d1_databases": [\n    {\n      "binding": "DB",\n      "database_name": "ops-hub",\n      "database_id": "${id}"\n    }\n  ]\n}\n`;
const EMPTY = "00000000-0000-0000-0000-000000000000";
const MINE = "11111111-2222-4333-8444-555555555555";
let release = 0;
const releases = (count: number) =>
  JSON.stringify([...Array(count).keys()].reverse().map((i) => ({ verze: `2027.1.${i + 1}`, nazev: `Vydání ${i + 1}`, novinky: [`Novinka ${i + 1}`], opravy: [], udelej: [] })));
const publish = () => {
  git(src, "add", "-A");
  save(src, ".ops-hub-export", `abcdef${release++} security-watch 012abcdef\n` + git(src, "ls-files") + "\n");
  git(src, "add", "-A");
  git(src, "commit", "-qm", "Vydání");
};
const commit = () => {
  git(copy, "add", "-A");
  git(copy, "commit", "-qm", "Úprava");
  git(copy, "push", "-q", "origin", "main");
};
const run = () => {
  const r = spawnSync(process.execPath, [SCRIPT], { cwd: copy, env: env(), encoding: "utf8", timeout: 20000 });
  return { code: r.status, output: r.stdout + r.stderr };
};
const branches = () =>
  git(origin, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter((b) => b !== "main");
const show = (path: string) => git(origin, "show", `${branches()[0]}:${path}`);
const gh = (code: number, found = 1, open = "[]") => {
  save(dir, "bin/gh", `#!/bin/sh\necho "$@" >> "$GH_LOG"\ncase "$*" in *"--state open"*) echo '${open}'; exit 0;; esac\n[ "$2" = list ] && echo ${found} && exit 0\necho https://github.com/uzivatel/hub/pull/1\nexit ${code}\n`);
  chmodSync(join(dir, "bin/gh"), 0o755);
};

// Každý test zakládá tři repozitáře, na vytíženém počítači pět sekund nestačí.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ops-kopie-test-"));
  [src, copy, origin] = ["zdroj", "kopie", "origin.git"].map((n) => join(dir, n));
  gh(0);
  git(dir, "init", "-q", "-b", "main", "zdroj");
  save(src, SCRIPT, readFileSync(fileURLToPath(new URL("../" + SCRIPT, import.meta.url)), "utf8"));
  save(src, "wrangler.jsonc", config(EMPTY));
  save(src, "README.md", "první\n");
  save(src, "verze.json", releases(1));
  save(src, "src/stary.ts", "starý\n");
  save(src, ".github/workflows/ci.yml", "ci 1\n");
  publish();
  git(dir, "clone", "-q", "zdroj", "kopie");
  rmSync(join(copy, ".git"), { recursive: true });
  rmSync(join(copy, ".github"), { recursive: true });
  save(copy, "wrangler.jsonc", config(MINE));
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(copy, "init", "-q", "-b", "main");
  git(copy, "remote", "add", "origin", origin);
  save(copy, ".github/workflows/aktualizace.yml", "moje\n");
  commit();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const next = () => {
  save(src, "wrangler.jsonc", config(EMPTY, '  "observability": { "enabled": true },\n'));
  save(src, "README.md", "druhá\n");
  save(src, "verze.json", releases(3));
  save(src, "migrations/0002_nova.sql", "SELECT 1;\n");
  save(src, ".github/workflows/ci.yml", "ci 2\n");
  rmSync(join(src, "src/stary.ts"));
  publish();
};

it("bez nové verze nic nedělá", () => {
  expect(run()).toEqual({ code: 0, output: "Máš poslední verzi.\n" });
  expect(branches()).toEqual([]);
});

it("nabídne novou verzi jako PR a zachová nastavení, úpravy i workflow uživatele", () => {
  save(copy, "poznamky.md", "moje\n");
  commit();
  const before = git(copy, "rev-parse", "HEAD");
  next();
  const r = run();
  expect(r.output).toContain("https://github.com/uzivatel/hub/pull/1");
  expect(r.code).toBe(0);
  expect(show("wrangler.jsonc")).toBe(config(MINE, '  "observability": { "enabled": true },\n').trim());
  expect(show("README.md")).toBe("druhá");
  expect(show("poznamky.md")).toBe("moje");
  // V nabídce jsou všechny verze, které kopie přeskočila, a jen ty.
  const offer = readFileSync(join(dir, "gh.log"), "utf8");
  expect(offer).toMatch(/Novinka 3[\s\S]*Novinka 2/);
  expect(offer).not.toContain("Novinka 1");
  const files = git(origin, "ls-tree", "-r", "--name-only", branches()[0]).split("\n");
  expect(files).toContain("migrations/0002_nova.sql");
  expect(files).not.toContain("src/stary.ts");
  expect(files.filter((f) => f.startsWith(".github"))).toEqual([".github/workflows/aktualizace.yml"]);
  // Hlavní větev, ze které se nasazuje, zůstane a PR na ni navazuje.
  expect(git(origin, "rev-parse", "main")).toBe(before);
  expect(git(origin, "rev-parse", branches()[0] + "^")).toBe(before);
  expect(git(copy, "status", "--porcelain")).toBe("");
});

it("vlastní ci.yml uživatele nepřekáží a zůstane", () => {
  save(copy, ".github/workflows/ci.yml", "moje ci\n");
  commit();
  next();
  expect(run().code).toBe(0);
  expect(show(".github/workflows/ci.yml")).toBe("moje ci");
});

it("stejnou verzi nenabízí dvakrát a po sloučení pokračuje další", () => {
  next();
  run();
  expect(run().output).toContain("už byla nabídnutá");
  expect(readFileSync(join(dir, "gh.log"), "utf8").match(/pr create/g)).toHaveLength(1);
  git(copy, "fetch", "-q", "origin");
  git(copy, "merge", "-q", "--squash", "origin/" + branches()[0]);
  commit();
  expect(run().output).toBe("Máš poslední verzi.\n");
  save(src, "README.md", "třetí\n");
  publish();
  expect(run().code).toBe(0);
  expect(branches()).toHaveLength(2);
});

it("při střetu úprav vypíše soubory a nic nezapíše", () => {
  save(copy, "README.md", "moje úprava\n");
  commit();
  next();
  const r = run();
  expect(r.code).toBe(1);
  expect(r.output).toContain("mění je i nová verze: README.md.");
  expect(branches()).toEqual([]);
});

it("když GitHub nedovolí založit PR, dá odkaz na jeho založení", () => {
  gh(1);
  next();
  const r = run();
  expect(r.code).toBe(1);
  expect(r.output).toContain(`https://github.com/uzivatel/hub/compare/main...${branches()[0]}?expand=1`);
  expect(r.output).toContain("Allow GitHub Actions to create and approve pull requests");
  // Po zapnutí oprávnění další běh chybějící PR doplní.
  gh(0, 0);
  expect(run()).toMatchObject({ code: 0, output: expect.stringContaining("/pull/1") });
  expect(branches()).toHaveLength(1);
});

it("Re-run na GitHubu vyjde z aktuální hlavní větve, ne ze stavu prvního běhu", () => {
  const old = git(copy, "rev-parse", "HEAD");
  save(copy, "src/moje.ts", "mezitím sloučené\n");
  commit();
  const tip = git(copy, "rev-parse", "HEAD");
  git(copy, "reset", "-q", "--hard", old);
  next();
  const r = spawnSync(process.execPath, [SCRIPT], { cwd: copy, env: { ...env(), GITHUB_ACTIONS: "true" }, encoding: "utf8", timeout: 20000 });
  expect(r.status).toBe(0);
  expect(git(origin, "rev-parse", branches()[0] + "^")).toBe(tip);
  expect(show("src/moje.ts")).toBe("mezitím sloučené");
});

it("starší nabídku zavře, až je nová otevřená, a cizí nechá být", () => {
  const pr = (number: number, headRefName: string, baseRefName = "main", isCrossRepository = false) => ({ number, headRefName, baseRefName, isCrossRepository });
  const old = [
    pr(3, "ops-hub-11111111-22222222"),
    pr(4, "ops-hub-uprava"),
    pr(5, "ops-hub-11111111-33333333", "main", true),
    pr(6, "ops-hub-11111111-44444444", "jina"),
  ];
  const closed = () => readFileSync(join(dir, "gh.log"), "utf8").split("\n").filter((l) => l.startsWith("pr close"));
  next();
  // GitHub nedovolil novou nabídku založit, starší proto zůstane.
  gh(1, 0, JSON.stringify(old));
  expect(run().code).toBe(1);
  expect(closed()).toEqual([]);
  // Uživatel ji založil podle odkazu, další běh už jen uklidí.
  gh(0, 1, JSON.stringify([...old, pr(7, branches()[0])]));
  expect(run().code).toBe(0);
  expect(closed()).toHaveLength(1);
  expect(closed()[0]).toMatch(/^pr close 3 .*#7/);
});

it("odmítne verzi s nastavením, s odkazem i se změnou jména databáze", () => {
  save(src, "wrangler.toml", "cizí");
  publish();
  expect(run().output).toContain("vyhrazený pro tvoje nastavení");
  rmSync(join(src, "wrangler.toml"));
  symlinkSync("/etc/hosts", join(src, "odkaz"));
  publish();
  expect(run().output).toContain("obsahuje odkaz");
  rmSync(join(src, "odkaz"));
  save(src, "wrangler.jsonc", config(EMPTY).replace('"database_name": "ops-hub"', '"database_name": "jina"'));
  publish();
  expect(run().code).toBe(1);
  expect(branches()).toEqual([]);
});

it("v neznámé kopii a v instalaci z terminálu se zastaví", () => {
  next();
  save(copy, ".ops-hub-export", "upravené\n");
  commit();
  expect(run().output).toContain("není mezi vydáními");
  save(copy, "wrangler.toml", "");
  expect(run().output).toContain("npm run aktualizace");
  expect(existsSync(join(dir, "gh.log"))).toBe(false);
});
