// Hlídání pravidelných úloh jednou tajnou adresou (krok 2.4).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { Reply, runtime } from "./runtime";
import { projectDetail } from "../src/api";
import { sha256Hex } from "../src/auth";
import { handleFetch, handleScheduled } from "../src/index";
import { every, jobMessage, ping } from "../src/jobs";
import { checkpoint, inspection, reconciliation, selection } from "../scripts/obnova-pristupu.mjs";
import { checkSilence } from "../src/silence";
import type { Env } from "../src/types";

const WRITE = "w".repeat(40),
  READ = "r".repeat(40),
  base = "https://hub.example.org";
const start = Date.parse("2026-12-01T00:00:00Z");
const at = (min: number) => new Date(start + min * 60_000);
let env: Env, mails: string[], logs: string[];
beforeEach(() => {
  mails = [];
  logs = [];
  env = {
    DB: makeDb(), WRITE_TOKEN: WRITE, READ_TOKEN: READ, ALERT_EMAIL_FROM: "a@example.org", ALERT_EMAIL_TO: "b@example.org",
    EMAIL: { send: async (m: { html: string }) => (mails.push(m.html), { messageId: "1" }) } as unknown as SendEmail,
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at(0));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("<h1>ok</h1>")));
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void logs.push(a.join(" ")));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const yml = (...ids: string[]) => "weby:\n" + ids.map((u) => `  - { name: ${u}, id: ${u}, url: 'https://${u}/' }\n`).join("");
let sites = yml("a.cz", "b.cz");
/** Jeden běh cronu v dané minutě. */
const tick = async (min: number) => {
  vi.setSystemTime(at(min));
  await handleScheduled(env, at(min), sites);
};
beforeEach(async () => {
  sites = yml("a.cz", "b.cz");
  await tick(0);
  mails.length = 0;
});
const manage = (body: unknown, token = WRITE, headers = {}) =>
  handleFetch(
    new Request(base + "/v1/jobs", {
      method: "POST",
      headers: { origin: base, "x-ops-hub": "1", "content-type": "application/json", authorization: "Bearer " + token, ...headers },
      body: JSON.stringify(body),
    }),
    env,
  );
const change = async (body: unknown) => {
  const r = await manage(body);
  expect(r.status).toBe(200);
  return (await r.json()) as { id: string; address: string; items: any[] };
};
const add = (name = "Záloha", interval_min = 60, project = "a.cz") => change({ add: name, project, interval_min });
const call = (address: string, init: RequestInit = {}, min = 0) => {
  vi.setSystemTime(at(min));
  return handleFetch(new Request(address, init), env);
};
const rows = async (sql: string) => (await env.DB.prepare(sql).all<any>()).results;
const source = async () => (await rows("SELECT * FROM sources WHERE source LIKE 'hub-job-%'"))[0];
const state = async () => (await rows("SELECT state,message,area FROM checks_current WHERE check_id LIKE 'hub-job-%'"))[0];
const alarms = () => mails.filter((m) => m.includes("🔴"));
const everything = async () => {
  const tables = await rows("SELECT name FROM sqlite_master WHERE type='table'");
  return JSON.stringify(await Promise.all(tables.map((t) => rows(`SELECT * FROM "${t.name}"`))));
};

