import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { handleFetch, handleScheduled } from "../src/index";
import { siteFromInput } from "../src/sites";
import type { Env } from "../src/types";

const WRITE = "w".repeat(40),
  READ = "r".repeat(40),
  base = "https://hub.example.org";
let env: Env, urls: string[];
beforeEach(() => {
  env = { DB: makeDb(), WRITE_TOKEN: WRITE, READ_TOKEN: READ };
  urls = [];
  vi.stubGlobal("fetch", vi.fn(async (u: string) => (urls.push(u), new Response("ok"))));
});
afterEach(() => vi.unstubAllGlobals());

const post = (body: unknown, token = WRITE, sites: string | null | "github" = null, headers = {}) =>
  handleFetch(
    new Request(base + "/v1/sites", {
      method: "POST",
      headers: { origin: base, "x-ops-hub": "1", "content-type": "application/json", authorization: "Bearer " + token, ...headers },
      body: JSON.stringify(body),
    }),
    env,
    sites === "github" ? undefined : sites,
  );
const get = async (path: string, sites: null | "github" = null) =>
  (await handleFetch(new Request(base + path, { headers: { authorization: "Bearer " + READ } }), env, sites === "github" ? undefined : sites)).json() as Promise<any>;
const active = async () => (await get("/v1/overview")).projects.map((p: { id: string }) => p.id);

