// Obsah projektu je nedůvěryhodný. Z pracovního stromu se nespouštějí žádné pomocné skripty.
import { readFileSync, writeFileSync, lstatSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
export const files = ["package.json", "package-lock.json"];
const sections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const version = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})$/;
const valid = /^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/;
const registry = "https://registry.npmjs.org/";
export function check(value, why = "Neplatné podklady pro opravu.") {
  if (!value) throw new Error(why);
}
// Složka označuje jeden samostatný npm projekt. Jiný strom ani sdílený zámek neměníme.
function folderName(value = ".") {
  if (value === ".") return value;
  check(
    typeof value === "string" &&
      value.length <= 240 &&
      value
        .split("/")
        .every(
          (p) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(p) && !p.endsWith(".") && !/^(?:node_modules|dist)$/i.test(p),
        ),
    "Použij tečku pro kořen, nebo relativní cestu ke složce samostatného webu.",
  );
  return value;
}
export function applicationRoot(root, value) {
  const folder = folderName(value);
  let dir = root;
  const entry = (name) => lstatSync(join(dir, name), { throwIfNoEntry: false });
  const single = () => {
    check(!entry("pnpm-workspace.yaml"), "Sdílený pracovní prostor vyžaduje ruční posouzení.");
    const manifest = entry("package.json");
    if (manifest) {
      check(manifest.isFile() && manifest.size <= 12 * 1024 * 1024);
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      check(!Object.hasOwn(pkg, "workspaces"), "Pracovní prostor vyžaduje ruční posouzení.");
    }
  };
  if (folder !== ".")
    for (const part of folder.split("/")) {
      single();
      check(entry(part)?.isDirectory(), "Cesta nevede do běžné složky webu.");
      dir = join(dir, part);
      check(!entry(".git"), "Vnořený repozitář vyžaduje ruční posouzení.");
    }
  single();
  check(
    !["npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"].some(entry),
    "Ve složce je jiný zámek. Ověř správný správce závislostí ručně.",
  );
  return dir;
}
export function checkedRoutes(routes) {
  check(
    routes.length &&
      routes.length <= 10 &&
      new Set(routes).size === routes.length &&
      routes.every((r) => /^\/[a-zA-Z0-9._/-]*$/.test(r) && !r.includes("..") && !r.includes("//")),
    "Zadej jednu až deset různých místních cest bez parametrů.",
  );
  return routes;
}
export function pages(value) {
  return checkedRoutes((value || "/").split(",").map((s) => s.trim()));
}
export function input(env) {
  const { PACKAGE: name, FIXED: fixed, GHSA: ghsa, REVISION: commit } = env;
  check(
    name &&
      name.length <= 200 &&
      valid.test(name) &&
      version.test(fixed) &&
      /^GHSA(-[a-z0-9]{4}){3}$/.test(ghsa) &&
      /^[a-f0-9]{40}$/.test(commit),
  );
  check([undefined, "false", "true"].includes(env.TRY_OVERRIDE));
  const pagesHash = createHash("sha256")
    .update(JSON.stringify(pages(env.PAGES)))
    .digest("hex");
  return {
    name,
    fixed,
    ghsa,
    commit,
    folder: folderName(env.APP_FOLDER),
    pagesHash,
    allowOverride: env.TRY_OVERRIDE === "true",
  };
}
export function load(dir) {
  return Object.fromEntries(
    files.map((f) => {
      const path = join(dir, f),
        stat = lstatSync(path);
      check(stat.isFile() && stat.size <= 12 * 1024 * 1024);
      return [f, readFileSync(path, "utf8")];
    }),
  );
}
const older = (a, b) => {
  check(version.test(a) && version.test(b), "Nestandardní verze vyžaduje ruční ověření.");
  const aa = a.split(".").map(Number),
    bb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] < bb[i];
  return false;
};
function publicSources(pkg) {
  for (const section of sections)
    for (const [id, spec] of Object.entries(pkg[section] ?? {})) {
      check(
        valid.test(id) && typeof spec === "string" && /^[0-9A-Za-z~^*<>=|. +_-]+$/.test(spec),
        "K opravě jsou potřeba veřejné závislosti mimo git a místní adresáře.",
      );
    }
}
function packages(text) {
  const lock = JSON.parse(text);
  check([2, 3].includes(lock.lockfileVersion) && lock.packages?.[""], "Vyžadován package-lock.json v2 nebo v3.");
  for (const [path, p] of Object.entries(lock.packages)) {
    publicSources(p);
    if (!path) continue;
    check(
      path.startsWith("node_modules/") &&
        !/(^|\/)\.\.?(\/|$)|[\\\0]/.test(path) &&
        !p.link &&
        typeof p.resolved === "string" &&
        p.resolved.startsWith(registry) &&
        /^sha(?:256|384|512)-[a-zA-Z0-9+/=]+$/.test(p.integrity),
      "V zámku chybí otisk nebo veřejný zdroj npm. Opravu posuď ručně.",
    );
  }
  return lock.packages;
}
function target(before, name, fixed) {
  const pkg = JSON.parse(before["package.json"]);
  publicSources(pkg);
  check(
    !pkg.overrides && !pkg.workspaces && !pkg.bundleDependencies && !pkg.bundledDependencies,
    "Pracovní prostory a přibalené balíčky vyžadují ruční posouzení.",
  );
  const matches = sections.filter((s) => Object.hasOwn(pkg[s] ?? {}, name));
  check(matches.length <= 1 && matches[0] !== "peerDependencies", "Nejednoznačná přímá závislost.");
  if (matches[0]) {
    const range = pkg[matches[0]][name];
    check(typeof range === "string" && version.test(range.replace(/^[~^]/, "")), "Nestandardní rozsah verzí.");
    pkg[matches[0]][name] = (range.match(/^[~^]/)?.[0] ?? "") + fixed;
  }
  return { pkg, direct: !!matches.length };
}

