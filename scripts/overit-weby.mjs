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
import { randomBytes } from "node:crypto";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
async function freePort() {
  const s = createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const { port } = s.address();
  s.close();
  return port;
}
const port = await freePort(),
  base = "http://127.0.0.1:" + port,
  temp = mkdtempSync(join(tmpdir(), "ops-hub-weby-")),
  output = process.env.SNIMKY ? resolve(process.env.SNIMKY) : temp,
  cfg = join(temp, "wrangler.json"),
  read = randomBytes(28).toString("hex"),
  write = randomBytes(28).toString("hex");
mkdirSync(output, { recursive: true });
writeFileSync(
  cfg,
  JSON.stringify({
    name: "hub-weby",
    main: resolve("src/button.ts"),
    compatibility_date: "2026-12-01",
    assets: { directory: resolve("public"), binding: "ASSETS", run_worker_first: ["/v1/*"] },
    vars: { READ_TOKEN: read, WRITE_TOKEN: write, TELEGRAM_BOT_TOKEN: "1:zkouska" },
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
    await page.getByText("Zatím nehlídám žádný web.").waitFor();
    assert.equal(await page.locator("#editSites").isVisible(), false);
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
    await page.fill("#newSite", "http://example.com");
    await page.click("#addSite .primary");
    await page.getByText("Hub měří jen weby s https://.").waitFor();
    // Doména .invalid nikdy neexistuje, výsledek je proto všude stejný.
    await page.fill("#newSite", "obchod.invalid");
    await page.click("#addSite .primary");
    await page.getByText("obchod.invalid hlídám. První výsledek: problém.").waitFor();
    assert.equal(await page.locator("#siteResult").getAttribute("class"), "err");
    await page.locator("#matrix").getByText("obchod.invalid", { exact: true }).waitFor();
    await fits("pridany");
    if (width === 1440) {
      const reader = await open(width, read);
      await reader.locator("#matrix").getByText("obchod.invalid", { exact: true }).waitFor();
      assert.equal(await reader.locator("#addSite").isVisible(), false);
      await reader.click('[data-view="health"]');
      await reader.locator("#channels").waitFor();
      assert.equal(await reader.locator("#testAlerts").isVisible(), false);
      await reader.context().close();
    }
    await page.click("#editSites");
    await page.getByRole("button", { name: "Odebrat", exact: true }).click();
    await fits("odebrat");
    await page.getByRole("button", { name: "Opravdu odebrat obchod.invalid" }).click();
    await page.getByText("Seznam je prázdný.").waitFor();
    await page.click("#close");
    await page.getByText("Zatím nehlídám žádný web.").waitFor();
    assert.equal(await page.locator("#matrix").isVisible(), false);
    await page.context().close();
  }
  assert.deepEqual(errors, []);
  console.log("Ověřeno přidání, první měření a odebrání webu, stav upozornění a zkušební zpráva v šířce 1440 a 390 px.");
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    const stopped = once(server, "exit");
    server.kill("SIGTERM");
    await stopped;
  }
  rmSync(temp, { recursive: true, force: true });
}