describe("adresa", () => {
  it("má 256 bitů, vrátí se jednou a v D1, seznamu ani detailu webu po ní zůstane nejvýš otisk", async () => {
    const { address, items } = await add();
    const token = address.slice((base + "/v1/ping/").length);
    expect(address).toMatch(/^https:\/\/hub\.example\.org\/v1\/ping\/[\w-]{43}$/);
    expect((await call(address, { method: "POST" })).status).toBe(200);
    const list = await handleFetch(new Request(base + "/v1/jobs", { headers: { authorization: "Bearer " + WRITE } }), env);
    const seen = JSON.stringify(items) + (await list.text()) + JSON.stringify(await projectDetail(env.DB, "a.cz"));
    expect(seen).not.toContain(token);
    expect(seen).not.toContain(await sha256Hex(token));
    const stored = await everything();
    expect(stored).not.toContain(token);
    expect(stored).toContain(await sha256Hex(token));
  });
  it.each([["GET", {}], ["GET", { "user-agent": "Wget/1.21", accept: "*/*" }], ["GET", { "sec-fetch-mode": "cors" }], ["POST", {}], ["POST", { "user-agent": "Slackbot", accept: "text/html" }]])(
    "%s %o ohlásí doběhnutí a odpověď se neukládá",
    async (method, headers) => {
      const { address } = await add();
      const r = await call(address, { method, headers: headers as Record<string, string> }, 3);
      expect([r.status, r.headers.get("cache-control"), await r.json()]).toEqual([200, "no-store", { ok: true }]);
      expect(await source()).toMatchObject({ last_seen_at: at(3).toISOString(), last_ok_at: at(3).toISOString(), interval_min: 60, declared: 0 });
    },
  );
  it.each([
    ["HEAD", {}, 405], ["PUT", {}, 405], ["OPTIONS", {}, 405],
    ["GET", { "user-agent": "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)" }, 400],
    ["GET", { "user-agent": "TelegramBot (like TwitterBot)" }, 400],
    ["GET", { "user-agent": "WhatsApp/2.23" }, 400],
    ["GET", { "user-agent": "facebookexternalhit/1.1" }, 400],
    ["GET", { "user-agent": "Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5" }, 400],
    ["GET", { accept: "text/html,application/xhtml+xml" }, 400],
    ["GET", { "sec-fetch-mode": "navigate" }, 400],
    ["GET", { "sec-purpose": "prefetch;prerender" }, 400],
  ])("%s %o nic neohlásí a platnost adresy neprozradí", async (method, headers, status) => {
    const { address } = await add();
    const real = await call(address, { method, headers: headers as Record<string, string> }, 3);
    const fake = await call(base + "/v1/ping/" + "A".repeat(43), { method, headers: headers as Record<string, string> }, 3);
    expect([real.status, fake.status]).toEqual([status, status]);
    expect(await real.text()).toBe(await fake.text());
    expect((await source()).last_seen_at).toBeNull();
  });
  it("neznámá, zrušená, vyměněná i poškozená adresa odpoví stejně a nic nezapíše", async () => {
    const first = await add("Vyměněná"), second = await add("Zrušená");
    const fresh = await change({ rotate: first.id });
    await change({ remove: second.id });
    const before = await everything();
    const answers = [];
    for (const url of [first.address, second.address, base + "/v1/ping/" + "A".repeat(43), base + "/v1/ping/x", base + "/v1/ping/", base + "/v1/ping", fresh.address + "x", fresh.address + "/", fresh.address.slice(0, -1)])
      for (const method of ["GET", "POST"]) {
        const r = await call(url, { method }, 3);
        const text = await r.text();
        expect(text).not.toContain(url.slice(-20));
        answers.push(JSON.stringify([r.status, [...r.headers], text]));
      }
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toContain("[404,");
    expect(await everything()).toBe(before);
    expect((await call(fresh.address, { method: "POST" }, 3)).status).toBe(200);
  });
  it("text z těla ani parametrů se nikam nedostane", async () => {
    const { address } = await add();
    expect((await call(address + "?stav=UNIKAT1", { method: "POST", body: JSON.stringify({ message: "UNIKAT2" }) })).status).toBe(200);
    await tick(15);
    expect(await everything()).not.toMatch(/UNIKAT/);
  });
  it("časté volání zapíše jen jednou za 5 minut", async () => {
    const { address } = await add();
    const batch = vi.spyOn(env.DB, "batch");
    for (const min of [0, 1, 2, 4]) expect((await call(address, { method: "POST" }, min)).status).toBe(200);
    expect(batch).toHaveBeenCalledTimes(1);
    expect((await source()).last_seen_at).toBe(at(0).toISOString());
    await call(address, { method: "POST" }, 5);
    expect(batch).toHaveBeenCalledTimes(2);
  });
  it("chyba databáze skončí stavem 503 a do logu ani odpovědi adresu nenapíše", async () => {
    const { address } = await add();
    const token = address.split("/").at(-1)!;
    env.DB = { ...env.DB, batch: async () => { throw new Error("D1 selhala " + address + " " + token); } } as unknown as D1Database;
    const r = await call(address, { method: "POST" });
    expect(r.status).toBe(503);
    expect(await r.text()).not.toContain(token);
    expect(logs.join("\n")).toContain("D1 selhala");
    expect(logs.join("\n")).not.toContain(token);
  });
  it("výměna nebo pauza mezi ověřením a zápisem ohlášení zahodí", async () => {
    for (const [sql, status] of [["UPDATE watched_jobs SET token_sha256='jiny'", 404], ["UPDATE projects SET active=0 WHERE id='a.cz'", 200]] as const) {
      const { address } = await add("Úloha " + status);
      const db = env.DB;
      const racing = { ...db, batch: async (s: D1PreparedStatement[]) => (await db.prepare(sql).run(), db.batch(s)) } as unknown as D1Database;
      const r = await ping(new Request(address, { method: "POST" }), { ...env, DB: racing }, at(1));
      expect(r.status).toBe(status);
      expect(await rows("SELECT 1 FROM sources WHERE source LIKE 'hub-job-%' AND last_seen_at IS NOT NULL")).toEqual([]);
    }
  });
});

