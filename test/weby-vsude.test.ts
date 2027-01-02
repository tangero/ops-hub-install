// Přidávání webů na stránce má každý druh hubu. Kde je seznam v souboru, stránka ho jen doplňuje.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { makeDb } from "./d1-shim";
import { createHub, handleScheduled, type Sites } from "../src/index";
import type { Env } from "../src/types";

const WRITE = "w".repeat(40), base = "https://hub.muj.cz";
const FILE = "weby:\n  - name: a.cz\n";
let env: Env, inventory: string, down: boolean, vercel: (u: URL, init?: RequestInit) => Response, seen: { url: URL; init?: RequestInit }[];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-10T10:00:00Z") });
  env = { DB: makeDb(), WRITE_TOKEN: WRITE, READ_TOKEN: "r".repeat(40), REGISTRY_REPO: "ja/registr", REGISTRY_PATH: "inventory.yml", GITHUB_TOKEN: "g" };
  inventory = "tier1:\n  - { name: a.cz, repo: a, ops: { id: a } }\n";
  down = false;
  seen = [];
  vercel = () => new Response("", { status: 404 });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.hostname === "api.github.com") return down ? new Response("", { status: 500 }) : new Response(inventory);
    if (u.hostname === "api.vercel.com") return seen.push({ url: u, init }), vercel(u, init);
    if (u.hostname === "api.cloudflare.com") {
      const path = u.pathname.replace("/client/v4", "").replace("/accounts/" + "a".repeat(32), "");
      const result = path === "/zones" ? [{ id: "1".repeat(32), name: "muj.cz", status: "active", account: { id: "a".repeat(32) } }]
        : path === "/accounts" ? [{ id: "a".repeat(32) }] : path === "/workers/domains" ? [{ hostname: "worker.muj.cz" }] : [];
      return Response.json({ success: true, result, result_info: { page: 1, total_pages: 1 } });
    }
    return new Response("ok");
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const call = async (sites: Sites | undefined, path: string, body?: unknown) => {
  const r = await createHub(sites).fetch(new Request(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin: base, "x-ops-hub": "1", "content-type": "application/json", authorization: "Bearer " + WRITE },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, { waitUntil: () => {} } as any);
  return { status: r.status, body: (await r.json()) as any };
};
const active = async () =>
  (await env.DB.prepare("SELECT id FROM projects WHERE active=1 AND scope='web' ORDER BY id").all<{ id: string }>()).results.map((r) => r.id);
/** Posune hodiny i pro následující požadavky ze stránky. */
const cron = (sites: Sites | undefined, days = 0) => {
  vi.setSystemTime(Date.now() + days * 86_400_000 + 60_000);
  return handleScheduled(env, new Date(), sites);
};

it.each([["inventory.yml", undefined], ["weby.yml", FILE]] as [string, string | undefined][])(
  "web přidaný na stránce doplní %s a přežije další načtení souboru", async (_, sites) => {
    await cron(sites);
    const added = await call(sites, "/v1/sites", { revision: 0, add: "novy.cz" });
    expect(added.body).toMatchObject({ id: "novy.cz", active: true, sites: { file: true, items: [{ id: "novy.cz" }] } });
    expect(await active()).toEqual(["a", "novy.cz"]);
    await cron(sites, 2);
    expect(await active()).toEqual(["a", "novy.cz"]);
    // Web ze souboru stránka podruhé nepřidá a sama ho nezmění.
    expect((await call(sites, "/v1/sites", { revision: 1, add: "www.a.cz" })).status).toBe(409);
    expect((await call(sites, "/v1/sites", { revision: 1, remove: "a" })).status).toBe(404);
    // Pauza zahodí výsledky, návrat začne novým měřením.
    expect((await call(sites, "/v1/sites", { revision: 1, remove: "novy.cz" })).status).toBe(200);
    expect(await active()).toEqual(["a"]);
    expect((await env.DB.prepare("SELECT * FROM checks_current WHERE project_id='novy.cz'").all()).results).toEqual([]);
    expect((await call(sites, "/v1/sites", { revision: 2, resume: "novy.cz" })).status).toBe(200);
    expect(await active()).toEqual(["a", "novy.cz"]);
    expect((await call(sites, "/v1/monitoring")).body.sites).toMatchObject({ revision: 3, file: true });
  });
