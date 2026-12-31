import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { Reply, runtime } from "./runtime";
import { overview } from "../src/api";
import { handleFetch, handleScheduled, type Sites } from "../src/index";
import type { Env } from "../src/types";

const WRITE = "w".repeat(40),
  READ = "r".repeat(40),
  base = "https://hub.example.org";
let env: Env;
beforeEach(() => {
  env = { DB: makeDb(), WRITE_TOKEN: WRITE, READ_TOKEN: READ };
  vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
});
afterEach(() => vi.unstubAllGlobals());

const call = (path: string, body: unknown, sites: Sites | undefined, token = WRITE, headers = {}) =>
  handleFetch(
    new Request(base + path, {
      method: "POST",
      headers: { origin: base, "x-ops-hub": "1", "content-type": "application/json", authorization: "Bearer " + token, ...headers },
      body: JSON.stringify(body),
    }),
    env,
    sites,
  );
const change = async (body: unknown, status = 200, sites?: Sites) => {
  const r = await call("/v1/groups", body, sites);
  expect([r.status, r.status === 200 ? "" : ((await r.clone().json()) as { error: string }).error]).toEqual([status, status === 200 ? "" : expect.stringMatching(/\.$/)]);
  return (await r.json()) as any;
};
const yml = (...urls: string[]) => "weby:\n" + urls.map((u) => `  - { name: ${u}, id: ${u}, url: 'https://${u}/' }\n`).join("");
let minute = 0;
const sync = (...urls: string[]) => handleScheduled(env, new Date(Date.now() + ++minute * 60_000), yml(...urls));
/** Skupiny podle jména s jejich weby, jak je dostane stránka. */
const shown = async () => {
  const o = await overview(env.DB);
  return Object.fromEntries(o.groups.map((g) => [g.name, o.projects.filter((p) => p.group === g.id).map((p) => p.id).sort()]));
};
const idOf = async (name: string) => (await overview(env.DB)).groups.find((g) => g.name === name)!.id;
const rows = async (table: string) => (await env.DB.prepare(`SELECT * FROM ${table}`).all()).results;

it("výchozí skupinu určí hlavní doména, samostatný web a společné domény ji nemají", async () => {
  await sync("web.cz", "ai.web.cz", "kurzy.web.cz", "sam.cz", "a.co.uk", "b.co.uk", "a.workers.dev", "x.a.workers.dev", "b.workers.dev", "a.pages.dev", "b.pages.dev", "a.vercel.app", "b.vercel.app", "a.wordpress.com", "b.wordpress.com", "a.webnode.cz", "b.webnode.cz");
  expect(await shown()).toEqual({ "web.cz": ["ai.web.cz", "kurzy.web.cz", "web.cz"] });
  const o = await overview(env.DB);
  expect(o.projects.find((p) => p.id === "sam.cz")).toMatchObject({ group: null, group_manual: false });
  // Výchozí zařazení nic nezapisuje.
  expect([await rows("site_groups"), await rows("site_group_members")]).toEqual([[], []]);
});

it("ruční zařazení, vyjmutí a jméno přežijí aktualizaci registru i pauzu", async () => {
  const all = ["web.cz", "ai.web.cz", "kurzy.web.cz", "jiny.cz"];
  await sync(...all);
  await change({ rename: "web.cz", name: " Vibe Coding " });
  await change({ move: "jiny.cz", to: "web.cz" });
  const r = await change({ move: "kurzy.web.cz", to: null });
  expect(r.sites).toContainEqual({ id: "kurzy.web.cz", group: null, group_manual: true });
  expect(r.sites).toContainEqual({ id: "jiny.cz", group: "web.cz", group_manual: true });
  const expected = { "Vibe Coding": ["ai.web.cz", "jiny.cz", "web.cz"] };
  expect(await shown()).toEqual(expected);
  await sync(...all, "novy.web.cz");
  expect(await shown()).toEqual({ "Vibe Coding": ["ai.web.cz", "jiny.cz", "novy.web.cz", "web.cz"] });
  // Web odebraný ze seznamu zmizí, po návratu je na svém místě.
  await sync("web.cz", "kurzy.web.cz");
  expect(await shown()).toEqual({});
  await sync(...all);
  expect(await shown()).toEqual(expected);
  await change({ auto: "kurzy.web.cz" });
  await change({ auto: "jiny.cz" });
  await change({ rename: "web.cz", name: "web.cz" });
  expect(await shown()).toEqual({ "web.cz": ["ai.web.cz", "kurzy.web.cz", "web.cz"] });
  expect([await rows("site_groups"), await rows("site_group_members")]).toEqual([[], []]);
});