describe("poplach", () => {
  it("vynechaný běh ohlásí po dvojnásobku intervalu, jednou, se jménem úlohy, a návrat potvrdí", async () => {
    const { address } = await add("Záloha <databáze>");
    await call(address, { method: "POST" }, 0);
    await tick(15);
    expect(await state()).toEqual({ state: "ok", area: "úlohy", message: "Úloha „Záloha <databáze>“ se hlásí včas." });
    await tick(120);
    expect(alarms()).toEqual([]);
    await tick(135);
    await tick(150);
    expect(alarms()).toHaveLength(1);
    expect(alarms()[0]).toContain("a.cz · Úloha „Záloha &lt;databáze&gt;“ se neozvala včas");
    expect(alarms()[0]).toContain("Co udělat:</strong> Tam, kde úloha běží");
    expect((await state()).message).toBe("Úloha „Záloha <databáze>“ se neozvala déle než 2 hodiny, má se hlásit každou hodinu.");
    await call(address, { method: "POST" }, 151);
    await tick(165);
    expect(mails.at(-1)).toContain("✅ a.cz · Úloha „Záloha &lt;databáze&gt;“ je zase v pořádku");
  });
  it("úloha, která se nikdy neozvala, nejdřív čeká a pak vyvolá poplach s vysvětlením", async () => {
    await add();
    await tick(15);
    expect(await state()).toMatchObject({ state: "unknown", message: expect.stringContaining("zatím neozvala, hub čeká na první ohlášení") });
    await tick(135);
    expect(alarms()).toHaveLength(1);
    expect((await state()).message).toContain("Ověř, že na konci opravdu volá svou adresu.");
  });
  it("překročenou lhůtu zapíše i ohlášení, které přijde dřív než cron, a ukáže ji souhrn", async () => {
    const { address } = await add();
    await call(address, { method: "POST" }, 5);
    await tick(15);
    await tick(120);
    expect((await call(address, { method: "POST" }, 131)).status).toBe(200);
    expect((await state()).state).toBe("fail");
    await tick(135);
    expect((await state()).state).toBe("ok");
    expect(mails).toEqual([]);
    await tick(8 * 60);
    expect(mails.join("\n")).toMatch(/Mezitím skončené výpadky.*a\.cz · Úloha „Záloha“/);
  });
  it("zrušená úloha se archivuje časem zrušení a souhrn neukáže její vnitřní id", async () => {
    const { id, address } = await add();
    await call(address, { method: "POST" }, 0);
    for (const min of [15, 135]) await tick(min);
    await call(address, { method: "POST" }, 140);
    for (const min of [150, 285]) await tick(min);
    const before = (await rows("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') t"))[0].t;
    await change({ remove: id });
    // Trigger bere čas z databáze, ne z přetočených hodin testu.
    expect((await rows("SELECT archived_at FROM findings WHERE check_id LIKE 'hub-job-%'"))[0].archived_at >= before).toBe(true);
    mails.length = 0;
    await tick(8 * 60);
    expect(mails.at(-1)).toContain("a.cz · Zrušená úloha");
    expect(mails.at(-1)).not.toContain("hub-job-");
  });
  it("ranní souhrn i detail webu mluví o názvu, ne o vnitřním id", async () => {
    await add();
    await tick(135);
    await tick(8 * 60);
    const digest = mails.at(-1)!;
    expect(digest).toContain("Úloha „Záloha“ se ještě neozvala");
    expect(digest).not.toContain("hub-job-");
    const detail = (await projectDetail(env.DB, "a.cz"))!;
    expect(detail.checks.find((c) => c.area === "úlohy")).toMatchObject({ title: "Úloha „Záloha“", guidance: { title: "Pravidelná úloha" } });
    expect(detail.sources.map((s) => s.title)).toContain("Úloha „Záloha“");
  });
  it("beze změny stavu cron nic nezapisuje", async () => {
    const { address } = await add();
    await call(address, { method: "POST" }, 0);
    await tick(15);
    const before = await rows("SELECT * FROM checks_current WHERE check_id LIKE 'hub-job-%'");
    await tick(30);
    expect(await rows("SELECT * FROM checks_current WHERE check_id LIKE 'hub-job-%'")).toEqual(before);
  });
  it("pozastavený web nic nezapíše ani nehlásí, po návratu běží lhůta znovu se stejnou adresou", async () => {
    const { address } = await add();
    await tick(135);
    expect(alarms()).toHaveLength(1);
    sites = yml("b.cz");
    await tick(150);
    const before = await everything();
    const r = await call(address, { method: "POST" }, 151);
    expect([r.status, await r.json()]).toEqual([200, { ok: true, note: "Web je pozastavený, ohlášení se nezapsalo." }]);
    expect(await everything()).toBe(before);
    for (const min of [300, 600]) await tick(min);
    expect(alarms()).toHaveLength(1);
    expect(await rows("SELECT 1 FROM alerts WHERE closed_at IS NULL")).toEqual([]);
    sites = yml("a.cz", "b.cz");
    await tick(615);
    expect((await state()).state).toBe("unknown");
    await tick(735);
    expect(alarms()).toHaveLength(1);
    expect((await call(address, { method: "POST" }, 740)).status).toBe(200);
    await tick(750);
    expect((await state()).state).toBe("ok");
  });
  it("vyřazený web přijde o úlohy a adresa přestane platit, zrušení úlohy ukončí její poplach", async () => {
    const { address } = await add();
    const other = await add("Druhá", 60, "b.cz");
    await tick(135);
    expect(await rows("SELECT 1 FROM alerts WHERE closed_at IS NULL")).toHaveLength(2);
    await change({ remove: other.id });
    await env.DB.prepare("INSERT INTO retired_projects VALUES('a.cz',?)").bind(at(136).toISOString()).run();
    expect((await call(address, { method: "POST" }, 137)).status).toBe(404);
    for (const t of ["watched_jobs", "alerts WHERE closed_at IS NULL", "sources WHERE source LIKE 'hub-job-%'", "checks_current WHERE check_id LIKE 'hub-job-%'"])
      expect(await rows("SELECT 1 FROM " + t), t).toEqual([]);
  });
});

