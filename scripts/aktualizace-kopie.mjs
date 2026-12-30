#!/usr/bin/env node
// Nová verze pro kopii založenou tlačítkem Deploy to Cloudflare, spouští ji workflow v repozitáři uživatele.
// Cloudflare kopii založí jako jeden commit bez historie a bez složky .github. Společný základ proto hledáme
// podle seznamu .ops-hub-export a změny slučujeme trojcestně. Hlavní větev neměníme, výsledkem je PR.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const SOURCE = process.env.OPS_HUB_ZDROJ || "https://github.com/tangero/ops-hub-install";
const MARK = ".ops-hub-export";
const LATEST = "refs/ops-hub/nova";
const BOT = "github-actions[bot]";
const MAIL = "41898282+github-actions[bot]@users.noreply.github.com";
const temp = mkdtempSync(join(tmpdir(), "ops-kopie-"));
const env = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: BOT,
  GIT_AUTHOR_EMAIL: MAIL,
  GIT_COMMITTER_NAME: BOT,
  GIT_COMMITTER_EMAIL: MAIL,
};
const exec = (file, args, extra) =>
  execFileSync(file, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, ...extra },
  }).trimEnd();
const git = (...args) => exec("git", args);
const attempt = (fn) => {
  try {
    return fn();
  } catch {
    return null;
  }
};
const stop = (why) => {
  throw Object.assign(Error(why), { known: true });
};