function copies(entries, name) {
  return Object.entries(entries)
    .filter(([k]) => k === "node_modules/" + name || k.endsWith("/node_modules/" + name))
    .map(([, p]) => p.version);
}
function canOverride(from, fixed) {
  return from.length > 0 && new Set(from).size === 1 && from.every((v) => older(v, fixed));
}

export function inspect(before, after, { name, fixed, allowOverride }) {
  const { pkg, direct } = target(before, name, fixed);
  const override = Object.hasOwn(JSON.parse(after["package.json"]), "overrides");
  if (override) {
    check(!direct && allowOverride === true, "Přepis verze není povolený.");
    pkg.overrides = { [name]: fixed };
  }
  assert.deepStrictEqual(JSON.parse(after["package.json"]), pkg, "Změna zasahuje mimo vybranou závislost.");
  const old = packages(before["package-lock.json"]),
    next = packages(after["package-lock.json"]);
  const isItem = (k) => k === "node_modules/" + name || k.endsWith("/node_modules/" + name);
  const from = copies(old, name),
    to = copies(next, name);
  if (override)
    check(
      canOverride(from, fixed) && to.every((v) => v === fixed),
      "Přepis vyžaduje jedinou původní a jedinou cílovou verzi.",
    );
  check(
    from.some((v) => older(v, fixed)) && to.length && to.every((v) => !older(v, fixed)),
    "Požadovaná oprava není prokázána u všech kopií.",
  );
  if (direct) check(next["node_modules/" + name]?.version === fixed, "Přímá závislost nemá vybranou verzi.");
  for (const section of sections)
    assert.deepStrictEqual(next[""][section] ?? {}, pkg[section] ?? {}, "Zámek neodpovídá manifestu.");
  const paths = new Set([...Object.keys(old), ...Object.keys(next)]);
  const changed = [...paths].filter((k) => k && old[k]?.version !== next[k]?.version);
  for (const p of paths) {
    if (p && old[p] && next[p] && next[p].version === old[p].version)
      check(next[p].integrity === old[p].integrity, "U stejné verze se změnil otisk balíčku.");
  }
  const major = from.some((v) => Number(v.split(".")[0]) !== Number(fixed.split(".")[0]));
  return {
    direct,
    override,
    engines: changed.filter((k) => !!next[k]?.engines?.node).length,
    major,
    changed: changed.length,
    other: changed.filter((k) => !isItem(k)).length,
    from: [...new Set(from)].sort(),
    to: [...new Set(to)].sort(),
  };
}