it("nový web má výsledek hned a další cron ho měří dál", async () => {
  expect((await get("/v1/monitoring")).sites).toEqual({ revision: 0, items: [] });
  const r = await post({ revision: 0, add: "Example.com" });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({
    id: "example.com",
    active: true,
    sites: { revision: 1, items: [{ id: "example.com", name: "example.com", url: "https://example.com/" }] },
  });
  expect((await get("/v1/overview")).projects).toMatchObject([{ id: "example.com", state: "ok" }]);
  // Druhý web změří jen sebe.
  urls.length = 0;
  expect((await post({ revision: 1, add: "https://example.org/obchod/" })).status).toBe(200);
  expect(urls).toEqual(["https://example.org/obchod/"]);
  expect(await handleScheduled(env, new Date(Date.now() + 60_000), null)).toBe(true);
  expect((await active()).sort()).toEqual(["example.com", "example.org:obchod"]);
});
it("odebraný web zmizí i s upozorněním, poslední také", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
  await post({ revision: 0, add: "example.com" });
  const open = async () => (await env.DB.prepare("SELECT 1 FROM alerts WHERE closed_at IS NULL").all()).results.length;
  expect(await open()).toBe(1);
  expect((await post({ revision: 1, remove: "example.com" })).status).toBe(200);
  expect(await active()).toEqual([]);
  expect(await open()).toBe(0);
  expect((await post({ revision: 2, remove: "example.com" })).status).toBe(404);
});
it("mění jen správce ze stejného původu a jen v hubu se seznamem v D1", async () => {
  const add = { revision: 0, add: "example.com" };
  expect((await post(add, READ)).status).toBe(403);
  expect((await post(add, "x")).status).toBe(403);
  expect((await post(add, WRITE, null, { origin: "https://jinde.example" })).status).toBe(403);
  expect((await post(add, WRITE, "github")).status).toBe(405);
  expect((await post(add, WRITE, "weby:\n  - name: a.cz\n")).status).toBe(405);
  expect((await get("/v1/monitoring", "github")).sites).toBeNull();
  expect((await env.DB.prepare("SELECT 1 FROM site_list").all()).results).toEqual([]);
});
it("stará karta nic nepřepíše a stejný web nejde přidat dvakrát", async () => {
  await post({ revision: 0, add: "example.com" });
  expect((await post({ revision: 0, add: "example.org" })).status).toBe(409);
  for (const same of ["example.com", "www.example.com", "https://example.com/"])
    expect((await (await post({ revision: 1, add: same })).json() as { error: string }).error).toContain("už v seznamu je");
  expect((await post({ revision: 1, add: "example.net" })).status).toBe(200);
  expect((await active()).sort()).toEqual(["example.com", "example.net"]);
  expect((await post({ revision: 2 })).status).toBe(400);
  expect((await post({ revision: 2, add: "a.cz", remove: "example.com" })).status).toBe(400);
});
it("hub převedený z weby.yml o dosavadní weby nepřijde", async () => {
  await handleScheduled(env, new Date(Date.now() - 60_000), "weby:\n  - name: a.cz\n");
  expect((await post({ revision: 0, add: "b.cz" })).status).toBe(409);
  expect(await active()).toEqual(["a"]);
});
it.each(["", "web", "http://a.cz", "a.cz:8443", "https://u:p@a.cz", "a.cz?x=1", "a.cz#x", "1.2.3.4", "localhost", "a b.cz", 7, "ftp://a.cz"])(
  "odmítne %j česky",
  (input) => expect(siteFromInput(input)).toMatchObject({ status: 400, error: expect.stringMatching(/\.$/) }),
);
it("přijme doménu s diakritikou i cestu", () => {
  expect(siteFromInput("háčky.cz")).toMatchObject({ site: { url: new URL("https://háčky.cz/").href } });
  expect(siteFromInput(" https://a.cz/Blog/ ")).toEqual({ site: { id: "a.cz:_42log", name: "a.cz/Blog", url: "https://a.cz/Blog/" } });
});
it("různé adresy mají různá id, koncové lomítko se měří tak, jak ho správce zadal", async () => {
  const id = (input: string) => (siteFromInput(input) as { site: { id: string } }).site.id;
  const all = ["shop.web.cz", "shop-web.cz", "web.cz", "web.com", "web.cz/a/b", "web.cz/a-b", "web.cz/A", "web.cz/a", "web.cz/a_b", "web.cz/a:b"];
  expect(new Set(all.map(id)).size).toBe(all.length);
  await post({ revision: 0, add: "https://web.cz/blog/" });
  expect(urls).toEqual(["https://web.cz/blog/"]);
  expect((await post({ revision: 1, add: "https://web.cz/blog" })).status).toBe(409);
  // Podrobnosti webu se otevřou i s dvojtečkou v id.
  expect((await get("/v1/projects/" + encodeURIComponent("web.cz:blog"))).project.name).toBe("web.cz/blog");
});
it("při neúspěšném přihlášení řekne proč, ale jen v kopii z tlačítka", async () => {
  const hint = async (key: string | null, sites: null, ...vars: Partial<Env>[]) => {
    const r = await handleFetch(
      new Request(base + "/v1/overview", { headers: key ? { authorization: "Bearer " + key } : {} }),
      Object.assign({ DB: env.DB }, ...vars) as Env,
      sites,
    );
    expect(r.status).toBe(401);
    return ((await r.json()) as { hint: string | null }).hint;
  };
  // Bez zadaného klíče stránka nabídne passkey, o WRITE_TOKEN se nezmiňuje.
  expect(await hint(null, null, { WRITE_TOKEN: "" })).toBeNull();
  expect(await hint(null, null, { WRITE_TOKEN: "heslo" })).toBeNull();
  // I správně opsaný krátký klíč zůstane odmítnutý.
  expect(await hint("heslo", null, { WRITE_TOKEN: "heslo" })).toContain("příliš krátký");
  expect(await hint("sest", null, { WRITE_TOKEN: "sest nahodnych slov oddelenych mezerami x" })).toContain("mezeru");
  expect(await hint("x", null, { WRITE_TOKEN: WRITE, MCP_TOKEN: WRITE })).toContain("stejný jako");
  expect(await hint("x", null, { WRITE_TOKEN: WRITE })).toContain("nesouhlasí");
  expect(await hint(null, null, { WRITE_TOKEN: WRITE })).toBeNull();
  const r = await handleFetch(new Request(base + "/v1/overview"), {} as Env);
  expect(await r.json()).toEqual({ error: "nepřihlášen", hint: null });
});
it("adresu hubu do upozornění určí jen přihlášený správce a platí první", async () => {
  const saved = async () => (await env.DB.prepare("SELECT url FROM hub_address").all<{ url: string }>()).results.map((r) => r.url);
  const visit = (origin: string, key: string, sites: null | undefined, e = env) =>
    handleFetch(new Request(origin + "/v1/monitoring", { headers: { authorization: "Bearer " + key } }), e, sites);
  await visit("https://cizi.example", "x", null);
  await visit("https://ctenar.example", READ, null);
  await visit(base, WRITE, undefined);
  await visit(base, WRITE, null, { ...env, HUB_URL: "https://nastavena.example" });
  await visit("http://localhost:8787", WRITE, null);
  expect(await saved()).toEqual([]);
  await visit(base, WRITE, null);
  await visit("https://druha.example", WRITE, null);
  expect(await saved()).toEqual([base]);

  const sent: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (u: string, i?: RequestInit) => {
    if (!u.includes("hooks.slack.com")) return new Response("", { status: 500 });
    sent.push(String(i!.body));
    return new Response("ok");
  }));
  env.SLACK_WEBHOOK = "https://hooks.slack.com/services/T/T/T";
  await post({ revision: 0, add: "web.cz" });
  await handleScheduled(env, new Date(Date.now() + 60_000), null);
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.join()).toContain(base);
  // Ztracená tabulka nesmí zastavit přehled ani cron.
  await env.DB.prepare("DROP TABLE hub_address").run();
  expect((await visit(base, WRITE, null)).status).toBe(200);
  expect(await handleScheduled(env, new Date(Date.now() + 120_000), null)).toBe(true);
});