describe("správa", () => {
  it("smí jen správce ze stránky hubu, čtenář ani seznam neuvidí", async () => {
    const { id } = await add();
    for (const r of [await manage({ remove: id }, READ), await manage({ remove: id }, WRITE, { origin: "https://jinde.example" }), await manage({ remove: id }, WRITE, { "x-ops-hub": "0" })])
      expect(r.status).toBe(403);
    for (const token of [READ, "nic"])
      expect((await handleFetch(new Request(base + "/v1/jobs", { headers: { authorization: "Bearer " + token } }), env)).status).toBe(403);
    expect(await rows("SELECT 1 FROM watched_jobs")).toHaveLength(1);
  });
  it.each([
    [{}, 400], [null, 400], [{ add: "X", rotate: "y" }, 400], [{ add: " ", project: "a.cz", interval_min: 60 }, 400],
    [{ add: "x".repeat(61), project: "a.cz", interval_min: 60 }, 400], [{ add: "a\nb", project: "a.cz", interval_min: 60 }, 400],
    [{ add: "X", project: "a.cz", interval_min: 14 }, 400], [{ add: "X", project: "a.cz", interval_min: 60.5 }, 400],
    [{ add: "X", project: "a.cz", interval_min: 527041 }, 400], [{ add: "X", project: "a.cz", interval_min: "60" }, 400],
    [{ add: "X", project: "c.cz", interval_min: 60 }, 404], [{ add: "záloha", project: "a.cz", interval_min: 60 }, 409],
    [{ rotate: "hub-job-000000000000" }, 404], [{ remove: "hub-job-000000000000" }, 404], [{ remove: 1 }, 404],
  ])("%o vrátí %i s vysvětlením", async (body, status) => {
    await add();
    const r = await manage(body);
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([status, expect.stringMatching(/\.$/)]);
    expect(await rows("SELECT 1 FROM watched_jobs")).toHaveLength(1);
  });
  it("seznam ukazuje interval, stav a poslední ohlášení, úloh je nejvýš 20 na web", async () => {
    const { address } = await add("Denní", 1440);
    await call(address, { method: "POST" }, 10);
    for (let i = 1; i < 20; i++) await add("Úloha " + i, 15);
    expect((await manage({ add: "Další", project: "a.cz", interval_min: 60 })).status).toBe(409);
    vi.setSystemTime(at(41));
    const { items } = await add("U druhého", 60, "b.cz");
    expect(items.find((j) => j.name === "Denní")).toMatchObject({ site: "a.cz", every: "každý den", state: "ok", valid: true, last_seen_at: at(10).toISOString() });
    expect(items.find((j) => j.name === "Úloha 1")).toMatchObject({ every: "každých 15 minut", state: "fail", last_seen_at: null });
    expect(items.at(-1)).toMatchObject({ site: "b.cz", state: "unknown" });
  });
  it("vydání, výměna a zrušení jsou v evidenci změn", async () => {
    const { id } = await add();
    await change({ rotate: id });
    await change({ remove: id });
    expect((await rows("SELECT action FROM admin_events WHERE action LIKE 'job%' ORDER BY id")).map((r) => r.action)).toEqual(["job_issue", "job_rotate", "job_revoke"]);
  });
  it("skloňuje intervaly", () => {
    expect([15, 60, 90, 120, 300, 1440, 2880, 10080].map(every)).toEqual([
      "každých 15 minut", "každou hodinu", "každých 90 minut", "každé 2 hodiny", "každých 5 hodin", "každý den", "každé 2 dny", "každých 7 dní",
    ]);
    expect(jobMessage("X", 1440, "fail", true)).toBe("Úloha „X“ se neozvala déle než 2 dny, má se hlásit každý den.");
  });
});

