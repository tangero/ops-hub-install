import { it, expect, vi, afterEach } from "vitest";
import { handleFetch } from "../src/index";
import { makeDb } from "./d1-shim";
import { githubScope, actionsCost, runBilling, railwayCost } from "../src/billing";
import { bootstrap, expiration, registrable, runDomains } from "../src/domains";
import { syncRegistry, parseSites } from "../src/registry";
import { monitoring, syncEnabled } from "../src/health";
import { activeFindings } from "../src/findings";
import { disableAccounts } from "../src/accounts";
import { githubLink } from "../scripts/pristupy.mjs";
const now = new Date("2026-12-16T12:00:00Z");
const next = new Date("2026-12-17T12:00:00Z");
afterEach(() => vi.unstubAllGlobals());

const cost = {
  user: "demo",
  timePeriod: { year: 2026, month: 12 },
  usageItems: [
    { product: "Actions", sku: "actions_linux", unitType: "minutes", grossQuantity: 160, netAmount: 1.55 },
    { product: "Actions", sku: "storage", unitType: "gb-hours", grossQuantity: 870, netAmount: 0.45 },
  ],
};
it("porovnává přesně stejný účet, kalendářní měsíc a částky po slevách, neplete jednotky", () => {
  expect(githubScope("org/team")).toEqual({ type: "org", login: "team" });
  expect(() => githubScope("org/team/other")).toThrow();
  expect(actionsCost(cost, "user/DEMO", now)).toMatchObject({
    amount: 2,
    projected: 4,
    minutes: 160,
    period: "2026-12",
  });
  expect(
    actionsCost({ ...cost, organization: "demo", user: undefined }, "org/demo", new Date("2026-12-01T22:00:00Z"))
      .projected,
  ).toBeNull();
  for (const bad of [
    {},
    { ...cost, user: "other" },
    { ...cost, timePeriod: { year: 2026, month: 11 } },
    ...[{ product: "Copilot" }, { netAmount: null }, { netAmount: "3" }, { grossQuantity: -2 }].map((change) => ({
      ...cost,
      usageItems: [{ ...cost.usageItems[0], ...change }],
    })),
  ])
    expect(() => actionsCost(bad, "user/demo", now)).toThrow();
  for (const type of ["org", "user"]) {
    const params = new URL(githubLink("demo", type + "-billing")).searchParams;
    expect(params.get(type === "org" ? "organization_administration" : "plan")).toBe("read");
    expect(params.has("contents")).toBe(false);
    expect(params.has("vulnerability_alerts")).toBe(false);
  }
});
it("klíč se použije pouze u služby, mezera v datech nevynuluje částku, po vypnutí zmizí účet z přehledu", async () => {
  const env = {
    DB: makeDb(),
    GITHUB_BILLING_ACCOUNT: "user/demo",
    GITHUB_BILLING_TOKEN: "jen-github",
    GITHUB_BUDGET_USD: "3",
  };
  const db = env.DB;
  const request = vi
    .fn()
    .mockImplementationOnce(() =>
      Response.json(cost, { headers: { "github-authentication-token-expiration": "2026-12-20T08:00:00Z" } }),
    )
    .mockImplementationOnce(() => Response.json({ error: "jen-github" }, { status: 403 }))
    .mockImplementationOnce(() => Response.json(cost, { headers: { link: '<https://example.org>; rel="next"' } }));
  vi.stubGlobal("fetch", request);
  await runBilling(env, now, "github-billing");
  const [raw, opts] = request.mock.calls[0];
  expect(raw).toBe(
    "https://api.github.com/users/demo/settings/billing/usage/summary?product=Actions&year=2026&month=12",
  );
  expect(opts.redirect).toBe("manual");
  expect(opts.headers.authorization).toBe("Bearer jen-github");
  expect((await activeFindings(db)).map((f) => f.severity)).toEqual(["warn"]);
  expect((await monitoring(env, now)).items.find((i) => i.id === "github-billing")?.expires_at).toBe(
    "2026-12-20T08:00:00.000Z",
  );
  for (const at of [next, new Date("2026-12-18T12:00:00Z")])
    await expect(runBilling(env, at, "github-billing")).rejects.toThrow();
  expect(await db.prepare("SELECT amount,projected,measured_at FROM costs").first()).toEqual({
    amount: 2,
    projected: 4,
    measured_at: now.toISOString(),
  });
  expect(await db.prepare("SELECT state FROM checks_current").first()).toEqual({ state: "unknown" });
  expect(JSON.stringify(await monitoring(env, next))).not.toContain("jen-github");
  expect((await activeFindings(db))[0].gap_since).toBe(next.toISOString());
  await disableAccounts({ DB: db });
  await syncEnabled({ DB: db });
  expect(await activeFindings(db)).toHaveLength(0);
});

