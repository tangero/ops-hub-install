#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const git = (...args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
const run = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { stdio: "inherit" });
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
const marker = ".ops-hub-export";
const files = ["weby.yml", "wrangler.toml", ".dev.vars", "cloudflare.json"];
// Jediná výjimka je .dev.vars.example, vzor bez hodnot pro tlačítko Deploy to Cloudflare.
const skip =
  /^(?:weby\.yml|wrangler\.toml|cloudflare\.json|pravidla\.lock\.json|\.dev\.vars(?!\.example$)(?:\.[^/]*)?|\.env(?:\.[^/]*)?|\.wrangler|\.npmrc|node_modules|\.venv|bezpecnost\/(?:state|pravidla|inventory\.yml))(?:$|\/)/i;

function validate(revision) {
  const tree = git("ls-tree", "-r", "-z", revision).split("\0").filter(Boolean);
  const paths = new Set();
  for (const entry of tree) {
    const name = entry.slice(entry.indexOf("\t") + 1);
    if (
      !/^100(?:644|755) blob /.test(entry) ||
      !/^[a-zA-Z0-9_./-]+$/.test(name) ||
      name.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git") ||
      skip.test(name) ||
      paths.has(name.toLowerCase())
    )
      throw Error(
        "Vydání obsahuje odkaz, kolizi nebo cestu vyhrazenou pro místní údaje. Zkontroluj zdroj aktualizace.",
      );
    paths.add(name.toLowerCase());
  }
  if (!paths.has(marker)) throw Error("Cílová větev neobsahuje vydání hubu.");
  const [origin, ...list] = git("show", revision + ":" + marker).split(/\r?\n/);
  if (
    !/^[a-f0-9]{7,64} security-watch [a-f0-9]{7,64}$/.test(origin) ||
    list.length + 1 !== paths.size ||
    list.some((name) => name === marker || !paths.delete(name.toLowerCase())) ||
    !paths.has(marker)
  ) {
    throw Error("Obsah vydání neodpovídá jeho seznamu souborů.");
  }
  return [marker, ...list];
}

// Před testy i po nich ověříme, že se nové soubory nestřetnou s nesledovanou prací uživatele.
function checkPaths(oldFiles, newFiles) {
  const old = new Set(oldFiles);
  for (const name of newFiles) {
    if (old.has(name)) continue;
    const parts = name.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const info = stat(parts.slice(0, i).join("/"));
      if (info && (i === parts.length || !info.isDirectory()))
        throw Error("Nové vydání by nahradilo místní soubor. Ulož ho mimo repozitář a zkus to znovu.");
    }
  }
}

function settings() {
  for (const name of [".wrangler", "node_modules"]) {
    if (stat(name) && !stat(name).isDirectory()) throw Error("Ověř složku " + name + ".");
  }
  return files.map((name) => {
    const info = stat(name);
    if (!info) return null;
    if (!info.isFile() || info.nlink !== 1) throw Error("Nastavení nesmí být odkazem. Zkontroluj " + name);
    return readFileSync(name);
  });
}

function protectedFiles(exec) {
  if (exec("check-ignore", "--no-index", "--", ...files).replaceAll("\r\n", "\n") !== files.join("\n"))
    throw Error("Vydání musí ponechat místní nastavení a klíče mimo git.");
}