it("návrat databáze v čase neoživí zrušenou úlohu ani vyměněnou adresu", async () => {
  const kept = await add("Ponechaná"), rotated = await add("Vyměněná"), removed = await add("Zrušená");
  const snapshot = async (db: D1Database) => JSON.parse((await db.prepare(inspection).first<{ snapshot: string }>())!.snapshot);
  const old = makeDb();
  for (const table of ["projects", "watched_jobs"])
    for (const row of await rows("SELECT * FROM " + table))
      await old.prepare(`INSERT INTO ${table} VALUES(${Object.keys(row).map(() => "?").join(",")})`).bind(...Object.values(row)).run();
  await old.prepare("UPDATE sources SET last_seen_at=?,last_sample_at=? WHERE source LIKE 'hub-job-%'").bind(at(-500).toISOString(), at(-500).toISOString()).run();
  await change({ rotate: rotated.id });
  await change({ remove: removed.id });
  const record = checkpoint(await snapshot(env.DB), "local");
  for (const j of await rows("SELECT token_sha256 FROM watched_jobs")) expect(JSON.stringify(record)).not.toContain(j.token_sha256);
  env.DB = old;
  await old.prepare(reconciliation(selection(await snapshot(old), record))).run();
  // Staré ohlášení ze zálohy nesmí vyvolat poplach, lhůta běží od obnovy.
  await checkSilence(old, at(15));
  expect(await rows("SELECT state FROM checks_current WHERE check_id LIKE 'hub-job-%'")).toEqual([{ state: "unknown" }, { state: "unknown" }]);
  const statuses = [];
  for (const j of [kept, rotated, removed]) statuses.push((await call(j.address, { method: "POST" }, 1)).status);
  expect(statuses).toEqual([200, 404, 404]);
  const list = (await (await handleFetch(new Request(base + "/v1/jobs", { headers: { authorization: "Bearer " + WRITE } }), env)).json()) as { items: any[] };
  expect(list.items.map((j) => [j.name, j.valid])).toEqual([["Ponechaná", true], ["Vyměněná", false]]);
  const fresh = await change({ rotate: rotated.id });
  expect((await call(fresh.address, { method: "POST" }, 1)).status).toBe(200);
});

it("ve skutečném Workeru s D1 projde založení, ohlášení, HEAD i výměna", async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await runtime("src/button.ts", { WRITE_TOKEN: WRITE }, async () => new Reply(null, { status: 500 }) as unknown as Response, async (mf, db) => {
    await db.prepare("INSERT INTO projects(id,name,url,updated_at) VALUES('a.cz','a.cz','https://a.cz/',?)").bind(new Date().toISOString()).run();
    const post = async (body: unknown) =>
      (await (await mf.dispatchFetch(base + "/v1/jobs", {
        method: "POST", headers: { origin: base, "x-ops-hub": "1", "content-type": "application/json", authorization: "Bearer " + WRITE }, body: JSON.stringify(body),
      })).json()) as { id: string; address: string };
    const { id, address } = await post({ add: "Záloha", project: "a.cz", interval_min: 60 });
    const seen = async () => (await db.prepare("SELECT last_seen_at FROM sources WHERE source=?").bind(id).first<{ last_seen_at: string | null }>())!.last_seen_at;
    expect((await mf.dispatchFetch(address, { method: "HEAD" })).status).toBe(405);
    expect(await seen()).toBeNull();
    expect((await mf.dispatchFetch(address, { method: "POST", body: "x".repeat(100_000) })).status).toBe(200);
    expect(await seen()).not.toBeNull();
    const fresh = await post({ rotate: id });
    expect((await mf.dispatchFetch(address)).status).toBe(404);
    expect((await mf.dispatchFetch(fresh.address)).status).toBe(200);
  });
}, 60_000);
