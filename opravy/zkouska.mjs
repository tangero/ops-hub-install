// Ověření nad vlastním malým projektem bez přístupu ke klíčům, GitHubu nebo API modelů.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, copyFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { compare } from "./nastroje/compare.mjs";
import { update, files } from "./nastroje/lock.mjs";
import { sandbox } from "./nastroje/build.mjs";
const here = dirname(fileURLToPath(import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), "ops-synteticka-oprava-")));

const env = {
  HOME: root,
  PATH: process.env.PATH,
  CI: "true",
  npm_config_registry: "https://registry.npmjs.org/",
  npm_config_update_notifier: "false",
};
const run = (cwd, cmd, ...args) => execFileSync(cmd, args, { cwd, env, encoding: "utf8", timeout: 120000 });
const docker = process.argv.includes("--docker");
async function scenario(indirect) {
  const sub = join(root, indirect ? "neprima" : "prima");
  const sample = join(sub, "web"),
    after = join(sub, "navrh");
  mkdirSync(sample, { recursive: true });
  const pkg = {
    name: "ops-demo",
    private: true,
    version: "1.0.0",
    scripts: { test: "node test.cjs", build: "node build.cjs" },
    devDependencies: indirect ? { "is-odd": "3.0.1" } : { "is-number": "6.0.0" },
  };
  writeFileSync(join(sample, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  writeFileSync(
    join(sample, "test.cjs"),
    indirect
      ? 'const assert=require("node:assert/strict");assert.ok(require("is-odd")(3));assert.ok(!require("is-odd")(2));'
      : 'const assert=require("node:assert/strict");assert.ok(require("is-number")(10));assert.ok(!require("is-number")("text"))',
  );
  writeFileSync(
    join(sample, "build.cjs"),
    'const fs=require("node:fs");fs.mkdirSync("dist",{recursive:true});fs.writeFileSync("dist/index.html","<html lang=cs><meta charset=utf-8><title>Kontrola</title><body>Výsledek "+require("is-' +
      (indirect ? "odd" : "number") +
      '")(42)+"</body></html>")',
  );
  run(sample, "npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund");
  run(sample, "git", "init", "-q");
  const connect = () => run(sample, process.execPath, join(here, "pripojit.mjs"), sample);
  assert.match(connect(), /souborů 7\./);
  assert.match(connect(), /souborů 0\./);
  const task = { name: "is-number", fixed: "7.0.0" };
  if (indirect) assert.throws(() => update(sample, join(sub, "bez-vyjimky"), task), /u všech kopií/);
  const metrics = update(sample, after, { ...task, allowOverride: true });
  assert.deepStrictEqual(metrics, {
    direct: !indirect,
    override: indirect,
    engines: 1,
    major: true,
    changed: 1,
    other: 0,
    from: ["6.0.0"],
    to: ["7.0.0"],
  });
  const result = JSON.parse(readFileSync(join(after, "package.json"), "utf8"));
  assert.deepStrictEqual(result.overrides, indirect ? { "is-number": "7.0.0" } : undefined);
  for (const dir of [sample, after]) {
    // Do kontejneru pro stažení knihoven patří jen dvojice manifestů.
    const clean = join(dir, "sestaveni");
    mkdirSync(clean);
    for (const f of files) copyFileSync(join(dir, f), join(clean, f));
    if (docker) sandbox(clean, true);
    else run(clean, "npm", "ci", "--engine-strict", "--ignore-scripts", "--no-audit", "--no-fund");
    for (const f of ["test.cjs", "build.cjs"]) copyFileSync(join(sample, f), join(clean, f));
    if (docker) sandbox(clean, false);
    else {
      run(clean, "npm", "test");
      run(clean, "npm", "run", "build");
    }
  }
  const beforeDist = join(sample, "sestaveni", "dist"),
    afterDist = join(after, "sestaveni", "dist");
  assert.deepStrictEqual(await compare(beforeDist, afterDist, ["/"], join(sub, "stejne")), { views: 2, pixelsPpm: 0 });
  writeFileSync(join(afterDist, "index.html"), "<h1>Jiný vzhled</h1>");
  const changed = join(sub, "zmena");
  await assert.rejects(compare(beforeDist, afterDist, ["/"], changed), /0,1 %/);
  const measures = JSON.parse(readFileSync(join(changed, "mereni.json"), "utf8"));
  assert.ok(measures.length === 2 && measures.every((m) => m.ratio > 0.001));
  console.log(
    indirect ? "Zkouška přepisu nepřímé verze" : "Zkouška přímé aktualizace",
    docker ? "v Dockeru" : "v místním Node.js",
    "prošla. Změna jedné závislosti, sestavení a testy obou verzí, shodné snímky a kontrolní odchylka na dvou šířkách.",
  );
}
try {
  await scenario(false);
  await scenario(true);
  if (docker) {
    workflow();
    workflow("weby/poradna");
  }
  const invalid = join(root, "nepodporovany");
  mkdirSync(invalid);
  writeFileSync(
    join(invalid, "package.json"),
    JSON.stringify({ name: "ops-demo", engines: { node: ">=150" }, dependencies: { "is-number": "6.0.0" } }),
  );
  run(invalid, "npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund");
  assert.throws(
    () => update(invalid, join(root, "chyba"), { name: "is-number", fixed: "7.0.0" }),
    (e) => e.stderr?.toString().includes("EBADENGINE"),
  );
  console.log("Nepodporovaná verze Node.js zastavila aktualizaci.");
} finally {
  rmSync(root, { recursive: true, force: true });
}

// Pro jednotlivé kroky voláme připojené soubory stejným příkazem jako v Actions.
// V samostatných procesech pro AI a koncept nahradíme veškeré HTTP lokální kontrolou.
function responses() {
  const sha = process.env.REVISION;
  const paths = [
    "/git/ref/heads/main",
    "/git/commits/" + sha,
    "/git/trees",
    "/git/commits",
    "/git/refs",
    "/git/ref/heads/main",
    "/pulls",
  ];
  const ai = process.argv[2] === "ai";
  let calls = 0;
  globalThis.fetch = async (url, opts) => {
    const body = opts.body && JSON.parse(opts.body);
    const i = calls++;
    if (ai) {
      assert.equal(i, 0);
      assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
      assert(!process.env.GH_TOKEN && !opts.body.includes(sha));
      assert.doesNotMatch(opts.body, /ops-demo|clanky|soukrome|tester\/demo|poradna|weby/);
      const data = JSON.parse(body.messages[1].content);
      assert.equal(data.package, "is-number");
      assert.equal(data.views, 4);
      assert.equal(data.pixelsPpm, 0);
      assert.equal(data.major, true);
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: '{"decision":"review","risk":"major"}' } }],
      });
    }
    assert.equal(process.argv[2], "pr");
    assert(!process.env.REPAIR_AI_KEY);
    assert.equal(url, "https://api.github.com/repos/tester/demo" + paths[i]);
    const prefix = process.env.APP_FOLDER === "." ? "" : process.env.APP_FOLDER + "/";
    assert.equal(opts.method, i < 2 || i === 5 ? "GET" : "POST");
    if (i === 0 || i === 5) return Response.json({ object: { sha } });
    if (i === 1) return Response.json({ tree: { sha: "1".repeat(40) } });
    if (i === 2) {
      assert.equal(body.base_tree, "1".repeat(40));
      assert.deepStrictEqual(
        body.tree.map((f) => f.path),
        [prefix + "package.json", prefix + "package-lock.json"],
      );
      for (const f of body.tree) {
        const pkg = JSON.parse(f.content);
        assert.equal((pkg.packages?.[""] || pkg).devDependencies["is-number"], "7.0.0");
      }
      return Response.json({ sha: "2".repeat(40) });
    }
    if (i === 3) {
      assert.deepStrictEqual(body.parents, [sha]);
      assert.equal(body.tree, "2".repeat(40));
      return Response.json({ sha: "3".repeat(40) });
    }
    const suffix = prefix ? "-" + createHash("sha256").update(process.env.APP_FOLDER).digest("hex").slice(0, 12) : "";
    const branch = "ops/GHSA-aaaa-bbbb-cccc-" + sha.slice(0, 12) + suffix;
    if (i === 4) {
      assert.deepStrictEqual(body, { ref: "refs/heads/" + branch, sha: "3".repeat(40) });
      return Response.json({});
    }
    assert.equal(i, 6);
    if (prefix) assert.ok(body.body.includes(process.env.APP_FOLDER));
    assert.equal(body.base, "main");
    assert.equal(body.head, branch);
    assert.equal(body.draft, true);
    assert.match(body.body, /počet dvojic 4/);
    return Response.json({ number: 8 });
  };
  process.on("exit", () => assert.equal(calls, ai ? 1 : paths.length));
}

