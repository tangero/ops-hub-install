import { parseDocument } from "yaml";
import { parseSites, slug } from "../src/registry.ts";

export function pinIds(text) {
  const sites = parseSites(text);
  const doc = parseDocument(text);
  let changed = false;
  for (const [index, s] of sites.entries())
    if (!doc.hasIn(["weby", index, "id"])) {
      doc.setIn(["weby", index, "id"], s.id);
      changed = true;
    }
  if (!changed) return text;
  const next = doc.toString({ lineWidth: 0 });
  if (JSON.stringify(parseSites(next)) !== JSON.stringify(sites))
    throw new Error("Seznam webů nelze beze změny doplnit. Zapiš ke každému webu id ručně.");
  return next;
}

/** Domény zadané v terminálu → obsah weby.yml. Adresa s cestou se zachová v poli url. */
export function sitesFromInput(text) {
  const sites = new Map();
  for (const raw of text.split(/[\s,;]+/).filter(Boolean)) {
    const value = raw.replace(/^https?:\/\//i, "");
    const host = value.split("/")[0].toLowerCase();
    if (!/^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u.test(host) || !URL.canParse("https://" + value))
      throw new Error(`„${raw}“ není doména. Napiš ji například jako mujweb.cz.`);
    const path = value.slice(host.length);
    if (/[?#]/.test(path)) throw new Error(`U „${host}“ vynech část adresy za otazníkem nebo mřížkou.`);
    if (sites.has(host)) throw new Error(`Web ${host} je v seznamu dvakrát.`);
    sites.set(host, path.length > 1 ? "https://" + host + path : null);
  }
  if (!sites.size) throw new Error("Zadej aspoň jednu doménu.");
  // firma.cz a firma.eu by dostaly stejné id, taková dvojice ho má podle celé domény.
  const ids = [...sites.keys()].map(slug);
  const items = [...sites].map(([host, url], i) => {
    const shared = ids.indexOf(ids[i]) !== ids.lastIndexOf(ids[i]);
    return [
      `  - name: ${JSON.stringify(host)}\n`,
      shared ? `    id: ${host.replace(/[^a-z0-9]+/g, "-")}\n` : "",
      url ? `    url: ${JSON.stringify(url)}\n` : "",
    ].join("");
  });
  const result =
    "# Weby, které má hub hlídat. Další přidej stejně a spusť: npm run vydat\n# Všechna nepovinná pole ukazuje weby.example.yml.\nweby:\n" +
    items.join("");
  parseSites(result);
  return result;
}

export function githubLink(owner, kind) {
  const u = new URL("https://github.com/settings/personal-access-tokens/new");
  if (owner) u.searchParams.set("target_name", owner);
  if (kind === "user-billing" || kind === "org-billing") {
    u.searchParams.set("name", "Ops hub Actions");
    u.searchParams.set(kind === "user-billing" ? "plan" : "organization_administration", "read");
    return u.href;
  }
  u.searchParams.set("name", "Ops hub " + { watch: "Dependabot", summary: "souhrn", definitions: "definice" }[kind]);
  u.searchParams.set("contents", "read");
  if (kind === "watch") u.searchParams.set("vulnerability_alerts", "read");
  return u.href;
}
/** Jediný klíč pro kopii z tlačítka. Odkaz je i ve formuláři tlačítka (package.json) a v README. */
export const buttonFeatures = ["account", "usage", "workers", "pages", "ai", "dns", "certificates"];
const switches = {
  account: ["account_settings"],
  ai: ["zone", "analytics"],
  usage: ["account_analytics"],
  workers: ["workers_scripts"],
  pages: ["page"],
  bots: ["zone", "bot_management"],
  dns: ["zone", "dns"],
  certificates: ["zone", "ssl_and_certificates"],
  access: ["access"],
  d1: ["d1"],
  r2: ["workers_r2"],
};
export function cloudflareLink(features = ["ai"], scope = {}) {
  for (const id of [scope.account, scope.zone])
    if (id !== undefined && !/^[a-f0-9]{32}$/.test(id)) throw new Error("Neplatné ID účtu nebo zóny.");
  const keys = new Set();
  for (const name of features) {
    if (!Object.hasOwn(switches, name)) throw new Error("Neznámá volba oprávnění");
    for (const k of switches[name]) keys.add(k);
  }
  const u = new URL("https://dash.cloudflare.com/profile/api-tokens");
  u.searchParams.set("permissionGroupKeys", JSON.stringify([...keys].map((key) => ({ key, type: "read" }))));
  u.searchParams.set("accountId", scope.account ?? "*");
  // Formulář Cloudflare může předvolbu zóny ignorovat. Výběr se ověřuje v souhrnu.
  if (keys.has("zone")) u.searchParams.set("zoneId", scope.zone ?? "all");
  u.searchParams.set("name", features.includes("account") ? "Ops hub" : features.includes("ai") ? "Ops hub AI" : "Ops hub provoz");
  return u.href.replaceAll("+", "%20");
}

export function permissions(args, sites, owner = "", cf, options = {}) {
  if (cf && args.includes("--ucet")) {
    const zones = cf.zones ?? [];
    args = [...args];
    if (cf.access) args.push("--access");
    if (cf.workers?.length || zones.some((z) => z.dns)) args.push("--workers");
    if (cf.pages?.length || zones.some((z) => z.dns)) args.push("--pages");
    for (const key of ["dns", "certificates", "bots"]) if (zones.some((z) => z[key])) args.push("--" + key);
  }
  if (args.includes("--dns")) args = [...args, "--pages", "--workers"];
  const lines = [];
  if (args.includes("--ai")) lines.push("Cloudflare pro AI roboty · CF_ANALYTICS_TOKEN", cloudflareLink());
  const features = Object.keys(switches).filter((k) => k !== "ai" && args.includes("--" + k));
  if (args.includes("--ucet") && !features.includes("usage")) features.push("usage");
  const zones = (cf?.zones ?? []).filter((z) => z.dns || z.certificates || z.bots);
  if (features.length)
    lines.push(
      "Cloudflare pro účet · CF_USAGE_TOKEN",
      cloudflareLink(features, { account: cf?.account, zone: zones.length === 1 ? zones[0].id : undefined }),
    );
  if (lines.length)
    lines.push(
      "Před vytvořením zvol jen požadovaný účet a sledované zóny. Zkontroluj všechna oprávnění, vždy jen pro čtení.",
    );
  if (args.includes("--ai") || features.some((key) => switches[key].includes("zone"))) {
    lines.push(
      "Pozor, i s ID zóny může být vybráno All zones. V Zone policy změň Resource type na Specific zone a vyber doménu. Další přidej přes Add more. V Continue to summary ověř výčet domén a jen Read.",
    );
    if (zones.length) lines.push("U klíče CF_USAGE_TOKEN vyber zóny pro " + zones.map((z) => z.host).join(", ") + ".");
  }
  if (args.includes("--pages")) lines.push("V souhrnu ověř Cloudflare Pages Read.");
  if (args.includes("--bots")) lines.push("V souhrnu ověř Bot Management Read.");
  if (args.includes("--naklady-cf")) lines.push(
    "CF_BILLING_TOKEN · samostatný klíč jen pro vybraný účet s Billing Read. Přístup k cenám je omezený.",
    "https://dash.cloudflare.com/profile/api-tokens",
  );
  if (args.includes("--naklady-vercel")) lines.push(
    "VERCEL_BILLING_TOKEN · přístup integrace pouze pro čtení Billing u jednoho týmu.",
    "https://vercel.com/docs/integrations/create-integration/vercel-api-integrations",
  );
  if (args.includes("--actions")) {
    const org = options.billingType ? options.billingType === "org" : args.includes("--organizace");
    lines.push(
      "Samostatný klíč k vyúčtování GitHubu · GITHUB_BILLING_TOKEN",
      githubLink(options.billingOwner || owner, org ? "org-billing" : "user-billing"),
    );
  }
  if (args.includes("--definice"))
    lines.push(
      "Čtení definic sledovaných repozitářů · GITHUB_DEFINITIONS_TOKEN",
      githubLink(options.definitions || owner, "definitions"),
    );
  if (sites.some((s) => s.repo))
    lines.push(
      "GitHub pro hlídač · SW_GH_TOKEN, jen sledované repozitáře",
      githubLink(owner, "watch"),
      "GitHub pro hub · GITHUB_TOKEN, jen soukromý repozitář se souhrnem",
      githubLink(owner, "summary"),
    );
  return lines;
}

/** Hodnoty z .dev.vars se neposílají na adresu uvedenou ve weby.yml a nesledují přesměrování. */
async function callHub({ url, name, token, path, post }, request) {
  const u = new URL(url);
  if (
    u.protocol !== "https:" ||
    u.port ||
    u.username ||
    u.password ||
    u.hostname.split(".").length !== 4 ||
    u.hostname.split(".")[0] !== name ||
    !u.hostname.endsWith(".workers.dev")
  )
    throw new Error("U vlastní domény použij záložku Měření po přihlášení.");
  if (!token) throw new Error("Pro ověření chybí místní přístupový klíč.");
  const headers = { Authorization: "Bearer " + token };
  if (post) Object.assign(headers, { "content-type": "application/json", "x-ops-hub": "1", Origin: u.origin });
  return request(u.origin + path, {
    method: post ? "POST" : "GET",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(90000),
    ...(post ? { body: "{}" } : {}),
  });
}

export async function inspectHub({ url, name, token, start = false }, request = fetch) {
  const path = start ? "/v1/verify" : "/v1/monitoring";
  const result = await callHub({ url, name, token, path, post: start }, request);
  if (!result.ok) throw new Error("Ověření připojení vrátilo HTTP " + result.status + ". Otevři Měření v hubu.");
  const data = await result.json();
  if (!Array.isArray(data?.items) || !Array.isArray(data?.sources)) throw new Error("Hub nevrátil přehled měření.");
  return data;
}

/** Hub pošle zkušební zprávu do všech zapnutých kanálů a vrátí výsledek každého z nich. */
export async function testHub({ url, name, token }, request = fetch) {
  const result = await callHub({ url, name, token, path: "/v1/notify-test", post: true }, request);
  if (!result.ok) throw new Error("Zkušební zpráva vrátila HTTP " + result.status + ".");
  const data = await result.json();
  if (!Array.isArray(data?.results)) throw new Error("Hub nevrátil výsledek zkušební zprávy.");
  return data.results;
}

const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,24}$/;
/** Adresy z odpovědi uživatele, bez opakování. */
export function emailsFromInput(text) {
  const list = [...new Set(text.split(/[\s,;]+/).filter(Boolean))];
  if (!list.length || list.length > 10 || list.some((a) => !EMAIL.test(a)))
    throw new Error("Napiš e-mailovou adresu, například jmeno@example.cz. Víc adres odděl čárkou.");
  return list;
}

/** E-maily chodí ze subdomény, aby nastavení Cloudflare neovlivnilo poštu na hlavní doméně. */
export function senderDomain(text) {
  const name = text
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/$/, "");
  if (name.length > 200 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,22}[a-z0-9]$/.test(name))
    throw new Error("Napiš jen doménu, například mojedomena.cz. Doménu s diakritikou napiš ve tvaru xn--…");
  return name.startsWith("ops-hub.") ? name : "ops-hub." + name;
}

