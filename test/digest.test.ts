import { it, expect, vi, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { overview } from "../src/api";
import { monitoring } from "../src/health";
import { applyReport } from "../src/report";
import { digestDue, sendDigest, buildDigest } from "../src/digest";
import { parseSites, syncRegistry } from "../src/registry";
import type { Env } from "../src/types";

afterEach(() => vi.unstubAllGlobals());

async function fixture(now: Date) {
  const env: Env = {
    DB: makeDb(),
    ALERT_EMAIL_FROM: "hub@example.org",
    ALERT_EMAIL_TO: "kontakt@example.org",
    RESEND_API_KEY: "pokus",
  };
  await syncRegistry(env.DB, parseSites("weby:\n - {name: web.example.org, id: web}"), now);
  const event = async (id: string, since: string, from = "ok", to = "warn") =>
    env.DB.prepare("INSERT INTO check_events(project_id,check_id,from_state,to_state,at) VALUES('web',?,?,?,?)")
      .bind(id, from, to, new Date(since).toISOString())
      .run();
  const calls: { key: string; body: string }[] = [];
  let online = true;
  vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
    calls.push({ key: new Headers(init.headers).get("idempotency-key")!, body: String(init.body) });
    return Response.json({ id: "mail" }, { status: online ? 200 : 503 });
  });
  return {
    env,
    event,
    calls,
    online: (value: boolean) => {
      online = value;
    },
  };
}

it("podzimní den má 25 hodin a po ranní uzávěrce mohou dorazit starší měření", async () => {
  const first = new Date("2026-10-24T06:00:00Z");
  const { env, event, calls } = await fixture(first);
  await event("uz-zahrnute", "2026-10-24T05:30:00Z");
  await sendDigest(env, first);
  await event("ctvrthodina", "2026-10-24T06:15:00Z");
  await event("opozdene", "2026-10-24T05:45:00Z");
  await sendDigest(env, new Date("2026-10-25T07:00:00Z"));
  expect(calls[0].body).toContain("uz-zahrnute");
  expect(calls[1].body).not.toContain("uz-zahrnute");
  expect(calls[1].body).toContain("ctvrthodina");
  expect(calls[1].body).toContain("opozdene");
});

it("jarní 23hodinový den nepošle stejnou změnu dvakrát", async () => {
  const first = new Date("2026-03-28T07:00:00Z");
  const { env, event, calls } = await fixture(first);
  await event("jednou", "2026-03-28T06:30:00Z");
  await sendDigest(env, first);
  await sendDigest(env, new Date("2026-03-29T06:00:00Z"));
  expect(calls[0].body).toContain("jednou");
  expect(calls[1].body).not.toContain("jednou");
});

it("souběh má jednoho odesílatele, další spuštění respektuje hotový den i po výpadku zápisu úlohy", async () => {
  const first = new Date("2026-10-26T07:00:00Z");
  const { env, calls } = await fixture(first);
  expect(await digestDue(env, first)).toBe(true);
  await Promise.all([sendDigest(env, first), sendDigest(env, first), sendDigest(env, first)]);
  expect(calls).toHaveLength(1);
  expect(await digestDue(env, first)).toBe(false);
  await sendDigest(env, first);
  expect(calls).toHaveLength(1);
});

it("po nedoručení zopakuje totožný požadavek a mezitím přidanou změnu zahrne příště", async () => {
  const first = new Date("2026-10-26T07:00:00Z");
  const { env, calls, event, online } = await fixture(first);
  online(false);
  await expect(sendDigest(env, first)).rejects.toThrow("Resend");
  await event("mezitim", "2026-10-26T07:10:00Z");
  online(true);
  await sendDigest(env, new Date("2026-10-26T07:15:00Z"));
  expect(calls[1]).toEqual(calls[0]);
  expect(await env.DB.prepare("SELECT pending FROM digest_state").first()).toEqual({ pending: null });
  await sendDigest(env, new Date("2026-10-27T07:00:00Z"));
  expect(calls[2].body).toContain("mezitim");
});

it("změna příjemce zruší nedoručený snímek a použije nový klíč", async () => {
  const first = new Date("2026-10-26T07:00:00Z");
  const { env, calls, event, online } = await fixture(first);
  online(false);
  await expect(sendDigest(env, first)).rejects.toThrow("Resend");
  const stored = JSON.stringify(await env.DB.prepare("SELECT pending FROM digest_state").first());
  expect(stored).not.toContain(env.ALERT_EMAIL_TO);
  await event("nova-zmena", "2026-10-26T07:05:00Z");
  online(true);
  env.ALERT_EMAIL_TO = "novy@example.org";
  await sendDigest(env, new Date("2026-10-26T07:15:00Z"));
  expect(calls[1].key).not.toEqual(calls[0].key);
  expect(calls[1].body).toContain("nova-zmena");
  expect(calls[1].body).toContain("novy@example.org");
  expect(calls[1].body).not.toContain("kontakt@example.org");
});

it("souhrn bez registrovaného webu, čtení nebo úplného nastavení nevydává prázdný přehled za úspěch", async () => {
  const now = new Date("2026-12-30T08:00:00Z");
  const db = makeDb();
  const digest = async (extra = {}) =>
    buildDigest({ overview: await overview(db, now), checks: [], events: [], ...extra }, now);
  expect((await digest()).subject).toContain("hlídání má mezery");
  expect((await digest()).html).toContain("Žádný web");
  await syncRegistry(db, parseSites("weby:\n - {name: web.example.org, id: web}"), now);
  expect((await digest()).html).toContain("bez výsledku");
  await applyReport(
    db,
    { project: "web", source: "hub-web", schema: "ops-hub/report@1", checks: [{ id: "web.uptime", state: "ok" }] },
    now,
  );
  expect((await digest()).subject).toContain("bez hlášených problémů");
  const error = await digest({ monitoring: await monitoring({ DB: db, GSC_ENABLED: "1" }, now) });
  expect(error.subject).toContain("hlídání má mezery");
  expect(error.html).toContain("Google Search Console");
  expect(error.html).not.toContain("Chybí část nastavení. Chybí část nastavení");
});

it("stručná volba zruší i čekající podrobnou zprávu a odešle jen počty a odkaz",async () => {
  const first = new Date("2026-10-26T07:00:00Z");
  const { env, event, calls, online } = await fixture(first);
  env.HUB_URL = "https://hub.example.org/";
  await event("jen-pro-vlastnika","2026-10-26T06:35:00Z");
  online(false);
  await expect(sendDigest(env,first)).rejects.toThrow("Resend");
  expect(calls[0].body).toContain("jen-pro-vlastnika");
  env.DIGEST_COMPACT = "1";
  await expect(sendDigest(env,new Date(+first+15000))).rejects.toThrow("Resend");
  expect(calls[1].key).not.toEqual(calls[0].key);
  expect(calls[1].body).not.toMatch(/web\.example|jen-pro-vlastnika/);
  const state = await env.DB.prepare("SELECT pending FROM digest_state").first<{pending:string}>();
  expect(state?.pending).not.toMatch(/web\.example|jen-pro-vlastnika/);
  expect(state?.pending).toContain("Změny stavů");
  expect(state?.pending).toContain("https://hub.example.org/");
  online(true);
  await sendDigest(env,new Date(+first+30000));
  expect(calls[2]).toEqual(calls[1]);
  expect(await digestDue(env,first)).toBe(false);
});