function workflow(folder = ".") {
  const nested = folder !== ".";
  const sample = join(root, "prima/web");
  const cwd = nested ? join(root, "celek") : sample,
    web = join(cwd, folder),
    artifacts = join(root, nested ? "podklady-slozka" : "podklady");
  if (nested) {
    mkdirSync(web, { recursive: true });
    run(cwd, "git", "init", "-q");
    for (const name of files) copyFileSync(join(sample, name), join(web, name));
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "jiny-web", scripts: { test: "exit 1" } }));
    writeFileSync(join(cwd, "jiny-projekt.txt"), "Obsah sousedního webu.");
    assert.match(run(cwd, process.execPath, join(here, "pripojit.mjs"), cwd, folder), /souborů 7\./);
  }
  mkdirSync(artifacts);
  const git = (...args) => run(cwd, "git", "-c", "core.hooksPath=/dev/null", ...args).trim();
  const skipped = [".env.local", ".npmrc", ".dev.vars", "fiktivni.pem"];
  for (const name of skipped) writeFileSync(join(web, name), "# soukrome testovaci udaje\n");
  writeFileSync(
    join(web, "test.cjs"),
    `
    const assert = require("node:assert/strict"), fs = require("node:fs");
    assert.equal(process.env.CI, "true");
    assert.ok(fs.existsSync("/.dockerenv"));
    for (const k of ["REPAIR_AI_KEY", "GH_TOKEN", "GITHUB_TOKEN", "GITHUB_SHA", "PACKAGE", "APP_FOLDER"]) assert.ok(!process.env[k]);
    for (const f of ${JSON.stringify([...skipped, ".github", ".git", "sestaveni", "jiny-projekt.txt", "weby"])}) assert.ok(!fs.existsSync(f));
    for (const a of Object.values(require("node:os").networkInterfaces()).flat()) assert.ok(a.internal);
    assert.ok(require("is-number")(42));`,
  );
  writeFileSync(
    join(web, "build.cjs"),
    `
    const fs = require("node:fs");
    fs.mkdirSync("dist/clanky",{recursive:true});
    for (const name of ["", "clanky/"]) {
      fs.writeFileSync("dist/"+name+"index.html", "<html lang=cs><meta charset=utf-8><title>Kontrola</title><body>Stránka "+ (name||"webu") +" "+require("is-number")(42)+"</body></html>");
    }`,
  );
  git(
    "add",
    "--force",
    "--",
    ".github",
    ...[...files, "test.cjs", "build.cjs", ...skipped].map((name) => join(folder, name)),
    ...(nested ? ["package.json", "jiny-projekt.txt"] : []),
  );
  git("-c", "user.name=Tester", "-c", "user.email=test@example.org", "commit", "-qm", "Ukázka", "--no-gpg-sign");
  const sha = git("rev-parse", "HEAD");
  run(cwd, "npm", "ci", "--prefix", ".github/ops-oprava", "--ignore-scripts", "--no-audit", "--no-fund");
  const output = join(artifacts, "output"),
    summary = join(artifacts, "summary");
  const settings = {
    ...env,
    GITHUB_ACTIONS: "true",
    GITHUB_SHA: sha,
    REVISION: sha,
    PACKAGE: "is-number",
    FIXED: "7.0.0",
    GHSA: "GHSA-aaaa-bbbb-cccc",
    PAGES: "/,/clanky/",
    APP_FOLDER: folder,
    RUNNER_TEMP: artifacts,
    TRY_OVERRIDE: "false",
    GITHUB_REPOSITORY: "tester/demo",
    GITHUB_REF: "refs/heads/main",
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
  };
  const exec = (extra, ...args) =>
    execFileSync(process.execPath, args, { cwd, timeout: 240000, env: { ...settings, ...extra } });
  exec(
    {
      GH_TOKEN: "test",
      REPAIR_AI_KEY: "test",
      GITHUB_TOKEN: "test",
      ...(process.env.CHROME_PATH && { CHROME_PATH: process.env.CHROME_PATH }),
    },
    ".github/ops-oprava/build.mjs",
  );
  const read = (path) => readFileSync(path, "utf8");
  const result = JSON.parse(read(join(artifacts, "ops-patch/result.json")));
  assert.equal(result.task.folder, folder);
  assert.deepStrictEqual(result.visual, { views: 4, pixelsPpm: 0 });
  assert.equal(JSON.parse(read(join(artifacts, "ops-pages/mereni.json"))).length, 4);
  const mock = join(artifacts, "odpoved.mjs");
  writeFileSync(
    mock,
    `import assert from "node:assert/strict"; import { createHash } from "node:crypto"; (${responses.toString()})();`,
  );
  const args = ["--import", mock, ".github/ops-oprava/review.mjs"];
  exec({ AI_CONFIRM: "true", REPAIR_AI_KEY: "test", REPAIR_MODEL: "provider/model" }, ...args, "ai");
  assert.equal(read(output), "risk=major\n");
  exec(
    { SEND_PR: "true", RISK: read(output).trim().split("=")[1], DEFAULT_BRANCH: "main", GH_TOKEN: "test" },
    ...args,
    "pr",
  );
  assert.match(read(summary), /https:\/\/github\.com\/tester\/demo\/pull\/8/);
  assert.equal(git("diff", "--name-only", "HEAD"), "");
  assert.equal(git("rev-parse", "HEAD"), sha);
  console.log(
    (nested ? "Samostatná složka. " : "Kořen repozitáře. ") +
      "Připojená šablona ověřena. Dvě stránky ve dvou šířkách, testy bez sítě a souborů prostředí, místní simulace revize a konceptu PR.",
  );
}