it("pauza, návrat, trvalé vyřazení a nová evidence téže adresy se nepromíchají", async () => {
  const db = env.DB;
  await post({ revision: 0, add: "example.com" });
  await db.prepare("INSERT INTO push_tokens(project_id,token_sha256,created_at) VALUES('example.com','otisk','2026-01-01')").run();
  await db.prepare("INSERT INTO check_events(project_id,check_id,to_state,at,message) VALUES('example.com','pokus','ok','2026-01-01','starý web')").run();
  const issued = () => db.prepare("SELECT 1 FROM push_tokens WHERE project_id='example.com'").first();
  const pause = await (await post({ revision:1, remove:"example.com" })).json() as any;
  expect(pause.sites.paused).toEqual([{id:"example.com", name:"example.com"}]);
  expect((await get("/v1/monitoring")).sites).not.toHaveProperty("paused");
  expect(await issued()).toBeTruthy();
  expect(await active()).toEqual([]);
  expect((await post({revision:2,add:"example.com"})).status).toBe(409);
  expect((await post({revision:2,resume:"example.com"})).status).toBe(200);
  expect(await issued()).toBeTruthy();
  expect(await active()).toEqual(["example.com"]);
  const retire = {revision:3,remove:"example.com",retire:true};
  expect((await post(retire,READ)).status).toBe(403);
  expect((await post({...retire,revision:1})).status).toBe(409);
  expect(await issued()).toBeTruthy();
  expect((await post(retire)).status).toBe(200);
  expect(await issued()).toBeNull();
  expect(await active()).toEqual([]);
  const fresh = await (await post({ revision:4, add:"example.com" })).json() as any;
  expect(fresh.id).toMatch(/^example\.com-r[a-f0-9]{16}$/);
  expect(JSON.stringify(await get("/v1/projects/" + fresh.id))).not.toContain("starý web");
  expect((await get("/v1/projects/example.com")).error).toBeTruthy();
  expect(await db.prepare("SELECT 1 FROM check_events WHERE message='starý web'").first()).toBeTruthy();
  expect(await db.prepare("SELECT 1 FROM push_tokens WHERE project_id=?").bind(fresh.id).first()).toBeNull();
  expect((await post({revision:5,remove:fresh.id})).status).toBe(200);
  expect((await post({revision:6,remove:fresh.id,retire:true})).status).toBe(200);
  expect(await db.prepare("SELECT count(*) n FROM retired_projects").first()).toEqual({n:2});
});

