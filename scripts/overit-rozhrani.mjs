#!/usr/bin/env node
// Samostatná lokální D1, bez cronu, bez produkčních klíčů. Chrome lze vybrat pomocí CHROME_PATH.
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { once } from "node:events";
import { randomBytes } from "node:crypto";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  return port;
}
const port = await freePort(),
  base = "http://127.0.0.1:" + port;
const temp = mkdtempSync(join(tmpdir(), "ops-hub-"));
const output = process.env.SNIMKY ? resolve(process.env.SNIMKY) : temp;
mkdirSync(output, { recursive: true });
const cfg = join(temp, "wrangler.json"),
  read = randomBytes(28).toString("hex"),
  write = randomBytes(28).toString("hex");
writeFileSync(
  cfg,
  JSON.stringify({
    name: "hub-test",
    main: resolve("src/index.ts"),
    compatibility_date: "2026-12-01",
    workers_dev: false,
    assets: { directory: resolve("public"), binding: "ASSETS", run_worker_first: ["/v1/*"] },
    vars: { HUB_URL: base, READ_TOKEN: read, WRITE_TOKEN: write, GITHUB_OWNER: "ukazka" },
    d1_databases: [
      {
        binding: "DB",
        database_name: "hub-test",
        database_id: "00000000-0000-4000-8000-000000000001",
        migrations_dir: resolve("migrations"),
      },
    ],
  }),
);
const args = [resolve("node_modules/wrangler/bin/wrangler.js")],
  opts = ["--local", "--config", cfg];
