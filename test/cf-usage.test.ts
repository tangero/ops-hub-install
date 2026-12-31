import { it, expect, vi, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { parseSites, syncRegistry } from "../src/registry";
import { runUsage, threshold } from "../src/cf/usage";
import { cronMatches, evaluate } from "../src/cf/cron";
import { parseCf } from "../src/cf/config";
import { applyReport } from "../src/report";
import { activeFindings } from "../src/findings";
import { datasets } from "../src/cf/client";
const account = "a".repeat(32),
  databaseId = "b".repeat(32),
  queueId = "c".repeat(32);
const hour = 3600000,
  start = Date.parse("2026-12-01T04:20:00Z");
const h = (n: number) => new Date(start + n * hour - 20 * 60000).toISOString();
const now = (n: number) => new Date(start + n * hour);
const config = {
  account,
  workers: [{ name: "app", project: "demo", crons: ["15 * * * *"], resultCheck: "task.done" }],
  databases: [{ id: databaseId, project: "demo" }],
  queues: [{ id: queueId, project: "demo" }],
  buckets: [{ name: "archives", project: "demo" }],
  meters: { requests: { day: 500, perMillion: 100, included: 10 } },
  monthlyBase: 4,
  monthlyBudget: 5,
};
afterEach(() => vi.unstubAllGlobals());

it("odliší malou změnu, krátkou historii, odchylku a překročení limitu", () => {
  const check = (v: number, base: number, n = 7, daily = 10) =>
    threshold("requests", { day: 100 }, v, Array(n).fill(base), daily, "00:00").state;
  expect(check(10, 2)).toBe("ok");
  expect(check(10000, 1, 6)).toBe("ok");
  expect(check(5000, 1000)).toBe("warn");
  expect(check(4999, 1000)).toBe("ok");
  expect(check(1, 1, 0, 80)).toBe("warn");
  expect(check(1, 1, 0, 100)).toBe("fail");
});
it("rozpozná špatný výběr prostředku nebo jednotky před prvním čtením", () => {
  const parse = (patch: object) => parseCf(JSON.stringify({ ...config, ...patch }), new Set(["demo"]));
  expect(parse({})).toEqual(config);
  for (const wrong of [
    { typ: 1 },
    { workers: [{ name: "wrong", project: "old" }] },
    { account: "../id" },
    { meters: { requests: { cost: -2 } } },
    { meters: { typo: {} } },
    { queues: config.queues.concat(config.queues) },
  ])
    expect(() => parse(wrong)).toThrow(/CF_CONFIG/);
});
it("počítá podle UTC a číslování dnů Cloudflare, včetně víkendů a konce měsíce", () => {
  const matches = (s: string, t: string) => cronMatches(s)(new Date(t + "T13:15:00Z"));
  expect(matches("*/15 13 * DEC 1", "2026-12-06")).toBe(true);
  expect(matches("15 13 * * 2-6", "2026-12-06")).toBe(false);
  expect(matches("15 13 * * friL", "2026-12-25")).toBe(true);
  expect(matches("15 13 * * friL", "2026-12-18")).toBe(false);
  expect(matches("15 13 * * TUE#3", "2026-12-15")).toBe(true);
  expect(matches("15 13 L * *", "2028-02-29")).toBe(true);
  expect(matches("15 13 LW * *", "2026-02-27")).toBe(true);
  expect(matches("15 13 1W * *", "2026-02-02")).toBe(true);
  expect(() => cronMatches("15 13 * * 0")).toThrow();
  expect(() => cronMatches("*/0 * * * *")).toThrow();
  const expr = "*/15 * * * *";
  const events = ["ok", "exception", "ok"].map((status, i) => ({
    status,
    scriptName: "demo",
    scheduledDatetime: new Date(Date.parse(h(0)) + i * 900000).toISOString(),
    cron: expr,
  }));
  expect(evaluate(expr, events, Date.parse(h(0)), Date.parse(h(1)))).toMatchObject({ due: 4, missed: 1, errors: 1 });
  const result = (status: string) =>
    evaluate(
      expr,
      [{ ...events[0], status, scheduledDatetime: new Date(Date.parse(h(0)) + 36000).toISOString() }],
      Date.parse(h(0)),
      Date.parse(h(0)) + 15 * 60000,
    );
  expect(result("success")).toMatchObject({ due: 1, missed: 0, errors: 0 });
  for (const status of ["scriptThrewException", "exceededResources", "internalError", "clientDisconnected"])
    expect(result(status).errors).toBe(1);
  expect(() => result("outcomeUnknown")).toThrow();
});
it("čte sedm datových sad, rozezná ztrátu zpráv, skenování řádků, chybějící běh a nezavře nic při chybě analytiky", async () => {
  const db = makeDb(),
    env = { DB: db, CF_USAGE_TOKEN: "read-only", CF_CONFIG: JSON.stringify(config) };
  await syncRegistry(db, parseSites("weby:\n  - {name: demo.example.org, id: demo}"), now(0));
  let bad = false,
    recovered = false,
    idx = 0;
  const seen = new Set<string>();
  const request = vi.fn((url: string, options: RequestInit) => {
    expect(options.redirect).toBe("manual");
    expect(url.startsWith("https://api.cloudflare.com/client/v4/")).toBe(true);
    if (url.endsWith("/schedules"))
      return Response.json({ success: true, result: { schedules: [{ cron: "15 * * * *" }] } });
    expect(url.endsWith("/graphql")).toBe(true);
    const { query, variables } = JSON.parse(options.body as string);
    expect(variables.id).toBe(account);
    expect(query).not.toContain("mutation");
    expect(query).not.toMatch(/dimensions[^}]*\bquery\b/);
    const key = query.match(/rows:\s*(\w+)/)[1];
    seen.add(key);
    const row = (n: number) => ({
      dimensions: {
        datetimeHour: h(n + idx),
        scriptName: "app",
        databaseId,
        queueId,
        bucketName: "archives",
        actionType: "DeleteMessage",
        outcome: recovered ? "success" : "fail",
      },
      sum: {
        requests: recovered ? 10 : 600,
        cpuTimeUs: 1800,
        rowsRead: recovered ? 500 : 100001,
        rowsWritten: 25,
        rowsReturned: 1,
        billableOperations: 1,
      },
      count: 3,
      avg: { messages: recovered ? 1 : 400 + n * 100 },
    });
    const rows =
      key === "workersInvocationsScheduled"
        ? recovered
          ? [
              {
                scriptName: "app",
                cron: "15 * * * *",
                status: "ok",
                scheduledDatetime: h(-1 + idx).replace(":00:00.000", ":15:00.000"),
              },
            ]
          : []
        : key === "queueBacklogAdaptiveGroups"
          ? [-1, -2, -3].map(row)
          : [row(-1)];
    return Response.json({ errors: bad ? [{ message: "hidden" }] : null, data: { viewer: { accounts: [{ rows }] } } });
  });
  vi.stubGlobal("fetch", request);
  await runUsage(env, now(0));
  expect([...seen].sort()).toEqual(Object.keys(datasets).sort());
  const read = async () =>
    Object.fromEntries(
      (
        await db.prepare("SELECT check_id,state FROM checks_current").all<{ check_id: string; state: string }>()
      ).results.map((r) => [r.check_id, r.state]),
    );
  const checks = await read();
  const key = Object.keys(checks).find((k) => k.startsWith("cf.crons:"))!;
  expect(checks).toMatchObject({
    "cf.usage:requests": "fail",
    ["cf.d1:" + databaseId]: "warn",
    ["cf.queues:" + queueId + ":lost"]: "fail",
    ["cf.queues:" + queueId + ":backlog"]: "warn",
    [key]: "fail",
    "cf.cost": "warn",
  });
  expect(await db.prepare("SELECT amount,period,projected FROM costs").first()).toMatchObject({
    amount: 4.059,
    period: "2026-12",
    projected: 15.159,
  });
  const tiny = { ...config, monthlyBase: 0, meters: { requests: { perMillion: 0.1 } } };
  const smallDb = makeDb();
  await syncRegistry(smallDb, parseSites("weby:\n  - {name: demo.example.org, id: demo}"), now(0));
  await runUsage({ ...env, DB: smallDb, CF_CONFIG: JSON.stringify(tiny) }, now(0));
  expect(await smallDb.prepare("SELECT amount, json_extract(detail,'$.items[0].amount') AS item FROM costs").first())
    .toEqual({amount:0.00006, item:0.00006});
  expect(
    (await db.prepare("SELECT message FROM checks_current WHERE check_id=?").bind(key).first<{ message: string }>())
      ?.message,
  ).toContain("nedoložil");
  idx = 1;
  bad = true;
  recovered = true;
  await expect(runUsage(env, now(idx))).rejects.toThrow("Cloudflare");
  expect((await activeFindings(db)).every((r) => !!r.gap_since)).toBe(true);
  idx = 2;
  bad = false;
  await applyReport(
    db,
    { project: "demo", schema: "ops-hub/report@1", source: "night", checks: [{ id: "task.done", state: "ok" }] },
    now(idx),
  );
  await runUsage(env, now(idx));
  expect((await read())[key]).toBe("ok");
  expect(
    (await db.prepare("SELECT message FROM checks_current WHERE check_id=?").bind(key).first<{ message: string }>())
      ?.message,
  ).toContain("task.done");
  expect((await activeFindings(db)).filter((r) => r.check_id !== "cf.cost")).toHaveLength(0);
  // Změna výběru je archivace. Odebírá jen kontrolu z tohoto zdroje.
  env.CF_CONFIG = JSON.stringify({ account });
  await runUsage(env, now(3));
  expect(Object.keys(await read()).sort()).toEqual(["cf.usage:requests", "task.done"]);
});