export function update(root, out, task, run = execFileSync) {
  const before = load(root);
  const originalLock = packages(before["package-lock.json"]);
  const { pkg, direct } = target(before, task.name, task.fixed);
  const dir = mkdtempSync(join(tmpdir(), "ops-update-"));
  try {
    const args = [
      "--engine-strict",
      "--package-lock-only",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--registry=" + registry,
    ];
    const clean = {
      PATH: process.env.PATH,
      HOME: dir,
      CI: "true",
      npm_config_update_notifier: "false",
      npm_config_userconfig: join(dir, "npm.conf"),
    };
    // U přímé závislosti zachovej styl rozsahu i formátování souboru.
    let manifest = before["package.json"];
    for (const f of files) writeFileSync(join(dir, f), before[f]);
    if (direct) {
      const original = JSON.parse(before["package.json"]);
      const field = sections.find((k) => original[k]?.[task.name] != null);
      const old = original[field][task.name],
        next = pkg[field][task.name];
      const rx = new RegExp(
        '("' + task.name.replaceAll(".", "\\.") + '"\\s*:\\s*")' + old.replaceAll(".", "\\.").replace("^", "\\^") + '"',
        "g",
      );
      let matches = 0;
      const value = before["package.json"].replace(rx, (_, key) => {
        matches++;
        return key + next + '"';
      });
      check(matches === 1, "Název a verze v manifestu nejsou jednoznačné.");
      manifest = value;
      writeFileSync(join(dir, "package.json"), manifest);
    }
    const section = sections.find((k) => pkg[k]?.[task.name] != null);
    const scope = {
      devDependencies: "--save-dev",
      optionalDependencies: "--save-optional",
      dependencies: "--save-prod",
    };
    const options = { cwd: dir, env: clean, stdio: "pipe", timeout: 180000 };
    run(
      "npm",
      [
        ...(direct
          ? [
              "install",
              task.name + "@" + task.fixed,
              scope[section],
              "--save-prefix=" + (pkg[section][task.name].match(/^[~^]/)?.[0] ?? ""),
            ]
          : ["update", task.name]),
        ...args,
      ],
      options,
    );
    let after = load(dir);
    assert.deepStrictEqual(JSON.parse(after["package.json"]), pkg, "npm změnilo další položky.");
    // Selhání npm nebo nesrovnalost ve zdrojích nejsou důvodem pro výjimku.
    if (!direct && task.allowOverride === true) {
      const current = copies(packages(after["package-lock.json"]), task.name);
      const from = copies(originalLock, task.name);
      if (current.length && current.some((v) => older(v, task.fixed)) && canOverride(from, task.fixed)) {
        const nl = manifest.includes("\r\n") ? "\r\n" : "\n";
        const indent = manifest.match(/\n([ \t]+)"/)?.[1] || "  ";
        manifest = manifest.replace(
          /(\s*}\s*)$/,
          (_, tail) =>
            "," +
            nl +
            indent +
            '"overrides": {' +
            nl +
            indent +
            indent +
            JSON.stringify(task.name) +
            ": " +
            JSON.stringify(task.fixed) +
            nl +
            indent +
            "}" +
            tail,
        );
        writeFileSync(join(dir, "package.json"), manifest);
        writeFileSync(join(dir, "package-lock.json"), before["package-lock.json"]);
        run("npm", ["install", ...args], options);
        after = load(dir);
        assert.deepStrictEqual(JSON.parse(after["package.json"]), JSON.parse(manifest), "npm změnilo další položky.");
      }
    }
    after["package.json"] = manifest;
    const metrics = inspect(before, after, task);
    mkdirSync(out, { recursive: true });
    for (const f of files) writeFileSync(join(out, f), after[f], { flag: "wx" });
    return metrics;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
