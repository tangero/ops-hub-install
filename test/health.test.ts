import { it, expect, afterEach, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { applyReport } from "../src/report";
import { checkSilence } from "../src/silence";
import { parseSites, syncRegistry } from "../src/registry";
import { monitoring, safeError, verifyCredentials } from "../src/health";
import { pendingNotifications } from "../src/alerts";
import type { Env } from "../src/types";

const time = (i: number) => new Date(Date.parse("2026-12-01T10:00:00Z") + i * 60000);
const setup = async () => {
  const db = makeDb();
  await syncRegistry(
    db,
    parseSites("weby:\n  - {name: demo.example.org,id: demo,sources: [{id: ping,interval_min: 5}]}"),
    time(0),
  );
  return db;
};
afterEach(() => vi.unstubAllGlobals());
it("částečná data nejsou úplná, chyba není vypnutá funkce a poslední úspěch zůstane", async () => {
  const db = await setup(),
    env = { DB: db };
  const get = async (t: number) => (await monitoring(env, time(t))).sources[0];
  const send = (n: number, missing = "", error = "") =>
    applyReport(
      db,
      {
        project: "demo",
        source: "ping",
        schema: "ops-hub/report@1",
        checks: [{ id: "load", state: error ? "unknown" : "ok" }],
      },
      time(n),
      5,
      { missing, error },
    );
  expect((await monitoring(env, time(0))).items.find((x) => x.id === "ga4")?.state).toBe("off");
  expect(await get(0)).toMatchObject({ state: "waiting" });
  await send(2);
  await send(3, "část grafu");
  expect(await get(4)).toMatchObject({
    first_result: "ok",
    last_ok_at: time(3).toISOString(),
    last_complete_at: time(2).toISOString(),
    state: "partial",
  });
  await send(5, "", "Přístup odepřen");
  await send(7, "", "Přístup odepřen");
  expect(await get(8)).toMatchObject({ last_ok_at: time(3).toISOString(), state: "error", failures: 2 });
  await checkSilence(db, time(8));
  expect(await pendingNotifications(db, time(8))).toHaveLength(1);
  await send(10);
  await checkSilence(db, time(10));
  expect(await pendingNotifications(db, time(10))).toHaveLength(0);
  expect(await get(11)).toMatchObject({ state: "ok", failures: 0 });
  expect(await get(25)).toMatchObject({ state: "late" });
});
it("u neúplných dat řekne, kterého webu se týkají, co chybí a co s tím", async () => {
  const db = await setup(),
    env: Env = { DB: db, CF_ANALYTICS_TOKEN: "testovaci-tajny-klic" };
  await db.prepare("INSERT INTO hub_jobs(job,last_run_at,last_ok) VALUES('ai',?,1)").bind(time(0).toISOString()).run();
  const send = (n: number, missing: string) =>
    applyReport(
      db,
      { project: "demo", source: "hub-ai", schema: "ops-hub/report@1", checks: [{ id: "ai.roboti", state: "ok" }] },
      time(n),
      360,
      { missing },
    );
  const ai = async (n: number) => {
    await db.prepare("UPDATE hub_jobs SET last_run_at=? WHERE job='ai'").bind(time(n).toISOString()).run();
    return (await monitoring(env, time(n))).items.find((x) => x.id === "ai")!;
  };
  await send(0, "");
  expect((await ai(1)).gaps).toEqual([]);
  await send(2, "navštívené stránky");
  expect(await ai(3)).toMatchObject({
    state: "partial",
    gaps: [{ name: "demo.example.org", state: "partial", reason: "navštívené stránky", action: expect.stringMatching(/^Nemusíš dělat nic/) }],
  });
  // Trvalá mezera už sama nezmizí, uživatel musí dostat návod.
  await send(3 * 1440, "navštívené stránky");
  expect((await ai(3 * 1440 + 1)).gaps[0].action).toMatch(/déle než dva dny.*Ověř/);
});
it("prázdná odpověď služby není chyba přístupu", async () => {
  const db = await setup();
  await db.prepare("UPDATE projects SET ga4_property='1' WHERE id='demo'").run();
  await applyReport(
    db,
    { project: "demo", source: "hub-ga4", schema: "ops-hub/report@1", checks: [{ id: "traffic.visits", state: "unknown", waiting: true }, { id: "x", state: "ok" }] },
    time(0),
    360,
  );
  await db.prepare("INSERT INTO hub_jobs(job,last_run_at,last_ok) VALUES('ga4',?,1)").bind(time(0).toISOString()).run();
  const ga4 = (await monitoring({ DB: db, GOOGLE_SA_JSON: "{}" }, time(1))).items.find((x) => x.id === "ga4")!;
  expect(ga4.gaps).toMatchObject([{ reason: "zatím žádné návštěvy", action: expect.stringContaining("U nového webu je to v pořádku") }]);
});
it("ohlásí i zdroj, který se nikdy nepřihlásil", async () => {
  const db = await setup();
  await checkSilence(db, time(11));
  expect(await pendingNotifications(db, time(12))).toMatchObject([{ kind: "open" }]);
});
it("uchová jen datum platnosti a upozorní na obnovu klíče", async () => {
  const db = await setup(),
    env: Env = { DB: db, CF_ANALYTICS_TOKEN: "testovaci-tajny-klic" };
  await db.prepare("INSERT INTO hub_jobs(job,last_run_at,last_ok) VALUES('ai',?,1)").bind(time(1).toISOString()).run();
  vi.stubGlobal("fetch", async () =>
    Response.json({ success: true, result: { status: "active", expires_on: time(500).toISOString() } }),
  );
  await verifyCredentials(env, time(0));
  const result = await monitoring(env, time(5));
  expect(result.items.find((x) => x.id === "ai")).toMatchObject({ state: "expiring" });
  expect(JSON.stringify(result)).not.toContain(env.CF_ANALYTICS_TOKEN);
  const msg = safeError(new Error("Přístup 403 " + env.CF_ANALYTICS_TOKEN + " https://example.org/key?a=secret"), env);
  expect(msg).toContain("403");
  expect(msg).not.toContain("tajny");
  expect(msg).not.toContain("secret");
});
it("opožděné ok nezavře novější výpadek", async () => {
  const db = await setup();
  for (const [t, state] of [
    [4, "fail"],
    [2, "ok"],
  ] as const)
    await applyReport(
      db,
      { project: "demo", source: "ping", schema: "ops-hub/report@1", checks: [{ id: "ping", state }] },
      time(t),
    );
  expect(await pendingNotifications(db, time(5))).toMatchObject([{ kind: "open" }]);
});
it("vypnutý konektor nezpůsobí poplach ani falešné zotavení a po návratu naváže na stejný nález", async () => {
  const { syncEnabled } = await import("../src/health");
  const { activeFindings } = await import("../src/findings");
  const db = await setup();
  await applyReport(
    db,
    {
      project: "demo",
      schema: "ops-hub/report@1",
      source: "hub-cloudflare",
      checks: [{ id: "cf.usage:requests", state: "fail" }],
    },
    time(0),
    60,
  );
  const [first] = await activeFindings(db);
  await syncEnabled({ DB: db });
  await checkSilence(db, time(3));
  expect(await pendingNotifications(db, time(3))).toEqual([]);
  expect(await activeFindings(db)).toHaveLength(0);
  expect(await db.prepare("SELECT closed_at,archived_at FROM findings WHERE id=?").bind(first.id).first()).toEqual({
    closed_at: null,
    archived_at: null,
  });
  await syncEnabled({ DB: db, CF_USAGE_TOKEN: "demo" });
  expect((await activeFindings(db))[0].id).toBe(first.id);
  expect(await pendingNotifications(db, time(4))).toHaveLength(1);
});

it("tři dny před koncem přijde jedno upozornění, vypnutí není obnova, pozdější platný údaj problém uzavře", async () => {
  const { credential, checkExpirations, syncEnabled } = await import("../src/health");
  const { disableAccounts } = await import("../src/accounts");
  const { activeFindings } = await import("../src/findings");
  const db = await setup();
  const env: Env = {
    DB: db,
    CF_ANALYTICS_TOKEN: "platnost-jen-cteni",
    GITHUB_DEFINITIONS_TOKEN: "druhy-klic-jen-cteni",
  };
  await credential(db, "ai", time(0), time(6 * 1440).toISOString());
  await credential(db, "definitions", time(0), time(30 * 1440).toISOString());
  await syncEnabled(env);
  await checkExpirations(env, time(2 * 1440));
  expect(await pendingNotifications(db, time(2 * 1440), "slack")).toEqual([]);
  const soon = time(3 * 1440);
  await checkExpirations(env, soon);
  const notes = () => pendingNotifications(db, soon, "slack");
  const [note] = await notes();
  expect(note).toMatchObject({ kind: "open", summary: expect.stringMatching(/AI roboty/) });
  expect(JSON.stringify(await activeFindings(db))).not.toContain(env.CF_ANALYTICS_TOKEN);
  await db
    .prepare("INSERT INTO deliveries(alert_id,channel,last_sent) VALUES(?,'slack',?)")
    .bind(note.alertId, soon.toISOString())
    .run();
  await checkExpirations(env, soon);
  expect(await notes()).toEqual([]);
  const off = { ...env, CF_ANALYTICS_TOKEN: undefined };
  await syncEnabled(off);
  await disableAccounts(off);
  await checkExpirations(off, time(3 * 1440 + 1));
  expect(await activeFindings(db)).toHaveLength(0);
  expect(await notes()).toEqual([]);
  await syncEnabled(env);
  await checkExpirations(env, time(3 * 1440 + 2));
  expect(await activeFindings(db)).toHaveLength(1);
  await credential(db, "ai", time(3 * 1440 + 3), time(30 * 1440).toISOString());
  await credential(db, "ai", soon, time(6 * 1440).toISOString());
  await checkExpirations(env, time(3 * 1440 + 4));
  expect(await activeFindings(db)).toHaveLength(0);
  expect(await notes()).toMatchObject([{ kind: "close", alertId: note.alertId }]);
  expect((await monitoring(env, time(3 * 1440 + 5))).items.find((c) => c.id === "ai")?.measured).toBe(0);
});
it("chybějící ověření dříve oznámené platnosti nezavře případ a klíč k jiné službě jej nepřepíše", async () => {
  const { credential, checkExpirations, syncEnabled } = await import("../src/health");
  const db = await setup(),
    env: Env = { DB: db, CF_ANALYTICS_TOKEN: "ai-token", CF_USAGE_TOKEN: "account-token" };
  await syncEnabled(env);
  await credential(db, "ai", time(0), time(1440).toISOString());
  await checkExpirations(env, time(1));
  await credential(db, "cloudflare", time(10), time(19 * 1440).toISOString());
  vi.stubGlobal("fetch", async () => new Response("tajný text", { status: 403 }));
  await expect(verifyCredentials(env, time(20))).rejects.toThrow("Cloudflare");
  await checkExpirations(env, time(1500));
  const messages = await pendingNotifications(db, time(1500), "discord");
  expect(messages).toMatchObject([{ kind: "open" }]);
  expect(JSON.stringify(messages)).not.toContain("tajný text");
  const closed = () => db.prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NOT NULL").first();
  expect(await closed()).toEqual({ n: 0 });
  await expect(credential(db, "ai", time(1520), "nečitelné")).rejects.toThrow("datum");
  await checkExpirations(env, time(1521));
  expect(await closed()).toEqual({ n: 0 });
  await credential(db, "ai", time(1530), null);
  await checkExpirations(env, time(1531));
  expect(await closed()).toEqual({ n: 1 });
});

it("ověřuje klíč účtu pouze ve vybraném účtu, na přesměrování ani chybu služby nereaguje dalším pokusem", async () => {
  const id = "c".repeat(32);
  const env = { DB: await setup(), CF_CONFIG: JSON.stringify({ account: id }), CF_USAGE_TOKEN: "klíč-pro-účet" };
  let status = 403;
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (raw: string, opts: RequestInit) => {
    calls.push(raw);
    expect(opts.redirect).toBe("manual");
    return raw.includes("/user/")
      ? new Response("nedostupné", { status })
      : Response.json({ success: true, result: { status: "active", expires_on: time(45).toISOString() } });
  });
  await verifyCredentials(env, time(0));
  expect(calls).toEqual([
    "https://api.cloudflare.com/client/v4/user/tokens/verify",
    "https://api.cloudflare.com/client/v4/accounts/" + id + "/tokens/verify",
  ]);
  for (status of [302, 429, 500, 403]) {
    calls.length = 0;
    if (status === 403) env.CF_CONFIG = JSON.stringify({ account: "špatný výběr" });
    await expect(verifyCredentials(env, time(1))).rejects.toThrow("Cloudflare");
    expect(calls).toHaveLength(1);
  }
  expect(await env.DB.prepare("SELECT source,expires_at FROM credentials").first()).toEqual({
    source: "cloudflare",
    expires_at: time(45).toISOString(),
  });
});