it("web, který je v obou seznamech, se řídí souborem", async () => {
  await cron(undefined);
  await call(undefined, "/v1/sites", { revision: 0, add: "novy.cz" });
  inventory += "  - { name: www.novy.cz, repo: novy, ops: { id: novy } }\n";
  await cron(undefined, 2);
  expect(await active()).toEqual(["a", "novy"]);
});
it("po přesunu do souboru stránka webu neodvolá klíč a obnova ho nechá aktivní", async () => {
  await cron(undefined);
  await call(undefined, "/v1/sites", { revision: 0, add: ["novy.cz", "pauza.cz"] });
  await env.DB.prepare("INSERT INTO push_tokens VALUES('novy.cz','otisk','2027-01-10',NULL)").run();
  // Hub soubor od změny ještě nečetl, stránka proto web pořád nabízí k odebrání.
  inventory += "  - { name: novy.cz, repo: novy, ops: { id: novy.cz } }\n";
  expect((await call(undefined, "/v1/sites", { revision: 1, remove: "novy.cz", retire: true })).status).toBe(409);
  expect(await active()).toEqual(["a", "novy.cz", "pauza.cz"]);
  expect((await env.DB.prepare("SELECT project_id FROM push_tokens").all()).results).toEqual([{ project_id: "novy.cz" }]);
  const { sites } = (await call(undefined, "/v1/monitoring")).body;
  expect(sites.items.map((s: any) => s.id)).toEqual(["pauza.cz"]);
  // Pozastavená položka po návratu webu v souboru také zmizí.
  await call(undefined, "/v1/sites", { revision: sites.revision, remove: "pauza.cz" });
  inventory += "  - { name: pauza.cz, ops: { id: pauza.cz } }\n";
  await cron(undefined, 2);
  expect(await active()).toEqual(["a", "novy.cz", "pauza.cz"]);
  expect((await call(undefined, "/v1/monitoring")).body.sites).toMatchObject({ items: [] });
  expect(JSON.parse((await env.DB.prepare("SELECT body FROM site_list").first<{ body: string }>())!.body)).toEqual({ weby: [] });
  down = true;
  expect((await call(undefined, "/v1/sites", { revision: 9, remove: "x.cz", retire: true })).status).toBe(502);
});
it("web zmizelý ze souboru jde přidat na stránce a nezablokuje ostatní", async () => {
  inventory += "  - { name: obchod.cz, repo: obchod, ops: { id: obchod.cz } }\n";
  await cron(undefined);
  inventory = inventory.split("\n").slice(0, 2).join("\n");
  await cron(undefined, 2);
  const { body } = await call(undefined, "/v1/sites", { revision: 0, add: ["obchod.cz", "dalsi.cz"] });
  expect(body.active).toBe(true);
  expect(body.ids[0]).toMatch(/^obchod\.cz-r[0-9a-f]{16}$/);
  expect(await active()).toEqual(["a", "dalsi.cz", body.ids[0]]);
});
it("web, který už je v souboru, stránka nepotvrdí ani před prvním načtením", async () => {
  const r = await call(FILE, "/v1/sites", { revision: 0, add: "a.cz" });
  expect(r).toMatchObject({ status: 409, body: { error: expect.stringContaining("podle souboru") } });
  expect(await active()).toEqual(["a"]);
});
it("přepnutí na vstup z tlačítka nezahodí weby ze souboru, ani opakovaně", async () => {
  await cron(FILE);
  await call(FILE, "/v1/sites", { revision: 0, add: "novy.cz" });
  for (let i = 0; i < 2; i++) {
    expect(await cron(null)).toBe(false);
    expect(await active()).toEqual(["a", "novy.cz"]);
  }
});
it("web odebraný z registru přestane vyžadovat zónu Cloudflare", async () => {
  inventory += "  - { name: b.cz, ops: { id: b } }\n";
  env.CF_TOKEN = "klic";
  await cron(undefined);
  for (const id of ["a", "b"])
    await env.DB.prepare("INSERT INTO checks_current(project_id,check_id,source,state,changed_at,written_at,observed_at) VALUES(?,'cf.certificates:x','hub-inventory','ok','2027-01-10','2027-01-10','2027-01-10')").bind(id).run();
  inventory = inventory.split("\n").slice(0, 2).join("\n");
  await cron(undefined, 2);
  expect((await env.DB.prepare("SELECT project_id FROM checks_current WHERE source='hub-inventory'").all()).results).toEqual([{ project_id: "a" }]);
});
it("výpadek GitHubu přidání nezahodí a dosavadní weby se hlídají dál", async () => {
  await cron(undefined);
  down = true;
  expect((await call(undefined, "/v1/sites", { revision: 0, add: "novy.cz" })).body).toMatchObject({ id: "novy.cz", active: false });
  expect(await active()).toEqual(["a"]);
  down = false;
  await cron(undefined);
  expect(await active()).toEqual(["a", "novy.cz"]);
});

