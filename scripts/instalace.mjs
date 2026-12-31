#!/usr/bin/env node
// Instalace hubu u uživatele: `instalace` (jednou), `kontrola` (weby.yml), `vydat` (po každé změně),
// `pruvodce` (klíče pro volitelné služby), `bezpecnost` (nepovinné hlídání zranitelností ve vlastním repozitáři uživatele).
// Příkaz jde pustit znovu, hotové kroky přeskočí. V repozitáři vlastníka, který má registr na GitHubu, se odmítne spustit.
import { watcherFiles, prepareWatcher } from "./balicek.mjs";
import { definitionScope } from "../src/definition-scope.ts";
import { parseCf } from "../src/cf/config.ts";
import { parseSites } from "../src/registry.ts";
import { guide } from "./pruvodce.mjs";
import { wranglerArgs } from "./konfigurace.mjs";
import {
  addressStates,
  checkFlags,
  emailsFromInput,
  githubLink,
  inspectHub,
  permissions,
  pinIds,
  senderDomain,
  sitesFromInput,
  testHub,
} from "./pristupy.mjs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import tty from "node:tty";
import {
  lstatSync,
  mkdirSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cleanup = [];
const isTerminal = (fd) => tty.isatty(fd);
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19))
  stop(`Potřebuješ Node.js 22.19 nebo novější, máš ${process.versions.node}. Stáhneš ho na https://nodejs.org`);

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const CONFIG = "wrangler.toml",
  SITES = "weby.yml",
  LOCAL = ".dev.vars";
const [mode, ...args] = process.argv.slice(2);
const LOCAL_ONLY = ".wrangler/ops-hub-mistni";
try {
  checkFlags(mode, args, process.env);
  for (const file of [CONFIG, SITES, LOCAL, "cloudflare.json", ".wrangler", LOCAL_ONLY]) {
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
      stop("Odstraň symbolický odkaz u " + file + " a zkontroluj nastavení.");
  }
} catch (e) {
  stop(e.message);
}

function stop(message) {
  for (const f of cleanup) f();
  console.error(`\n✗ ${message}`);
  process.exit(1);
}
const done = (message) => console.log(`✓ ${message}`);
const interactive = () => isTerminal(0) && isTerminal(1);
/** Čte po bajtech a nic si nenechá v paměti, aby další otázku mohl položit Wrangler ve stejném terminálu. */
function question(text) {
  process.stdout.write(text);
  const bytes = [],
    one = Buffer.alloc(1);
  for (;;) {
    let n = 0;
    try {
      n = readSync(0, one, 0, 1, null);
    } catch (e) {
      if (e.code === "EAGAIN") {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        continue;
      }
      if (e.code !== "EOF") throw e;
    }
    if (!n) stop("Přerušeno. Stejným příkazem můžeš kdykoli pokračovat.");
    if (one[0] === 10) return Buffer.from(bytes).toString("utf8").replace(/\r$/, "");
    bytes.push(one[0]);
  }
}
function yes(text, preset) {
  const answer = question(`${text} ${preset ? "[A/n]" : "[a/N]"} `)
    .trim()
    .toLowerCase();
  return answer ? /^(?:a|ano|y|yes)$/.test(answer) : preset;
}
const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const setting = (key) => new RegExp(`^${key} = "(.*)"`, "m").exec(read(CONFIG))?.[1] ?? "";
function setSetting(key, value) {
  const text = read(CONFIG),
    line = `${key} = "${value}"`,
    at = new RegExp(`^${key} = ".*"`, "m");
  // Starší instalace nové nastavení ve wrangler.toml nemá, patří pod [vars].
  writeFileSync(
    CONFIG,
    at.test(text) ? text.replace(at, () => line) : text.replace(/^\[vars\]$/m, () => `[vars]\n${line}`),
  );
}

/** Příkaz, který si povídá s uživatelem přímo v terminálu. */
const wranglerInTerminal = (...argv) =>
  spawnSync(process.execPath, wranglerArgs(argv), { stdio: "inherit" }).status === 0;
/**
 * Wrangler přímo přes node, aby to fungovalo i na Windows. Tajné hodnoty jdou jen přes `input`.
 * `recover` dostane výpis chyby, a když ji odstraní, příkaz se jednou zopakuje.
 */