it("souhrn rozlišuje úspěch plánovače od měření a nezakryje staré údaje ani chybu varováním o klíči", async () => {
  const db = await setup();
  const env = { DB: db, CF_ANALYTICS_TOKEN: "cteni-robotu" };
  const job = async (n: number) =>
    db
      .prepare(
        "INSERT INTO hub_jobs(job,last_run_at,first_attempt_at,last_ok,last_ok_at,first_result) VALUES('ai',?,?,1,?,'ok') ON CONFLICT(job) DO UPDATE SET last_run_at=excluded.last_run_at,last_ok_at=excluded.last_ok_at",
      )
      .bind(time(n).toISOString(), time(n).toISOString(), time(n).toISOString())
      .run();
  const data = async (n: number) => (await monitoring(env, time(n))).items.find((i) => i.id === "ai");
  const send = (n: number, error = "") =>
    applyReport(
      db,
      {
        project: "demo",
        schema: "ops-hub/report@1",
        source: "hub-ai",
        checks: [{ id: "ai.roboti", state: error ? "unknown" : "ok" }],
      },
      time(n),
      360,
      { error },
    );
  await job(1);
  await send(1, "odmítnut přístup");
  const { credential } = await import("../src/health");
  await credential(db, "ai", time(1), time(12 * 1440).toISOString());
  expect(await data(1)).toMatchObject({
    state: "error",
    key_state: "expiring",
    last_ok_at: null,
    first_result: "error",
  });
  await send(2);
  await job(2);
  expect(await data(3)).toMatchObject({ state: "expiring", first_result: "error", last_ok_at: time(2).toISOString() });
  await job(722);
  expect(await data(723)).toMatchObject({ state: "late", last_ok_at: time(2).toISOString(), partial: 1 });
});
it("zapnutá služba bez údajů a nedokončené nastavení se nedají zaměnit s vypnutou funkcí", async () => {
  const db = await setup();
  const missing = async (e: Partial<Env>, id: string) =>
    (await monitoring({ DB: db, ...e }, time(1))).items.find((i) => i.id === id);
  const insert = async (id: string) =>
    db
      .prepare("INSERT INTO hub_jobs(job,last_run_at,last_ok,last_ok_at) VALUES(?,?,1,?)")
      .bind(id, time(1).toISOString(), time(1).toISOString())
      .run();
  await insert("ai");
  expect(await missing({ CF_ANALYTICS_TOKEN: "test" }, "ai")).toMatchObject({
    state: "empty",
    missing: ["demo.example.org"],
    last_ok_at: null,
  });
  await insert("ga4");
  expect((await missing({ GOOGLE_SA_JSON: "{}", GSC_ENABLED: "1" }, "ga4"))?.state).toBe("off");
  for (const [id, part] of [
    ["gsc", { GSC_ENABLED: "1" }],
    ["matomo", { MATOMO_URL: "https://example.org" }],
    ["ambersight", { AMBERSIGHT_URL: "https://example.org" }],
    ["digest", { RESEND_API_KEY: "key" }],
    ["notify", { TELEGRAM_CHAT_ID: "123" }],
  ] as const) {
    expect(await missing(part, id)).toMatchObject({ state: "error", message: expect.stringMatching(/nastaven/) });
    expect((await missing({}, id))?.state).toBe("off");
  }
});

