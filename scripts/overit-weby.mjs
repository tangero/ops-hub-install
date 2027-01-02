#!/usr/bin/env node
// Přidání a odebrání webu v prohlížeči proti hubu bez weby.yml. Místní D1, žádné skutečné klíče ani weby.
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
async function freePort() {
  const s = createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const { port } = s.address();
  s.close();
  return port;
}
const port = await freePort(),
  // Passkey potřebuje doménu, na samotné IP adrese ji prohlížeč nevytvoří.
  base = "http://localhost:" + port,
  temp = mkdtempSync(join(tmpdir(), "ops-hub-weby-")),
  output = process.env.SNIMKY ? resolve(process.env.SNIMKY) : temp,
  cfg = join(temp, "wrangler.json"),
  read = randomBytes(28).toString("hex"),
  setup = randomBytes(28).toString("hex"),
  recovery = randomBytes(28).toString("hex"),
  write = randomBytes(28).toString("hex");
mkdirSync(output, { recursive: true });
writeFileSync(
  cfg,
  JSON.stringify({
    name: "hub-weby",
    main: resolve("src/button.ts"),
    compatibility_date: "2026-12-01",
    assets: { directory: resolve("public"), binding: "ASSETS", run_worker_first: ["/v1/*"] },
    version_metadata: { binding: "CF_VERSION_METADATA" },
    vars: { READ_TOKEN: read, WRITE_TOKEN: write, SETUP_CODE: setup, RECOVERY_CODE: recovery, TELEGRAM_BOT_TOKEN: "1:zkouska" },
    d1_databases: [
      {
        binding: "DB",
        database_name: "hub-weby",
        database_id: "00000000-0000-4000-8000-000000000002",
        migrations_dir: resolve("migrations"),
      },
    ],
  }),
);
const args = [resolve("node_modules/wrangler/bin/wrangler.js")],
  opts = ["--local", "--config", cfg],
  env = { PATH: process.env.PATH, HOME: temp, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true", CI: "true" };
let server, browser;
try {
  execFileSync(process.execPath, [...args, "d1", "migrations", "apply", "hub-weby", ...opts], { env, cwd: temp });
  server = spawn(
    process.execPath,
    [...args, "dev", ...opts, "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(await freePort())],
    { env, cwd: temp, stdio: ["ignore", "ignore", "inherit"] },
  );
  for (let i = 0; ; i++) {
    if ((await fetch(base).catch(() => null))?.ok) break;
    if (server.exitCode !== null || i === 200) throw new Error("Lokální Worker se nespustil.");
    await wait(100);
  }
  const executablePath = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].find((x) => x && existsSync(x));
  browser = await chromium.launch({ executablePath, headless: true });
  const errors = [];
  const open = async (width, key) => {
    const page = await (await browser.newContext({ locale: "cs-CZ", viewport: { width, height: 865 } })).newPage();
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(base);
    await page.fill("#token", key);
    await page.click("#login button");
    await page.locator("#workspace").waitFor();
    await page.getByText(key === write ? "Režim správce" : "Jen čtení", { exact: true }).waitFor();
    return page;
  };
  for (const width of [1440, 390]) {
    const wrong = await (await browser.newContext({ locale: "cs-CZ", viewport: { width, height: 865 } })).newPage();
    await wrong.goto(base);
    await wrong.getByText("Pro zobrazení dat se přihlas.").waitFor();
    await wrong.fill("#token", "spatny-klic");
    await wrong.click("#login button");
    await wrong.getByText("Klíč nesouhlasí.").waitFor();
    assert.equal(await wrong.evaluate(() => document.documentElement.scrollWidth), width);
    await wrong.screenshot({ path: join(output, `weby-klic-${width}.png`) });
    await wrong.context().close();
    const page = await open(width, write);
    const fits = async (name) => {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await page.screenshot({ path: join(output, `weby-${name}-${width}.png`) });
    };
    // Nový správce dostane okno pro přidání webů sám i s postupem připojení.
    await page.getByRole("heading", { name: "Vítej, začneme tvými weby" }).waitFor();
    await page.getByText("Zatím není připojený žádný účet").waitFor();
    assert.deepEqual(await page.locator(".connectAccount").evaluateAll((all) => all.map((d) => d.open)), [true, false]);
    assert.match(await page.getByRole("link", { name: "Vytvoř klíč jen pro čtení" }).getAttribute("href"), /^https:\/\/dash\.cloudflare\.com\//);
    await fits("vitej");
    await page.locator("summary", { hasText: "Připojit Vercel" }).click();
    await page.locator(".connectAccount", { hasText: "Redirect URL" }).getByText(base, { exact: true }).waitFor();
    await page.click("#close");
    // S připojeným účtem okno jen nabídne hledání, spustí ho až kliknutí.
    const asked = [];
    await page.route("**/v1/sites/find", (r) => {
      asked.push(r.request().postDataJSON());
      return r.fulfill({ json: { items: [], hidden: { watched: 0, paused: 0, retired: 0 }, problems: [], missing: ["Vercel"] } });
    });
    await page.reload();
    await page.fill("#token", write);
    await page.click("#login button");
    await page.getByRole("button", { name: "Najít moje weby" }).waitFor();
    assert.deepEqual(asked, [{ check: true }]);
    await page.getByRole("button", { name: "Najít moje weby" }).click();
    await page.getByText("Žádný další web jsem nenašel.").waitFor();
    assert.deepEqual(asked, [{ check: true }, {}]);
    await page.unroute("**/v1/sites/find");
    await page.click("#close");
    // Obnova dat zavřené okno znovu neotevře.
    await page.click("#refresh");
    await page.getByText("Zatím nehlídám žádný web.").waitFor();
    assert.equal(await page.locator("#inspector").evaluate((d) => d.open), false);
    await page.click("#settings");
    assert.equal(await page.locator("#openAdd").isVisible(), true);
    assert.equal(await page.locator("#editSites").isVisible(), false);
    assert.equal(await page.locator("#editJobs").isVisible(), false);
    await fits("nabidka-nastaveni");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#openAdd").isVisible(), false);
    await fits("prazdny");
    await page.getByRole("button", { name: "Nastavit upozornění" }).click();
    await page.getByRole("heading", { name: "Upozornění", exact: true }).waitFor();
    assert.equal(await page.locator("#silent").isVisible(), false);
    assert.equal(await page.locator("#alertSetup").evaluate((d) => d.open), true);
    await page.locator("#channels").getByText("Chybí TELEGRAM_CHAT_ID", { exact: true }).waitFor();
    await fits("upozorneni");
    // Bez čísla chatu hub nic neodešle, výsledek je proto stejný i bez internetu. Druhou zkoušku dovolí až za 20 sekund.
    if (width === 1440) {
      await page.click("#testAlerts");
      await page.getByText("Telegram: zpráva neodešla. Zkontroluj token a číslo chatu.").waitFor();
      await fits("zkouska");
      await page.click("#testAlerts");
      await page.getByText("Poslední zkouška byla před chvílí, zkus to za 20 sekund.").waitFor();
      // Po změně nastavení starý výsledek zmizí.
      await page.route("**/v1/monitoring", async (r) => {
        const response = await r.fetch();
        await r.fulfill({ response, json: { ...(await response.json()), channels: [{ id: "slack", state: "on", missing: [], invalid: [] }] } });
      }, { times: 1 });
      await page.click("#refresh");
      await page.locator("#channels").getByText("Zapnuto", { exact: true }).waitFor();
      assert.equal(await page.locator("#testResult").innerText(), "");
      await page.click("#refresh");
      await page.locator("#channels").getByText("Chybí TELEGRAM_CHAT_ID", { exact: true }).waitFor();
    }
    await page.click('[data-view="sites"]');
    assert.equal(await page.locator("#silent").isVisible(), true);
    // Bez připojených účtů hub řekne proč nic nenabízí a ruční zadání funguje dál.
    await page.click("#settings");
    await page.click("#openAdd");
    await page.getByText("Zatím není připojený žádný účet").waitFor();
    await page.fill("#newSites", "http://example.com");
    await page.click("#addSites .primary");
    await page.getByText("Hub měří jen weby s https://.").waitFor();
    await page.click("#close");
    // Nabídka z Cloudflare: odpovídající web je zaškrtnutý, zkušební a nedostupný ne.
    const offered = [["a.cz", "ok", false], ["shop.a.cz", "fail", false], ["novy.pages.dev", "ok", true]];
    await page.route("**/v1/sites/find", (r) => r.fulfill({ json: {
      items: offered.map(([name, , trial]) => ({ name, url: `https://${name}/`, from: trial ? "Pages" : name === "a.cz" ? "Vercel" : "Workers", trial, ...(name === "a.cz" && { vercel_project: "projekt-a", cost_repo: "ja/repo-a" }) })),
      hidden: { watched: 2, paused: 0, retired: 1 }, problems: ["Domény Workerů se nepodařilo načíst."], missing: ["Vercel"],
    } }), { times: 2 });
    await page.route("**/v1/sites/probe", (r) => r.fulfill({ json: {
      results: offered.map(([name, state]) => ({ url: `https://${name}/`, state, message: state === "ok" ? "HTTP 200" : "HTTP 500" })),
    } }), { times: 2 });
    await page.click("#settings");
    await page.click("#openAdd");
    await page.getByText("zkušební jsem nechal na tobě").waitFor();
    await page.getByText("Připojit Vercel").waitFor();
    assert.deepEqual(await page.locator("#foundSites input").evaluateAll((all) => all.map((x) => x.checked)), [true, false, false]);
    await page.fill("#newSites", "b.cz, https://c.cz/akce,2026.html");
    await page.getByRole("button", { name: "Přidat vybrané (3)" }).waitFor();
    await fits("nabidka");
    // Opakované hledání nechá ruční výběr i rozepsané adresy.
    await page.locator("#foundSites input").nth(0).uncheck();
    await page.locator("#foundSites input").nth(1).check();
    await page.locator("summary", { hasText: "Připojit Vercel" }).click();
    await page.getByRole("button", { name: "Mám hotovo, hledat znovu" }).click();
    await page.getByText("zkušební jsem nechal na tobě").waitFor();
    assert.deepEqual(await page.locator("#foundSites input").evaluateAll((all) => all.map((x) => x.checked)), [false, true, false]);
    assert.equal(await page.inputValue("#newSites"), "b.cz, https://c.cz/akce,2026.html");
    await page.locator("#foundSites input").nth(0).check();
    await page.locator("#foundSites input").nth(1).uncheck();
    await page.getByRole("button", { name: "Přidat vybrané (3)" }).waitFor();
    await page.route("**/v1/sites", (r) => {
      assert.deepEqual(r.request().postDataJSON().add, [{ url: "https://a.cz/", vercel_project: "projekt-a", cost_repo: "ja/repo-a" }, "b.cz", "https://c.cz/akce,2026.html"]);
      return r.fulfill({ status: 409, json: { error: "Seznam webů se mezitím změnil." } });
    }, { times: 1 });
    await page.click("#addSites .primary");
    await page.getByText("Seznam webů se mezitím změnil.").waitFor();
    await page.click("#close");
    await page.click("#settings");
    await page.click("#openAdd");
    // Doména .invalid nikdy neexistuje, výsledek je proto všude stejný.
    await page.fill("#newSites", "obchod.invalid");
    await page.click("#addSites .primary");
    await page.getByText("obchod.invalid hlídám. První výsledek: problém.").waitFor();
    await page.getByRole("button", { name: "Nastavit, co dalšího hlídat" }).waitFor();
    assert.equal(await page.locator("#siteResult").getAttribute("class"), "err");
    await page.locator("#matrix").getByText("obchod.invalid", { exact: true }).waitFor();
    await fits("pridany");
    if (width === 1440) {
      const reader = await open(width, read);
      await reader.locator("#matrix").getByText("obchod.invalid", { exact: true }).waitFor();
      assert.equal(await reader.locator("#settings").isVisible(), false);
      await reader.click('[data-view="health"]');
      await reader.locator("#channels").waitFor();
      assert.equal(await reader.locator("#testAlerts").isVisible(), false);
      await reader.context().close();
    }
    // Nová verze: pruh, popis a odkazy na GitHub.
    await page.route("**/v1/monitoring", async (r) => {
      const response = await r.fetch(),
        body = await response.json();
      const next = { verze: "2099.1.2", nazev: "Zkušební verze", novinky: ["Něco <b>nového</b>."], opravy: ["Něco opraveného."], udelej: ["Nic zvláštního."] };
      await r.fulfill({ response, json: { ...body, release: { ...body.release, waiting: [next, { ...next, verze: "2099.1.1", udelej: ["Dřívější krok."] }], repo: "ukazka/ops-hub" } } });
    }, { times: 1 });
    await page.click("#refresh");
    await page.getByText("Je tu nová verze").waitFor();
    await fits("verze-pruh");
    await page.click("#openRelease");
    await page.getByText("Něco <b>nového</b>.").first().waitFor();
    assert.deepEqual(await page.locator("#content .todo li").allInnerTexts(), ["Dřívější krok.", "Nic zvláštního."]);
    assert.equal(await page.getByRole("link", { name: "Aktualizovat na GitHubu" }).getAttribute("href"), "https://github.com/ukazka/ops-hub/pulls");
    await fits("verze-popis");
    await page.click("#close");
    await page.click("#refresh");
    await page.locator("#release").waitFor({ state: "hidden" });
    await page.click('[data-view="health"]');
    const listed = await page.evaluate(async () => (await api("/v1/monitoring")).release);
    let answer = { status: 502, json: { error: "Seznam verzí se nepodařilo načíst." } };
    await page.route("**/v1/release", (r) => r.fulfill(answer));
    await page.click("#checkRelease");
    await page.locator("#releaseResult.err", { hasText: "nepodařilo načíst" }).waitFor();
    answer = { json: { release: { ...listed, checked_at: "2099-01-01T10:00:00Z", waiting: [] } } };
    await page.click("#checkRelease");
    await page.locator("#versionText", { hasText: "novější není (zjištěno 1. 1. 2099" }).waitFor();
    await fits("verze-kontrola");
    const found = { verze: "2099.1.3", nazev: "Nalezená ručně", novinky: ["Něco."], opravy: [], udelej: [] };
    answer = { json: { release: { ...listed, waiting: [found], repo: "ukazka/ops-hub" } } };
    await page.click("#checkRelease");
    await page.getByRole("heading", { name: "2099.1.3 · Nalezená ručně" }).waitFor();
    await page.getByText("Žádná změna tam nečeká").click();
    assert.equal(
      await page.getByRole("link", { name: "přípravu aktualizací" }).getAttribute("href"),
      "https://github.com/ukazka/ops-hub/actions/workflows/aktualizace.yml",
    );
    await page.click("#close");
    await page.click("#refresh");
    await page.locator("#release").waitFor({ state: "hidden" });
    // Bez zapnuté přípravy upozorní i bez nové verze a dovede rovnou k postupu.
    const unprepared = async (waiting) => {
      await page.route("**/v1/monitoring", async (r) => {
        const response = await r.fetch(), body = await response.json();
        await r.fulfill({ response, json: { ...body, release: { ...body.release, waiting, repo: "ukazka/ops-hub", prepared: false } } });
      }, { times: 1 });
      await page.click("#refresh");
      await page.locator("#release").waitFor();
    };
    await page.locator("#release").waitFor({ state: "hidden" });
    await unprepared([]);
    await page.getByText("Zapni přípravu aktualizací").waitFor();
    await fits("priprava-pruh");
    await page.click("#openRelease");
    assert.match(await page.getByRole("link", { name: "Vlož připravený soubor" }).getAttribute("href"), /^https:\/\/github\.com\/ukazka\/ops-hub\/new\/main\?/);
    await fits("priprava-postup");
    await page.click("#close");
    await unprepared([found]);
    await page.getByText("Je tu nová verze").waitFor();
    await page.click("#openRelease");
    await page.getByText("Nejdřív zapni přípravu aktualizací").waitFor();
    assert.equal(await page.getByRole("link", { name: "Aktualizovat na GitHubu" }).count(), 0);
    await page.click("#close");
    await page.click("#refresh");
    await page.locator("#release").waitFor({ state: "hidden" });
    await page.click("#openHistory");
    await page.getByRole("heading", { name: "Co je nového" }).waitFor();
    await page.click("#close");
    await page.click('[data-view="sites"]');
    await page.click("#settings");
    await page.click("#editSites");
    // Nastavení webu: uložení, chyba ze serveru, výsledek prvního hledání.
    await page.getByRole("button", { name: "Nastavení, obchod.invalid" }).click();
    await fits("text-a-rychlost");
    const settings = () => page.evaluate(async () => (await api("/v1/monitoring")).sites.items[0]);
    const detail = "**/v1/projects/obchod.invalid*";
    await page.route(detail, (r) => r.fulfill({ json: { checks: [{ check_id: "hub.web.text", state: "fail" }] } }));
    await page.fill("#expectedText", "  Vítejte <b>u nás</b> ");
    await page.fill("#slowSeconds", "2.5");
    await page.locator("#siteCoverage li", { hasText: "Kontrola zdraví · chybí" }).waitFor();
    await page.route("**/v1/sites/health", (r) => r.fulfill({ json: { health_url: null, tried: ["https://obchod.invalid/health"] } }), { times: 1 });
    await page.getByRole("button", { name: "Najít za mě" }).click();
    await page.getByText("Nic jsem nenašel na /health.").waitFor();
    await page.route("**/v1/sites/health", (r) => r.fulfill({ json: { health_url: "https://obchod.invalid/api/health", tried: [] } }), { times: 1 });
    await page.getByRole("button", { name: "Najít za mě" }).click();
    await page.getByText("Našel jsem https://obchod.invalid/api/health").waitFor();
    await page.fill("#siteRepo", "ja/obchod");
    await fits("nastaveni-webu");
    await page.click("#siteRules .primary");
    await page.locator("#siteResult.err", { hasText: "tenhle text na stránce není" }).waitFor();
    await page.unroute(detail);
    // Podruhé přidaná adresa má nové id.
    const { id: _, ...saved } = await settings();
    assert.deepEqual(saved, {
      name: "obchod.invalid", url: "https://obchod.invalid/", expected_text: "Vítejte <b>u nás</b>", slow_seconds: 2.5,
      cost_repo: "ja/obchod", health_url: "https://obchod.invalid/api/health",
    });
    await page.click("#settings");
    await page.click("#editSites");
    await page.getByRole("button", { name: "Nastavení, obchod.invalid" }).click();
    assert.equal(await page.inputValue("#expectedText"), "Vítejte <b>u nás</b>");
    await page.fill("#expectedText", "\u200b");
    await page.click("#siteRules .primary");
    await page.getByText("Očekávaný text musí mít 1 až 100 znaků").waitFor();
    await page.fill("#expectedText", "");
    await page.fill("#slowSeconds", "");
    await page.fill("#healthUrl", "");
    await page.fill("#siteRepo", "");
    await page.click("#siteRules .primary");
    await page.locator("#siteResult.saved", { hasText: "nastavení je uložené." }).waitFor();
    assert.deepEqual(Object.keys(await settings()), ["id", "name", "url"]);
    // Pravidelná úloha: založení, adresa jen jednou, skutečné ohlášení, výměna a zrušení.
    await page.click("#settings");
    await page.click("#editJobs");
    await page.getByText("Zatím žádná úloha.").waitFor();
    await page.click("#newJob");
    await page.fill("#jobName", "Záloha <b>databáze</b>");
    await page.fill("#jobCount", "5");
    await page.selectOption("#jobUnit", "1");
    await page.click("#jobForm .primary");
    await page.getByText("Interval musí být aspoň 15 minut").waitFor();
    await page.fill("#jobCount", "1");
    await page.selectOption("#jobUnit", "1440");
    await fits("uloha-nova");
    await page.click("#jobForm .primary");
    const jobAddress = () => page.getByRole("textbox", { name: "Adresa", exact: true });
    await jobAddress().waitFor();
    const address = await jobAddress().inputValue();
    assert.match(address, new RegExp("^" + base + "/v1/ping/[\\w-]{43}$"));
    assert.ok((await page.getByRole("textbox", { name: "Příkaz na konec úlohy" }).inputValue()).endsWith(`-X POST '${address}'`));
    await fits("uloha-adresa");
    const confirm = page.getByRole("button", { name: "Ověřit, že se ohlásila" });
    await confirm.click();
    await page.getByText("Hub zatím žádné ohlášení nemá.").waitFor();
    // Otevření v prohlížeči nic neohlásí, curl ano.
    const visitor = await page.context().newPage();
    assert.equal((await visitor.goto(address)).status(), 400);
    await visitor.close();
    await confirm.click();
    await page.getByText("Hub zatím žádné ohlášení nemá.").waitFor();
    execFileSync("curl", ["-fsS", "-m", "20", "-o", "/dev/null", "-X", "POST", address]);
    await confirm.click();
    await page.locator("#content .saved", { hasText: "Úloha se ohlásila" }).waitFor();
    await page.click("#close");
    // Událost zavření okna přijde až po kliknutí.
    await page.waitForFunction(() => !document.querySelector("#content").childElementCount);
    assert.ok(!(await page.content()).includes(address.split("/").at(-1)));
    await page.click("#settings");
    await page.click("#editJobs");
    await page.locator("#jobList").getByText("Záloha <b>databáze</b>", { exact: true }).waitFor();
    await page.locator("#jobList").getByText("hlásí se včas · každý den · naposledy", { exact: false }).waitFor();
    assert.equal(await page.locator("#jobList b").count(), 0);
    await fits("ulohy");
    // Seznam načtený před ohlášením přes starou adresu nesmí nové adrese přiznat cizí ohlášení.
    const stale = async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      for (const j of body.items) j.last_seen_at = null;
      await route.fulfill({ response, json: body });
    };
    await page.click("#close");
    await page.route("**/v1/jobs", stale, { times: 1 });
    await page.click("#settings");
    await page.click("#editJobs");
    await page.getByText("zatím se neozvala", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Vyměnit adresu, Záloha <b>databáze</b>" }).click();
    await page.getByRole("button", { name: "Opravdu vyměnit? Stará přestane platit" }).click();
    await jobAddress().waitFor();
    assert.notEqual(await jobAddress().inputValue(), address);
    assert.equal((await fetch(address, { method: "POST" })).status, 404);
    await confirm.click();
    await page.getByText("Nové ohlášení tu zatím není.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Zpět na úlohy" }).click();
    await page.getByRole("button", { name: "Zrušit, Záloha <b>databáze</b>" }).click();
    await page.getByRole("button", { name: "Opravdu zrušit hlídání?" }).click();
    await page.getByText("už nehlídám. Volání adresy z ní můžeš odstranit.").waitFor();
    await page.getByText("Zatím žádná úloha.").waitFor();
    await page.click("#close");
    await page.click("#settings");
    await page.click("#editSites");
    await page.getByRole("button", { name: "Pozastavit", exact: true }).click();
    await page.locator("#siteList").getByText("obchod.invalid · pozastaveno", { exact: false }).waitFor();
    await fits("pozastaveno");
    await page.locator("#siteList").getByRole("button", { name: "Obnovit hlídání", exact: true }).click();
    await page.getByRole("button", { name: "Pozastavit", exact: true }).waitFor();
    await page.getByRole("button", { name: "Odebrat", exact: true }).click();
    await fits("odebrat");
    await page.getByRole("button", { name: "Opravdu odebrat obchod.invalid" }).click();
    await page.getByText("Seznam je prázdný.").waitFor();
    await page.click("#close");
    await page.getByText("Zatím nehlídám žádný web.").waitFor();
    assert.equal(await page.locator("#matrix").isVisible(), false);
    await page.context().close();
  }
  // Hub bez webů otevře okno pro přidání po každém načtení stránky.
  const welcomed = async (p) => {
    await p.getByRole("heading", { name: "Vítej, začneme tvými weby" }).waitFor();
    await p.click("#close");
  };
  // Passkey: virtuální zařízení v prohlížeči, první nastavení, odhlášení, přihlášení a další zařízení.
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ locale: "cs-CZ", viewport: { width, height: 865 } });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on("pageerror", (e) => errors.push(e.message));
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const addDevice = () => cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    const { authenticatorId } = await addDevice();
    await page.goto(base);
    if (width === 390) {
      await page.getByRole("button", { name: "Přihlásit přes passkey" }).waitFor();
      await page.screenshot({ path: join(output, "passkey-prihlaseni-390.png") });
      await page.click("#otherDevice");
      await page.check("#replaceDevices");
    }
    await page.fill("#ownerCode", "spatny-klic");
    await page.click("#passkeySetup .primary");
    await page.getByText("Kód není platný.").waitFor();
    assert.equal(await page.inputValue("#ownerCode"), "");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await page.screenshot({ path: join(output, `passkey-nastaveni-${width}.png`), fullPage: true });
    await page.fill("#ownerCode", width === 390 ? recovery : setup);
    await page.click("#passkeySetup .primary");
    await page.locator("#workspace").waitFor();
    await page.getByText("Režim správce", { exact: true }).waitFor();
    assert.match(await page.textContent("#codeDone"), width === 390 ? /RECOVERY_CODE/ : /SETUP_CODE/);
    await page.locator("#addSites").getByText(width === 390 ? "RECOVERY_CODE" : "SETUP_CODE").waitFor();
    await page.screenshot({ path: join(output, `passkey-vitej-${width}.png`) });
    // Přihlášení přežije obnovení stránky a skript ho nepřečte.
    await page.reload();
    await page.locator("#settings").waitFor();
    assert.equal(await page.evaluate(() => document.cookie), "");
    await welcomed(page);
    await page.click("#access");
    await page.locator("#devices li").first().waitFor();
    assert.equal(await page.getByRole("button", { name: "Použít klíč" }).isVisible(), false);
    await page.screenshot({ path: join(output, `passkey-zarizeni-${width}.png`) });
    await page.getByRole("button", { name: "Přidat passkey na tomhle zařízení" }).click();
    await page.getByText("Tohle zařízení už passkey k hubu má.").waitFor();
    await page.getByRole("button", { name: "Odhlásit", exact: true }).click();
    await page.getByRole("button", { name: "Přihlásit přes passkey" }).click();
    await page.locator("#settings").waitFor();
    // Souhlas s agentem jen přes passkey, bez klíče správce.
    if (width === 390) {
      const back = "http://localhost:9/navrat";
      const r = await fetch(base + "/v1/mcp/register", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Agent", redirect_uris: [back] }),
      });
      await page.route("http://localhost:9/**", (x) => x.fulfill({ body: "zpět" }));
      await context.clearCookies();
      await page.goto(base + "/pripojit?" + new URLSearchParams({
        response_type: "code", client_id: (await r.json()).client_id, redirect_uri: back,
        code_challenge: "A".repeat(43), code_challenge_method: "S256",
      }));
      await page.getByRole("button", { name: "Přihlásit se přes passkey" }).click();
      await page.click("#approve");
      await page.waitForURL(/[?&]code=/);
      await page.goto(base);
      await page.locator("#settings").waitFor();
    }
    await welcomed(page);
    if (width === 390) {
      await page.click("#access");
      // Při obnově zaniklo původní zařízení. Přidáme druhé přes ověřenou relaci.
      await page.locator("#devices li").first().waitFor();
      assert.equal(await page.locator("#devices li").count(), 1);
      await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
      await addDevice();
      await page.getByRole("button", { name: "Přidat passkey na tomhle zařízení" }).click();
      await page.waitForFunction(() => document.querySelectorAll("#devices li").length === 2);
      await page.getByRole("button", { name: "Odebrat", exact: true }).click();
      await page.getByRole("button", { name: "Opravdu odebrat?" }).click();
      await page.waitForFunction(() => document.querySelectorAll("#devices li").length === 1);
    }
    // Odhlásit musí jít, i když se zbytek nenačte. Přihlášenému jen pro čtení zůstane pole pro klíč.
    if (width === 1440) {
      await page.route("**/v1/passkey", (r) => r.fulfill({ status: 500, json: { error: "chyba" } }), { times: 1 });
      await page.click("#access");
      await page.getByRole("button", { name: "Odhlásit", exact: true }).click();
      await page.getByRole("button", { name: "Přihlásit přes passkey" }).waitFor();
      assert.equal(await page.locator("#connectAgent").isVisible(), false);
      await page.fill("#token", read);
      await page.click("#login button");
      await page.getByText("Jen čtení", { exact: true }).waitFor();
      await page.click("#access");
      await page.getByRole("button", { name: "Použít klíč" }).waitFor();
      assert.equal(await page.locator("#devices li").count(), 0);
    }
    await context.close();
  }
  // Agent: registrace, souhlas, výměna kódu, čtení a odpojení na stránce hubu.
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ locale: "cs-CZ", viewport: { width, height: 865 } });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on("pageerror", (e) => errors.push(e.message));
    const post = async (path, body, type = "application/x-www-form-urlencoded") => {
      const r = await fetch(base + "/v1/mcp" + path, { method: "POST", headers: { "content-type": type }, body });
      return { status: r.status, json: await r.json() };
    };
    const back = "http://localhost:9/navrat",
      verifier = randomBytes(32).toString("base64url");
    const client = (await post("/register", JSON.stringify({ client_name: "<b>Zkušební agent</b>", redirect_uris: [back] }), "application/json")).json;
    const ask = () =>
      base + "/pripojit?" + new URLSearchParams({
        response_type: "code", client_id: client.client_id, redirect_uri: back, state: "stav 1", scope: "hub:status hub:costs",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: base + "/v1/mcp",
      });
    await page.route("http://localhost:9/**", (r) => r.fulfill({ body: "zpět" }));
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await page.goto(ask());
    await page.getByRole("button", { name: "Přihlásit se přes passkey" }).waitFor();
    assert.equal(await page.locator("#consent").isVisible(), false);
    await page.fill("#key", "spatny-klic");
    await page.click("#keyForm button");
    await page.getByText("Klíč neplatí.").waitFor();
    await page.fill("#key", write);
    await page.click("#keyForm button");
    await page.getByText("„<b>Zkušební agent</b>“").waitFor();
    await page.locator("#local").waitFor();
    assert.equal(await page.locator("input[value='hub:costs']").isChecked(), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await page.screenshot({ path: join(output, `agent-souhlas-${width}.png`), fullPage: true });
    await page.click("#deny");
    await page.waitForURL(/error=access_denied/);
    await page.goto(ask());
    await page.fill("#key", write);
    await page.click("#keyForm button");
    await page.click("#approve");
    await page.waitForURL(/[?&]code=/);
    const answer = new URL(page.url()).searchParams;
    assert.equal(answer.get("state"), "stav 1");
    assert.equal(answer.get("iss"), base);
    const exchange = new URLSearchParams({
      grant_type: "authorization_code", code: answer.get("code"), client_id: client.client_id, redirect_uri: back, code_verifier: verifier,
    });
    const tokens = (await post("/token", exchange)).json;
    const list = (method = "tools/list", params = undefined) =>
      fetch(base + "/v1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: "Bearer " + tokens.access_token },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    assert.deepEqual((await (await list()).json()).result.tools.map((t) => t.name).sort(), ["list_projects", "project_status"]);
    const owner = await open(width, write);
    await welcomed(owner);
    // Průvodce připojením: každý odkaz i prompt nese skutečnou adresu tohoto hubu.
    const address = base + "/v1/mcp";
    await owner.click("#connectAgent");
    // Připojení a výpis nástrojů ještě není čtení dat.
    await owner.getByText("zatím nečetl").waitFor();
    assert.equal((await list("tools/call", { name: "list_projects", arguments: {} })).status, 200);
    await owner.getByRole("button", { name: "Ověřit, že agent četl" }).click();
    await owner.getByText("naposledy četl").waitFor();
    const claude = new URL(await owner.getByText("Otevřít v Claude").getAttribute("href"));
    assert.equal(claude.origin + claude.pathname, "https://claude.ai/customize/connectors");
    assert.deepEqual(Object.fromEntries(claude.searchParams), { modal: "add-custom-connector", connectorName: "Ops hub", connectorUrl: address });
    const code = await owner.getByText("Otevřít ve VS Code").getAttribute("href");
    assert.deepEqual(JSON.parse(decodeURIComponent(code.split("?")[1])), { name: "Ops hub", type: "http", url: address });
    assert.equal(await owner.locator(".agentWarning").count(), 0);
    await owner.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
    await owner.locator("summary", { hasText: "Grok Bot" }).click();
    const grok = owner.locator(".agentClient[open]");
    await grok.getByRole("button", { name: "Zkopírovat" }).click();
    await grok.getByText("Zkopírováno do schránky.").waitFor();
    const prompt = await owner.evaluate(() => navigator.clipboard.readText());
    assert.ok(prompt.includes(address) && prompt.includes("OAuth") && !prompt.includes(write));
    assert.equal(await owner.evaluate(() => document.documentElement.scrollWidth), width);
    await owner.screenshot({ path: join(output, `agent-pripojit-${width}.png`) });
    await owner.click("#close");
    await owner.screenshot({ path: join(output, `agent-tlacitko-${width}.png`) });
    await owner.route("**/v1/agents", (r) => r.fulfill({ status: 404, json: { error: "není" } }), { times: 1 });
    await owner.click("#connectAgent");
    await owner.getByText("Připojování agentů je vypnuté").waitFor();
    await owner.click("#close");
    await owner.click("#access");
    await owner.locator("#agentList li").waitFor();
    await owner.locator(".agents").scrollIntoViewIfNeeded();
    await owner.screenshot({ path: join(output, `agent-seznam-${width}.png`) });
    assert.equal(await owner.evaluate(() => document.documentElement.scrollWidth), width);
    await owner.getByRole("button", { name: "Odpojit", exact: true }).click();
    await owner.getByRole("button", { name: "Opravdu odpojit?" }).click();
    await owner.locator(".agents").getByText("Zatím žádný.").waitFor();
    assert.equal((await list()).status, 401);
    await owner.context().close();
    await context.close();
  }
  assert.deepEqual(errors, []);
  console.log("Ověřeno přidání, první měření a odebrání webu, stav upozornění, zkušební zpráva, přihlášení přes passkey a připojení agenta v šířce 1440 a 390 px.");
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    const stopped = once(server, "exit");
    server.kill("SIGTERM");
    await stopped;
  }
  rmSync(temp, { recursive: true, force: true });
}