/** Commit se stejným obsahem, jen bez .github. Tu v kopii spravuje uživatel. */
function withoutGithub(revision) {
  const index = { GIT_INDEX_FILE: join(temp, "index") };
  rmSync(index.GIT_INDEX_FILE, { force: true });
  exec("git", ["read-tree", revision], index);
  exec("git", ["rm", "-r", "-f", "-q", "--cached", "--ignore-unmatch", "--", ".github"], index);
  return git("commit-tree", exec("git", ["write-tree"], index), "-m", "bez .github");
}
/** Vrátí do výsledku složku .github z kopie. */
function withGithub(tree) {
  if (!attempt(() => git("rev-parse", "--verify", "-q", "HEAD:.github"))) return tree;
  const index = { GIT_INDEX_FILE: join(temp, "index") };
  rmSync(index.GIT_INDEX_FILE, { force: true });
  exec("git", ["read-tree", tree], index);
  exec("git", ["read-tree", "--prefix=.github/", "HEAD:.github"], index);
  return exec("git", ["write-tree"], index);
}
function validate(target) {
  for (const row of git("ls-tree", "-r", "-z", target).split("\0").filter(Boolean)) {
    const name = row.slice(row.indexOf("\t") + 1);
    if (!/^100(?:644|755) blob /.test(row) || /^(?:weby\.yml|wrangler\.toml|\.dev\.vars(?!\.example$).*)$/i.test(name))
      stop("Nová verze obsahuje odkaz nebo soubor vyhrazený pro tvoje nastavení. Nic se nezměnilo.");
  }
}
/** Hodnoty, které do nastavení zapsal Cloudflare. Bez nich by se hub nasadil jinam nebo s prázdnou databází. */
const identity = (revision) => {
  const text = git("show", revision + ":wrangler.jsonc");
  return ["name", "database_name", "database_id"]
    .map((key) => new RegExp(`^\\s*"${key}"\\s*:\\s*"([^"]*)"`, "m").exec(text)?.[1])
    .join("\n");
};
function merge(base, target) {
  const args = [withoutGithub(base), withoutGithub("HEAD"), withoutGithub(target)];
  try {
    return git("-c", "merge.renames=false", "merge-tree", "--write-tree", "--merge-base=" + args[0], args[1], args[2]);
  } catch (e) {
    if (e.status !== 1) throw e;
    // Po prvním řádku se stromem následují řádky „režim objekt fáze<TAB>soubor“, pak prázdný řádek a hlášení.
    const rows = e.stdout.split("\n\n")[0].split("\n").slice(1);
    const names = [...new Set(rows.map((row) => row.slice(row.indexOf("\t") + 1)))];
    stop(
      "Tyto soubory máš upravené a mění je i nová verze: " +
        names.join(", ") +
        ". Vrať v nich svoje úpravy, nebo novou verzi slouč ručně. Hub běží dál beze změny.",
    );
  }
}
function push(branch, commit) {
  if (attempt(() => git("push", "origin", `${commit}:refs/heads/${branch}`)) === null)
    stop("GitHub odmítl uložit větev s novou verzí. Zkontroluj, že workflow má contents: write.");
}
/** Co nové verze přinášejí, od nejnovější po tu, kterou kopie má. Bez čitelného popisu se aktualizace jen nabídne bez něj. */
function notes(from, to) {
  const read = (revision) => attempt(() => JSON.parse(git("show", revision + ":verze.json")));
  const list = read(to);
  if (!Array.isArray(list)) return [];
  const mine = read(from)?.[0]?.verze;
  const end = list.findIndex((r) => r.verze === mine);
  const part = (title, items) => (items?.length ? ["", `**${title}**`, ...items.map((t) => "- " + t)] : []);
  const skipped = list.slice(0, end < 0 ? 1 : end);
  const todo = [...new Set([...skipped].reverse().flatMap((r) => r.udelej ?? []))];
  return [
    mine ? `Z verze ${mine} na ${list[0].verze}.` : `Na verzi ${list[0].verze}.`,
    "",
    ...skipped.flatMap((r) => [`## ${r.verze} · ${r.nazev}`, ...part("Nově", r.novinky), ...part("Opraveno", r.opravy), ""]),
    ...part("Co po aktualizaci udělat", todo),
    "",
  ];
}
function propose(branch, base, from, to) {
  const body = [
    ...notes(from, to),
    "Po sloučení ji Cloudflare sám nasadí, předtím spustí migrace databáze.",
    "",
    "Seznam webů, klíče a nastavení v Cloudflare zůstanou. Jméno hubu a databáze ve `wrangler.jsonc` se nezměnily.",
    "",
    "Když PR sloučit nechceš, zavři ho. Znovu se ozve až s další verzí.",
  ].join("\n");
  const pr = ["pr", "create", "--head", branch, "--base", base, "--title", "Nová verze ops-hubu", "--body", body];
  const url = attempt(() => exec("gh", pr));
  if (url) return console.log("Nová verze čeká v " + url);
  const { GITHUB_SERVER_URL: server = "https://github.com", GITHUB_REPOSITORY: repo } = process.env;
  stop(
    "Větev s novou verzí je připravená, ale GitHub nedovolil založit PR. " +
      (repo ? `Založ ho tady: ${server}/${repo}/compare/${base}...${branch}?expand=1 ` : "") +
      "Pro příště zapni Settings → Actions → General → Allow GitHub Actions to create and approve pull requests.",
  );
}
function update() {
  if (existsSync("wrangler.toml")) stop("Tohle je instalace z terminálu, použij npm run aktualizace.");
  const mark = attempt(() => git("rev-parse", "--verify", "-q", "HEAD:" + MARK));
  if (!mark) stop("Chybí soubor .ops-hub-export, bez něj nejde poznat, jakou verzi máš.");
  const main = git("symbolic-ref", "--short", "HEAD");
  if (attempt(() => git("fetch", "-q", "--no-tags", "--no-recurse-submodules", SOURCE, "+HEAD:" + LATEST)) === null)
    stop("Nejde stáhnout novou verzi. Zkus to později.");
  const target = git("rev-parse", LATEST);
  const base = git("rev-list", target, "--", MARK)
    .split("\n")
    .find((commit) => attempt(() => git("rev-parse", "--verify", "-q", `${commit}:${MARK}`)) === mark);
  if (!base) stop("Tvoje verze není mezi vydáními ops-hubu. Soubor .ops-hub-export neupravuj.");
  if (git("rev-parse", `${target}:${MARK}`) === mark) return console.log("Máš poslední verzi.");
  validate(target);
  const branch = `ops-hub-${base.slice(0, 8)}-${target.slice(0, 8)}`;
  if (git("ls-remote", "--heads", "origin", "refs/heads/" + branch)) {
    // Větev bez PR zůstane, když GitHub založení PR napoprvé nedovolil. Zavřený PR znovu neotvíráme.
    const list = ["pr", "list", "--head", branch, "--state", "all", "--json", "number", "--jq", "length"];
    if (attempt(() => exec("gh", list)) === "0") return propose(branch, main, base, target);
    return console.log(`Tahle verze už byla nabídnutá ve větvi ${branch}.`);
  }
  const tree = withGithub(merge(base, target));
  if (identity(tree) !== identity("HEAD")) stop("Nová verze by změnila jméno hubu nebo databázi. Nic se nezměnilo.");
  push(branch, git("commit-tree", tree, "-p", "HEAD", "-m", "Nová verze ops-hubu"));
  propose(branch, main, base, target);
}

try {
  update();
} catch (e) {
  // Git může v chybě uvést přístupovou adresu repozitáře.
  const text = e.known ? e.message : "Aktualizace se nepovedla při práci s gitem. Hub běží dál beze změny.";
  console.error((process.env.GITHUB_ACTIONS ? "::error::" : "") + text);
  process.exitCode = 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