function verify(target) {
  const temp = mkdtempSync(join(tmpdir(), "ops-kontrola-"));
  // Příkazy patří k důvěryhodnému vydání. Kopie neobsahuje konfiguraci účtu
  // a nedědí tajemství z prostředí ani pracovní složku nadřazeného npm.
  const env = {
    PYTHONDONTWRITEBYTECODE: "1",
    WRANGLER_SEND_METRICS: "false",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "USER",
    "LANG",
    "LC_ALL",
    "USERPROFILE",
    "SystemRoot",
    "ComSpec",
    "APPDATA",
    "LOCALAPPDATA",
    "PATHEXT",
    "CI",
    "NODE_EXTRA_CA_CERTS",
    "NODE_NO_WARNINGS",
    "OPS_PYTHON",
    "VITEST_MAX_WORKERS",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const isolated = (...args) =>
    execFileSync("git", ["-c", "core.hooksPath=" + join(temp, ".git", "vypnute"), ...args], {
      cwd: temp,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  const test = (...args) =>
    execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd: temp, env, stdio: "inherit" });
  let step = "kopie nové verze";
  try {
    isolated("init", "-q");
    isolated("fetch", "-q", "--no-tags", "--no-recurse-submodules", "--depth=1", "--", process.cwd(), target);
    isolated("checkout", "-q", "--detach", "--no-recurse-submodules", target);
    step = "ochrana nastavení a klíčů";
    protectedFiles(isolated);
    if (stat(join(temp, "bezpecnost", "scripts", "watch.py")) && process.env.OPS_HLIDAC === "bezpecnost")
      env.OPS_HLIDAC = "bezpecnost";
    step = "instalace závislostí";
    test("ci", "--ignore-scripts");
    step = "kontrola typů";
    test("run", "typecheck");
    step = "testy nové verze";
    test("test");
    step = "kontrola změn po testech";
    if (isolated("rev-parse", "HEAD") !== target || isolated("status", "--porcelain", "--untracked-files=no"))
      throw Error("Kontroly pozměnily ověřované soubory.");
  } catch {
    throw Error(
      `V dočasné kopii neprošel krok „${step}“. Aktualizace původní instalaci nezměnila. Zkontroluj výpis a spusť aktualizaci znovu.`,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function update() {
  const flags = process.argv.slice(2);
  if (flags.length > 1 || flags.some((a) => a !== "--mistni") || process.env.npm_config_mistni)
    throw Error("Použití npm run aktualizace, pro místní zkoušku npm run aktualizace -- --mistni.");
  if (
    !process.env.npm_execpath ||
    !stat(marker)?.isFile() ||
    !stat("wrangler.toml")?.isFile() ||
    !stat("weby.yml")?.isFile()
  )
    throw Error(
      "Aktualizace vyžaduje instalaci z čisté kopie a příkaz npm run aktualizace. Hub nainstalovaný tlačítkem se aktualizuje přes PR, postup je v NAVOD.md.",
    );
  const snapshot = settings();
  if (git("status", "--porcelain", "--untracked-files=no")) throw Error("Ulož nebo vyřeš místní změny v repozitáři.");
  const setup = snapshot[files.indexOf("wrangler.toml")].toString("utf8");
  const managed = /^REGISTRY_REPO\s*=\s*"[^"]+"/m.test(setup);
  const local = flags.includes("--mistni") || !/^database_id\s*=\s*"[a-f0-9-]{36}"/im.test(setup);
  const before = git("rev-parse", "HEAD");
  const branch = git("symbolic-ref", "-q", "HEAD");
  const previous = validate(before);
  git("fetch", "--no-tags", "--no-recurse-submodules");
  const target = git("rev-parse", "--verify", "@{upstream}^{commit}");
  if (git("merge-base", before, target) !== before)
    throw Error("Místní větev má vlastní změny. Aktualizaci nelze provést přímo.");
  const next = validate(target);
  checkPaths(previous, next);
  console.log(`Ověřuji vydání ${target.slice(0, 12)}${local ? " v místním režimu" : ""} v dočasné kopii.`);
  verify(target);
  if (
    git("rev-parse", "HEAD") !== before ||
    git("symbolic-ref", "-q", "HEAD") !== branch ||
    git("rev-parse", "--verify", "@{upstream}^{commit}") !== target ||
    git("status", "--porcelain", "--untracked-files=no") ||
    settings().some((current, i) => (current === null ? snapshot[i] !== null : !snapshot[i]?.equals(current)))
  )
    throw Error("Větev, soubory nebo nastavení se během kontrol změnily. Zkontroluj stav a spusť aktualizaci znovu.");
  checkPaths(previous, next);
  // Ignorované soubory včetně klíčů zůstanou v bezpečí i při změně výčtu ve vydání.
  git("merge", "--ff-only", "--no-overwrite-ignore", target);
  if (git("rev-parse", "HEAD") !== target) throw Error("Po aktualizaci ověř aktuální větev.");
  protectedFiles(git);
  console.log("Kontroly prošly. Obnovuji závislosti ověřené verze.");
  run("ci", "--ignore-scripts");
  if (local) return run("run", "instalace", "--", "--mistni");
  if (managed) run("run", "bezpecnost");
  run("run", "vydat");
}

try {
  update();
} catch (e) {
  // Git může v chybě uvést přístupovou adresu vzdáleného repozitáře.
  console.error(
    e.status !== undefined || e.code
      ? "Aktualizace se zastavila. Zkontroluj sledovanou větev, přístup ke gitu a výsledek kontrol."
      : e.message,
  );
  process.exitCode = 1;
}