it.each(["ai", "cloudflare"])("opakovaný úklid %s zachová původní upozornění na konec platnosti klíče", async (source) => {
  const { credential, checkExpirations, syncEnabled } = await import("../src/health");
  const { runAiConnector } = await import("../src/ai");
  const { connect, Results } = await import("../src/cf/client");
  const db = await setup();
  const env = { DB: db, CF_ANALYTICS_TOKEN: "a", CF_USAGE_TOKEN: "b", CF_CONFIG: JSON.stringify({ account: "a".repeat(32) }) };
  // Žádný z měřených webů není v přístupné zóně. Úklid nesmí sahat na kontrolu klíče.
  vi.stubGlobal("fetch", async () => Response.json({ success: true, result: [{ name: "other.example.com", id: "z" }] }));
  await syncEnabled(env, time(0));
  await credential(db, source, time(0), time(2 * 1440).toISOString());
  await checkExpirations(env, time(0));
  const [first] = await pendingNotifications(db, time(0));
  expect(first.kind).toBe("open");
  await db.prepare("UPDATE alerts SET last_notified_at=? WHERE id=?").bind(time(0).toISOString(), first.alertId).run();
  for (const n of [360, 720, 1080]) {
    if (source === "ai") await runAiConnector(db, "a", time(n));
    else await new Results(await connect(env, time(n)), "cloudflare").save();
    await checkExpirations(env, time(n));
    expect(await pendingNotifications(db, time(n))).toEqual([]);
  }
  expect(await pendingNotifications(db, time(1441))).toMatchObject([{ kind: "remind", alertId: first.alertId }]);
  await credential(db, source, time(1450), time(40 * 1440).toISOString());
  await checkExpirations(env, time(1451));
  expect(await pendingNotifications(db, time(1452))).toMatchObject([{ kind: "close", alertId: first.alertId }]);
});