/** Z tabulky Wrangleru vybere adresy, které jejich majitel už potvrdil. */
export function addressStates(output) {
  const states = new Map();
  for (const line of output.split(/\r?\n/)) {
    const cells = line.split("│").map((c) => c.trim());
    const at = cells.findIndex((c) => EMAIL.test(c));
    if (at >= 0) states.set(cells[at].toLowerCase(), /^\d{4}-\d\d-\d\dT/.test(cells[at + 1] ?? ""));
  }
  return states;
}

/** Záměna --mistni nebo překlep v názvu klíče nesmějí změnit cíl příkazu. */
export function checkFlags(mode, args, env = {}) {
  const links = [...Object.keys(switches), "actions", "organizace", "definice", "ucet", "railway", "naklady-cf", "naklady-vercel"];
  const deploy = [...links, "mcp", "obnovit-klic"];
  const modes = new Map([
    ["instalace", [...deploy, "weby", "mistni", "nazev", "obnovit", "nasadit", "domeny"]],
    ["vydat", deploy],
    ["kontrola", ["nacist"]],
    ["pristupy", links],
    ["pruvodce", []],
    ["bezpecnost", ["repo"]],
  ]);
  if (!modes.has(mode)) throw Error("Neznámý příkaz instalátoru.");
  if (["mistni", "nasadit", "weby"].some((name) => env["npm_config_" + name] !== undefined))
    throw Error("Za názvem příkazu použij oddělovač --, například npm run instalace -- --mistni.");
  const patterns = new Map([
    ["weby", /^\S{1,4000}$/],
    ["nazev", /^[a-z0-9](?:[a-z0-9-]{0,52}[a-z0-9])?$/],
    ["repo", /^(?:[a-zA-Z0-9-]+\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/],
    ["obnovit-klic", /^(?:WRITE_TOKEN|READ_TOKEN|MCP_TOKEN)$/],
  ]);
  const seen = new Set();
  for (const arg of args) {
    const m = /^--([a-z0-9-]+)(?:=(.*))?$/.exec(arg);
    const key = m?.[1],
      value = m?.[2],
      pattern = patterns.get(key);
    if (
      !m ||
      !modes.get(mode).includes(key) ||
      seen.has(key) ||
      (pattern ? !pattern.test(value ?? "") : value !== undefined)
    )
      throw Error(
        "Neznámá, opakovaná nebo neplatná volba. Pro " +
          mode +
          " lze použít " +
          modes
            .get(mode)
            .map((v) => "--" + v)
            .join(", ") +
          ".",
      );
    seen.add(key);
  }
  if (seen.has("mistni") && (seen.has("nasadit") || seen.has("obnovit")))
    throw Error("Volba --mistni se nesmí kombinovat s nasazením ani obnovou.");
}