it("založí vlastní skupinu, web je jen v jedné a prázdná skupina po sobě nic nenechá", async () => {
  await sync("a.cz", "b.cz", "c.cz", "d.cz");
  await change({ create: "První", projects: ["a.cz", "b.cz", "a.cz"] });
  await change({ create: "Druhá", projects: ["b.cz", "c.cz", "d.cz"] });
  // V první zbyl jeden web, je proto samostatný.
  expect(await shown()).toEqual({ Druhá: ["b.cz", "c.cz", "d.cz"] });
  await change({ move: "a.cz", to: await idOf("Druhá") });
  expect(await shown()).toEqual({ Druhá: ["a.cz", "b.cz", "c.cz", "d.cz"] });
  expect(await rows("site_groups")).toHaveLength(1);
  for (const id of ["a.cz", "b.cz", "c.cz", "d.cz"]) await change({ move: id, to: null });
  expect(await rows("site_groups")).toEqual([]);
});

it("skupina, která se vrátí ke jménu obsazenému jinou, se od ní odliší", async () => {
  await sync("web.cz", "ai.web.cz", "a.cz", "b.cz");
  await change({ rename: "web.cz", name: "Obchod" });
  await sync("web.cz", "a.cz", "b.cz");
  await change({ create: "Obchod", projects: ["a.cz", "b.cz"] });
  await sync("web.cz", "ai.web.cz", "a.cz", "b.cz");
  const back = await shown();
  expect(Object.keys(back)).toEqual(["Obchod", "Obchod (2)"]);
  expect(Object.values(back)).toEqual(expect.arrayContaining([["a.cz", "b.cz"], ["ai.web.cz", "web.cz"]]));
  await change({ rename: await idOf("Obchod (2)"), name: "Jiný" });
  expect(Object.keys(await shown()).sort()).toEqual(["Jiný", "Obchod"]);
});

it("chybnou změnu odmítne česky a nic nezapíše", async () => {
  await sync("web.cz", "ai.web.cz", "x.cz", "shop.x.cz", "sam.cz");
  for (const body of [null, {}, { move: "web.cz" }, { move: "web.cz", to: 7 }, { move: "web.cz", to: null, name: "x" }, { move: "web.cz", auto: "web.cz", to: null },
    { create: "X", projects: ["web.cz", "web.cz"] }, { create: "X" }, { create: " ", projects: ["web.cz", "sam.cz"] }, { rename: "web.cz" },
    { rename: "web.cz", name: "a\nb" }, { rename: "web.cz", name: "x".repeat(61) }])
    await change(body, 400);
  for (const body of [{ move: "neni.cz", to: null }, { auto: 1 }, { move: "web.cz", to: "neni.cz" }, { move: "web.cz", to: "sam.cz" }, { rename: "sam.cz", name: "X" }, { create: "X", projects: ["web.cz", "neni.cz"] }])
    await change(body, 404);
  await change({ rename: "web.cz", name: "X.CZ" }, 409);
  await change({ create: "web.cz", projects: ["sam.cz", "x.cz"] }, 409);
  expect([await rows("site_groups"), await rows("site_group_members")]).toEqual([[], []]);
});

it("mění jen správce ze stejného původu, a to ve všech druzích hubu", async () => {
  await sync("web.cz", "ai.web.cz");
  const body = { move: "web.cz", to: null };
  expect((await call("/v1/groups", body, undefined, READ)).status).toBe(403);
  expect((await call("/v1/groups", body, undefined, "x")).status).toBe(403);
  expect((await call("/v1/groups", body, undefined, WRITE, { origin: "https://jinde.example" })).status).toBe(403);
  expect((await call("/v1/groups", body, undefined, WRITE, { "x-ops-hub": "" })).status).toBe(403);
  expect((await handleFetch(new Request(base + "/v1/groups", { headers: { authorization: "Bearer " + WRITE } }), env)).status).toBe(405);
  expect(await rows("site_group_members")).toEqual([]);
  // Registr z GitHubu, weby.yml i seznam v D1.
  for (const sites of [undefined, yml("web.cz", "ai.web.cz"), null]) {
    await change({ move: "web.cz", to: null }, 200, sites);
    expect(await shown()).toEqual({});
    await change({ auto: "web.cz" }, 200, sites);
    expect(await shown()).toEqual({ "web.cz": ["ai.web.cz", "web.cz"] });
  }
});

