// Nabídka webů z Cloudflare v kopii z tlačítka.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { createHub } from "../src/index";
import type { Env } from "../src/types";

const A = "a".repeat(32), B = "b".repeat(32), WRITE = "w".repeat(40), base = "https://hub.muj.cz";
const zone = (name: string, account = A, status = "active") => ({ id: "1".repeat(32), name, status, account: { id: account } });
let env: Env, data: Record<string, unknown>, denied: string[], web: (u: URL) => Response | Promise<Response>;
beforeEach(() => {
  env = { DB: makeDb(), WRITE_TOKEN: WRITE, READ_TOKEN: "r".repeat(40), CF_TOKEN: "klic" };
  data = { "/zones": [], "/accounts": [{ id: A }], "/workers/domains": [], "/pages/projects": [] };
  denied = [];
  web = () => new Response("ok");
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
    const u = new URL(String(input));
    if (u.hostname !== "api.cloudflare.com") return web(u);
    const path = u.pathname.replace("/client/v4", "").replace("/accounts/" + A, "");
    if (denied.includes(path)) return new Response("", { status: 403 });
    return Response.json({ success: true, result: data[path], result_info: { page: 1, total_pages: 1 } });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const call = async (path: string, body: unknown, token = WRITE, sites: string | null = null) => {
  const r = await createHub(sites).fetch(
    new Request(base + path, {
      method: "POST",
      headers: { origin: base, "x-ops-hub": "1", "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify(body),
    }), env, { waitUntil: () => {} } as any);
  return { status: r.status, body: (await r.json().catch(() => null)) as any };
};
const find = async () => (await call("/v1/sites/find", {})).body;

it("spojí domény, Workery a Pages, seřadí je podle hlavní domény a označí zkušební", async () => {
  data["/zones"] = [zone("muj.cz"), zone("b.cz"), zone("ceka.cz", A, "pending"), zone("cizi.cz", B)];
  data["/workers/domains"] = [{ hostname: "kurzy.muj.cz" }, { hostname: "hub.muj.cz" }, { hostname: "test.b.cz" }, { hostname: "vypnuty.cz", enabled: false }];
  data["/pages/projects"] = [
    { name: "web", subdomain: "web.pages.dev", domains: ["web.pages.dev", "www.b.cz", "b.cz"] },
    { name: "nahled", subdomain: "nahled.pages.dev", domains: ["nahled.pages.dev"] },
  ];
  const { items, problems } = await find();
  expect(items.map((i: any) => [i.name, i.from, i.trial])).toEqual([
    ["b.cz", "Pages", false],
    ["test.b.cz", "Workers", true],
    ["muj.cz", "doména", false],
    ["kurzy.muj.cz", "Workers", false],
    ["nahled.pages.dev", "Pages", true],
  ]);
  expect(problems).toEqual([]);
});
it("hlídaný, pozastavený ani vyřazený web znovu nenabídne", async () => {
  data["/zones"] = ["a.cz", "b.cz", "c.cz", "d.cz"].map((n) => zone(n));
  await call("/v1/sites", { revision: 0, add: ["www.a.cz", "b.cz", "c.cz"] });
  await call("/v1/sites", { revision: 1, remove: "b.cz" });
  await call("/v1/sites", { revision: 2, remove: "c.cz", retire: true });
  const r = await find();
  expect(r.items.map((i: any) => i.name)).toEqual(["d.cz"]);
  expect(r.hidden).toEqual({ watched: 1, paused: 1, retired: 1 });
  // I po smazání starých podkladů zůstane jen id.
  await env.DB.prepare("UPDATE projects SET url=NULL WHERE id='c.cz'").run();
  expect((await find()).hidden.retired).toBe(1);
});
it("chybějící oprávnění přizná a zbytek nabídne", async () => {
  data["/zones"] = [zone("a.cz")];
  denied = ["/workers/domains"];
  const r = await find();
  expect(r.items).toHaveLength(1);
  expect(r.problems).toEqual(["Domény Workerů se nepodařilo načíst. Klíči CF_TOKEN chybí oprávnění Workers Scripts pro čtení."]);
  denied = ["/zones"];
  expect(await call("/v1/sites/find", {})).toMatchObject({ status: 502, body: { error: expect.stringContaining("oprávnění Zone"), missing: ["Vercel"] } });
  // Kontrola připojení do účtu nesahá, chybějící oprávnění se proto neprojeví.
  expect(await call("/v1/sites/find", { check: true })).toMatchObject({ status: 200, body: { items: [], problems: [], missing: ["Vercel"] } });
  delete env.CF_TOKEN;
  expect(await find()).toMatchObject({ items: [], problems: [], missing: ["Cloudflare", "Vercel"] });
});
it("rozliší chybějící oprávnění k účtu a se známým účtem nabídne zbytek i bez domén", async () => {
  denied = ["/accounts"];
  expect((await find()).error).toContain("oprávnění Account Settings");
  denied = ["/zones"];
  env.CF_CONFIG = JSON.stringify({ account: A });
  data["/workers/domains"] = [{ hostname: "a.cz" }, { hostname: "eshop-staging.cz" }, { hostname: "beta.cz" }];
  const r = await find();
  expect(r.items.map((i: any) => [i.name, i.trial])).toEqual([["a.cz", false], ["beta.cz", false], ["eshop-staging.cz", true]]);
  expect(r.problems[0]).toContain("Domény se nepodařilo načíst");
});
it("zkouška vrátí stav každé adresy a nic neuloží", async () => {
  web = (u) => new Response(u.hostname === "b.cz" ? "" : "ok", { status: u.hostname === "b.cz" ? 500 : 200 });
  const { body } = await call("/v1/sites/probe", { urls: ["https://a.cz/", "https://b.cz/"] });
  expect(body.results.map((r: any) => [r.url, r.state])).toEqual([["https://a.cz/", "ok"], ["https://b.cz/", "fail"]]);
  expect((await env.DB.prepare("SELECT count(*) n FROM projects WHERE scope='web'").first<any>()).n).toBe(0);
  expect((await call("/v1/sites/probe", { urls: ["http://a.cz"] })).status).toBe(400);
  expect((await call("/v1/sites/probe", { urls: Array(6).fill("a.cz") })).status).toBe(400);
});
it("pomalý web nezdrží výsledky ostatních", async () => {
  vi.useFakeTimers();
  web = (u) => (u.hostname === "a.cz" ? new Response("ok") : new Promise(() => {}));
  const waiting = call("/v1/sites/probe", { urls: ["a.cz", "b.cz"] });
  await vi.advanceTimersByTimeAsync(15_000);
  expect((await waiting).body.results.map((r: any) => r.state)).toEqual(["ok", "fail"]);
});
it("hledá jen správce", async () => {
  for (const path of ["/v1/sites/find", "/v1/sites/probe"]) {
    expect((await call(path, {}, "r".repeat(40))).status).toBe(403);
  }
});
