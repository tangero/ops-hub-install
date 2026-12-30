import { it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { input, inspect, applicationRoot } from "./nastroje/lock.mjs";
import { sandbox } from "./nastroje/build.mjs";
import { forReview, verified, review, propose } from "./nastroje/review.mjs";
const env = {
  PACKAGE: "demo",
  FIXED: "1.2.0",
  GHSA: "GHSA-1234-2345-6789",
  REVISION: "a".repeat(40),
  GITHUB_REPOSITORY: "owner/app",
  GITHUB_SHA: "a".repeat(40),
  DEFAULT_BRANCH: "main",
  GITHUB_REF: "refs/heads/main",
  GH_TOKEN: "fake",
  REPAIR_AI_KEY: "other",
  REPAIR_MODEL: "vendor/model",
  AI_CONFIRM: "true",
  SEND_PR: "true",
  PAGES: "/",
};
const task = input(env);
function deps(v) {
  const pkg = { name: "private-code", dependencies: { demo: v }, scripts: { build: "sensitive-script" } };
  const lock = {
    lockfileVersion: 3,
    packages: {
      "": pkg,
      "node_modules/demo": {
        version: v,
        integrity: "sha512-abc",
        resolved: "https://registry.npmjs.org/demo/-/demo-" + v + ".tgz",
      },
    },
  };
  return { "package.json": JSON.stringify(pkg), "package-lock.json": JSON.stringify(lock) };
}
const before = deps("1.1.0"),
  after = deps("1.2.0");
const metrics = inspect(before, after, task),
  data = { task, metrics, before, after, views: 2, pixelsPpm: 0 };
it("zastaví opravu bez správného otisku, verze nebo rozsahu změn", () => {
  expect(() => input({ ...env, REVISION: "main" })).toThrow();
  expect(() => input({ ...env, PACKAGE: "--global" })).toThrow();
  expect(() => input({ ...env, FIXED: "latest" })).toThrow();
  expect(() => inspect(before, before, task)).toThrow();
  expect(() =>
    inspect(before, { ...after, "package.json": after["package.json"].replace("private-code", "other") }, task),
  ).toThrow();
  expect(() =>
    inspect(
      before,
      { ...after, "package-lock.json": after["package-lock.json"].replace("registry.npmjs.org", "example.org") },
      task,
    ),
  ).toThrow();
  const dir = mkdtempSync(join(tmpdir(), "ops-demo-")),
    patch = join(dir, "patch");
  try {
    mkdirSync(patch);
    for (const [d, values] of [
      [dir, before],
      [patch, after],
    ])
      for (const [f, v] of Object.entries(values)) writeFileSync(join(d, f), v);
    const report = {
      task,
      metrics,
      tests: true,
      build: true,
      visual: { views: 2, pixelsPpm: 0 },
      diff: createHash("sha256").update(JSON.stringify(after)).digest("hex"),
    };
    const save = (change = {}) => writeFileSync(join(patch, "result.json"), JSON.stringify({ ...report, ...change }));
    save();
    expect(verified(env, dir, patch)).toEqual(data);
    expect(() => verified({ ...env, PAGES: "/jinam/" }, dir, patch)).toThrow();
    for (const bad of [
      { tests: false },
      { build: false },
      { diff: "ffff" },
      { visual: { views: 1, pixelsPpm: 0 } },
      { visual: { views: 2, pixelsPpm: 1001 } },
    ]) {
      save(bad);
      expect(() => verified(env, dir, patch)).toThrow();
    }
    save();
    expect(() => verified({ ...env, GITHUB_SHA: "b".repeat(40) }, dir, patch)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it("sestavení a testy nemají přístup k síti, Gitu ani klíčům", () => {
  const run = vi.fn();
  sandbox("/demo", true, run);
  sandbox("/demo", false, run);
  for (const [, args] of run.mock.calls) {
    expect(args.some((s) => /^node:22-bookworm@sha256:[0-9a-f]{64}$/.test(s))).toBe(true);
    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("--security-opt=no-new-privileges");
  }
  expect(run.mock.calls[0][1]).toContain("--ignore-scripts");
  expect(run.mock.calls[0][1]).toContain("--engine-strict");
  expect(run.mock.calls[1][1]).toContain("--network=none");
  expect(Object.keys(run.mock.calls[1][2].env)).toEqual(["PATH"]);
  expect(run.mock.calls[1][1]).toContain("/demo:/app");
});
it("k AI jde jen souhrn se souhlasem a neurčitá odpověď zastaví běh", async () => {
  const fetch = vi.fn(() =>
    Response.json({
      choices: [{ finish_reason: "stop", message: { content: '{"decision":"review","risk":"ordinary"}' } }],
    }),
  );
  await expect(review(data, { ...env, AI_CONFIRM: "false" }, fetch)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  expect(await review(data, env, fetch)).toBe("ordinary");
  expect(JSON.stringify(forReview(data))).not.toMatch(/sensitive|owner|private-code|aaaaaa/);
  expect(fetch.mock.calls[0][1].body).not.toMatch(/sensitive|owner|private-code|aaaaaa/);
  await expect(review(data, env, () => Response.json({ choices: [] }))).rejects.toThrow();
});
it("zapisuje jen koncept PR k témuž commitu, žádné slučování", async () => {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push([url, options]);
    return Response.json({
      object: { sha: env.REVISION },
      tree: { sha: "b".repeat(40) },
      sha: "c".repeat(40),
      number: 4,
    });
  };
  await expect(propose(data, "ordinary", { ...env, SEND_PR: "false" }, fetch)).rejects.toThrow();
  expect(calls).toHaveLength(0);
  await expect(
    propose(data, "ordinary", env, () => Response.json({ object: { sha: "f".repeat(40) } })),
  ).rejects.toThrow();
  expect((await propose(data, "ordinary", env, fetch)).pr).toBe("https://github.com/owner/app/pull/4");
  expect(JSON.parse(calls.at(-1)[1].body)).toMatchObject({ draft: true, base: "main" });
  expect(calls.map(([u]) => u.split("/app/")[1])).toEqual([
    "git/ref/heads/main",
    "git/commits/" + env.REVISION,
    "git/trees",
    "git/commits",
    "git/refs",
    "git/ref/heads/main",
    "pulls",
  ]);
  expect(JSON.parse(calls[2][1].body).tree.map((t) => t.path)).toEqual(["package.json", "package-lock.json"]);
});

it("přepis je návrh pro jedinou nepřímou verzi a vyžaduje samostatný souhlas", async () => {
  const indirect = (v, override, extra) => {
    const parent = JSON.parse(deps("2.0.0")["package-lock.json"]).packages["node_modules/demo"];
    const dep = JSON.parse(deps(v)["package-lock.json"]).packages["node_modules/demo"];
    const packages = {
      "": { dependencies: { parent: "2.0.0" } },
      "node_modules/parent": parent,
      "node_modules/demo": dep,
    };
    if (extra) packages["node_modules/parent/node_modules/demo"] = { ...dep, version: extra };
    return {
      "package.json": JSON.stringify({
        dependencies: { parent: "2.0.0" },
        ...(override ? { overrides: { demo: v } } : {}),
      }),
      "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages }),
    };
  };
  const old = indirect("1.1.0", false),
    patched = indirect("1.2.0", true);
  const allow = input({ ...env, TRY_OVERRIDE: "true" });
  expect(() => input({ ...env, TRY_OVERRIDE: "yes" })).toThrow();
  expect(() => inspect(old, patched, task)).toThrow(/povolený/);
  expect(() => inspect(indirect("1.1.0", false, "2.0.0"), patched, allow)).toThrow(/jedinou/);
  expect(() => inspect(indirect("1.1.0", true), patched, allow)).toThrow();
  expect(() => inspect(before, patched, allow)).toThrow(/povolený/);
  expect(() => inspect(old, indirect("1.3.0", true), allow)).toThrow();
  expect(inspect(old, indirect("1.2.0", false), allow).override).toBe(false);
  const metrics = inspect(old, patched, allow);
  expect(metrics).toMatchObject({ direct: false, override: true, to: ["1.2.0"] });
  const result = await propose(
    { ...data, task: allow, metrics, before: old, after: patched },
    "indirect",
    { ...env, TRY_OVERRIDE: "true" },
    async () =>
      Response.json({
        object: { sha: env.REVISION },
        tree: { sha: "b".repeat(40) },
        sha: "c".repeat(40),
        number: 9,
      }),
  );
  expect(result.changes).toContain("overrides");
  expect(result.tests).toContain("engines");
});

it("složka je relativní cesta v tomto repozitáři a seznam stránek nelze podvrhnout", () => {
  expect(input(env).folder).toBe(".");
  for (const APP_FOLDER of [
    "",
    " ",
    "složka\n",
    "../web",
    "...",
    "a/..",
    "a/../b",
    "/web",
    "./web",
    "web/",
    "-d",
    "a//b",
    "a/.git/x",
    ".github",
    "web/.secret",
    "x\\y",
    "x/Dist",
    "node_modules/pkg",
    "c:/web",
    "folder.",
    "a".repeat(241),
  ])
    expect(() => input({ ...env, APP_FOLDER }), APP_FOLDER).toThrow();
  for (const PAGES of ["a", "//example.org", "/../tajne", "/,/ ", "/soubor?heslo=12", "/,"]) {
    expect(() => input({ ...env, PAGES }), PAGES).toThrow();
  }
});
it("váže výsledek na složku i tehdy, mají-li dva weby stejné soubory se závislostmi", async () => {
  const root = mkdtempSync(join(tmpdir(), "ops-nested-"));
  const app = "weby/poradna-v2.0";
  const config = { ...env, APP_FOLDER: app, PAGES: "/soukroma/" };
  const task = input(config);
  const patch = join(root, "patch");
  try {
    for (const [dir, values] of [
      [app, before],
      ["weby/sklad", before],
      ["patch", after],
    ]) {
      mkdirSync(join(root, dir), { recursive: true });
      for (const [name, text] of Object.entries(values)) writeFileSync(join(root, dir, name), text);
    }
    writeFileSync(
      join(patch, "result.json"),
      JSON.stringify({
        task,
        metrics,
        tests: true,
        build: true,
        visual: { views: 2, pixelsPpm: 0 },
        diff: createHash("sha256").update(JSON.stringify(after)).digest("hex"),
      }),
    );
    const result = verified(config, root, patch);
    expect(() => verified({ ...config, APP_FOLDER: "weby/sklad" }, root, patch)).toThrow();
    expect(JSON.stringify(forReview(result))).not.toMatch(/weby|poradna|soukroma/);
    const calls = [];
    const reply = async (url, options) => {
      if (options.body) calls.push(JSON.parse(options.body));
      return Response.json({
        object: { sha: env.REVISION },
        tree: { sha: "b".repeat(40) },
        sha: "c".repeat(40),
        number: 4,
      });
    };
    await expect(propose(result, "ordinary", env, reply)).rejects.toThrow();
    expect(calls).toHaveLength(0);
    await propose(result, "ordinary", config, reply);
    expect(calls[0].tree.map((f) => f.path)).toEqual([app + "/package.json", app + "/package-lock.json"]);
    expect(calls.at(-1)).toMatchObject({ draft: true, body: expect.stringContaining(app) });
    const branch = calls.at(-1).head;
    const second = { ...config, APP_FOLDER: "weby/sklad" };
    await propose({ ...result, task: input(second) }, "ordinary", second, reply);
    expect(calls.at(-1).head).not.toEqual(branch);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("připojí šablonu do kořene, odmítne odkazy, vnořený git a sdílený pracovní prostor", () => {
  const root = mkdtempSync(join(tmpdir(), "ops-folder-"));
  const part = "apps/ukazka";
  const selected = join(root, part);
  try {
    mkdirSync(selected, { recursive: true });
    for (const [name, text] of Object.entries(before)) writeFileSync(join(selected, name), text);
    expect(applicationRoot(root, part)).toBe(selected);
    execFileSync("git", ["init", "-q", root]);
    execFileSync(process.execPath, [join(import.meta.dirname, "pripojit.mjs"), root, part]);
    expect(existsSync(join(root, ".github/workflows/ops-oprava.yml"))).toBe(true);
    expect(existsSync(join(selected, ".github"))).toBe(false);
    symlinkSync("apps", join(root, "odkaz"), "dir");
    expect(() => applicationRoot(root, "odkaz/ukazka")).toThrow();
    for (const [file, contents] of [
      ["package.json", '{"workspaces":["apps/*"]}'],
      ["apps/package.json", '{"workspaces":[]}'],
      [part + "/.git", "gitdir: ../jiny"],
      ["pnpm-workspace.yaml", "packages: []"],
      [part + "/npm-shrinkwrap.json", "{}"],
    ]) {
      writeFileSync(join(root, file), contents);
      expect(() => applicationRoot(root, part), file).toThrow();
      rmSync(join(root, file));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("při změně výchozí větve během přípravy návrhu neotvírá PR", async () => {
  let checks = 0;
  let draft = false;
  await expect(
    propose(data, "ordinary", env, async (url) => {
      if (url.endsWith("/git/ref/heads/main")) checks++;
      if (url.endsWith("/pulls")) draft = true;
      return Response.json({
        object: { sha: checks === 1 ? env.REVISION : "f".repeat(40) },
        tree: { sha: "b".repeat(40) },
        sha: "c".repeat(40),
        number: 4,
      });
    }),
  ).rejects.toThrow();
  expect(draft).toBe(false);
});