const id = "00000000-0000-4000-8000-000000000001";
const rail = (change = {}) => ({
  data: {
    workspace: {
      id,
      customer: {
        currentUsage: 15,
        billingPeriod: { start: "2026-11-28T00:00:00Z", end: "2026-12-28T00:00:00Z" },
        ...change,
      },
    },
  },
});
it("odděluje zúčtovací období Railway od kalendářního měsíce a čte jediný údaj o spotřebě", async () => {
  const data = railwayCost(rail(), id, now);
  expect(data).toMatchObject({ period: "2026-11", amount: 15, through: "2026-12-27" });
  expect(data.projected).toBeCloseTo((15 * 30) / 18.5);
  for (const bad of [
    { ...rail(), errors: [{}] },
    rail({ currentUsage: null }),
    rail({ billingPeriod: { start: "2026-01-01", end: "2026-02-01" } }),
  ]) {
    expect(() => railwayCost(bad, id, now)).toThrow();
  }
  expect(() => railwayCost(rail(), "other", now)).toThrow();
  const env = { DB: makeDb(), RAILWAY_VIEW_TOKEN: "jen-railway", RAILWAY_WORKSPACE: id };
  const request = vi.fn().mockImplementation(() => Response.json(rail()));
  vi.stubGlobal("fetch", request);
  await runBilling(env, now, "railway-usage");
  const [url, opts] = request.mock.calls[0];
  expect(url).toBe("https://backboard.railway.com/graphql/v2");
  expect(opts.redirect).toBe("manual");
  expect(opts.headers.authorization).toBe("Bearer jen-railway");
  expect(JSON.parse(opts.body).query).toMatch(/^query /);
  expect(opts.body).not.toMatch(/mutation|variables\s*\(|services|projects|jen-railway/i);
  expect(await env.DB.prepare("SELECT period,service,amount FROM costs").first()).toEqual({
    period: "2026-11",
    service: "Railway",
    amount: 15,
  });
});

const sample = (d: number) => ({
  objectClassName: "domain",
  ldhName: "EXAMPLE.ORG",
  events: [
    { eventAction: "registration", eventDate: "2002-02-10T00:00:00Z" },
    { eventAction: "expiration", eventDate: new Date(now.getTime() + d * 86400000).toISOString() },
  ],
});
it("volí registrovatelnou doménu mimo hostované weby a nerozhodne při nejednoznačném datu", () => {
  expect(registrable("https://www.blog.example.co.uk/?x=a")).toBe("example.co.uk");
  for (const host of ["projekt.pages.dev", "app.priklad.workers.dev", "localhost", "127.0.0.1"])
    expect(registrable("https://" + host)).toBeNull();
  for (const [d, state] of [
    [-1, "fail"],
    [14, "fail"],
    [15, "warn"],
    [30, "warn"],
    [31, "ok"],
  ] as const)
    expect(expiration(sample(d), "example.org", now)).toMatchObject({ state, value: d });
  for (const v of [
    { ...sample(30), ldhName: "cizi.org" },
    { ...sample(30), events: [] },
    { ...sample(30), events: sample(30).events.concat(sample(2).events) },
    { ...sample(30), events: [{ eventAction: "expiration", eventDate: "2027-02-29T00:00:00Z" }] },
  ])
    expect(expiration(v, "example.org", now).state).toBe("unknown");
});
it("sdílí jedno čtení pro více subdomén, vybere HTTPS bez přesměrování a neuchová registranta", async () => {
  const db = makeDb();
  await syncRegistry(
    db,
    parseSites("weby:\n  - name: www.example.org\n  - name: blog.example.org\n  - name: example.net\n"),
    now,
  );
  const request = vi.fn().mockImplementation((u: string) =>
    u === bootstrap
      ? Response.json({
          services: [
            [["org"], ["http://example.org/rdap/", "https://rdap.example.org/info"]],
            [["net"], ["http://rdap.example.org/"]],
          ],
        })
      : Response.json({ ...sample(10), entities: ["secret-contact@example.org"] }),
  );
  vi.stubGlobal("fetch", request);
  await runDomains(db, now);
  expect(request.mock.calls.map((c) => c[0])).toEqual([bootstrap, "https://rdap.example.org/info/domain/example.org"]);
  expect(request.mock.calls.every((c) => c[1].redirect === "manual" && !c[1].headers?.authorization)).toBe(true);
  const report = await monitoring({ DB: db, DOMAINS_ENABLED: "1" }, now);
  expect(report.sources.filter((s) => s.state === "ok")).toHaveLength(2);
  expect(report.sources.filter((s) => s.state === "error")).toHaveLength(1);
  expect(JSON.stringify(await activeFindings(db))).not.toContain("secret-contact");
  expect(await activeFindings(db)).toHaveLength(2);
  request.mockImplementation(() => Response.json({}, { status: 503 }));
  await expect(runDomains(db, next)).rejects.toThrow();
  expect(await activeFindings(db)).toHaveLength(2);
});

it("API pro metriku vrací jen zvolené dny, při mezeře nevytvoří falešný trend", async () => {
  const env = { READ_TOKEN: "r".repeat(32), DB: makeDb() };
  await syncRegistry(env.DB, parseSites("weby:\n  - name: example.org\n    id: demo"), now);
  const get = (q: string, t = env.READ_TOKEN) =>
    handleFetch(
      new Request("https://hub.example.org/v1/projects/demo/metrics?" + q, {
        headers: { authorization: "Bearer " + t },
      }),
      env,
    );
  expect((await get("metric=test", "jiný")).status).toBe(401);
  for (const q of ["days=1", "metric=gsc.clicks&days=0", "metric=gsc.clicks&days=91", "metric=gsc.clicks&days=1.5"])
    expect((await get(q)).status).toBe(400);
  const run = async () => await (await get("metric=gsc.clicks&days=2")).json();
  expect(await run()).toMatchObject({ points: [], complete: false });
  for (const d of [1, 2, 3, 4])
    await env.DB.prepare("INSERT INTO metric_daily VALUES('demo','gsc.clicks',?,?)")
      .bind("2026-12-0" + d, d <= 2 ? 60 : 30)
      .run();
  expect(await run()).toMatchObject({ points: [{ value: 30 }, { value: 30 }], change_pct: -50, complete: true });
  await env.DB.prepare("DELETE FROM metric_daily WHERE day='2026-12-02'").run();
  expect(await run()).toMatchObject({ change_pct: null, complete: false });
});