it("v kopii z tlačítka vydrží pauzu, trvale vyřazený web zařazení ztratí", async () => {
  const site = async (body: object) => {
    const r = await call("/v1/sites", body, null);
    expect(r.status).toBe(200);
    return (await r.json()) as any;
  };
  await site({ revision: 0, add: ["web.cz", "ai.web.cz", "sam.cz", "jiny.cz"] });
  await change({ create: "Moje", projects: ["sam.cz", "jiny.cz"] }, 200, null);
  await site({ revision: 1, remove: "sam.cz" });
  expect(await shown()).toEqual({ "web.cz": ["ai.web.cz", "web.cz"] });
  await site({ revision: 2, resume: "sam.cz" });
  expect(await shown()).toEqual({ Moje: ["jiny.cz", "sam.cz"], "web.cz": ["ai.web.cz", "web.cz"] });
  await site({ revision: 3, remove: "sam.cz", retire: true });
  expect(await rows("site_group_members")).toMatchObject([{ project_id: "jiny.cz" }]);
  expect((await site({ revision: 4, add: "sam.cz" })).id).toMatch(/^sam\.cz-r/);
  expect(await shown()).toEqual({ "web.cz": ["ai.web.cz", "web.cz"] });
  await site({ revision: 5, remove: "jiny.cz", retire: true });
  expect([await rows("site_groups"), await rows("site_group_members")]).toEqual([[], []]);
});

it("opakovaná stejná volba nic nepřepíše a změna se nedotkne historie, nálezů, upozornění ani klíčů", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
  await sync("web.cz", "ai.web.cz", "sam.cz");
  await env.DB.prepare("INSERT INTO push_tokens(token_sha256,project_id,created_at) VALUES(?,?,?)").bind("a".repeat(64), "web.cz", "2026-12-31T00:00:00Z").run();
  const kept = ["projects", "sources", "checks_current", "check_events", "alerts", "findings", "finding_events", "push_tokens", "admin_events"];
  const state = async () => Object.fromEntries(await Promise.all(kept.map(async (t) => [t, await rows(t)] as const)));
  const before = await state();
  for (const t of ["checks_current", "check_events", "alerts", "findings", "push_tokens"]) expect(before[t].length, t).toBeGreaterThan(0);
  await change({ create: "Moje", projects: ["web.cz", "sam.cz"] });
  await change({ rename: await idOf("Moje"), name: "Naše" });
  await change({ move: "ai.web.cz", to: await idOf("Naše") });
  const changes = async () => (await env.DB.prepare("SELECT total_changes() AS n").first<{ n: number }>())!.n;
  const n = await changes();
  await change({ move: "ai.web.cz", to: await idOf("Naše") });
  await change({ rename: await idOf("Naše"), name: "Naše" });
  expect(await changes()).toBe(n);
  expect(await state()).toEqual(before);
});

it("migrace nad hubem s daty nic nezmění a skupiny fungují ve skutečném D1", async () => {
  const kept = ["projects", "checks_current", "alerts", "findings", "push_tokens", "retired_projects"];
  const dump = async (db: D1Database) => Promise.all(kept.map(async (t) => (await db.prepare(`SELECT * FROM ${t}`).all()).results));
  let before: unknown;
  await runtime(
    "src/index.ts",
    { READ_TOKEN: READ, WRITE_TOKEN: WRITE },
    async () => new Reply(null, { status: 500 }),
    async (mf, db) => {
      // Pozdější migrace smějí přidat sloupce.
      expect(await dump(db)).toMatchObject(before as object[]);
      const get = async () => (await (await mf.dispatchFetch(base + "/v1/overview", { headers: { authorization: "Bearer " + READ } })).json()) as any;
      expect((await get()).groups).toEqual([{ id: "web.cz", name: "web.cz" }]);
      const r = await mf.dispatchFetch(base + "/v1/groups", {
        method: "POST",
        headers: { origin: base, "x-ops-hub": "1", "content-type": "application/json", authorization: "Bearer " + WRITE },
        body: JSON.stringify({ rename: "web.cz", name: "Můj web" }),
      });
      expect(r.status).toBe(200);
      expect((await get()).groups).toEqual([{ id: "web.cz", name: "Můj web" }]);
      await db.prepare("INSERT INTO site_group_members VALUES('ai.web.cz','web.cz')").run();
      await db.prepare("INSERT INTO retired_projects VALUES('ai.web.cz','2026-12-31T00:00:00Z')").run();
      expect((await db.prepare("SELECT * FROM site_group_members").all()).results).toEqual([]);
      expect((await get()).groups).toEqual([]);
    },
    false,
    async (db) => {
      const at = "2026-12-30T08:00:00Z";
      for (const id of ["web.cz", "ai.web.cz"])
        await db.prepare("INSERT INTO projects(id,name,level,tier,url,active,updated_at) VALUES(?,?,0,'weby',?,1,?)").bind(id, id, `https://${id}/`, at).run();
      await db.prepare("INSERT INTO push_tokens(token_sha256,project_id,created_at) VALUES(?,?,?)").bind("a".repeat(64), "web.cz", at).run();
      await db.prepare("INSERT INTO retired_projects VALUES('stary.cz',?)").bind(at).run();
      before = await dump(db);
    },
    "0038_",
  );
}, 20000);
