import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { fetchRepoFile } from "../src/http";
import { parseSites, syncRegistry } from "../src/registry";
import { runSecurityConnector } from "../src/security";
import { checkSilence } from "../src/silence";
import { monitoring } from "../src/health";
import { validateReport, applyReport } from "../src/report";

const time = (min: number) => new Date(Date.parse("2026-12-29T01:00Z") + min * 60000);
const iso = (min: number) => time(min).toISOString();
let db: D1Database;
const env = () => ({ DB: db, REGISTRY_REPO: "owner/watch" });
beforeEach(async () => {
  db = makeDb();
  await syncRegistry(db, parseSites("weby:\n  - {id: test, name: test.example.org, repo: test}\n"), time(-10));
});
afterEach(() => vi.unstubAllGlobals());
const clean = {
  scanned: true,
  hned: 0,
  tyden: 0,
  open: 0,
  items: [],
  index: { complete: true, entries: [], fixed: [], started_at: iso(-3), revision: "a".repeat(40) },
  triage: { counts: { posoudit: 0, neovereno: 0, vetsi: 0, hromadne: 0, sledovat: 0, sestaveni: 0, vyvoj: 0 } },
};
const failed = { scanned: false, why: "Chybí oprávnění" };
async function scan(at: number, generated: number, report: object) {
  vi.stubGlobal("fetch", async () =>
    Response.json({ schema: "security-watch/summary@1", generated_at: iso(generated), repos: { test: report } }),
  );
  await runSecurityConnector(env(), time(at));
}
const state = (id: string) =>
  db.prepare("SELECT state,observed_at FROM checks_current WHERE check_id=?").bind(id).first();
const source = async (min: number) =>
  (await monitoring(env(), time(min))).sources.find((s) => s.source === "hub-security");
it("odmítnutý starší souhrn nesmí před kontrolou data odstranit novější třídění", async () => {
  await scan(20, 12, clean);
  expect(await state("security.triage")).not.toBeNull();
  await expect(scan(30, 8, failed)).rejects.toThrow("starší");
  expect(await state("security.triage")).toMatchObject({ state: "ok", observed_at: iso(12) });
  expect(await source(30)).toMatchObject({ state: "ok", last_ok_at: iso(12) });
});
it("jedno měření není druhá kontrola ani při opakovaném načtení po hodině", async () => {
  await scan(0, 0, failed);
  await scan(60, 0, failed);
  await checkSilence(db, time(60));
  expect(await source(60)).toMatchObject({ failures: 1, state: "error" });
  expect(await state("hub-security:silent")).toMatchObject({ state: "unknown" });
  await scan(1440, 1440, failed);
  await checkSilence(db, time(1440));
  expect(await source(1440)).toMatchObject({ failures: 2 });
  expect(await state("hub-security:silent")).toMatchObject({ state: "fail" });
});
it("i po jediné chybě ohlásí ticho podle data měření a samostatně ukáže čas stažení", async () => {
  await scan(45, 0, failed);
  await checkSilence(db, time(2881));
  expect(await state("hub-security:silent")).toMatchObject({ state: "fail" });
  expect(await source(2881)).toMatchObject({
    failures: 1,
    state: "late",
    last_seen_at: iso(45),
    last_sample_at: iso(0),
  });
});
it("po indexovaném souhrnu nemění rozporná kopie se stejným časem stav kontroly", async () => {
  await scan(0, 0, clean);
  await scan(60, 0, failed);
  expect(await state("security.alerts")).toMatchObject({ state: "ok" });
  expect(await state("security.triage")).toMatchObject({ state: "ok" });
  expect(await source(60)).toMatchObject({ state: "ok", failures: 0 });
});
const push = { project: "test", source: "zaloha", schema: "ops-hub/report@1" as const };
it("zpožděné ok nezavře výpadek ani po opakovaném fail bez přepisu řádku", async () => {
  const send = (arrived: number, sent: number, state: "fail" | "ok", value: number) =>
    applyReport(
      db,
      {
        ...push,
        sent_at: iso(sent),
        checks: [{ id: "job", state }],
        metrics: [{ day: "2026-12-28", metric: "bots.readers", value }],
      },
      time(arrived),
      15,
    );
  await send(2, 1, "fail", 10);
  expect(await send(10, 9, "fail", 12)).toEqual({ written: 0, transitions: 0 });
  expect(await send(12, 5, "ok", 11)).toEqual({ written: 0, transitions: 0 });
  expect(await db.prepare("SELECT closed_at FROM alerts").first()).toEqual({ closed_at: null });
  expect(await db.prepare("SELECT value FROM metric_daily").first()).toEqual({ value: 12 });
  expect(await state("job")).toMatchObject({ state: "fail", observed_at: iso(1) });
  await send(16, 15, "ok", 15);
  expect(await state("job")).toMatchObject({ state: "ok", observed_at: iso(15) });
});
it("neplatné datum zprávy neoprávňuje k potvrzení nápravy", () => {
  for (const sent_at of [iso(6), "2026-02-31T12:00:00Z", "včera", 2026, "2026-12-29"])
    expect(validateReport({ ...push, sent_at, checks: [] }, time(0)).ok).toBe(false);
  const v = validateReport({ ...push, sent_at: "2026-12-29T02:00:00+01:00", checks: [] }, time(0));
  expect(v.ok && v.report.sent_at).toBe(iso(0));
});
it("odmítne rozměrný registr i při chybějící délce a zastaví čtení", async () => {
  const cancel = vi.fn();
  let remaining = 20;
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            if (remaining-- > 0) c.enqueue(new Uint8Array(1024 * 1024));
            else c.close();
          },
          cancel,
        }),
      ),
  );
  await expect(fetchRepoFile("owner/watch", "state/summary.json")).rejects.toThrow("velk");
  expect(cancel).toHaveBeenCalledOnce();
});

it("souběh přechodu a novějšího potvrzení původního stavu skončí podle novějšího měření", async () => {
  const send = (n: number, state: "fail" | "ok") =>
    applyReport(db, { ...push, sent_at: iso(n), checks: [{ id: "job", state }] }, time(n), 15);
  await send(0, "ok");
  await Promise.all([send(1, "fail"), send(2, "ok")]);
  expect(await state("job")).toMatchObject({ state: "ok" });
  expect(await db.prepare("SELECT count(*) AS n FROM alerts WHERE closed_at IS NULL").first()).toEqual({ n: 0 });
  await Promise.all([send(4, "fail"), send(3, "ok")]);
  expect(await state("job")).toMatchObject({ state: "fail" });
});
it("opětovné odeslání dříve pozorovaného ok novou obálkou nepotvrzuje zotavení", async () => {
  const send = (sent: number, observed: number, state: "fail" | "ok") =>
    applyReport(
      db,
      { ...push, sent_at: iso(sent), checks: [{ id: "job", state, observed_at: iso(observed) }] },
      time(sent),
      15,
    );
  await send(2, 1, "fail");
  await send(11, 10, "fail");
  await send(15, 8, "ok");
  expect(await state("job")).toMatchObject({ state: "fail" });
  await send(18, 16, "ok");
  expect(await state("job")).toMatchObject({ state: "ok" });
});
it("při duplicitním doručení se stejnou milisekundou nelze výsledku změnit význam", async () => {
  const send = (state: "fail" | "ok") =>
    applyReport(db, { ...push, sent_at: iso(1), checks: [{ id: "job", state }] }, time(1), 15);
  await send("fail");
  expect(await send("ok")).toEqual({ written: 0, transitions: 0 });
  expect(await state("job")).toMatchObject({ state: "fail" });
});