it("selhání zápisu seznamu vrátí i odvolání oprávnění a auditní stopu", async () => {
  const db = env.DB;
  await post({ revision:0,add:"example.com" });
  await db.prepare("INSERT INTO push_tokens(project_id,token_sha256,created_at) VALUES('example.com','otisk','2026-01-01')").run();
  await db.prepare("CREATE TRIGGER stop_list BEFORE UPDATE ON site_list BEGIN SELECT RAISE(ABORT,'zkouška'); END").run();
  const {changeSites} = await import("../src/sites");
  await expect(changeSites(db,{revision:1,remove:"example.com",retire:true},new Date())).rejects.toThrow("zkouška");
  expect(await active()).toEqual(["example.com"]);
  for (const table of ["retired_projects","admin_events WHERE action='retire'"])
    expect(await db.prepare("SELECT 1 FROM " + table).first()).toBeNull();
  expect(await db.prepare("SELECT 1 FROM push_tokens").first()).toBeTruthy();
});

it("víc webů přidá jedním zápisem, známé přeskočí a při překlepu neuloží nic", async () => {
  await post({ revision: 0, add: "a.cz" });
  urls.length = 0;
  const wrong = await post({ revision: 1, add: ["b.cz", "http://c.cz", "nic"] });
  expect(wrong.status).toBe(400);
  expect(((await wrong.json()) as { error: string }).error).toMatch(/http:\/\/c\.cz:.*nic:/);
  const r = await post({ revision: 1, add: ["www.a.cz", "b.cz", "https://b.cz/", "c.cz"] });
  expect(await r.json()).toMatchObject({ ids: ["b.cz", "c.cz"], skipped: ["www.a.cz"], active: true, sites: { revision: 2 } });
  expect(await active()).toEqual(["a.cz", "b.cz", "c.cz"]);
  // Víc webů najednou měří až cron.
  expect(urls).toEqual([]);
  expect((await post({ revision: 2, add: ["a.cz", "b.cz"] })).status).toBe(409);
  expect((await post({ revision: 2, add: [] })).status).toBe(400);
  expect((await post({ revision: 2, add: Array.from({ length: 51 }, (_, i) => `w${i}.cz`) })).status).toBe(400);
});
it("hromadné přidání nepřekročí počet, který tarif Free změří v jednom běhu", async () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `w${i}.cz`);
  const over = await post({ revision: 0, add: many(26) });
  expect(over.status).toBe(409);
  expect(((await over.json()) as { error: string }).error).toContain("jen do 25");
  expect((await post({ revision: 0, add: many(25) })).status).toBe(200);
  expect((await post({ revision: 1, add: "dalsi.cz" })).status).toBe(200);
});
it("stejná adresa dvakrát v seznamu je jeden web a změří se hned", async () => {
  const r = await post({ revision: 0, add: ["https://a.cz/", "a.cz"] });
  expect(await r.json()).toMatchObject({ ids: ["a.cz"], skipped: [] });
  expect(urls).toEqual(["https://a.cz/"]);
});
it("hromadně přidaný vyřazený web dostane nové id", async () => {
  await post({ revision: 0, add: "a.cz" });
  await post({ revision: 1, remove: "a.cz", retire: true });
  const { ids } = (await (await post({ revision: 2, add: ["a.cz", "b.cz"] })).json()) as { ids: string[] };
  expect(ids[0]).toMatch(/^a\.cz-r[0-9a-f]{16}$/);
  expect(ids[1]).toBe("b.cz");
});