function wrangler(argv, { input, show = false, help = "", recover } = {}) {
  const r = spawnSync(process.execPath, wranglerArgs(argv), {
    input,
    encoding: "utf8",
    stdio: [input === undefined ? "inherit" : "pipe", "pipe", "pipe"],
  });
  if (r.status !== 0 && recover?.(`${r.stdout}${r.stderr}`)) return wrangler(argv, { input, show, help });
  if (show && r.stdout && !argv.includes("secret")) process.stdout.write(r.stdout);
  if (r.status !== 0) {
    if (!show && !argv.includes("secret")) process.stdout.write(r.stdout ?? "");
    if (!argv.includes("secret")) process.stderr.write(r.stderr ?? "");
    stop(`Nepovedlo se: wrangler ${argv.slice(0, 3).join(" ")}. ${help}`);
  }
  return r.stdout;
}
/** Nejasná odpověď je chyba, ne „neexistuje“, jinak by se dala přepsat cizí služba. */
function workerExists(name) {
  const r = spawnSync(
    process.execPath,
    wranglerArgs(["deployments", "list", "--name", name, "--json"]),
    { encoding: "utf8" },
  );
  if (r.status === 0) return true;
  if (/code: 10007\]/.test(`${r.stdout}${r.stderr}`)) return false;
  stop(`Nejde ověřit, zda na účtu už běží Worker ${name}:\n${r.stderr}`);
}
/** Wrangler někdy před JSON vypíše upozornění. */
const json = (text) => JSON.parse(text.slice(text.search(/^[[{]/m)));

async function check() {
  if (!existsSync(SITES)) stop(`Chybí ${SITES}. Spusť npm run instalace.`);
  const { parseSites } = await import("../src/registry.ts");
  const { measureAddress } = await import("../src/web-probe.ts");
  let sites;
  try {
    sites = parseSites(read(SITES));
    const billing = setting("GITHUB_BILLING_ACCOUNT"),
      workspace = setting("RAILWAY_WORKSPACE");
    if (
      (billing || args.includes("--actions")) &&
      !/^(user|org)\/[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(billing)
    )
      stop("Nastav GITHUB_BILLING_ACCOUNT ve tvaru user/jmeno nebo org/jmeno v sekci [vars].");
    if ((workspace || args.includes("--railway")) && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(workspace))
      stop("Nastav RAILWAY_WORKSPACE na ID vybraného prostoru v sekci [vars].");
    const cfBilling = setting("CF_BILLING_ACCOUNT"), team = setting("VERCEL_BILLING_TEAM");
    if ((cfBilling || args.includes("--naklady-cf")) && !/^[0-9a-f]{32}$/.test(cfBilling))
      stop("Nastav CF_BILLING_ACCOUNT na ID účtu Cloudflare v sekci [vars].");
    if ((team || args.includes("--naklady-vercel")) && !/^team_[A-Za-z0-9]{1,64}$/.test(team))
      stop("Nastav VERCEL_BILLING_TEAM na ID týmu ve tvaru team_… v sekci [vars].");
    for (const key of ["GITHUB_BUDGET_USD", "RAILWAY_BUDGET_USD"]) {
      const raw = setting(key);
      if (raw && (!/^\d+(?:\.\d+)?$/.test(raw) || Number(raw) <= 0 || Number(raw) >= 1e10))
        stop(key + " musí být kladná částka v USD s desetinnou tečkou.");
    }
    const selected = existsSync(CONFIG) && /^\s*GITHUB_DEFINITIONS_REPOS\s*=/m.test(read(CONFIG));
    if (args.includes("--definice") || selected) {
      const defs = definitionScope({
        GITHUB_OWNER: setting("GITHUB_OWNER"),
        REGISTRY_REPO: setting("REGISTRY_REPO"),
        GITHUB_DEFINITIONS_REPOS: selected ? setting("GITHUB_DEFINITIONS_REPOS") : undefined,
      });
      const names = new Set(sites.map((s) => s.repo?.toLowerCase()).filter(Boolean));
      if (!defs.valid || !names.size || defs.repos?.some((r) => !names.has(r)))
        stop(
          "Zkontroluj GITHUB_OWNER a GITHUB_DEFINITIONS_REPOS. Vyber čárkou oddělené názvy repozitářů ze souboru weby.yml.",
        );
      done(
        "U klíče pro definice povol Contents pro čtení jen u těchto repozitářů · " +
          (defs.repos ?? [...names]).join(", "),
      );
    }
    if (args.includes("--ucet") || existsSync("cloudflare.json")) {
      if (!existsSync("cloudflare.json"))
        stop("Zkopíruj cloudflare.example.json do cloudflare.json a vyber účet a prostředky.");
      parseCf(read("cloudflare.json"), new Set(sites.map((s) => s.id)));
      done("cloudflare.json odpovídá seznamu webů");
    }
  } catch (e) {
    stop(e.message);
  }
  // Id je potřeba pro token webu a z domény se odvozuje, ať ho nikdo nehádá.
  for (const s of sites) console.log(`  ${s.name} → id ${s.id}`);
  for (const site of sites) {
    for (const field of ["url", "health_url", "admin_url"]) {
      if (site[field] && /(?:^|\.)example\.com\.?$/.test(new URL(site[field]).hostname))
        stop(
          `V souboru ${SITES} zůstala ukázková adresa u webu ${site.id} v poli ${field}. Změň ji nebo odeber příklad.`,
        );
    }
  }
  if (["instalace", "vydat"].includes(mode) && !setting("REGISTRY_PATH")) {
    const original = read(SITES),
      withIds = pinIds(original);
    if (original !== withIds) {
      writeFileSync(SITES, withIds);
      done("Doplněna stálá id. Při změně domény je ponech.");
    }
  }
  done(`${SITES}: zápis je v pořádku, počet webů: ${sites.length}`);

  const answers = await Promise.all(
    sites.flatMap((s) =>
      ["url", "health_url"]
        .filter((key) => s[key])
        .map(async (key) => {
          const { check, text, summary, requests, retried, steps } = await measureAddress(
            s[key],
            key === "health_url",
            s.expected_text,
          );
          return {
            requests,
            retried,
            steps,
            label: `${s.id} · ${key}`,
            problem:
              check.state !== "ok"
                ? `${s.name} · ${key} · ${summary}`
                : text && text.state !== "ok"
                  ? `${s.name} · expected_text · ${text.message}`
                  : null,
          };
        }),
    ),
  );
  // Jen požadavky na sledované adresy. Čas CPU lze ověřit až ve skutečném účtu.
  const sent = answers.reduce((n, a) => n + a.requests, 0);
  const retries = answers.filter((a) => a.retried).length;
  const redirects = answers.reduce((n, a) => n + Math.max(0, a.requests - 1 - Number(a.retried)), 0);
  const external = 2 * answers.reduce((n, a) => n + Math.max(1, a.steps), 0);
  const count = (n) => n + " " + (n === 1 ? "požadavek" : n >= 2 && n <= 4 ? "požadavky" : "požadavků");
  console.log(`Kontrola dostupnosti odeslala ${count(sent)} (přesměrování ${redirects}, opakování ${retries}).`);
  console.log(`Při opakování všech kontrol po stejných cestách by šlo o ${count(external)}. Další služby jsou navíc.`);
  if (redirects) {
    const changed = answers.filter((a) => a.steps > 1).map((a) => a.label);
    console.log(
      "Zadáním cílové adresy můžeš přesměrování vynechat. Zkontroluj v " +
        SITES +
        " položky " +
        changed.join(", ") +
        ".",
    );
  }
  if (external > 50)
    console.log(
      "! Při opakování všech kontrol počet požadavků překročí limit 50 na Workers Free. Zvaž Workers Paid nebo menší počet adres.",
    );
  if (external === 50) console.log("! Na Workers Free při opakování všech kontrol nezbude rezerva na další služby.");
  const bad = answers.map((a) => a.problem).filter(Boolean);
  if (bad.length) {
    // Hub potřebujeme nasadit i ve chvíli, kdy je některý web dole.
    console.log(["! Zkontroluj tyto adresy v " + SITES, ...bad.map((b) => `  ${b}`)].join("\n"));
    if (mode === "kontrola") process.exitCode = 1;
  } else done("všechny adresy odpovídají");
  return sites;
}

function install() {
  if (existsSync(LOCAL_ONLY) && !setting("database_id") && !args.includes("--mistni") && !args.includes("--nasadit"))
    stop(
      "Začal jsi místní instalaci. Pokračuj s --mistni, nebo pro skutečné nasazení zvol npm run instalace -- --nasadit.",
    );
  if (setting("REGISTRY_PATH"))
    stop("Tahle kopie čte weby z GitHubu (REGISTRY_PATH ve wrangler.toml). Instalace je jen pro čistou verzi.");
  const name = args.find((a) => a.startsWith("--nazev="))?.slice(8);
  if (args.includes("--mistni") && !setting("database_id")) {
    mkdirSync(".wrangler", { recursive: true });
    if (!existsSync(LOCAL_ONLY)) writeFileSync(LOCAL_ONLY, "Místní instalace\n", { flag: "wx" });
  }
  if (!existsSync(CONFIG)) {
    copyFileSync("wrangler.example.toml", CONFIG);
    done(`${CONFIG} vytvořený`);
  }
  if (name && name !== setting("name")) {
    if (setting("database_id")) stop(`Hub už je založený jako ${setting("name")}, přejmenovat nejde.`);
    setSetting("name", name);
    setSetting("database_name", name);
  }
  const given = args.find((a) => a.startsWith("--weby="))?.slice(7);
  if (given) {
    try {
      const wanted = sitesFromInput(given),
        addresses = (text) => JSON.stringify(parseSites(text).map((s) => s.url));
      if (!existsSync(SITES)) writeFileSync(SITES, wanted, { flag: "wx" });
      else if (addresses(read(SITES)) !== addresses(wanted))
        stop(`V souboru ${SITES} už máš jiný seznam webů. Uprav ho a spusť příkaz bez --weby.`);
    } catch (e) {
      stop(e.message);
    }
  } else if (!existsSync(SITES) && interactive()) {
    console.log("\nKteré weby má hub hlídat? Napiš domény oddělené mezerou, například mujweb.cz eshop.cz");
    for (let text; !text;) {
      try {
        text = sitesFromInput(question("Weby: "));
      } catch (e) {
        console.log(e.message);
        continue;
      }
      writeFileSync(SITES, text, { flag: "wx" });
    }
    done(`seznam webů uložený do ${SITES}`);
  }
  if (!existsSync(SITES)) {
    copyFileSync("weby.example.yml", SITES);
    showLinks([]);
    const again = args.includes("--mistni") ? "npm run instalace -- --mistni" : "npm run instalace";
    console.log(`\nTeď otevři ${SITES}, napiš do něj svoje weby a spusť znovu ${again}.`);
    process.exit(0);
  }
}

/** Wrangler dává přednost proměnné prostředí před wrangler.toml. Hub ale patří k zapsanému účtu. */
function useAccount() {
  const id = /^account_id\s*=\s*"([a-f0-9]{32})"/m.exec(read(CONFIG))?.[1];
  if (id) process.env.CLOUDFLARE_ACCOUNT_ID = id;
  return !!id;
}
function whoami() {
  const r = spawnSync(process.execPath, wranglerArgs(["whoami", "--json"]), { encoding: "utf8" });
  try {
    return json(r.stdout);
  } catch {
    return null; // o přihlášení nic nevíme, případnou chybu ukáže první skutečný příkaz
  }
}
/** Přihlášení a volba účtu. Vybraný účet se zapíše, aby další příkazy nemířily jinam. */
function account() {
  let me = whoami();
  if (me?.loggedIn === false) {
    if (!interactive()) stop("Nejsi přihlášený ke Cloudflare. Spusť npx wrangler login a pak stejný příkaz znovu.");
    console.log("\nTeď se přihlas ke Cloudflare. Otevře se prohlížeč, kde přístup potvrdíš.");
    if (!wranglerInTerminal("login")) stop("Přihlášení ke Cloudflare se nepovedlo. Spusť stejný příkaz znovu.");
    me = whoami();
    if (me?.loggedIn === false) stop("Přihlášení ke Cloudflare se nepodařilo potvrdit. Spusť stejný příkaz znovu.");
  }
  if (useAccount()) return;
  const accounts = me?.accounts ?? [];
  let id = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!id && accounts.length > 1) {
    const list = accounts.map((a, i) => `  ${i + 1}. ${a.name}`).join("\n");
    if (!interactive()) stop(`Máš víc účtů Cloudflare, nastav proměnnou CLOUDFLARE_ACCOUNT_ID.\n${list}`);
    console.log(`\nMáš víc účtů Cloudflare. Na který hub nainstalovat?\n${list}`);
    while (!id) id = accounts[Number(question("Číslo účtu: ").trim()) - 1]?.id;
  }
  // I jediný účet se zapíše, jinak by pozdější CLOUDFLARE_ACCOUNT_ID přesměrovalo klíče na jiný hub.
  id ||= accounts[0]?.id;
  if (!id) return;
  if (!/^[a-f0-9]{32}$/.test(id)) stop("Neplatné ID účtu Cloudflare.");
  writeFileSync(
    CONFIG,
    read(CONFIG).replace(/^name = ".*"$/m, (line) => `${line}\naccount_id = "${id}"`),
  );
  useAccount();
  done("účet Cloudflare zapsaný do " + CONFIG);
}

function database() {
  if (setting("database_id")) return;
  account();
  const name = setting("database_name");
  const find = () =>
    json(
      wrangler(["d1", "list", "--json"], {
        help: "Zkontroluj přihlášení přes npx wrangler whoami.",
      }),
    ).find((d) => d.name === name)?.uuid;
  let id = find();
  // Stejné jméno může patřit jinému hubu, nasazení by ho přepsalo.
  if (id && !args.includes("--obnovit")) {
    stop(
      `Databáze ${name} už na účtu je. Je-li to tvůj dřívější hub, spusť npm run instalace -- --obnovit. Jinak zvol jiné jméno: npm run instalace -- --nazev=muj-hub`,
    );
  }
  if ((!id || !args.includes("--obnovit")) && workerExists(setting("name"))) {
    if (!id && args.includes("--obnovit")) stop("K této službě se nenašla původní databáze. Ověř účet a název hubu.");
    stop(
      `Worker ${setting("name")} už na účtu běží a nasazení by ho přepsalo. Zvol jiné jméno: npm run instalace -- --nazev=muj-hub. Je-li to tvůj dřívější hub, použij --obnovit.`,
    );
  }
  if (!id) {
    wrangler(["d1", "create", name]);
    id = find();
  }
  if (!/^[0-9a-f-]{36}$/.test(id ?? "")) stop(`Databáze ${name} se po založení nenašla.`);
  setSetting("database_id", id);
  done(`databáze ${name} připravená`);
}

const localKey = (key) => new RegExp(`^${key}="?([a-zA-Z0-9_-]+)"?$`, "m").exec(read(LOCAL))?.[1];

function ensureToken(key, secrets) {
  const found = localKey(key);
  const rotate = args.includes("--obnovit-klic=" + key);
  if (secrets.has(key) && !rotate) {
    if (!found) console.warn(`${key} už existuje na účtu. Bez výslovného --obnovit-klic=${key} ho nezměním.`);
    return;
  }
  const token = (!rotate && found) || randomBytes(32).toString("base64url");
  if (token.length < 32 || ["READ_TOKEN", "WRITE_TOKEN", "MCP_TOKEN"].some((k) => k !== key && localKey(k) === token))
    stop("Každá role musí mít vlastní náhodný klíč o 32 nebo více znacích.");
  if (!args.includes("--mistni")) wrangler(["secret", "put", key], { input: token });
  const old = read(LOCAL)
    .split("\n")
    .filter((l) => !l.startsWith(key + "="))
    .join("\n")
    .trimEnd();
  writeFileSync(LOCAL, (old ? old + "\n" : "") + key + "=" + token + "\n", { mode: 0o600 });
  chmodSync(LOCAL, 0o600);
  secrets.add(key);
  done(key + " uložený");
}
function showLinks(sites) {
  const cf =
    args.includes("--ucet") && existsSync("cloudflare.json")
      ? parseCf(read("cloudflare.json"), new Set(sites.map((s) => s.id)))
      : undefined;
  const billing = setting("GITHUB_BILLING_ACCOUNT").split("/");
  const lines = permissions(args, sites, setting("REGISTRY_REPO").split("/")[0], cf, {
    definitions: setting("GITHUB_OWNER"),
    billingOwner: billing[1],
    billingType: billing[0],
  });
  if (lines.length) console.log("\n" + lines.join("\n"));
  if (mode === "pristupy" && !args.includes("--ai"))
    console.log("Volitelné předvyplnění klíče pro statistiky AI robotů získáš příkazem npm run pristupy -- --ai.");
}
async function inspect(start = false, strict = false) {
  if (!setting("HUB_URL")) return;
  try {
    const token = start ? localKey("WRITE_TOKEN") : localKey("READ_TOKEN");
    const read = () => inspectHub({ url: setting("HUB_URL"), name: setting("name"), token, start });
    let result;
    try {
      result = await read();
    } catch (e) {
      if (!start || !interactive() || !/HTTP 429\b/.test(e.message)) throw e;
      console.log("Hub dovolí ověření jednou za minutu, chvíli počkám.");
      await new Promise((resolve) => setTimeout(resolve, 61_000));
      result = await read();
    }
    const labels = {
      off: "vypnuto",
      ok: "měření proběhlo",
      partial: "neúplné údaje",
      waiting: "čeká na první běh",
      error: "chyba",
      late: "zpoždění",
      empty: "bez dat",
      expiring: "končí platnost",
      expired: "klíč vypršel",
    };
    let issue = false;
    for (const c of result.items.filter((c) => c.state !== "off")) {
      const bad = ["error", "expired", "partial", "late", "empty"].includes(c.state);
      issue ||= bad;
      console.log(`${c.label} · ${labels[c.state]}${bad ? " — " + c.action : ""}`);
    }
    for (const c of result.sources.filter((c) => !["ok", "off"].includes(c.state))) {
      issue ||= ["error", "late", "partial"].includes(c.state);
      console.log(`  ${c.name} · ${c.source} · ${labels[c.state]} · ${c.missing || c.last_error || c.action}`);
    }
    if (issue && strict) process.exitCode = 1;
  } catch (e) {
    console.warn("Čtení dat se nepodařilo potvrdit. " + e.message);
    if (strict) process.exitCode = 1;
  }
}

/** Příkaz, jehož neúspěch není konec instalace. Uživatel dostane další krok, ne výpis Wrangleru. */
function attempt(...argv) {
  const r = spawnSync(process.execPath, wranglerArgs(argv), {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  return { ok: r.status === 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hasBinding = () => /^\s*\[\[send_email\]\]/m.test(read(CONFIG));

const CHANNELS = { email: "e-mail", slack: "Slack", discord: "Discord", telegram: "Telegram" };
/** Hub pošle zkušební zprávu stejnou cestou, jakou posílá upozornění. Vrátí, zda ji služby přijaly. */
async function testMessage() {
  for (;;) {
    console.log("\nPosílám zkušební zprávu.");
    let results,
      problem = "";
    try {
      results = await testHub({ url: setting("HUB_URL"), name: setting("name"), token: localKey("WRITE_TOKEN") });
      // Nový klíč nebo vazba se v síti Cloudflare projeví až po chvíli.
      if (!results.length) problem = "Hub o novém nastavení zatím neví.";
    } catch (e) {
      problem = e.message;
    }
    for (const r of results ?? []) {
      if (r.ok) done(`${CHANNELS[r.channel] ?? r.channel}: zpráva odeslaná`);
      else console.log(`! ${CHANNELS[r.channel] ?? r.channel}: ${testAdvice(String(r.error ?? ""))}`);
    }
    if (problem) console.log("! " + problem);
    if (results?.length && results.every((r) => r.ok)) {
      if (yes("Přišla ti?", true)) return true;
      console.log("Podívej se do spamu. Doručení může pár minut trvat.");
    }
    if (!yes("Zkusit to znovu?", true)) {
      console.log("! Upozornění nejsou ověřená. Zkoušku zopakuješ přes npm run pruvodce.");
      process.exitCode = 1;
      return false;
    }
    console.log("Chvíli počkám.");
    await pause(21_000); // hub dovolí jednu zkoušku za 20 sekund
  }
}
function testAdvice(error) {
  const code = /\bE_[A-Z_]+\b/.exec(error)?.[0] ?? "";
  // Cloudflare tak hlásí nepropsané DNS nové domény i odmítnutí serverem příjemce.
  if (code === "E_DELIVERY_FAILED")
    return `zprávu se nepodařilo doručit. U nové domény Cloudflare ještě připravuje DNS, bývá to do 15 minut. Jinak ji odmítl server příjemce, zkus jinou adresu (${code}).`;
  if (/^E_(?:SENDER|EMAIL_SENDING_NOT_READY)/.test(code))
    return `Cloudflare doménu ještě připravuje, bývá to do 15 minut (${code}).`;
  if (code === "E_RECIPIENT_SUPPRESSED")
    return `Cloudflare příjemce zablokoval, dřívější zprávy se vracely. Odblokuješ ho v části Email Service (${code}).`;
  if (/^E_RECIPIENT/.test(code)) return `příjemce ještě nepotvrdil adresu ve zprávě od Cloudflare (${code}).`;
  return error || "odeslání selhalo.";
}

/** Upozornění přes Cloudflare Email Service. Vrátí false, když uživatel skončí dřív, než se něco uloží. */
async function cloudflareEmail(names) {
  const viaResend = names.has("RESEND_API_KEY");
  if (viaResend && !yes("\nHub teď posílá e-maily přes Resend. Přejít na Cloudflare?", false)) return false;
  // Nastavení končí nasazením, rozpracovaný seznam webů se přitom nesmí dostat do provozu.
  await check();
  let me = whoami();
  const rights = me?.tokenPermissions;
  // Přihlášení ze starší verze Wrangleru práva k e-mailům nemá.
  if (Array.isArray(rights) && !["email_routing:write", "email_sending:write"].every((r) => rights.includes(r))) {
    console.log("\nTvoje přihlášení ke Cloudflare nemá práva k e-mailům. Přihlas se znovu, otevře se prohlížeč.");
    if (!wranglerInTerminal("login")) stop("Přihlášení ke Cloudflare se nepovedlo. Spusť npm run pruvodce znovu.");
    me = whoami();
  }

  const preset = typeof me?.email === "string" ? me.email : "";
  let to;
  while (!to) {
    const answer = question(`\nKam mají upozornění chodit?${preset ? ` Enter = ${preset}` : ""}: `).trim();
    if (!answer && !preset) return false;
    try {
      to = emailsFromInput(answer || preset);
    } catch (e) {
      console.log(e.message);
    }
  }

  let domain;
  while (!domain) {
    const answer = question("Tvoje doména s DNS u Cloudflare, například mojedomena.cz (Enter = zpět): ").trim();
    if (!answer) return false;
    let wanted;
    try {
      wanted = senderDomain(answer);
    } catch (e) {
      console.log(e.message);
      continue;
    }
    if (!attempt("email", "sending", "settings", wanted).ok) {
      console.log(`\nE-maily budou chodit z adresy hub@${wanted}.`);
      console.log("Cloudflare kvůli tomu přidá pár DNS záznamů jen pod tuto subdoménu. Tvoje ostatní pošta se nezmění.");
      if (!yes("Pokračovat?", true)) return false;
      const enabled = attempt("email", "sending", "enable", wanted);
      if (!enabled.ok) {
        console.log(
          /could not find a zone/i.test(enabled.output)
            ? "Tuhle doménu na účtu Cloudflare nevidím. Zkontroluj ji, nebo se vrať a vyber upozornění do chatu."
            : "Cloudflare odesílání z domény nezapnul:\n" + enabled.output.trim().slice(0, 1500),
        );
        continue;
      }
    }
    domain = wanted;
    done(`odesílání z ${domain} zapnuté`);
  }

  if (!confirmAddresses(to)) return false;
  if (viaResend && !(await provenByWrangler("hub@" + domain, to))) return false;

  addBinding();
  wrangler(["d1", "migrations", "apply", "DB", "--remote"], { input: "" });
  deploy();
  for (const [name, value] of [
    ["ALERT_EMAIL_FROM", "hub@" + domain],
    ["ALERT_EMAIL_TO", to.join(",")],
  ]) {
    wrangler(["secret", "put", name], { input: value });
    names.add(name);
  }
  // Resend má v hubu přednost, zbylý klíč by nové nastavení obešel.
  if (viaResend) {
    wrangler(["secret", "delete", "RESEND_API_KEY"], { input: "" });
    names.delete("RESEND_API_KEY");
  }
  done("e-maily nastavené");
  await testMessage();
  return true;
}

function addBinding() {
  if (hasBinding()) return;
  writeFileSync(
    CONFIG,
    read(CONFIG).trimEnd() + '\n\n# E-maily přes Cloudflare Email Service.\n[[send_email]]\nname = "EMAIL"\n',
  );
}
/** Dokud Cloudflare zprávu nepřijme, zůstává v hubu funkční Resend beze změny. */
async function provenByWrangler(from, to) {
  for (;;) {
    const text = "Zkouška před přechodem z Resendu na Cloudflare.";
    const sent = attempt(
      ...["email", "sending", "send", "--from", from, "--to", ...to],
      ...["--subject", "ops-hub: zkouška Cloudflare", "--text", text],
    );
    if (sent.ok && yes("Cloudflare zkušební zprávu přijal. Přišla ti?", true)) return true;
    if (!sent.ok)
      console.log("! Cloudflare zprávu odmítl, doménu může připravovat až 15 minut:\n" + sent.output.trim().slice(0, 1500));
    if (!yes("Zkusit to znovu?", true)) {
      console.log("Hub dál posílá přes Resend. Přechod dokončíš přes npm run pruvodce.");
      return false;
    }
    await pause(5000);
  }
}

/** Cloudflare posílá zdarma jen na adresy, které jejich majitel potvrdil. */
function confirmAddresses(to) {
  const waiting = () => {
    const list = attempt("email", "routing", "addresses", "list");
    if (!list.ok) return null;
    const states = addressStates(list.output);
    return to.map((a) => [a, states.get(a.toLowerCase())]).filter(([, verified]) => !verified);
  };
  for (const [address, state] of waiting() ?? to.map((a) => [a])) {
    if (state === undefined) {
      const created = attempt("email", "routing", "addresses", "create", address);
      if (!created.ok) console.log(`! ${address} se nepodařilo přidat:\n${created.output.trim().slice(0, 1500)}`);
    }
  }
  for (;;) {
    const left = waiting();
    if (left && !left.length) {
      done("adresa potvrzená");
      return true;
    }
    if (left) console.log(`\nNa potvrzení čeká: ${left.map(([a]) => a).join(", ")}`);
    else console.log("\nStav adres se nepodařilo zjistit.");
    console.log("Otevři zprávu od Cloudflare a potvrď v ní adresu. Může být i ve spamu.");
    const answer = question("Potom stiskni Enter (konec = dokončit později): ").trim().toLowerCase();
    if (answer === "konec") {
      console.log("E-maily zatím nejsou zapnuté. Dokončíš je přes npm run pruvodce.");
      return false;
    }
  }
}

const deploy = () =>
  /https:\/\/[a-z0-9.-]+\.workers\.dev/.exec(
    wrangler(["deploy"], {
      show: true,
      help: "Novému účtu Cloudflare může chybět adresa workers.dev, založíš ji v dashboardu v části Workers.",
      recover: (output) => {
        if (!interactive() || !/register a workers\.dev subdomain/i.test(output)) return false;
        console.log(
          "\nTvůj účet ještě nemá adresu workers.dev. Wrangler se na ni teď zeptá anglicky.\nOdpověz y, napiš krátké jméno bez diakritiky (bude v adrese hubu) a znovu potvrď y.\n",
        );
        return wranglerInTerminal("deploy");
      },
    }),
  )?.[0];

async function publish(sites) {
  if (setting("REGISTRY_PATH")) stop("Tahle kopie se nasazuje přes npm run deploy.");
  if (!setting("database_id")) stop("Hub ještě není založený, spusť npm run instalace.");
  wrangler(["d1", "migrations", "apply", "DB", "--remote"], { input: "" });
  done("databáze je aktuální");
  const url = deploy();
  if (url && !setting("HUB_URL")) {
    setSetting("HUB_URL", url);
    deploy(); // podruhé, aby adresu znal i hub a dával ji do e-mailů
  }
  const secrets = new Set(json(wrangler(["secret", "list", "--format", "json"])).map((s) => s.name));
  // Obnova z čisté kopie: adresy na účtu zůstaly, ale vazba v novém wrangler.toml chybí.
  if (secrets.has("ALERT_EMAIL_FROM") && secrets.has("ALERT_EMAIL_TO") && !secrets.has("RESEND_API_KEY") && !hasBinding()) {
    addBinding();
    deploy();
    done("vazba pro e-maily obnovená");
  }
  for (const key of ["READ_TOKEN", "WRITE_TOKEN"]) ensureToken(key, secrets);
  if (args.includes("--mcp") || args.includes("--obnovit-klic=MCP_TOKEN")) ensureToken("MCP_TOKEN", secrets);
  if (args.includes("--ucet")) {
    wrangler(["secret", "put", "CF_CONFIG"], { input: JSON.stringify(JSON.parse(read("cloudflare.json"))) });
    secrets.add("CF_CONFIG");
  }
  for (const [flag, key] of [
    ["--ai", "CF_ANALYTICS_TOKEN"],
    ["--ucet", "CF_USAGE_TOKEN"],
    ["--definice", "GITHUB_DEFINITIONS_TOKEN"],
    ["--actions", "GITHUB_BILLING_TOKEN"],
    ["--naklady-cf", "CF_BILLING_TOKEN"],
    ["--naklady-vercel", "VERCEL_BILLING_TOKEN"],
    ["--railway", "RAILWAY_VIEW_TOKEN"],
  ]) {
    if (args.includes(flag) && !secrets.has(key)) {
      console.log("Zadej vytvořený klíč pro " + key);
      ask(process.execPath, wranglerArgs(["secret", "put", key]));
      secrets.add(key);
    }
  }

  const has = (...names) => names.every((n) => secrets.has(n));
  const email = has("ALERT_EMAIL_FROM", "ALERT_EMAIL_TO") && (has("RESEND_API_KEY") || hasBinding());
  const chat = has("SLACK_WEBHOOK") || has("DISCORD_WEBHOOK") || has("TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID");
  const features = [
    ["e-maily s upozorněním a denní souhrn", email],
    ["upozornění do chatu", chat],
    ["definice kontrol", has("GITHUB_DEFINITIONS_TOKEN")],
    ["registrace domén", setting("DOMAINS_ENABLED") === "1"],
    ["výdaje za GitHub", has("GITHUB_BILLING_TOKEN") && !!setting("GITHUB_BILLING_ACCOUNT")],
    ["výdaje za Cloudflare", has("CF_BILLING_TOKEN") && !!setting("CF_BILLING_ACCOUNT")],
    ["výdaje za Vercel", has("VERCEL_BILLING_TOKEN") && !!setting("VERCEL_BILLING_TEAM")],
    ["spotřeba Railway", has("RAILWAY_VIEW_TOKEN") && !!setting("RAILWAY_WORKSPACE")],
    ["měření účtu Cloudflare", has("CF_USAGE_TOKEN", "CF_CONFIG")],
    ["AI roboti (weby na Cloudflare)", has("CF_ANALYTICS_TOKEN")],
    ["návštěvnost z Google Analytics", has("GOOGLE_SA_JSON")],
    ["návštěvnost z Matoma", has("MATOMO_TOKEN") && !!setting("MATOMO_URL")],
    ["zranitelnosti v závislostech", has("GITHUB_TOKEN") && !!setting("REGISTRY_REPO")],
    ["hlídání samotného hubu", has("HEARTBEAT_URL")],
  ];
  const on = features.filter((f) => f[1]);
  if (on.length) console.log("\nNastavené klíče (výsledek měření uvádíme zvlášť)");
  for (const [label] of on) console.log(`  ✓ ${label}`);
  if (sites.some((s) => s.ga4_property) && !has("GOOGLE_SA_JSON"))
    console.log(`! V ${SITES} je ga4_property, ale chybí GOOGLE_SA_JSON.`);
  if (sites.some((s) => s.matomo_site_id) && !(has("MATOMO_TOKEN") && setting("MATOMO_URL")))
    console.log(`! V ${SITES} je matomo_site_id, ale chybí MATOMO_TOKEN nebo MATOMO_URL.`);
  console.log(`\nHub běží na ${setting("HUB_URL") || url || "adrese z výpisu výše"}`);
  console.log(`Přihlašovací klíč je v souboru ${LOCAL}: READ_TOKEN pro čtení, WRITE_TOKEN pro správu nálezů.`);
  if (on.length < features.length) console.log("Další služby zapneš přes npm run pruvodce, podrobnosti má NAVOD.md.");
  if (url && url === setting("HUB_URL")) await inspect(true);
  else console.log("Ověř měření v hubu po přihlášení. Nasazení nepotvrdilo stejnou adresu workers.dev.");
  return email || chat;
}

const SILENT = "! Hub na výpadek zatím neupozorní. Zapneš to přes npm run pruvodce.";
/** Bez upozornění je hub jen stránka, na kterou se musíš chodit dívat. */
async function firstChannel() {
  console.log("\nZbývá nastavit, kam ti hub napíše, když web spadne.");
  const byEmail = yes("Máš doménu s DNS u Cloudflare? Upozornění pak přijdou e-mailem a zdarma.", true);
  if (!(await pruvodce(byEmail ? "email" : "chat"))) console.log("\n" + SILENT);
}

async function pruvodce(only) {
  if (setting("REGISTRY_PATH")) stop("Tahle kopie se nastavuje ručně.");
  if (!setting("database_id")) stop("Nejdřív nainstaluj hub: npm run instalace");
  if (!interactive()) stop("Průvodce se ptá na otázky, spusť ho přímo v terminálu.");
  const config = read(CONFIG);
  account();
  if (!json(wrangler(["d1", "list", "--json"])).some((d) => d.uuid === setting("database_id"))) {
    writeFileSync(CONFIG, config);
    stop(
      "Na tomto účtu Cloudflare databáze hubu není. Zkontroluj přihlášení a CLOUDFLARE_ACCOUNT_ID, klíče by skončily jinde.",
    );
  }
  const names = new Set(json(wrangler(["secret", "list", "--format", "json"])).map((s) => s.name));
  const ui = {
    question,
    yes,
    hasSecret: (name) => names.has(name),
    putSecret: (name) => {
      ask(process.execPath, wranglerArgs(["secret", "put", name]));
      names.add(name);
    },
    pipeSecret: (name, value) => {
      wrangler(["secret", "put", name], { input: value });
      names.add(name);
      done(name + " uložený");
    },
    readSites: () => read(SITES),
    writeSites: (text) => writeFileSync(SITES, text),
    cloudflareEmail: () => cloudflareEmail(names),
    testMessage,
  };
  const result = await guide(ui, only);
  if (result.publish) await publish(await check());
  else if (result.changed && !only) {
    console.log("\nOvěřuji, že hub s novými klíči čte data.");
    await inspect(true);
  }
  return result.changed;
}

/** Program mimo wrangler. `quiet` vrací celý výsledek, jinak chyba zastaví běh. */
function run(cmd, argv, { cwd, quiet = false, help = "" } = {}) {
  const r = spawnSync(cmd, argv, { cwd, encoding: "utf8" });
  if (r.error?.code === "ENOENT")
    stop(
      `Chybí program ${cmd}. ${cmd === "gh" ? "Nainstaluj GitHub CLI z https://cli.github.com a přihlas se: gh auth login" : ""}`,
    );
  if (quiet) return r;
  if (r.status !== 0)
    stop(
      `Nepovedlo se: ${cmd} ${argv
        .filter((a) => !a.startsWith("credential"))
        .slice(0, 4)
        .join(" ")}\n${r.stderr}${help}`,
    );
  return r.stdout.trim();
}
/** Zeptá se na tajnou hodnotu přímo v terminálu, tenhle skript ji nevidí. */
function ask(cmd, argv) {
  if (!isTerminal(0))
    stop(
      `Zadání klíče potřebuje terminál. Spusť ručně: ${cmd === process.execPath ? "npx wrangler" : cmd} ${argv.filter((a) => !a.endsWith(".js")).join(" ")}`,
    );
  // Wrangler i gh skryjí vstup až po startu. Předčasně vložený klíč by do té doby zůstal vidět.
  const stty = (value) =>
    process.platform !== "win32" && spawnSync("stty", [value], { stdio: ["inherit", "ignore", "ignore"] });
  const restore = () => stty("echo");
  const wait = () => {}; // Ctrl+C ukončí jen zadávání, viditelnost vstupu vrátíme vždy
  process.on("SIGINT", wait);
  process.once("exit", restore);
  stty("-echo");
  console.log("Počkej na výzvu níž, vlož hodnotu a potvrď Enterem. Při psaní se nezobrazuje.");
  const { status } = spawnSync(cmd, argv, { stdio: "inherit" });
  restore();
  process.off("exit", restore);
  process.off("SIGINT", wait);
  if (status !== 0) stop("Klíč se neuložil, spusť příkaz znovu.");
}

/**
 * Hlídání zranitelností běží v GitHub Actions ve vlastním soukromém repozitáři uživatele. Hub k hlášením přístup
 * nemá, čte jen výsledek. Seznam webů zůstává jediný: inventory.yml se vytváří z weby.yml.
 */
async function security(sites) {
  const { securityInventory } = await import("../src/registry.ts");
  if (setting("REGISTRY_PATH")) stop("Tahle kopie už hlídání má.");
  if (!setting("database_id")) stop("Nejdřív nainstaluj hub: npm run instalace");
  const watched = sites.filter((s) => s.repo);
  if (!watched.length)
    stop(`V ${SITES} nemá žádný web pole repo. Doplň ke každému webu název jeho repozitáře na GitHubu.`);

  if (process.env.GH_HOST && process.env.GH_HOST !== "github.com") stop("Tento instalátor pracuje pouze s github.com.");
  let bundle, inventory;
  try {
    inventory = securityInventory(watched);
    bundle = watcherFiles();
  } catch (e) {
    stop(e.message);
  }
  const login = run("gh", ["api", "user", "--jq", ".login"], { help: "Nejsi-li přihlášený: gh auth login" });
  const chosen = args.find((a) => a.startsWith("--repo="))?.slice(7);
  const repo = chosen
    ? chosen.includes("/")
      ? chosen
      : `${login}/${chosen}`
    : setting("REGISTRY_REPO") || `${login}/${setting("name")}-bezpecnost`;
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) stop("Název repozitáře má tvar ucet/nazev.");
  if (repo.split("/")[0] !== login) stop(`Hlídání umí jen repozitáře osobního účtu, tedy ${login}.`);
  const names = [...new Set(watched.map((s) => s.repo))];
  // GitHub velikost písmen nerozlišuje, hlídač a hub ano. Přejmenované repo vrátí pod novým jménem.
  const wrong = names
    .map((r) => [r, run("gh", ["api", `repos/${login}/${r}`, "--jq", ".name"], { quiet: true })])
    .map(([r, x]) =>
      x.status !== 0
        ? `${r} na účtu ${login} není`
        : x.stdout.trim() !== r
          ? `${r} se jmenuje ${x.stdout.trim()}`
          : null,
    )
    .filter(Boolean);
  if (wrong.length) stop(`Oprav pole repo ve ${SITES}: ${wrong.join(", ")}.`);

  if (names.some((name) => name.toLowerCase() === repo.split("/")[1].toLowerCase()))
    stop("Pro výsledek hlídání zvol samostatný soukromý repozitář.");
  const verifyRepository = () =>
    run(
      "gh",
      [
        "api",
        `repos/${repo}`,
        "--jq",
        "{name:.full_name, private:.private, branch:.default_branch, fork:.fork, archived:.archived}",
      ],
      { quiet: true },
    );
  let found = verifyRepository();
  if (found.status !== 0 && !/HTTP 404/.test(found.stderr)) stop(`Nejde ověřit repozitář ${repo}:\n${found.stderr}`);
  if (found.status !== 0) {
    run("gh", ["repo", "create", repo, "--private", "--description", "Hlídání zranitelností pro ops-hub"]);
    done(`soukromý repozitář ${repo} založený`);
    found = verifyRepository();
  }
  if (found.status !== 0) stop("Nepodařilo se potvrdit přístup k novému soukromému repozitáři.");
  const target = JSON.parse(found.stdout);
  if (target.name !== repo || target.private !== true || target.fork !== false || target.archived !== false)
    stop(
      `Ověř, že ${repo} je tvůj samostatný soukromý repozitář bez přejmenování a archivace. Jiný zvol přes --repo=.`,
    );
  if (typeof target.branch !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(target.branch))
    stop("Nelze ověřit výchozí větev repozitáře hlídače.");

  const dir = mkdtempSync(join(tmpdir(), "ops-hub-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  {
    // Přihlášení z gh, aby nezáleželo na nastavení gitu.
    const git = (...a) =>
      run(
        "git",
        [
          "-c",
          "credential.helper=",
          "-c",
          "credential.helper=!gh auth git-credential",
          "-c",
          "http.followRedirects=false",
          ...a,
        ],
        {
          cwd: dir,
          help: "Když GitHub odmítne soubor workflow, spusť: gh auth refresh -s workflow",
        },
      );
    git("clone", "-q", `https://github.com/${repo}.git`, ".");
    const empty = run("git", ["rev-parse", "--verify", "HEAD"], { cwd: dir, quiet: true }).status !== 0;
    if (empty ? git("ls-remote", "--heads", "origin") : git("symbolic-ref", "--short", "HEAD") !== target.branch)
      stop("Zkontroluj výchozí větev repozitáře. Do jiné větve nelze uložit výsledky hlídání.");
    let files;
    try {
      files = prepareWatcher(dir, bundle, setting("database_id"), inventory, empty);
    } catch (e) {
      stop(e.message);
    }
    git("add", "--", ...files);
    if (git("status", "--porcelain")) {
      git(
        "-c",
        "user.name=ops-hub",
        "-c",
        `user.email=${login}@users.noreply.github.com`,
        "commit",
        "-qm",
        "Aktualizace z ops-hubu",
      );
      git("push", "-q", "origin", "HEAD:refs/heads/" + target.branch);
    }
  }
  cleanup.pop()();
  done(`${repo} je aktuální, hlídaných repozitářů: ${names.length}`);

  if (!JSON.parse(run("gh", ["secret", "list", "-R", repo, "--json", "name"])).some((s) => s.name === "SW_GH_TOKEN")) {
    console.log(`\nTeď klíč pro hlídání ${githubLink(login, "watch")}
  Repository access: Only select repositories → ${names.join(", ")}
  Permissions: Dependabot alerts → Read-only, Contents → Read-only
Vlož ho sem, uloží se jen do ${repo}:`);
    ask("gh", ["secret", "set", "SW_GH_TOKEN", "-R", repo]);
  }
  const secrets = json(wrangler(["secret", "list", "--format", "json"])).map((s) => s.name);
  const before = setting("REGISTRY_REPO"); // klíč platí jen pro jeden repozitář
  if (!secrets.includes("GITHUB_TOKEN") || (before && before !== repo)) {
    console.log(`\nA druhý klíč pro hub ${githubLink(login, "summary")}
  Repository access: Only select repositories → ${repo}
  Permissions: Contents → Read-only`);
    ask(process.execPath, wranglerArgs(["secret", "put", "GITHUB_TOKEN"]));
  }
  setSetting("REGISTRY_REPO", repo);
  if (setting("REGISTRY_REPO") !== repo)
    stop(`Do ${CONFIG} pod [vars] doplň řádek REGISTRY_REPO = "${repo}" a spusť příkaz znovu.`);
  run("gh", ["workflow", "run", "watch.yml", "-R", repo]);
  done("první běh hlídání spuštěný, trvá několik minut");
  console.log(`\nZbývá nasadit hub: npm run vydat\nPrůběh hlídání: https://github.com/${repo}/actions`);
}

function localInstall() {
  wrangler(["d1", "migrations", "apply", "DB", "--local"], { input: "" });
  wrangler(["deploy", "--dry-run", "--outdir", ".wrangler/ukazka"], { input: "" });
  for (const key of ["READ_TOKEN", "WRITE_TOKEN", ...(args.includes("--mcp") ? ["MCP_TOKEN"] : [])])
    ensureToken(key, new Set(localKey(key) ? [key] : []));
  done("Místní instalace je připravena. Spusť npm run dev a otevři zobrazenou adresu.");
}
function checkLocalKeys() {
  const keys = ["READ_TOKEN", "WRITE_TOKEN", "MCP_TOKEN"];
  const taken = new Set();
  for (const key of keys) {
    const count = read(LOCAL)
      .split(/\r?\n/)
      .filter((l) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`).test(l)).length;
    if (!count || (args.includes("--obnovit-klic=" + key) && count === 1)) continue;
    const value = localKey(key);
    if (count !== 1 || !value || value.length < 32 || taken.has(value))
      stop(
        "Nesprávné, krátké nebo duplicitní klíče v .dev.vars. Každá role musí mít vlastní náhodný klíč o 32 nebo více znacích.",
      );
    taken.add(value);
  }
}
useAccount();
if (mode === "instalace" || mode === "vydat") checkLocalKeys();
if (mode === "pristupy")
  showLinks(existsSync(SITES) ? (await import("../src/registry.ts")).parseSites(read(SITES)) : []);
else if (mode === "kontrola") {
  await check();
  await inspect(args.includes("--nacist"), true);
} else if (mode === "bezpecnost") await security(await check());
else if (mode === "pruvodce") await pruvodce();
else if (mode === "vydat") {
  const sites = await check();
  showLinks(sites);
  await publish(sites);
} else if (mode === "instalace") {
  install();
  if (args.includes("--domeny")) setSetting("DOMAINS_ENABLED", "1");
  const sites = await check();
  showLinks(sites);
  if (args.includes("--mistni")) localInstall();
  else {
    const first = !setting("database_id");
    database();
    const informs = await publish(sites);
    const asks = interactive() && !args.some((a) => a.startsWith("--weby="));
    if (!informs) {
      if (asks) await firstChannel();
      else console.log(SILENT);
    }
    if (first && asks && yes("\nHub je nainstalovaný. Chceš teď zapnout něco dalšího?", false)) await pruvodce();
  }
} else stop("Použití: npm run instalace | pruvodce | kontrola | vydat | bezpecnost");