it.each(["hub-ga4", "hub-matomo", "hub-ai"])(
  "%s po rychlém opakování chyby počítá jedno neúspěšné období, další až za šest hodin",
  async (source) => {
    const db = makeDb();
    await syncRegistry(db, parseSites("weby:\n  - {name: demo.example.org,id: demo}"), time(0));
    const read = async (min: number, ok = false) => {
      await applyReport(db, {
        project: "demo", source, schema: "ops-hub/report@1",
        checks: [{ id: "data", state: ok ? "ok" : "unknown" }],
      }, time(min), 360, { error: ok ? "" : "Čtení selhalo" });
      await checkSilence(db, time(min));
      return db.prepare("SELECT failures,last_seen_at FROM sources WHERE source=?").bind(source).first();
    };
    for (const n of [0, 15, 30, 359]) {
      expect(await read(n)).toEqual({ failures: 1, last_seen_at: time(n).toISOString() });
      expect(await pendingNotifications(db, time(n))).toHaveLength(0);
    }
    expect(await read(360)).toMatchObject({ failures: 2 });
    expect(await db.prepare("SELECT check_id FROM alerts WHERE closed_at IS NULL").first())
      .toEqual({ check_id: source + ":silent" });
    expect(await read(365)).toMatchObject({ failures: 2 });
    expect(await read(370, true)).toMatchObject({ failures: 0 });
    expect(await db.prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NULL").first()).toEqual({ n: 0 });
    expect(await read(380)).toMatchObject({ failures: 1 });
    expect(await read(735)).toMatchObject({ failures: 1 });
    expect(await read(740)).toMatchObject({ failures: 2 });
  },
);