const project = (name: string, production: string[], alias: object[] = []) => ({ name, alias, targets: { production: { alias: production } } });
const integration = { VERCEL_CLIENT_ID: "oac_x", VERCEL_CLIENT_SECRET: "tajemstvi-integrace", VERCEL_INSTALLATION: "icfg_x" };
it("vlastníkův hub najde weby z Cloudflare i Vercelu a hlídané vynechá", async () => {
  await cron(undefined);
  Object.assign(env, integration, { CF_TOKEN: "klic" });
  vercel = (u) => {
    if (u.pathname === "/v2/oauth/access_token") return Response.json({ access_token: "hodinovy", expires_in: 3600, team_id: "team_1" });
    return u.searchParams.get("from")
      ? Response.json({ projects: [project("c", ["c.vercel.app", "c-git-main-ja.vercel.app"])], pagination: { count: 1, next: null } })
      : Response.json({
          projects: [
            project("a", ["www.a.cz", "a-x.vercel.app"]),
            project("b", ["b.cz", "b.vercel.app"], [
              { domain: "stary.cz", target: "PRODUCTION", redirect: "b.cz" },
              { domain: "vetev.b.cz", target: "PREVIEW", gitBranch: "vetev" },
              { domain: "shop.b.cz", target: "PRODUCTION" },
            ]),
            project("bez nasazení", []),
            { name: "prázdný", targets: null },
          ],
          pagination: { count: 4, next: "dal" },
        });
  };
  const { body } = await call(undefined, "/v1/sites/find", {});
  expect(body.items.map((i: any) => [i.name, i.from, i.trial])).toEqual([
    ["b.cz", "Vercel", false],
    ["shop.b.cz", "Vercel", false],
    ["c.vercel.app", "Vercel", true],
    ["muj.cz", "doména", false],
    ["worker.muj.cz", "Workers", false],
  ]);
  expect(body).toMatchObject({ hidden: { watched: 1 }, problems: [], missing: [] });
  // Tajemství jde jen v těle žádosti o klíč, do projektů už krátkodobý klíč s týmem.
  expect(seen[0].url.search).toBe("");
  expect(new URLSearchParams(String(seen[0].init!.body)).get("grant_type")).toBe("client_credentials");
  expect(seen.slice(1).map((s) => [s.url.pathname, s.url.searchParams.get("teamId"), new Headers(s.init!.headers).get("authorization")]))
    .toEqual([["/v10/projects", "team_1", "Bearer hodinovy"], ["/v10/projects", "team_1", "Bearer hodinovy"]]);
  expect(JSON.stringify(body)).not.toContain("tajemstvi");
});
it("web z nabídky Vercelu si uloží projekt i repozitář a jdou změnit ve všech hubech", async () => {
  await cron(undefined);
  Object.assign(env, integration);
  vercel = (u) => u.pathname === "/v2/oauth/access_token" ? Response.json({ access_token: "hodinovy", team_id: "team_1" })
    : Response.json({ projects: [
        { ...project("moje-skoly", ["skoly.cz"]), link: { type: "github", org: "ja", repo: "skoly-web" } },
        { ...project("jinde", ["jinde.cz"]), link: { type: "gitlab", repo: "nas" } },
      ] });
  const { items } = (await call(undefined, "/v1/sites/find", {})).body;
  expect(items).toMatchObject([{ name: "jinde.cz", vercel_project: "jinde" }, { name: "skoly.cz", vercel_project: "moje-skoly", cost_repo: "ja/skoly-web" }]);
  expect(items[0]).not.toHaveProperty("cost_repo");
  const { url, vercel_project, cost_repo } = items[1];
  const saved = await call(undefined, "/v1/sites", { revision: 0, add: [{ url, vercel_project, cost_repo }, "dalsi.cz"] });
  expect(saved.body.sites.items).toMatchObject([{ id: "skoly.cz", cost_repo: "ja/skoly-web", vercel_project: "moje-skoly" }, { id: "dalsi.cz" }]);
  const row = () => env.DB.prepare("SELECT repo,cost_repo,vercel_project,health_url,expected_text,slow_ms FROM projects WHERE id='skoly.cz'").first();
  expect(await row()).toMatchObject({ cost_repo: "ja/skoly-web", vercel_project: "moje-skoly", health_url: null });
  // Pole repo by zapnulo hlídání zranitelností u repozitáře, který hlídač nezná.
  expect(await row()).toMatchObject({ repo: null });
  // Starší otevřená stránka podrobnosti neposílá, nesmí je tedy smazat. Prázdná hodnota je smaže.
  await call(undefined, "/v1/sites", { revision: 1, set: "skoly.cz", slow_seconds: 3, expected_text: "Školy" });
  expect(await row()).toMatchObject({ cost_repo: "ja/skoly-web" });
  await call(undefined, "/v1/sites", { revision: 2, set: "skoly.cz", cost_repo: "", health_url: "https://skoly.cz/health" });
  expect(await row()).toMatchObject({ cost_repo: null, vercel_project: "moje-skoly", health_url: "https://skoly.cz/health", expected_text: "Školy", slow_ms: 3000 });
  for (const bad of [{ cost_repo: "a/ja/web" }, { vercel_project: "a b" }, { health_url: "http://skoly.cz/health" }, { cost_repo: 5 }])
    expect((await call(undefined, "/v1/sites", { revision: 3, set: "skoly.cz", ...bad })).status).toBe(400);
  // Pauza a návrat zachová stejný web i s podrobnostmi.
  await call(undefined, "/v1/sites", { revision: 3, remove: "skoly.cz" });
  expect((await call(undefined, "/v1/sites", { revision: 4, resume: "skoly.cz" })).body).toMatchObject({ id: "skoly.cz", active: true });
  expect(await row()).toMatchObject({ vercel_project: "moje-skoly" });
});
it("kontrolu zdraví najde jen podle známého stavu, ne podle stránky na každé adrese", async () => {
  const answer = (health: (path: string) => Response) => vi.stubGlobal("fetch", vi.fn(async (u: string | URL) => health(new URL(String(u)).pathname)));
  const page = () => new Response("<h1>Web</h1>");
  answer((path) => (path === "/api/health" ? Response.json({ status: "healthy" }) : page()));
  expect((await call(null, "/v1/sites/health", { url: "https://a.cz/" })).body.health_url).toBe("https://a.cz/api/health");
  // Právě nemocná aplikace kontrolu zdraví má, stránka s chybou ne.
  answer((path) => (path === "/health" ? Response.json({ status: "down" }, { status: 503 }) : page()));
  expect((await call(null, "/v1/sites/health", { url: "https://a.cz/" })).body.health_url).toBe("https://a.cz/health");
  answer(page);
  expect((await call(null, "/v1/sites/health", { url: "https://a.cz/" })).body).toEqual({
    health_url: null, tried: ["https://a.cz/health", "https://a.cz/api/health", "https://a.cz/healthz"],
  });
  expect((await call(null, "/v1/sites/health", { url: "http://a.cz" })).status).toBe(400);
});
it("stačí samotný Vercel, i starší integrace na náklady", async () => {
  Object.assign(env, { VERCEL_BILLING_TOKEN: "trvaly", VERCEL_BILLING_TEAM: "team_2" });
  vercel = () => Response.json([project("b", ["b.cz"])]);
  expect((await call(null, "/v1/sites/find", {})).body).toMatchObject({ items: [{ name: "b.cz", from: "Vercel" }], missing: ["Cloudflare"] });
  expect(seen.map((s) => s.url.pathname + s.url.searchParams.get("teamId"))).toEqual(["/v10/projectsteam_2"]);
});
it("chyba Vercelu nezakryje weby z Cloudflare a řekne, co opravit", async () => {
  Object.assign(env, integration, { CF_TOKEN: "klic" });
  vercel = () => new Response("", { status: 403 });
  const { body } = await call(null, "/v1/sites/find", {});
  expect(body.items.map((i: any) => i.name)).toEqual(["muj.cz", "worker.muj.cz"]);
  expect(body.problems).toEqual([expect.stringContaining("oprávnění Project pro čtení")]);
  delete env.CF_TOKEN;
  expect(await call(null, "/v1/sites/find", {})).toMatchObject({ status: 502, body: { error: expect.stringContaining("Vercelu") } });
});
it("bez připojené služby řekne, co připojit, a z terminálu pošle do návodu", async () => {
  for (const [sites, terminal] of [[FILE, true], [null, false], [undefined, false]] as const)
    expect(await call(sites, "/v1/sites/find", {})).toMatchObject({ status: 200, body: { items: [], missing: ["Cloudflare", "Vercel"], terminal } });
  // Předvyplněný klíč na stránce musí mít stejná oprávnění jako v návodu.
  const link = /https:\/\/dash\.cloudflare\.com\/profile\/api-tokens[^)"]*/;
  const guide = ["instalace/NAVOD.md", "NAVOD.md"].find((f) => existsSync(f))!;
  expect(link.exec(readFileSync("public/pridat.js", "utf8"))![0]).toBe(link.exec(readFileSync(guide, "utf8"))![0]);
});