const env = {
  PATH: process.env.PATH,
  HOME: temp,
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_HIDE_BANNER: "true",
  CI: "true",
};
const execute = (...a) => execFileSync(process.execPath, [...args, "d1", ...a, ...opts], { env, cwd: temp });
let server, browser;
const errors = [];
try {
  execute("migrations", "apply", "hub-test");
  execute("execute", "hub-test", "--file", resolve("test/ukazka.sql"));
  // Historie delší než dvě stránky, jen ve zkušební D1.
  execute(
    "execute",
    "hub-test",
    "--command",
    `WITH RECURSIVE seq(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM seq WHERE i<412)
    INSERT INTO finding_events(finding_id,revision,at,actor,event,phase,impact,severity,data)
    SELECT f.id,i,f.updated_at,'tester','note',f.phase,f.impact,f.severity,'{}'
    FROM findings f CROSS JOIN seq WHERE f.project_id='a' AND f.check_id='web.uptime'`,
  );
  execute(
    "execute",
    "hub-test",
    "--command",
    "UPDATE findings SET revision=413,event='note' WHERE project_id='a' AND check_id='web.uptime'",
  );
  server = spawn(
    process.execPath,
    [
      ...args,
      "dev",
      ...opts,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      String(await freePort()),
    ],
    { env, cwd: temp, stdio: ["ignore", "ignore", "inherit"] },
  );
  for (let i = 0; i < 200; i++) {
    if ((await fetch(base).catch(() => null))?.ok) break;
    if (server.exitCode !== null || i === 199) throw new Error("Lokální Worker se nespustil.");
    await wait(100);
  }
  const executablePath = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].find((x) => x && existsSync(x));
  browser = await chromium.launch({ executablePath, headless: true });
  for (const width of [1366, 390, 320]) {
    const ctx = await browser.newContext({
      permissions: ["clipboard-read", "clipboard-write"],
      locale: "cs-CZ",
      viewport: { width, height: 865 },
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(4500);
    page.on("pageerror", (e) => {
      errors.push(e.message);
      console.log("error", e.message);
    });
    page.on("console", (m) => {
      if (m.location().url.startsWith(base + "/v1/changes?") && m.text().includes("net::ERR_FAILED")) return;
      if (
        m.type() === "error" &&
        !m.text().includes("503") &&
        !m.text().includes("401") &&
        !m.text().includes("409") &&
        !m.text().includes("favicon")
      )
        console.log(m.text().slice(0, 240));
    });
    const requests = [];
    page.on("request", (r) => requests.push([r.method(), r.url()]));
    await page.route("**/*", (route) =>
      route
        .request()
        .url()
        .startsWith(base + "/")
        ? route.continue()
        : route.abort(),
    );
    if (width === 390) await page.route("**/v1/overview", (r) => r.fulfill({ status: 503, body: "" }), { times: 1 });
    const allTasks = (
      await (
        await ctx.request.get(base + "/v1/findings?view=tasks", { headers: { authorization: "Bearer " + read } })
      ).json()
    ).groups;
    const target = allTasks
      .flat()
      .find((f) => (width === 320 ? f.check_id === "web.uptime" : f.evidence.package === "table-lib"));
    await page.goto(base + "/#nalezy/" + target.id);
    if (width === 390) {
      await page.locator("#meta").filter({ hasText: "503" }).waitFor();
      await page.click("#refresh");
    }
    await page.fill("#token", read);
    await page.click("#login button");
    await page.waitForSelector(".finding");
    await page.waitForSelector("#inspector[open]");
    if (width === 320) {
      await page.locator("#inspectorTitle").filter({ hasText: "Dostupnost" }).waitFor();
      assert.equal(await page.locator("#inspector form.edit").count(), 0);
      assert.match(await page.locator("#inspector").innerText(), /Pro zápis je potřeba oprávnění správce/);
      assert.equal(await page.locator("#inspector .preview button").count(), 1);
      assert.equal(requests.filter(([method]) => method !== "GET").length, 0);
    } else {
      await page.locator("#inspectorTitle").filter({ hasText: "table-lib" }).waitFor();
      assert.equal(await page.locator(".groupSite").count(), 3);
    }
    await page.click("#close");
    assert.equal(new URL(page.url()).hash, "");
    await page.click("#refresh");
    await page.waitForSelector("#refresh:enabled");
    assert.equal(await page.locator("#inspector[open]").count(), 0);
    await page.screenshot({ path: output + "/list" + width + ".png", fullPage: true });
    const noOverflow = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await noOverflow();
    if (width > 850) assert.equal(await page.locator(".listhead span").count(), 4);
    const group = page.locator(".finding").filter({ hasText: "table-lib" });
    assert.equal(await group.count(), 1);
    assert.match(await group.innerText(), /2 hlášení/);
    assert.match(await group.innerText(), /2 weby/);
    assert.match(await group.innerText(), /Varování/);
    await group.click();
    assert.equal(await page.locator(".advisoryList").count(), 2);
    assert.equal(await page.locator(".groupSite").count(), 3);
    await noOverflow();
    await page.screenshot({ path: output + "/library" + width + ".png" });
    await page.locator(".advisoryList").filter({ hasText: "GHSA-3456-4567-9999" }).locator(".groupSite").click();
    await page.waitForSelector(".preview");
    assert.match(await page.locator("#inspectorTitle").innerText(), /GHSA-3456-4567-9999/);
    await page.locator(".repair summary").click();
    assert.match(await page.locator(".repair .facts").innerText(), /\., weby\/poradna$/m);
    assert.ok(!(await page.locator(".preview textarea").inputValue()).includes("weby/poradna"));
    assert.match(await page.locator(".repair").innerText(), /Každý samostatný web prověř zvlášť/);
    await noOverflow();
    await page.getByRole("button", { name: /Všechna hlášení/ }).click();
    assert.equal(await page.locator(".groupSite").count(), 3);
    await page.click("#close");
    await page.fill("#search", "bez-vysledku-example");
    assert.match(await page.locator("#findings").innerText(), /Tomuto výběru/);
    await page.fill("#search", "");
    await page.getByRole("button", { name: /Odložené 0/ }).click();
    assert.match(await page.locator("#findings").innerText(), /Tomuto výběru/);
    await page.getByRole("button", { name: /^Aktivní / }).click();
    await page.fill("#search", "OBCHOD table-lib");
    assert.match(await group.innerText(), /1 web\b/);
    assert.match(await group.innerText(), /Posoudit/);
    assert.doesNotMatch(await group.innerText(), /klub/);
    await page.fill("#search", "CVE-2026-0002");
    assert.match(await group.innerText(), /GHSA-3456-4567-9999/);
    assert.equal(await page.locator(".finding").count(), 1);
    await page.fill("#search", "");
    await page.getByRole("button", { name: /Bez uvedené opravy 1/ }).click();
    assert.equal(await page.locator(".finding").count(), 1);
    assert.ok((await page.locator(".finding").innerText()).includes("reader-lib"));
    await noOverflow();
    await page.locator(".finding").click();
    await page.waitForSelector(".preview");
    assert.match(await page.locator(".advice").innerText(), /omezení dotčené funkce/);
    assert.match(await page.locator(".preview textarea").inputValue(), /neuvádí opravenou verzi/);
    await page.screenshot({ path: output + "/neopraveno" + width + ".png" });
    await page.click(".preview summary");
    await page.locator(".preview").evaluate((e) => e.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: output + "/podklady" + width + ".png" });
    await page.click("#close");
    await page.getByRole("button", { name: /^Aktivní / }).click();
    await page.locator(".finding").filter({ hasText: "demo-lib" }).first().click();
    await page.locator(".groupSite").first().click();
    await page.waitForSelector(".preview");
    assert.equal(await page.locator(".edit").count(), 0);
    await page.screenshot({ path: output + "/detail" + width + ".png" });
    await page.locator(".repair summary").click();
    assert.match(await page.locator(".repair .facts").innerText(), /private/);
    assert.ok(!(await page.locator(".repair").innerText()).includes("Tečka označuje"));
    await noOverflow();
    await page.locator(".repair summary").click();
    await page.click(".preview summary");
    const text = await page.locator(".preview textarea").inputValue();
    for (const x of ["soukromy", "private", "example.org", "neodeslat", "demo-lib", "<b>"])
      assert.ok(!text.includes(x), x);
    for (const x of ["GHSA-2345-6789-9876", "1.1.2", "Jak výsledek", "nedůvěryhodné"]) assert.ok(text.includes(x), x);
    const start = requests.length;
    await page.click(".preview button");
    await page.getByText("Zkopírováno do schránky.").waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text);
    assert.equal(requests.length, start);
    await page.click("#close");
    // Tlačítka v hlavičce musí být čitelná: tmavý text na světlém podkladu.
    const pale = await page.locator("header button:visible").evaluateAll((nodes) =>
      nodes
        .filter((n) => {
          const light = (value) => Math.max(...value.match(/\d+/g).slice(0, 3).map(Number));
          const style = getComputedStyle(n);
          return light(style.backgroundColor) - light(style.color) < 120;
        })
        .map((n) => n.id),
    );
    assert.deepEqual(pale, []);
    await page.click('[data-view="sites"]');
    await page.locator("#matrix tbody a").first().click();
    await page.waitForSelector("#detail:not([hidden])");
    await noOverflow();
    await page.screenshot({ path: output + "/sites" + width + ".png" });
    await page.click("#banner button");
    assert.equal(await page.locator("#banner").isVisible(), false);
    await page.waitForSelector("#coverage .connection[open]");
    const top = page.locator("#coverage > .connection").first();
    assert.match(await top.innerText(), /Poslední data/);
    assert.match(await top.innerText(), /Úplné údaje/);
    const refresh = async () => {
      await page.click("#refresh");
      await page.waitForFunction(() => !document.querySelector("#refresh").disabled);
    };
    if (width === 1366) {
      await top.locator(".connection summary").first().click();
      await refresh();
      assert.equal(await page.locator("#coverage .connection[open]").count(), 2);
      await page.route("**/v1/monitoring", (r) => r.fulfill({ status: 503, body: "" }), { times: 1 });
      await refresh();
      await page.locator("#loadError").filter({ hasText: "měření" }).waitFor();
      assert.equal(await page.locator("#coverage .connection[open]").count(), 2);
      await refresh();
      assert.equal(await page.locator("#loadError").isVisible(), false);
      await top.locator(".connection summary").first().click();
    }
    await noOverflow();
    await page.screenshot({ path: output + "/health" + width + ".png" });
    // Neúplná data musí říct, kterého webu se týkají, co chybí a co s tím.
    await page.route(
      "**/v1/monitoring",
      async (r) => {
        const response = await r.fetch();
        const body = await response.json();
        const ai = body.items.find((c) => c.id === "ai");
        const step = "Nemusíš dělat nic. Počty návštěv platí, chybí jen doplňkový údaj.";
        Object.assign(ai, {
          state: "partial", action: "Obecný návod ke službě", measured: 13, partial: 1, message: "13 webů, bez měření",
          first_attempt_at: "2026-12-30T07:45:00Z", first_result: "ok", last_ok_at: "2026-12-30T20:00:00Z",
          missing: ["bez-cloudflare.example.org"],
          gaps: [{ name: "obchod.example.org", state: "partial", reason: "navštívené stránky", action: step }],
        });
        await r.fulfill({ response, json: body });
      },
      { times: 1 },
    );
    await refresh();
    const ai = page.locator('#coverage > [data-source="ai"]');
    if (!(await ai.evaluate((d) => d.open))) await ai.locator("summary").first().click();
    const told = await ai.innerText();
    for (const x of ["obchod.example.org · Část dat chybí: navštívené stránky", "Co s tím", "Nemusíš dělat nic", "bez-cloudflare.example.org", "ověř, že klíč pro čtení Cloudflare"])
      assert.ok(told.includes(x), x);
    assert.ok(!told.includes("Obecný návod ke službě"));
    await noOverflow();
    await ai.screenshot({ path: output + "/mereni-ai" + width + ".png" });
    await refresh();
    // Bez připojených účtů nezabere pás žádné místo a nevzniká další požadavek.
    assert.ok(!requests.some(([, url]) => url.endsWith("/v1/costs")));
    assert.equal(await page.locator("#costStrip").isVisible(), false);
    await page.click('[data-view="costs"]');
    await page.locator("#costRows details").first().waitFor();
    assert.equal(await page.locator("#costRows summary").filter({ hasText: "Nepřipojeno" }).count(), 3);
    await page.locator("#costRows summary").first().click();
    await page.getByText(/Pro čtení cen nastav CF_BILLING_ACCOUNT/).waitFor();
    const dates = { period: "2026-12", through: "2026-12-31", asOf: "2026-12-15", measuredAt: "2026-12-16T03:00:00Z" };
    const providers = [
      { ...dates, name: "Cloudflare", model: true, state: "ok", amount: 8, projected: 11.2,
        basis: "Odhad podle vlastních cen za Workers a D1.", items: [
          { name: "Paušál", amount: 5, projected: 5 }, { name: "Workers", amount: 3, projected: 6.2 },
          { name: "D1", amount: 0, projected: 0 }] },
      { ...dates, name: "Vercel", state: "stale", amount: 120, projected: null, basis: "Poslední měření.", items: [],
        projects: [{ name: "novy", amount: 5, projected: null, previous: 0, site: null }, { name: "zapomenuty", amount: 0, projected: null, previous: 20, site: null }] },
      { ...dates, name: "GitHub", state: "ok", amount: 16.3, projected: 33.69,
        charges: { gross: 63.8, discount: 47.5 },
        basis: "Cena po slevách.", previous: { period: "2026-11", amount: 12 }, change: 21.69,
        projects: [
          { name: "novy-repozitar-s-dlouhym-jmenem-bez-mezer", amount: 14, projected: 30.69, previous: 0, change: 30.69, site: null },
          { name: "stabilni", amount: 2.3, projected: 3, previous: 2.9, change: 0.1, site: "obchod.example.org" },
          { name: "stary", amount: 0, projected: 0, previous: 9.1, change: -9.1, site: null }],
        items: [{ name: "<b>Ukázka</b>", amount: 16.3, projected: 33.69, previous: 12, change: 21.69 }] },
    ];
    await page.route("**/v1/costs", (r) => r.fulfill({ json: { providers } }), { times: 1 });
    await refresh();
    assert.match(await page.locator("#costTitle").innerText(), /prosinec 2026/);
    assert.match(await page.locator("#costRows summary").first().innerText(), /11,20/);
    assert.match(await page.locator("#costRows details[open] li").last().innerText(), /0,00/);
    assert.match(await page.locator("#costRows summary").nth(1).innerText(), /Starší údaje.*[\s\S]*—/);
    // Růst je vidět bez rozbalování a tatáž útrata se v něm neopakuje podle produktu.
    assert.deepEqual((await page.locator(".costGrowth:not(#costUnwatched) li").allInnerTexts()).map((s) => s.replaceAll(/\s+/g, " ")), ["GitHub · novy-repozitar-s-dlouhym-jmenem-bez-mezer +30,69"]);
    await page.locator("#costRows summary").last().click();
    // Zastavený projekt s nulovým odhadem už nehlásí, štítek v rozpisu mu zůstane.
    assert.match((await page.locator("#costUnwatched").innerText()).replaceAll(/\s+/g, " "), /v hubu nejsou odhad za měsíc 30,69 USD · dosud tento měsíc 5,00 USD · minulý měsíc 20,00 USD.*bez-mezer 30,69 odhad za měsíc.*Vercel · zapomenuty 20,00 minulý měsíc.*Vercel · novy 5,00 dosud tento měsíc.*Ověř/);
    const repos = page.getByRole("list", { name: "Podle repozitářů · GitHub" }).locator("li");
    assert.equal(await repos.count(), 3);
    assert.match(await repos.last().innerText(), /stary[\s\S]*0,00[\s\S]*−9,10[\s\S]*9,10/);
    assert.equal(await repos.locator(".costRise").count(), 1);
    assert.equal(await repos.locator(".costUnwatched").count(), 2);
    assert.match(await repos.nth(1).innerText(), /stabilni · obchod\.example\.org/);
    await page.screenshot({ path: output + "/rust" + width + ".png", fullPage: true });
    await page.locator("#costRows summary").last().click();
    await noOverflow();
    await page.screenshot({ path: output + "/costs" + width + ".png", fullPage: true });
    await page.click('[data-view="sites"]');
    await page.evaluate(() => clearCosts());
    await page.route("**/v1/overview", async (r) => {
      const response = await r.fetch();
      await r.fulfill({ response, json: { ...await response.json(), costsEnabled: true } });
    }, { times: 1 });
    // Nech ceny čekat. Přehled přitom musí obnovit tabulku a ponechat pro pás stejnou výšku.
    const previousRow = await page.locator("#matrix tbody tr").first().elementHandle();
    const gate = Promise.withResolvers();
    await page.route("**/v1/costs", async (r) => {
      await gate.promise;
      await r.fulfill({ json: { providers } });
    }, { times: 1 });
    await page.click("#refresh");
    const strip = page.locator("#costStrip");
    let loadingHeight;
    try {
      await strip.getByText("Načítám náklady…").waitFor();
      await page.waitForFunction((row) => !row.isConnected, previousRow);
      await page.locator("#matrix tbody tr").first().waitFor();
      loadingHeight = await strip.evaluate((e) => e.offsetHeight);
    } finally {
      gate.resolve();
    }
    await page.waitForSelector("#refresh:enabled");
    assert.equal(await strip.locator("button").count(), 3);
    assert.equal(await strip.locator(".stripBar").count(), 2);
    assert.equal(await strip.locator(".stripBar").last().evaluate((bar) => bar.style.getPropertyValue("--expected")), "100%");
    assert.match(await strip.innerText(), /16,30\s*→\s*33,69/);
    assert.doesNotMatch(await strip.evaluate((e) => e.outerHTML), /63,80|47,50|Hrubá částka|Slevy/);
    const height = await strip.evaluate((e) => e.offsetHeight);
    assert.equal(height, loadingHeight);
    assert.ok(await strip.evaluate((e) => e.getBoundingClientRect().top <= document.querySelector("header").offsetHeight + 10));
    assert.ok(height <= (width >= 900 ? 40 : 52), "Výška pásu " + height + " px na šířce " + width);
    await noOverflow();
    await page.screenshot({ path: output + "/strip" + width + ".png" });
    if (width === 320) {
      // Částky pod jeden cent, dobropis a vyšší ceny nesmí přidat řádek.
      const edges = [
        { ...providers[0], amount: 0.00024, projected: 0.00123 },
        { ...providers[1], state: "ok", amount: -0.0001, projected: -0.0001 },
        { ...providers[2], amount: 1240.23, projected: 4564.78, charges: { gross: 1287.73, discount: 47.5 } },
      ];
      await page.route("**/v1/costs", (r) => r.fulfill({ json: { providers: edges } }), { times: 1 });
      await page.evaluate(() => showCosts());
      assert.match(await strip.locator("button").first().getAttribute("aria-label"), /< 0,01/);
      assert.match(await strip.locator("button").last().getAttribute("aria-label"), /1\s240,23/);
      for (const w of [900, 320]) {
        await page.setViewportSize({ width: w, height: 865 });
        const h = await strip.evaluate((e) => e.offsetHeight);
        assert.ok(h > 0 && h <= (w >= 900 ? 40 : 52), "Výška pásu " + h + " px na šířce " + w);
        assert.ok(await strip.locator("button").evaluateAll((cells) => cells.every((c) => c.scrollWidth <= c.clientWidth)));
      }
    }
    await strip.locator("button").last().press("Enter");
    assert.equal(await page.locator("#costRows details").last().evaluate((d) => d.open), true);
    const charges = page.locator("#costRows .costCharges");
    assert.deepEqual(await charges.locator("dt").allTextContents(), ["Hrubá částka", "Slevy", "K účtování"]);
    assert.deepEqual((await charges.locator("dd").allTextContents()).map((s) => s.replaceAll(/\s/g, "")), [
      width === 320 ? "1287,73USD" : "63,80USD", "−47,50USD", width === 320 ? "1240,23USD" : "16,30USD",
    ]);
    await noOverflow();
    await page.screenshot({ path: output + "/github" + width + ".png", fullPage: true });
    assert.equal(await page.locator("#costRows li b").count(), 0);
    assert.match(await page.locator("#costRows").innerText(), /<b>Ukázka<\/b>/);
    // Otevřený účet, zaměření a posun uživatel změní ještě během pravidelné obnovy.
    const extended = providers.map((p,i) => i ? p : { ...p, state:"partial", projected:null,
      basis:"Položky bez účtu nebo mimo USD jsou vynechané.",
      items: Array.from({length:36}, (_,j) => ({name:"Služba "+j,amount:0.1,projected:null})) });
    await page.route("**/v1/costs", (r) => r.fulfill({ json: { providers:extended } }), { times: 1 });
    await page.evaluate(() => showCosts());
    assert.match(await strip.locator("button").first().textContent(), /Část /);
    assert.match(await page.locator("#costRows summary").first().innerText(), /Jen část výpisu/);
    const pending = Promise.withResolvers();
    await page.route("**/v1/costs",async (r) => {
      await pending.promise;
      await r.fulfill({json:{providers:extended}});
    }, {times:1});
    const old = await page.locator("#costRows details").last().elementHandle();
    const updating = page.evaluate(() => showCosts());
    let position;
    try {
      await page.waitForSelector("#costs[aria-busy]");
      assert.equal(await old.evaluate((node) => node.isConnected && node.open),true);
      position = await page.evaluate(() => {
        const rows = document.querySelectorAll("#costRows details");
        rows[0].open = true;
        rows[1].open = true;
        rows[2].querySelector("summary").focus();
        window.scrollTo(0,document.documentElement.scrollHeight);
        return window.scrollY;
      });
      assert.ok(position>0);
    } finally { pending.resolve(); }
    await updating;
    assert.equal(await page.locator("#costRows details[open]").count(),3);
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector("#costRows details:last-child summary")),true);
    assert.equal(await page.evaluate(()=>window.scrollY),position);
    await page.route("**/v1/costs", (r) => r.fulfill({ status: 503, body: "" }), { times: 1 });
    await page.evaluate(() => showCosts());
    await page.getByText(/Náklady se nepodařilo načíst/).waitFor();
    assert.equal(await page.locator("#costRows details[open]").count(), 3);
    assert.equal(await charges.count(), 1);
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector("#costRows details:last-child summary")),true);
    assert.match(await page.locator("#costRows summary").last().innerText(),/Starší údaje[\s\S]*16,30[\s\S]*—/);
    assert.doesNotMatch(await page.locator("#costRows").innerText(), /33,69/);
    assert.equal(await strip.locator(".stripForecast").count(),0);
    await noOverflow();
    // Pozdní odpověď se po odpojení účtu nesmí znovu zobrazit.
    const logout = Promise.withResolvers();
    await page.route("**/v1/costs", async (r) => {
      await logout.promise;
      await r.fulfill({json:{providers}});
    },{times:1});
    const late = page.evaluate(() => showCosts());
    try {
      await page.waitForSelector("#costs[aria-busy]");
      await page.evaluate(() => clearCosts());
    } finally { logout.resolve(); }
    await late;
    assert.equal(await page.locator("#costRows details").count(), 0);
    assert.equal(await charges.count(), 0);
    assert.equal(await strip.locator("button").count(),0);
    // Chyba hlavního přehledu přijde ještě před načtením cen a také musí skrýt předpověď.
    await page.route("**/v1/costs", (r) => r.fulfill({ json:{providers} }), { times: 1 });
    await page.evaluate(() => showCosts(true));
    assert.ok(await strip.locator(".stripForecast").count() > 0);
    await page.route("**/v1/overview", (r) => r.fulfill({ status:503, body:"" }), { times: 1 });
    await refresh();
    assert.match(await strip.locator("button").last().textContent(), /Starší .*16,30/);
    assert.equal(await strip.locator(".stripForecast").count(),0);
    assert.match(await page.locator("#costRows summary").last().innerText(),/Starší údaje[\s\S]*16,30[\s\S]*—/);
    await page.evaluate(() => clearCosts());
    await page.click('[data-view="tasks"]');
    await page.click("#access");
    await page.fill("#inspector input", write);
    await page.click("#inspector button.primary");
    await page.getByText("Režim správce").waitFor();
    await page.locator(".finding").filter({ hasText: "demo-lib" }).first().click();
    await page.locator(".groupSite").first().click();
    await page.waitForSelector(".edit");
    const guidePath = ["instalace/priklady/otazky.json", "priklady/otazky.json"].find((file) => existsSync(file));
    const guide = JSON.parse(readFileSync(guidePath, "utf8"));
    const rules = page.locator(".localQuestions");
    const pickGuide = async (data) => {
      await rules.locator('input[type="file"]').setInputFiles({
        name: "otazky.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(data)),
      });
    };
    const manual = requests.length;
    await rules.locator("summary").click({ timeout: 3000 });
    const sampleRule = guide.pravidla[0];
    if (width === 1366) {
      await pickGuide({ ...guide, pravidla: [{ ...sampleRule, knihovna: "dalsi-lib" }] });
      await rules.getByText(/Pro tuto knihovnu a hlášení tu žádné podmínky/).waitFor();
      assert.equal(await rules.getByRole("checkbox").count(), 0);
      await pickGuide({ ...guide, pravidla: [sampleRule, sampleRule] });
      await rules.getByText(/Soubor nelze načíst/).waitFor();
      const foreign = { ...sampleRule.podminky[0], text: "<b>Ukázková podmínka</b>" };
      await pickGuide({ ...guide, pravidla: [{ ...sampleRule, podminky: [foreign] }] });
      await rules.getByText(foreign.text, { exact: true }).waitFor();
      assert.equal(await rules.locator("b").count(), 0);
    }
    await pickGuide(guide);
    await rules.getByText("Web nabízí sdílení obrázků.", { exact: true }).waitFor();
    await rules.getByText(/Ověř v provozu/).waitFor();
    assert.equal(await rules.getByRole("checkbox").count(), 2);
    await rules.getByRole("checkbox").first().check();
    await rules.getByText("Prověřeno 1 ze 2").waitFor();
    assert.equal(await page.locator(".edit select").first().inputValue(), "note");
    assert.ok(!(await page.locator(".preview textarea").inputValue()).includes("sdílení obrázků"));
    assert.equal(await rules.evaluate((r) => r.scrollWidth <= r.clientWidth + 1), true);
    await rules.scrollIntoViewIfNeeded();
    await page.screenshot({ path: output + "/otazky" + width + ".png" });
    if (width !== 1366) {
      await rules.getByRole("button", { name: "Odebrat z této karty" }).click();
      assert.equal(await rules.getByRole("checkbox").count(), 0);
    }
    assert.equal(requests.length, manual);
    await rules.locator("summary").click();
    if (width === 1366) {
      await page.getByText("Posouzení na tvém počítači", { exact: true }).click();
      const pending = page.waitForEvent("download");
      await page.getByText("Uložit podklady do počítače").click();
      const download = await pending;
      const task = JSON.parse(readFileSync(await download.path(), "utf8"));
      delete task.summary;
      const proposal = {
        ...task,
        schema: "ops-hub/posudek@1",
        condition: "Podmínka v ukázce",
        support: 1,
        suggestion: "affected",
        citation: "src/demo.ts:7",
        rule: sampleRule.otisk,
      };
      await page.locator(".localProposal input").setInputFiles({
        name: "posudek.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(proposal)),
      });
      await page.waitForSelector(".payload");
      assert.equal(requests.filter((r) => r[0] === "POST").length, 0);
      await page.getByText("Uložit návrh bez rozhodnutí").click();
      await page.getByText("Místní návrh k ověření").waitFor();
      await rules.getByText("Prověřeno 0 ze 2").waitFor();
      await pickGuide({ ...guide, pravidla: [{ ...sampleRule, otisk: "a".repeat(64) }] });
      await rules.getByText(/Posudek vychází z jiné verze/).waitFor();
      assert.equal(await rules.getByRole("checkbox").count(), 0);
      await pickGuide(guide);
      await rules.getByText("Prověřeno 0 ze 2").waitFor();
      await page.getByText(/Přesná citace sama o sobě/).waitFor();
      const proof = page.getByRole("link", { name: /src\/demo\.ts:7/ });
      assert.equal(
        await proof.getAttribute("href"),
        "https://github.com/ukazka/" + task.repository + "/blob/" + task.commit + "/src/demo.ts#L7",
      );
      assert.match(await proof.getAttribute("rel"), /noreferrer/);
      assert.ok(!(await page.locator(".preview textarea").inputValue()).includes("demo.ts"));
      await page.selectOption(".edit select", "reject");
    }
    if (width === 390) {
      // Skutečný souběh dvou karet nad stejným nálezem. Obě autorizujeme samostatně.
      const other = await ctx.newPage();
      other.setDefaultTimeout(6000);
      await other.route("**/*", (route) =>
        route
          .request()
          .url()
          .startsWith(base + "/")
          ? route.continue()
          : route.abort(),
      );
      await other.goto(base);
      await other.fill("#token", write);
      await other.click("#login button");
      await other.click('[data-view="tasks"]');
      await other.locator(".finding").filter({ hasText: "demo-lib" }).first().click();
      await other.locator(".groupSite").first().click();
      await other.fill(".edit textarea", "Nový záznam z druhé karty");
      await other.click(".edit button");
      await other.waitForSelector(".saved");
      await other.close();
      await page.fill(".edit textarea", "Zatím neuložená poznámka k porovnání");
      await page.click(".edit button[type=submit]");
      await page.getByText("Načíst aktuální verzi").click();
      await page.locator(".history").filter({ hasText: "Nový záznam z druhé karty" }).waitFor();
      await page.locator(".draft").filter({ hasText: "Zatím neuložená poznámka k porovnání" }).waitFor();
      assert.equal(await page.locator(".edit textarea").inputValue(), "");
      assert.equal(await page.locator(".history").filter({ hasText: "Zatím neuložená poznámka" }).count(), 0);
      assert.equal(requests.filter((r) => r[0] === "POST").length, 1);
      assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes("Zatím neuložená"));
      await noOverflow();
    }
    await page.fill(".edit textarea", "Ověření na obrazovce " + width);
    await page.click(".edit button");
    await page
      .locator(".history")
      .filter({ hasText: "Ověření na obrazovce " + width })
      .waitFor();
    await page.waitForSelector(".saved");
    assert.ok((await page.locator(".history").textContent()).includes("Ověření na obrazovce " + width));
    await page.getByRole("button", { name: /Všechny dotčené weby/ }).click();
    assert.equal(await page.locator(".groupSite").count(), 2);
    await page.locator(".groupSite").first().click();
    await page
      .locator(".history")
      .filter({ hasText: "Ověření na obrazovce " + width })
      .waitFor();
    if (width === 320) {
      const change = async (action, fields) => {
        await page.selectOption(".edit [name=action]", action);
        for (const [name, value] of Object.entries(fields)) {
          const control = page.locator(".edit [name=" + name + "]");
          if (name === "impact") await control.selectOption(value);
          else await control.fill(value);
        }
        await page.click(".edit button");
        await page.locator(".history").filter({ hasText: fields.note }).waitFor();
        await noOverflow();
      };
      // U domény stačí jedna volba, odklad na pět dní i důvod doplní stránka.
      let paid;
      const ends = new Date(Date.now() + 4 * 86400_000).toISOString().slice(0, 10);
      await page.route(/\/v1\/findings\/\d+$/, async (r) => {
        if (r.request().method() === "POST") {
          paid = r.request().postDataJSON();
          return r.fulfill({ status: 409, json: { error: "Jen zkouška" } });
        }
        const response = await r.fetch(), body = await response.json();
        await r.fulfill({ response, json: { ...body, finding: { ...body.finding, kind: "check", check_id: "domain.expires", evidence: { ...body.finding.evidence, message: "datum konce " + ends } } } });
      });
      await page.getByRole("button", { name: /Všechny dotčené weby/ }).click();
      await page.locator(".groupSite").first().click();
      await page.selectOption(".edit [name=action]", "paid");
      await page.getByText("Jinak se připomene").waitFor();
      await noOverflow();
      await page.click(".edit button[type=submit]");
      await page.getByText("Jen zkouška").waitFor();
      assert.equal(paid.action, "defer");
      assert.equal(paid.note, "Zaplaceno, čekám na registr");
      // Do konce registrace zbývají čtyři dny, odklad proto skončí den před ním.
      assert.equal(paid.until, new Date(Date.parse(ends) - 86400_000).toISOString());
      await page.unroute(/\/v1\/findings\/\d+$/);
      await page.getByRole("button", { name: /Všechny dotčené weby/ }).click();
      await page.locator(".groupSite").first().click();
      await page.locator(".edit [name=action] option[value=assess]").waitFor({ state: "attached" });
      const date = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 16);
      await change("defer", { until: date, condition: "Vyjde aktualizace", note: "Naplánované připomenutí" });
      await page.getByRole("button", { name: /Všechny dotčené weby/ }).click();
      const deferred = page.locator(".groupSite").filter({ hasText: "Odloženo do" });
      assert.equal(await deferred.count(), 1);
      await deferred.click();
      await change("review", { note: "Podklady jsou připravené" });
      await change("assess", { impact: "affected", citation: "src/ukazka.ts:23", note: "Ověřeno v ukázce" });
      assert.match(
        await page.getByRole("link", { name: /src\/ukazka\.ts:23/ }).getAttribute("href"),
        /\/blob\/a{40}\/src\/ukazka\.ts#L23$/,
      );
      await change("prepare", { tests: "Obě verze prošly testy", note: "Výměna knihovny" });
      await change("deploy", { sha: "d".repeat(40), note: "Potvrzeno v přehledu vydání" });
      assert.ok((await page.locator("#inspector .actions").first().innerText()).includes("Nasazeno, čeká na ověření"));
    }
    assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes(write));
    await page.click("#close");
    // Historie v detailu se načte dřív než seznam změn. Porovnej až úplný stav po zápisu.
    await refresh();
    await page.click('[data-view="changes"]');
    // Poslední úprava výš mohla doběhnout až po vykreslení, seznam se proto před počítáním obnoví.
    await page.click("#refresh");
    await page.waitForFunction(() => !document.querySelector("#refresh").disabled);
    await page.locator(".activity").first().waitFor();
    const reloadRead = async () => {
      await page.reload();
      await page.fill("#token", read);
      await page.click("#login button");
      await page.waitForSelector("#matrix tbody tr");
      await page.click('[data-view="changes"]');
    };
    const before = await page.locator(".activity").count();
    assert.ok(before > 0);
    // Pokud změny nikdo nepotvrdil, obnovení stránky je nesmaže.
    await reloadRead();
    assert.equal(await page.locator(".activity").count(), before);
    await page.click("#acknowledge");
    await reloadRead();
    assert.equal(await page.locator(".activity").count(), 0);
    if (width === 1366) {
      await page.evaluate(() => localStorage.setItem("opsHubCursor", "0"));
      await reloadRead();
      assert.equal(await page.locator(".activity").count(), 200);
      assert.equal(await page.isDisabled("#acknowledge"), true);
      await page.route("**/v1/changes?*", (r) => r.abort(), { times: 1 });
      await page.getByText("Načíst další změny").click();
      await page.getByText(/Zkusit znovu/).click();
      await page.waitForFunction(() => document.querySelectorAll(".activity").length === 400);
      await page.click("#refresh");
      await page.waitForFunction(() => !document.querySelector("#refresh").disabled);
      const full = Number(await page.evaluate(() => document.querySelector("#changeCount").textContent));
      assert.ok(full > 412 && full < 500);
      assert.equal(await page.locator(".activity").count(), full);
      await page.click("#refresh");
      await page.waitForFunction(() => !document.querySelector("#refresh").disabled);
      assert.equal(await page.locator(".activity").count(), full);
      assert.equal(await page.evaluate(() => localStorage.getItem("opsHubCursor")), "0");
      await page.click("#acknowledge");
      assert.equal(Number(await page.evaluate(() => localStorage.getItem("opsHubCursor"))), full);
      await reloadRead();
      assert.equal(await page.locator(".activity").count(), 0);
      console.log("Změny po stránkách bez opakování a po chybě přenosu", full);
    }
    if (width === 390) {
      await page.route("**/v1/costs", (r) => r.fulfill({json:{providers}}),{times:1});
      await page.evaluate(() => showCosts(true));
      assert.equal(await charges.count(),1);
      await page.route("**/v1/overview", async (r) => {
        const response=await r.fetch();
        await r.fulfill({response,json:{...await response.json(),costsEnabled:true}});
      },{times:1});
      await page.route("**/v1/costs", (r) => r.fulfill({json:{providers}}),{times:1});
      await page.route("**/v1/findings?*", (r) => r.fulfill({ status: 401, body: "" }), { times: 1 });
      await refresh();
      await page.waitForSelector("#login");
      assert.equal(await charges.count(),0);
      assert.equal(await strip.locator("button").count(),0);
      assert.equal(await page.isVisible("#workspace"), false);
      assert.match(await page.locator("#meta").innerText(), /přihlas/);
      await page.fill("#token", read);
      await page.click("#login button");
      await page.waitForSelector("#workspace:not([hidden])");
      await page.getByText("Jen čtení", { exact: true }).waitFor();
      await page.route("**/v1/overview", (r) => r.fulfill({ status: 503, body: "" }), { times: 1 });
      await refresh();
      await page.locator("#loadError").filter({ hasText: "starší" }).waitFor();
      await refresh();
      assert.equal(await page.locator("#loadError").isVisible(), false);
    }
    if (width === 390) {
      // Stav před přidáním prvního webu, poté první web bez potíží.
      const empty = async (url, key) =>
        page.route(
          url,
          async (r) => {
            const reply = await r.fetch();
            await r.fulfill({ json: { ...(await reply.json()), [key]: [] } });
          },
          { times: 1 },
        );
      await empty("**/v1/overview", "projects");
      await empty("**/v1/findings?*", "groups");
      await page.click('[data-view="tasks"]');
      await refresh();
      assert.match(await page.locator("#findings").innerText(), /Čekáme na weby/);
      await empty("**/v1/findings?*", "groups");
      await refresh();
      assert.match(await page.locator("#findings").innerText(), /Žádné aktivní nálezy/);
      assert.match(await page.locator("#findings").innerText(), /Měření/);
      await refresh();
      assert.equal(await page.locator(".finding").count(), 5);
    }
    const external = requests.filter((r) => !r[1].startsWith(base + "/"));
    assert.equal(external.length, 0);
    assert.equal(requests.filter((r) => r[0] === "POST").length, width === 320 ? 7 : 2);
    console.log("Ověřeno v šířce " + width + " px.");
    await ctx.close();
  }
  // Žádný skutečný požadavek mimo testovací hub. Odeslání simuluje i výpadek po přijetí.
  for(const width of [1366,390,320]){
    const ctx=await browser.newContext({locale:"cs-CZ",viewport:{width,height:865},reducedMotion:"reduce"});
    const page=await ctx.newPage();
    page.setDefaultTimeout(7500);
    page.on("pageerror",e=>errors.push(e.message));
    const actions=[], reports=[];
    let visible=false, canManage=false, published=null;
    const original="Hodil by se mi v přehledu i součet za celý rok. Teď si musím sčítat jednotlivé měsíce.";
    const item={id:7,revision:1,kind:"idea",topic:"costs",created_at:"2026-11-18T12:00:00Z",message:original,has_contact:1,bucket:"new"};
    const alert={...item,id:6,kind:"security",topic:"websites",has_contact:0,message:"Na telefonu zůstane po odhlášení zobrazená část přehledu. <b>Ukázka bez dat.</b>"};
    await page.route("**/*",async route=>{
      const req=route.request(),u=new URL(req.url());
      if(u.origin!==base){ errors.push("Cizí spojení při otevření schránky.");return route.abort(); }
      if(u.pathname==="/v1/feedback"){
        reports.push(req.postDataJSON());
        return reports.length===1 ? route.fulfill({status:503,json:{error:"unavailable"}})
          : route.fulfill({status:202,json:{accepted:true}});
      }
      if(u.pathname==="/v1/monitoring" && canManage){
        const res=await route.fetch();
        return route.fulfill({json:{...await res.json(),feedbackAdmin:true}});
      }
      if(u.pathname==="/v1/feedback/inbox"){
        assert.equal(canManage,true);
        if(req.method()==="POST"){
          const v=req.postDataJSON();
          actions.push(v);
          if(v.action==="contact")return route.fulfill({json:{email:"zkouska@example.org"}});
          if(v.action==="publish"){published={...item,...v,bucket:"public",revision:2};visible=true;}
          if(v.action==="withdraw")visible=false;
          return route.fulfill({json:{ok:true}});
        }
        const filter=u.searchParams.get("filter");
        if(filter==="count")return route.fulfill({json:{count:2}});
        const news=visible?[alert]:[item,alert];
        return route.fulfill({json:{items:filter==="new"?news:filter==="public"&&visible?[published]:[],
          more:false,counts:{new:news.length,public:visible?1:0,closed:0}}});
      }
      return route.continue();
    });
    await page.goto(base);
    await page.fill("#token",read);
    await page.click("#login button");
    await page.waitForSelector("#matrix tbody tr");
    assert.equal(await page.locator("#mailbox").isVisible(),false);
    await page.click("#reportBug");
    await page.waitForSelector("dialog.fb[open]");
    await page.keyboard.press("Escape");
    await page.waitForSelector("dialog.fb",{state:"detached"});
    assert.equal(await page.evaluate(()=>document.activeElement.id),"reportBug");
    assert.deepEqual(reports,[]);
    await page.click("#reportBug");
    await page.click(".fb-types label:nth-of-type(2)");
    assert.match(await page.locator("#fb-help").innerText(),/pomohlo/);
    await page.selectOption("#fb-topic","costs");
    await page.fill("#fb-text","Přidejte přehled za celý rok.");
    await page.check(".fb-reply input");
    await page.fill("#fb-contact","nevkladat@example.org");
    await page.uncheck(".fb-reply input");
    assert.equal(await page.locator("#fb-contact").inputValue(),"");
    const fits=()=>page.evaluate(()=>[document.documentElement,...document.querySelectorAll("dialog.fb,.mb-detail,.mb-list")].every(e=>e.scrollWidth<=e.clientWidth+1));
    assert.ok(await fits());
    assert.ok(await page.locator("dialog.fb").evaluate(d=>d.clientHeight<=d.lastElementChild.offsetTop+d.lastElementChild.offsetHeight+3));
    await page.screenshot({path:join(output,"podnet-"+width+".png")});
    await page.click(".fb-submit");
    await page.waitForSelector(".fb-error:visible");
    assert.equal(await page.inputValue("#fb-text"),"Přidejte přehled za celý rok.");
    await page.click(".fb-submit");
    await page.waitForSelector(".fb-done");
    assert.equal(reports.length,2);
    assert.deepEqual(reports[0],reports[1]);
    assert.deepEqual(reports[0],{kind:"idea",topic:"costs",text:"Přidejte přehled za celý rok.",contact:"",website:"",request:reports[0].request});
    assert.match(reports[0].request,/^[0-9a-f-]{36}$/);
    await page.click(".fb-done button");
    canManage=true;
    await page.click("#refresh");
    await page.locator("#mailbox span").filter({hasText:"2"}).waitFor();
    await page.click("#mailbox");
    await page.waitForSelector("#mb-title");
    assert.ok(await fits(),"Schránka v šířce "+width);
    assert.equal(await page.locator(".mb-message").innerText(),original);
    assert.equal(await page.inputValue("#mb-title"),"");
    assert.equal(await page.inputValue("#mb-summary"),"");
    assert.deepEqual(actions,[]);
    const btn=name=>page.locator("dialog.mb").getByRole("button",{name,exact:true});
    await btn("Ukázat e-mail").click();
    await page.locator(".mb-address").filter({hasText:"zkouska@"}).waitFor();
    await page.locator(".mb-item").nth(1).click();
    assert.equal(await page.locator(".mb-message b").count(),0);
    assert.equal(await page.locator(".mb-message").innerText(),alert.message);
    assert.equal(await page.locator("#mb-title").count(),0);
    assert.doesNotMatch(await page.locator("dialog.mb").innerText(),/@/);
    await page.locator(".mb-item").first().click();
    await page.fill("#mb-title","Roční přehled");
    await page.fill("#mb-summary","Porovnat výdaje za služby za celý rok.");
    await page.selectOption("#mb-status","planned");
    await btn("Zobrazit náhled").click();
    assert.equal(await btn("Zveřejnit na webu").isEnabled(),false);
    assert.doesNotMatch(await page.locator(".mb-preview").innerText(),/soukromá|@|domácí/);
    await page.check(".mb .fb-reply input");
    await page.screenshot({path:join(output,"schranka-"+width+".png")});
    await btn("Zveřejnit na webu").click();
    await page.locator(".mb-note").filter({hasText:"zveřejněno"}).waitFor();
    assert.deepEqual(actions,[{id:7,revision:1,action:"contact"},{id:7,revision:1,action:"publish",confirmed:true,
      title:"Roční přehled",summary:"Porovnat výdaje za služby za celý rok.",status:"planned"}]);
    await page.click('[data-filter="public"]');
    await btn("Stáhnout z webu").click();
    assert.equal(actions.length,2);
    await btn("Stáhnout").click();
    await page.locator(".mb-note").filter({hasText:"staženo"}).waitFor();
    assert.equal(visible,false);
    await btn("Zavřít schránku").click();
    await page.waitForSelector("dialog.mb",{state:"detached"});
    canManage=false;
    await page.click("#refresh");
    await page.waitForSelector("#mailbox",{state:"hidden"});
    await ctx.close();
  }
  console.log("Ověřen formulář a správa podnětů na syntetických datech v šířkách 1366, 390 a 320 px.");
  // Skupiny webů: weby pod sebou se společnou barvou, bez řádku navíc, obnova, správa a čtenář.
  execute("execute", "hub-test", "--command", `
    INSERT INTO projects(id,name,repo,level,tier,url,ga4_property,updated_at) VALUES
      ('g1','example.com','dilna',2,'weby','https://example.com/','1',datetime('now')),
      ('g2','ai.example.com','dilna-ai',2,'weby','https://ai.example.com/',NULL,datetime('now')),
      ('g3','kurzy-pro-zacatecniky.example.com','kurzy',2,'weby','https://kurzy-pro-zacatecniky.example.com/',NULL,datetime('now')),
      ('g4','jiny.workers.dev','jiny',2,'weby','https://jiny.workers.dev/',NULL,datetime('now'));
    INSERT INTO checks_current(project_id,check_id,area,source,state,message,observed_at,changed_at,written_at)
      SELECT id,'web.uptime','web','hub-web',CASE id WHEN 'g3' THEN 'fail' ELSE 'ok' END,CASE id WHEN 'g3' THEN 'HTTP 503' ELSE 'HTTP 200' END,
      datetime('now'),datetime('now'),datetime('now') FROM projects WHERE id LIKE 'g_';`);
  for (const width of [1440, 390, 320]) {
    const ctx = await browser.newContext({ locale: "cs-CZ", viewport: { width, height: 865 } });
    const enter = async (key, role) => {
      const page = await ctx.newPage();
      page.setDefaultTimeout(7500);
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(base);
      await page.fill("#token", key);
      await page.click("#login button");
      await page.getByText(role, { exact: true }).waitFor();
      await page.waitForSelector("#matrix tbody tr");
      return page;
    };
    const page = await enter(write, "Režim správce");
    const rows = page.locator("#matrix > tbody > tr:not(.explain):visible");
    const shot = async (name) => {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      const wide = await page
        .locator("#matrix-wrap, #matrix td, #inspector[open]")
        .evaluateAll((all) => all.filter((n) => n.clientWidth && n.scrollWidth > n.clientWidth + 1).map((n) => n.id || n.className || n.tagName));
      assert.deepEqual(wide, [], name + " v šířce " + width + " px");
      await page.screenshot({ path: output + "/skupiny-" + name + width + ".png" });
    };
    const members = page.locator("#matrix tr.member"),
      member = members.filter({ hasText: "kurzy-pro-zacatecniky" });
    // Jména webů v pořadí tabulky, u webů ve skupině i barva. Jméno skupiny nese popisek.
    const layout = (p = page) =>
      p.locator("#matrix > tbody > tr:not(.explain)").evaluateAll((all) =>
        all.map((n) => n.querySelector("a").textContent + (/tone\d/.exec(n.className)?.[0] ?? "")));
    /** Tabulka se po změně skupin obnoví až chvíli po potvrzení. */
    const settled = async (locator, n) => {
      for (let i = 0; i < 50 && (await locator.count()) !== n; i++) await page.waitForTimeout(50);
      assert.equal(await locator.count(), n);
    };
    const inGroup = (name) => page.locator(`#matrix a[title$="skupina ${name}"]`);
    const refresh = async () => {
      await page.click("#refresh");
      await page.waitForSelector("#refresh:enabled");
    };
    // Každý web má svůj řádek hned, skupina žádný nepřidá. Sdílený hosting se neseskupuje.
    assert.equal(await rows.count(), 7);
    assert.equal(await members.count(), 3);
    assert.equal(await page.locator("#matrix tr.group, #matrix [aria-expanded][data-group]").count(), 0);
    const first = await layout();
    const at = first.findIndex((n) => n.includes("tone"));
    // Weby skupiny stojí za sebou, nejnaléhavější první, a mají stejnou barvu.
    assert.match(first[at], /^kurzy-pro-zacatecniky/);
    assert.equal(new Set(first.slice(at, at + 3).map((n) => /tone\d/.exec(n)?.[0])).size, 1);
    assert.equal(await inGroup("example.com").count(), 3);
    const band = await members.first().evaluate((n) => [n, n.cells[0]].map((x) => getComputedStyle(x).boxShadow).join());
    assert.match(band, /inset/);
    if (width === 1440)
      for (const box of await rows.evaluateAll((all) => all.map((n) => n.getBoundingClientRect().height))) assert.ok(box <= 36, "výška řádku " + box);
    await shot("prehled");
    await member.locator('[data-key="g3|"]').click();
    await page.locator("#matrix tr.explain").getByText("HTTP 503").waitFor();
    await shot("vysvetleni");
    // Obnova dat nesmí změnit pořadí ani zavřít vysvětlení.
    await page.evaluate(() => load());
    assert.deepEqual(await layout(), first);
    assert.equal(await page.locator("#matrix tr.explain").count(), 1);
    await member.locator("a").click();
    await page.waitForSelector("#detail:not([hidden])");
    assert.match(await page.locator("#detail").innerText(), /Skupina example\.com/i);
    await page.click("#detail .returnSite");
    assert.equal(await member.locator("a").evaluate((node) => node === document.activeElement), true);
    await member.locator('[data-key="g3|"]').click();
    assert.equal(await page.locator("#matrix tr.explain").count(), 0);
    if (width === 1440) {
      // Plná tabulka s dalšími oblastmi na hranicích rozložení, s dvěma skupinami vedle sebe.
      await page.route("**/v1/overview", async (r) => {
        const response = await r.fetch(), body = await response.json();
        body.areas.push("Cloudflare", "Domény", "Google", "bezpečnost");
        // Sedmá skupina má podle pořadí stejnou barvu jako první, vedle sebe ale splynout nesmí.
        for (let i = 1; i < 7; i++) body.groups.push({ id: "x" + i, name: "Skupina " + i });
        for (const p of body.projects.filter((x) => !x.group).slice(0, 2)) p.group = "x6";
        for (const p of body.projects.filter((x) => x.group === "example.com")) {
          Object.assign(p.cells, { Cloudflare: { state: "ok" }, "Domény": { state: "warn" }, Google: { state: p.id === "g2" ? "fail" : "ok" }, "bezpečnost": { state: "ok" } });
          p.to_review = p.open_advisories = 2;
        }
        // Účty v pořádku mají jediný řádek pod tabulkou, účet s potížemi zůstává mezi weby.
        const account = { ...body.projects.find((x) => x.id === "g4"), group: null, scope: "account", reporting: true, open_alerts: 0, open_advisories: 0, to_review: 0 };
        for (const [name, state, kind] of [["Cloudflare", "ok"], ["GitHub", "ok"], ["Vercel", "warn"], ["Cloudflare", "ok", "-billing"]].map(([n, s, kind = ""]) => [n, s, kind]))
          body.projects.push({ ...account, id: "account:" + name.toLowerCase() + kind + ":x", name, state, cells: { "Náklady": { state } } });
        await r.fulfill({ response, json: body });
      }, { times: 1 });
      assert.equal(await page.locator("#accounts").isVisible(), false);
      await refresh();
      assert.match((await page.locator("#accounts").innerText()).replaceAll(/\s+/g, " "), /Účty: Cloudflare provoz GitHub Cloudflare náklady/);
      const named = await layout();
      assert.ok(named.includes("Vercel") && !named.includes("GitHub"));
      const tones = (await layout()).map((n) => /tone\d/.exec(n)?.[0]);
      assert.equal(new Set(tones.filter(Boolean)).size, 2);
      for (const viewport of [320, 660, 1149, 1150, 1240, 1440]) {
        await page.setViewportSize({ width: viewport, height: 865 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport);
        const wide = await page.locator("#matrix-wrap, #matrix td").evaluateAll((all) => all.filter((n) => n.clientWidth && n.scrollWidth > n.clientWidth + 1).map((n) => n.className || n.id));
        assert.deepEqual(wide, [], "plná tabulka v šířce " + viewport + " px");
        await page.screenshot({ path: output + "/skupiny-plne" + viewport + ".png", fullPage: true });
      }
      await refresh();
    }
    const reader = await enter(read, "Jen čtení");
    assert.equal(await reader.locator("#settings").isVisible(), false);
    assert.equal(await reader.locator("#settingsMenu").evaluate((n) => n.hidden), true);
    assert.equal(await reader.locator("#matrix tr.member").count(), 3);
    await reader.close();
    // Správa: přejmenování, vyjmutí, návrat k doméně a vlastní skupina.
    await page.click('[data-view="health"]');
    await page.click("#settings");
    assert.equal(await page.locator("#openAdd").isVisible(), true);
    await shot("nastaveni");
    await page.click("#editGroups");
    // Výsledek se vypisuje u přehledu webů.
    assert.equal(await page.locator("#sites").isVisible(), true);
    await shot("sprava");
    await page.getByRole("button", { name: "Přejmenovat example.com" }).click();
    await page.fill("#groupName", "Moje <b>dílna</b>");
    await page.keyboard.press("Enter");
    await page.getByText("Skupina se teď jmenuje Moje <b>dílna</b>.").waitFor();
    await settled(inGroup("Moje <b>dílna</b>"), 3);
    assert.equal(await page.locator("#matrix b, #inspector b").count(), 0);
    await page.getByRole("button", { name: "Přesunout ai.example.com" }).click();
    await page.selectOption("#moveTo", "");
    await shot("presun");
    await page.click("#inspector .primary");
    await page.getByText("ai.example.com je samostatně.", { exact: true }).waitFor();
    await settled(members, 2);
    await page.getByRole("button", { name: "Přesunout ai.example.com" }).click();
    await page.selectOption("#moveTo", "auto");
    await page.click("#inspector .primary");
    await page.getByText("ai.example.com patří do skupiny").waitFor();
    // Otevřené vysvětlení zůstane po přesunu webu do skupiny pod jeho řádkem.
    await page.locator('[data-key="g4|web"]').evaluate((b) => b.click());
    assert.equal(await page.locator("#matrix tr.explain").count(), 1);
    await page.getByRole("button", { name: "Přesunout jiny.workers.dev" }).click();
    await page.getByRole("button", { name: "Založit s ním novou skupinu" }).click();
    await page.fill("#groupName", "Zkoušky");
    await page.click("#inspector .primary");
    await page.getByText("Skupina potřebuje aspoň dva weby.").waitFor();
    await page.getByRole("checkbox", { name: /^ai\.example\.com/ }).check();
    await shot("nova");
    await page.click("#inspector .primary");
    await page.getByText("Skupina Zkoušky je založená.").waitFor();
    await settled(inGroup("Zkoušky"), 2);
    assert.match(await page.locator("#matrix tr.explain").evaluate((n) => n.previousElementSibling.textContent), /^jiny\.workers\.dev/);
    await page.getByRole("button", { name: "Přesunout ai.example.com" }).click();
    await page.selectOption("#moveTo", "g:example.com");
    await page.click("#inspector .primary");
    await page.getByText("Skupina Zkoušky se už neukazuje, zbyl v ní jediný web.").waitFor();
    // Web ve skryté skupině jde osamostatnit natrvalo, i když už samostatně vypadá.
    await page.getByRole("button", { name: "Přesunout jiny.workers.dev" }).click();
    await page.click("#inspector .primary");
    await page.getByText("jiny.workers.dev je samostatně.", { exact: true }).waitFor();
    // Neuložená změna se nesmí tvářit jako hotová.
    await page.getByRole("button", { name: /^Přejmenovat Moje/ }).click();
    await page.route("**/v1/groups", (r) => r.fulfill({ status: 404, json: { error: "Tato skupina už neexistuje." } }), { times: 1 });
    await page.fill("#groupName", "example.com");
    await page.click("#inspector .primary");
    await page.getByText("Tato skupina už neexistuje.").waitFor();
    await page.click("#inspector .primary");
    await page.getByText("Skupina se teď jmenuje example.com.").waitFor();
    // Další šířka začne ve stejném stavu.
    for (const id of ["g2", "g4"]) await page.evaluate((auto) => api("/v1/groups", { auto }), id);
    await page.click("#close");
    assert.equal(await page.evaluate(() => document.activeElement.id), "settings");
    await refresh();
    await ctx.close();
  }
  console.log("Ověřeny skupiny webů v přehledu a jejich správa v šířkách 1440, 390 a 320 px.");
  // Stejná dočasná instalace, kterou si může spustit zájemce bez klíčů nebo účtů.
  const { startDemo } = await import("./ukazka.mjs");
  const demo = await startDemo();
  try {
    for (const width of [1366, 390, 320]) {
      const ctx = await browser.newContext({ locale: "cs-CZ", viewport: { width, height: 865 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(5000);
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route("**/*", (route) => {
        if (new URL(route.request().url()).origin === demo.url) return route.continue();
        errors.push("Ukázka se spojila s jinou službou");
        return route.abort();
      });
      await page.goto(demo.url);
      await page.click("#reportBug");
      assert.equal(await page.locator(".fb-submit").isEnabled(),false);
      assert.equal(await page.locator(".fb-visit").isVisible(),false);
      await page.keyboard.press("Escape");
      // Úvodní kartou je přehled webů, web s výpadkem je nahoře.
      await page.locator("#sites:not([hidden]) #matrix tbody tr.row-fail").waitFor();
      assert.match(await page.locator("#matrix tbody tr").first().innerText(), /obchod\.example\.org/);
      await page.click('[data-view="tasks"]');
      const outage = page
        .locator(".finding")
        .filter({ has: page.locator(".topic strong", { hasText: /^Dostupnost webu$/ }) });
      await outage.waitFor();
      assert.equal(await page.locator("#demo").isVisible(), true);
      assert.equal(await page.locator("#access").isVisible(), false);
      assert.equal(await page.locator("#login").isVisible(), false);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await page.screenshot({ path: output + "/demo" + width + ".png", fullPage: true });
      const change = async (value) => {
        const choice = page.locator("[data-result=" + value + "]");
        await choice.click();
        await page.waitForSelector("[data-result=" + value + "][aria-pressed=true]:enabled");
      };
      await change("unknown");
      assert.match(await outage.innerText(), /chybí|chybějí/i);
      await change("ok");
      await outage.waitFor({ state: "detached" });
      await page.reload();
      await page.waitForSelector("[data-result=ok][aria-pressed=true]:enabled");
      assert.equal(await outage.count(), 0);
      await page.click('[data-view="sites"]');
      const shop = page.locator("#matrix > tbody > tr").filter({ hasText: "obchod.example.org" }).first();
      await shop.locator(".state .review").waitFor();
      assert.match(await shop.locator(".state").innerText(), /k posouzení/);
      const security = shop.locator('[data-key="a|bezpečnost"]').last();
      assert.match(await security.innerText(), /k posouzení 2/);
      await security.click();
      const action = page.locator("#matrix .explain .securityAction");
      await action.waitFor();
      assert.match(await action.innerText(), /\(3\)/);
      await action.click();
      assert.match(await page.locator("#siteFilter").innerText(), /obchod\.example\.org/);
      assert.equal(await page.locator(".finding").count(), 2);
      assert.deepEqual(await page.locator(".finding .webnames").allTextContents(), [
        "obchod.example.org",
        "obchod.example.org",
      ]);
      await page.click("#siteFilter");
      assert.equal(await page.locator(".finding").count(), 3);
      await page.locator("#filters button").filter({ hasText: "Aktivní" }).click();
      await change("unknown");
      assert.match(await page.locator("#demo [role=status]").innerText(), /nezanechala/);
      await change("fail");
      await outage.click();
      await page.locator(".edit textarea").fill("Zkouška zápisu v místní ukázce");
      await page.locator(".edit button[type=submit]").click();
      await page.waitForSelector(".saved");
      assert.match(await page.locator("#content").innerText(), /Zkouška zápisu v místní ukázce/);
      await page.click("#close");
      await page.click("[data-view=changes]");
      await page
        .locator("#activity")
        .getByText(/vyřešeno/i)
        .first()
        .waitFor();
      await page.click('[data-view="sites"]');
      const magazine = page.locator("#matrix tbody tr").filter({ hasText: "magazin.example.org" }).first();
      assert.match(await magazine.innerText(), /350\s+−50 %/);
      assert.match(await magazine.innerText(), /560\s+0 %/);
      // Podrobnosti patří až pod řádek, web má v tabulce zůstat na jednom řádku.
      if (width >= 1150) assert.ok((await magazine.boundingBox()).height <= 48);
      await page.locator('[data-key="b|AI roboti"]').click();
      const explanation = page.locator("#matrix tr.explain");
      await explanation.getByText(/ChatGPT-User 70/).waitFor();
      const visitsFromAi = explanation.locator("tbody tr").filter({ hasText: "návštěvy z AI" });
      assert.equal(await visitsFromAi.locator("td").nth(1).innerText(), "21");
      assert.deepEqual((await explanation.locator("tbody tr td:nth-child(3)").allTextContents()).sort(), [
        "",
        "12,5 %",
        "37,5 %",
        "50 %",
      ]);
      assert.match(await explanation.locator(".period").innerText(), /Odpovědi robotům do .* UTC/);
      assert.match(await explanation.locator(".rowFacts").innerText(), /560 odpovědí 2xx za 7 dní do \d+\. \d+\. UTC/);
      assert.match(await explanation.locator(".rowFacts").innerText(), /odmítnuto 28 · z AI 21 návštěv/);
      assert.equal(await explanation.locator(".spark").count(), 4);
      const fits = async (selector) => {
        const overflow = await page
          .locator(selector)
          .evaluateAll((nodes) =>
            nodes
              .filter((n) => n.clientWidth && n.scrollWidth > n.clientWidth + 1)
              .map((n) => n.id || n.className || n.tagName),
          );
        assert.deepEqual(overflow, [], selector + " v šířce " + page.viewportSize().width + " px");
      };
      await fits("#matrix-wrap, #matrix td, #matrix .in, #matrix .sources, #matrix .sources table");
      assert.equal(await explanation.locator(".spark:visible").count(), 4);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await page.screenshot({ path: output + "/demoWeby" + width + ".png", fullPage: true });
      await page.locator('[data-key="b|návštěvnost"]').last().click();
      await explanation.getByRole("cell", { name: "externí odkazy", exact: true }).waitFor();
      const searchSource = explanation.locator("tbody tr").filter({ hasText: "vyhledávače" });
      assert.equal(await searchSource.locator("td").nth(1).innerText(), "140");
      assert.equal(await searchSource.locator("td").nth(3).innerText(), "-71 %");
      assert.equal(await explanation.locator(".spark").count(), 5);
      await fits("#matrix-wrap, #matrix td, #matrix .in, #matrix .sources");
      await magazine.locator('a[href="#b"]').click();
      await page.waitForSelector("#detail:not([hidden])");
      const pendingRow = page.locator("#detail tr").filter({ hasText: "Zranitelnosti v závislostech" });
      assert.match(await pendingRow.innerText(), /k posouzení/);
      assert.match(await pendingRow.innerText(), /Otevřená hlášení \(1\)/);
      if (width < 800) await fits("#detail, #detail td, #detail table");
      await page.screenshot({ path: output + "/demoDetail" + width + ".png" });
      await page.locator("#detail .returnSite").click();
      assert.equal(await page.locator("#detail").isVisible(), false);
      assert.equal(await page.locator("#matrix a:focus").innerText(), "magazin.example.org");
      if (width === 390) {
        const screens = [
          320, 360, 390, 480, 600, 601, 660, 768, 1024, 1040, 1041, 1149, 1150, 1180, 1280, 1360, 1361, 1366, 1440,
          1920,
        ];
        for (const viewport of screens) {
          await page.setViewportSize({ width: viewport, height: 865 });
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport);
          await fits("#matrix-wrap, #matrix td, #matrix .in, #matrix .sources, #matrix .cellValue");
          if (viewport === 768) await page.screenshot({ path: output + "/demoWeby768.png", fullPage: true });
        }

        // Po připojení účtu a dalších zdrojů nesmějí zmizet ovládací prvky za pravým okrajem.
        const areas = [
          "Domény",
          "Cloudflare",
          "Google",
          "Ambersight",
          "Náklady",
          "zdraví",
          "DlouhýNázevVlastníProvozníKontroly",
        ];
        await page.route(
          "**/v1/overview",
          async (route) => {
            const reply = await route.fetch();
            const value = await reply.json();
            value.areas.push(...areas);
            const item = value.projects.find((p) => p.id === "b");
            Object.assign(item.ai, { last7: 1072533, change_pct: 75 });
            item.traffic.summary.last7 = 3456789;
            item.name = "delsi-domena-hlidaneho-webu.magazin.example.org";
            for (const area of areas) item.cells[area] = { state: area === "Google" ? "warn" : "ok" };
            item.problems.push({ area: "Google" });
            await route.fulfill({ response: reply, json: value });
          },
          { times: 1 },
        );
        await page.route(
          "**/v1/projects/b",
          async (route) => {
            const reply = await route.fetch();
            const detail = await reply.json();
            detail.checks.push({
              check_id: "gsc.search",
              area: "Google",
              state: "warn",
              changed_at: new Date().toISOString(),
              message: "Zkušební pokles ve vyhledávání",
              details: [],
            });
            await route.fulfill({ response: reply, json: detail });
          },
          { times: 1 },
        );
        // Zavřít předchozí vysvětlení, aby další odpověď patřila kontrole vyhledávání.
        await page.locator('[data-key="b|návštěvnost"]').last().click();
        await page.click("#refresh");
        const extra = magazine.locator(".moreAreas button");
        await extra.first().waitFor();
        assert.equal(await extra.count(), areas.length);
        const healthy = magazine.locator(".moreAreas summary");
        assert.equal(await healthy.innerText(), "6 v pořádku");
        assert.equal(await magazine.locator(".moreAreas button:visible").count(), 1);
        assert.equal(await extra.first().innerText(), "Google · varování");
        assert.equal(await page.locator("#matrix thead th").count(), 9);
        for (const viewport of screens) {
          await page.setViewportSize({ width: viewport, height: 865 });
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport);
          await fits("#matrix-wrap, #matrix td, #matrix .cellValue, #matrix .moreAreas button");
          if ([390, 1041, 1150, 1366].includes(viewport))
            await page.screenshot({ path: output + "/demoVelke" + viewport + ".png", fullPage: true });
        }
        // Na hranici tabulkového rozložení se musí vejít i širší systémové písmo.
        await page.setViewportSize({ width: 1150, height: 865 });
        const wide = await page.addStyleTag({
          content: "#matrix { font-family: Verdana, sans-serif } #matrix, #matrix * { letter-spacing: 0.65px }",
        });
        await fits("#matrix-wrap, #matrix th, #matrix td, #matrix .moreAreas button");
        await healthy.click();
        await fits("#matrix-wrap, #matrix td, #matrix .moreAreas button");
        await healthy.click();
        await wide.evaluate((node) => node.remove());
        for (const viewport of [1366, 390]) {
          await page.setViewportSize({ width: viewport, height: 865 });
          await extra.first().click();
          if (viewport === 1366) await explanation.getByText("Zkušební pokles ve vyhledávání").waitFor();
          else await explanation.getByText("Tato kontrola nemá aktuální výsledek.").waitFor();
          assert.equal(await extra.first().getAttribute("aria-expanded"), "true");
          assert.equal(await explanation.locator("td").first().getAttribute("colspan"), "9");
          await extra.first().click();
          assert.equal(await explanation.count(), 0);
          await healthy.click();
          assert.equal(await magazine.locator(".moreAreas button:visible").count(), areas.length);
          await fits("#matrix-wrap, #matrix td, #matrix .cellValue, #matrix .moreAreas button");
          await extra.last().click();
          await explanation.getByText("Tato kontrola nemá aktuální výsledek.").waitFor();
          await healthy.click();
          await explanation.waitFor({ state: "detached" });
        }
      }
      assert.equal(await page.locator('a[href^="https:"]').count(), 0);
      // Zkrácená historie se dvěma oddělenými měřeními. Čára nesmí domýšlet mezidobí.
      await page.setViewportSize({ width, height: 865 });
      await page.route(
        "**/v1/overview",
        async (route) => {
          const reply = await route.fetch();
          const value = await reply.json();
          const item = value.projects.find((p) => p.id === "b");
          const t = item.traffic;
          t.days = [t.days.at(-3), t.days.at(-1)];
          Object.assign(t.summary, {
            last7: t.days[0].value + t.days[1].value,
            prev7: null,
            change_pct: null,
            days_covered: 2,
          });
          t.sources = null;
          await route.fulfill({ response: reply, json: value });
        },
        { times: 1 },
      );
      await page.click("#refresh");
      await magazine.getByText(/2 ze 7 dní/).waitFor();
      assert.equal(await magazine.locator(".spark polyline").count(), 0);
      assert.equal(await magazine.locator(".spark circle").count(), 2);
      assert.match(await magazine.locator(".spark").getAttribute("aria-label"), /chybějící dny 1/);
      assert.doesNotMatch(await magazine.innerText(), /z AI 21/);
      await fits("#matrix-wrap, #matrix .cellValue");
      await ctx.close();
    }
    console.log("Ověřena ukázka bez účtů, výpadek, chybějící měření, ověřený návrat i zápis poznámky.");
  } finally {
    await demo.close();
  }
  assert.deepEqual(errors, []);
  // Klíče existují jen v této dočasné instalaci. Wrangler má adresář s vazbou DB
  // i pro vydání klíče, veškeré požadavky jdou na tentýž lokální Worker.
  const issue = (...flags) => {
    const text = execFileSync(process.execPath, [resolve("scripts/issue-token.mjs"), "a", ...flags], {
      cwd: temp,
      env,
      encoding: "utf8",
    });
    const name = text.match(/\.wrangler[/\\]predani-[\w-]+[/\\]OPS_HUB_TOKEN\.txt/);
    assert.ok(!!name, "Chybí cesta k souboru pro předání.");
    const key = readFileSync(join(temp, name[0]), "utf8").trim();
    assert.ok(key.length >= 32 && !text.includes(key));
    return key;
  };
  const submit = async (key, project = "a") => {
    const r = await fetch(base + "/v1/report", {
      method: "POST",
      headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: JSON.stringify({
        schema: "ops-hub/report@1",
        project,
        source: "ukazka",
        checks: [{ id: "hotovo", state: "ok" }],
      }),
    });
    await r.body?.cancel();
    return r.status;
  };
  const previous = issue();
  assert.equal(await submit(previous), 202);
  assert.equal(await submit(previous, "b"), 403);
  const updated = issue("--obnovit");
  assert.equal(await submit(previous), 401);
  assert.equal(await submit(updated), 202);
  console.log("Ověřeno vydání a výměna klíče webu v místní D1 včetně omezení na jediný projekt.");
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    const stopped = once(server, "exit");
    server.kill("SIGTERM");
    await stopped;
  }
  rmSync(temp, { recursive: true, force: true });
}
