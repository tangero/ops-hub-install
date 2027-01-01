import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { createHub, handleFetch, handleScheduled } from "../src/index";
import { ACCOUNT_CRON } from "../src/cf/auto";
import { account, disableAccounts } from "../src/accounts";
import { costOverview } from "../src/cost-view";
import { githubCosts, runBilling } from "../src/billing";
import { focusCost } from "../src/focus";
import { monitoring, syncEnabled } from "../src/health";
import { activeFindings } from "../src/findings";
import { checkSilence } from "../src/silence";
import type { Env } from "../src/types";

const now = new Date("2026-12-16T12:00:00Z");
const next = new Date("2026-12-17T12:00:00Z");
const scope = "a".repeat(32);
const team = "team_DemoA";
const cloud = { CF_BILLING_ACCOUNT: scope, CF_BILLING_TOKEN: "jen-ceny-cloudflare" };
const vercel = { VERCEL_BILLING_TEAM: team, VERCEL_BILLING_TOKEN: "jen-ceny-vercel" };
const github = { GITHUB_BILLING_ACCOUNT: "user/demo", GITHUB_BILLING_TOKEN: "jen-ceny-github" };
const report = {
  user: "demo",
  timePeriod: { year: 2026, month: 12 },
  usageItems: [
    { product: "Actions", sku: "actions_linux", unitType: "minutes", grossQuantity: 2000, netAmount: 2 },
    { product: "Packages", sku: "storage", unitType: "gb-hours", grossQuantity: 3, netAmount: 4 },
    { product: "Copilot", sku: "license", unitType: "seats", grossQuantity: 1, netAmount: 10 },
  ],
};
const cf = {
  BillingAccountId: scope,
  BillingCurrency: "USD",
  ChargeCategory: "Usage",
  BilledCost: 1.5,
  ChargePeriodStart: "2026-12-15T00:00:00Z",
  ChargePeriodEnd: "2026-12-16T00:00:00Z",
  x_ProductFamilyName: "Workers",
  x_ZoneName: "neukladat.example.org",
};
const vc = {
  BillingAccountId: "org_ukazka",
  SubAccountId: team,
  BillingCurrency: "USD",
  ChargePeriodStart: "2026-12-15T08:00:00.000Z",
  ChargePeriodEnd: "2026-12-16T08:00:00.000Z",
  ServiceName: "Výpočty",
  ChargeCategory: "Usage",
  BilledCost: "3.75",
  EffectiveCost: "18.25",
  Tags: { projectName: "neukladat.example.org" },
};
const jsonl = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\r\n");
const values = async (env: Env, time = now) => (await costOverview(env, time)).providers;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("započítá GitHub po slevách, pevné licence jednou, rozpočet i minuty jen za Actions", async () => {
  const env = { DB: makeDb(), ...github, GITHUB_BUDGET_USD: "5" };
  const id = await account(env.DB, "github-billing", "GitHub Actions", "user/demo", now);
  await env.DB.prepare(
    "INSERT INTO costs(period,service,project_id,currency,amount,measured_at,basis) VALUES('2026-12','GitHub Actions',?,'USD',1,?,'starý údaj')",
  )
    .bind(id, "2026-12-15T00:00:00Z")
    .run();
  const request = vi.fn(async (input: string) =>
    new URL(input).searchParams.has("day") ? new Response(null, { status: 429 }) : Response.json(report),
  );
  vi.stubGlobal("fetch", request);
  await runBilling(env, now, "github-billing");
  // Měsíc, neúspěšný den a rozpis podle repozitářů.
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[0][0]).not.toContain("product=");
  expect((await values(env))[2]).toMatchObject({
    state: "ok",
    amount: 16,
    projected: 22,
    basis: expect.stringContaining("Denní souhrny nejsou úplné"),
    items: [
      { name: "Copilot", amount: 10, projected: 10 },
      { name: "Packages", amount: 4, projected: 8 },
      { name: "Actions · linux", amount: 2, projected: 4 },
    ],
  });
  expect((await env.DB.prepare("SELECT service FROM costs").all()).results).toEqual([{ service: "GitHub" }]);
  expect(await env.DB.prepare("SELECT value,state,message FROM checks_current").first()).toMatchObject({
    value: 2,
    state: "ok",
    message: expect.stringContaining("2000 min"),
  });
  expect(await activeFindings(env.DB)).toHaveLength(0);
  expect(githubCosts(report, "user/demo", new Date("2026-12-01T22:00:00Z")).cost?.projected).toBeNull();
  expect(() => githubCosts({ ...report, timePeriod: { ...report.timePeriod, day: 1 } }, "user/demo", now)).toThrow();
  expect(
    githubCosts(
      { ...report, usageItems: [report.usageItems[0], { product: "Packages", netAmount: null }] },
      "user/demo",
      now,
    ),
  ).toMatchObject({ cost: null, actions: { amount: 2, minutes: 2000 } });
});

it("vadný jiný produkt neumlčí rozpočet Actions a ze součtu se nestane dílčí částka", async () => {
  const env = { DB: makeDb(), ...github, GITHUB_BUDGET_USD: "5" };
  const usage = { ...report.usageItems[0], netAmount: 9 };
  const read = vi.fn(async (url: string) =>
    new URL(url).searchParams.has("day") ? new Response(null, { status: 429 }) : Response.json(report),
  );
  vi.stubGlobal("fetch", read);
  await runBilling(env, now, "github-billing");
  read.mockResolvedValueOnce(Response.json({ ...report, usageItems: [usage, { ...report.usageItems[2], sku: "" }] }));
  await runBilling(env, next, "github-billing");
  expect(
    await env.DB.prepare("SELECT value,state,message FROM checks_current WHERE check_id='billing.actions'").first(),
  ).toMatchObject({ value: 9, state: "warn", message: expect.stringContaining("2000 min") });
  expect((await activeFindings(env.DB)).map((f) => f.severity)).toEqual(["warn"]);
  expect((await values(env, next))[2]).toMatchObject({ state: "stale", amount: 16, projected: null });
  expect((await monitoring(env, next)).sources.find((s) => s.source === "hub-github-billing")?.state).toBe("partial");
  expect(
    githubCosts({ ...report, usageItems: [usage, { ...report.usageItems[2], netAmount: -1e-15 }] }, "user/demo", now),
  ).toMatchObject({ cost: { amount: 9 }, actions: { amount: 9 } });
  for (const bad of [
    { ...usage, sku: "" },
    { ...usage, product: "" },
    { ...usage, netAmount: -1 },
  ])
    expect(() => githubCosts({ ...report, usageItems: [bad] }, "user/demo", now)).toThrow();
});

it("měsíční licence pozná podle složené jednotky i SKU a nesplete je s průběžnou spotřebou", async () => {
  const env = { DB: makeDb(), ...github };
  const items = [
    ["copilot", "user-months"],
    ["copilot_for_business", "quantity"],
    ["GHAS Licenses", "quantity"],
    ["ghec_licenses", "quantity"],
    ["premium_requests", "requests"],
    ["AI credits", "credits"],
  ].map(([sku, unitType]) => ({ ...report.usageItems[2], sku, unitType, netAmount: 1 }));
  const input = { ...report, usageItems: items };
  expect(githubCosts(input, "user/demo", now).cost).toMatchObject({ amount: 6, projected: 8 });
  vi.stubGlobal("fetch", async (url: string) => {
    const day = Number(new URL(url).searchParams.get("day")) || undefined;
    return Response.json({
      ...input,
      timePeriod: { ...report.timePeriod, day },
      usageItems: !day || day === 15 ? items : items.map((i) => ({ ...i, netAmount: 0 })),
    });
  });
  await runBilling(env, now, "github-billing");
  const value = (await values(env))[2];
  expect(value.projected).toBeCloseTo(6 + (2 / 7) * 15.5, 5);
  expect(value.basis).toContain("9.–15.");
});

it.each(["cloudflare-billing", "vercel-billing"] as const)(
  "bez dotazu na %s se přes Nový rok nesmí uzavřít poplach ani ztratit poslední chyba",
  async (service) => {
    const env = { DB: makeDb(), ...cloud, ...vercel };
    const at = (date: string) => new Date(date + "T12:00Z");
    const request = vi.fn(async () => new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", request);
    const error = () =>
      env.DB.prepare("SELECT last_error, failures, last_seen_at, last_sample_at FROM sources WHERE source=?")
        .bind("hub-" + service)
        .first();
    const alerts = () =>
      env.DB.prepare("SELECT id, closed_at FROM alerts WHERE check_id=?")
        .bind("hub-" + service + ":silent")
        .all();
    for (const date of ["2026-12-30", "2026-12-31"]) {
      await expect(runBilling(env, at(date), service)).rejects.toThrow("HTTP 403");
      await checkSilence(env.DB, at(date));
    }
    const before = await error();
    const opened = (await alerts()).results;
    expect(before).toMatchObject({ failures: 2, last_error: expect.stringContaining("403") });
    expect(opened).toMatchObject([{ closed_at: null }]);
    await runBilling(env, at("2027-01-01"), service);
    await checkSilence(env.DB, at("2027-01-01"));
    // Cloudflare po odmítnutí zkusí i starší výpis, proto dva dotazy na každé čtení.
    expect(request).toHaveBeenCalledTimes(service === "cloudflare-billing" ? 4 : 2);
    expect(await error()).toEqual(before);
    expect((await alerts()).results).toEqual(opened);
    await expect(runBilling(env, at("2027-01-02"), service)).rejects.toThrow("HTTP 403");
    await checkSilence(env.DB, at("2027-01-02"));
    expect((await alerts()).results).toEqual(opened);
    const hour = service === "vercel-billing" ? "08" : "00";
    const row = {
      ...(service === "vercel-billing" ? vc : cf),
      ChargePeriodStart: `2027-01-02T${hour}:00:00Z`,
      ChargePeriodEnd: `2027-01-03T${hour}:00:00Z`,
    };
    request.mockResolvedValueOnce(
      service === "vercel-billing" ? new Response(jsonl(row)) : Response.json({ success: true, result: [row] }),
    );
    await runBilling(env, at("2027-01-03"), service);
    await checkSilence(env.DB, at("2027-01-03"));
    expect(await error()).toMatchObject({ failures: 0, last_error: null });
    expect((await alerts()).results).toMatchObject([{ closed_at: at("2027-01-03").toISOString() }]);
  },
);

it.each(["cloudflare-billing", "vercel-billing"] as const)(
  "externí dohled u %s hlásí trvající chybu i bez nového pokusu, po obnově zase úspěch",
  async (service) => {
    const isVc = service === "vercel-billing";
    const env = { DB: makeDb(), ...(isVc ? vercel : cloud), HEARTBEAT_URL: "https://pulse.example.org/status" };
    const signals: string[] = [];
    let attempts = 0;
    const failing = isVc ? 2 : 4;
    vi.stubGlobal("fetch", async (input: string) => {
      const { hostname, pathname } = new URL(input);
      if (hostname === "pulse.example.org") signals.push(pathname);
      if (!pathname.includes("billing") && !pathname.includes("billable")) return new Response("ok");
      if (++attempts <= failing) return new Response(null, { status: 403 });
      return isVc ? new Response("") : Response.json({ success: true, result: [] });
    });
    const run = (time: string) => handleScheduled(env, new Date(time + "Z"), "weby:\n  - name: example.org\n");
    const job = () => env.DB.prepare("SELECT * FROM hub_jobs WHERE job=?").bind(service).first();
    expect(await run("2026-12-30T12:00")).toBe(false);
    expect(await run("2026-12-31T12:00")).toBe(false);
    const failed = await job();
    expect(failed).toMatchObject({ last_ok: 0, failures: 2 });
    expect(await run("2027-01-01T12:00")).toBe(false);
    expect(await run("2027-01-01T12:15")).toBe(false);
    expect(signals).toEqual(Array(4).fill("/status/fail"));
    expect(await job()).toEqual(failed);
    expect(attempts).toBe(failing);
    expect(await run("2027-01-02T12:00")).toBe(true);
    expect(signals.at(-1)).toBe("/status");
    expect(await job()).toMatchObject({ last_ok: 1, failures: 0 });
  },
);

it("první den bez starší chyby potvrdí běh dohledu i před první cenou", async () => {
  const env = { DB: makeDb(), ...cloud, ...vercel, HEARTBEAT_URL: "https://pulse.example.org/status" };
  const signals: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    if (new URL(input).hostname === "pulse.example.org") signals.push(input);
    return new Response("ok");
  });
  expect(await handleScheduled(env, new Date("2027-01-01T12:00Z"), "weby:\n  - name: example.org\n")).toBe(true);
  expect(signals).toEqual([env.HEARTBEAT_URL]);
});

it("při změně měsíce čeká na ceny, ověřená nula na GitHubu uzavře prosincový rozpočet", async () => {
  const env = { DB: makeDb(), ...cloud, ...vercel, ...github, GITHUB_BUDGET_USD: "1" };
  const first = new Date("2027-01-01T12:00Z");
  const january = { user: "demo", timePeriod: { year: 2027, month: 1 }, usageItems: [] };
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    if (url.pathname.includes("billing") || url.pathname.includes("billable")) calls.push(url.host);
    if (url.host === "api.github.com") return Response.json(url.searchParams.get("year") === "2027" ? january : report);
    return new Response("ok");
  });
  await runBilling(env, now, "github-billing");
  expect(await activeFindings(env.DB)).toHaveLength(1);
  calls.length = 0;
  await handleScheduled(env, first, "weby:\n  - name: example.org\n");
  expect(calls).toEqual(["api.github.com", "api.github.com", "api.github.com"]);
  expect((await activeFindings(env.DB)).filter((f) => f.check_id === "billing.actions")).toHaveLength(0);
  expect(
    await env.DB.prepare("SELECT value,state FROM checks_current WHERE check_id='billing.actions'").first(),
  ).toEqual({ value: 0, state: "ok" });
  expect((await values(env, first))[2]).toMatchObject({ state: "ok", amount: 0, projected: null });
  const health = await monitoring(env, first);
  for (const id of ["cloudflare-billing", "vercel-billing"]) {
    expect(health.items.find((i) => i.id === id)).toMatchObject({
      state: "waiting",
      partial: 0,
      gaps: [],
      action: expect.stringContaining("Nemusíš"),
    });
    expect(health.sources.find((s) => s.source === "hub-" + id)).toMatchObject({ state: "waiting", last_ok_at: null });
  }
  expect(health.items.find((i) => i.id === "github-billing")?.state).toBe("ok");
  expect(
    await env.DB.prepare(
      "SELECT count(*) n FROM checks_current WHERE check_id LIKE 'hub.billing.%' AND state='unknown'",
    ).first(),
  ).toEqual({ n: 0 });
  expect(() => githubCosts({ ...january, user: "other" }, "user/demo", first)).toThrow();
  expect(() => githubCosts(january, "user/demo", now)).toThrow();
});

it.each([true, false])(
  "tlačítko oddělí rozpisy od upozornění a přidělí každému vlastní běh, klíč Cloudflare %s",
  async (hasToken) => {
    const env = { DB: makeDb(), ...cloud, ...vercel, ...github, CF_TOKEN: hasToken ? "spolecny" : undefined };
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (url.pathname.includes("billing") || url.pathname.includes("billable")) calls.push(url.host);
      if (url.host === "api.github.com") return Response.json({ ...report, usageItems: [] });
      if (url.host === "api.vercel.com") return new Response(null, { status: 503 });
      return Response.json({
        success: true,
        result: url.pathname.endsWith("/billable/usage") ? [cf] : { status: "active" },
      });
    });
    const worker = createHub(null);
    async function tick(stamp: string, cron = ACCOUNT_CRON) {
      const tasks: Promise<unknown>[] = [];
      worker.scheduled(
        { cron, scheduledTime: Date.parse("2026-12-16T" + stamp + ":00Z") } as ScheduledController,
        env,
        { waitUntil: (t: Promise<unknown>) => tasks.push(t) } as any,
      );
      await Promise.all(tasks);
    }
    await tick("12:00", "*/15 * * * *");
    expect(calls).toEqual([]);
    expect(
      (await env.DB.prepare("SELECT job FROM hub_jobs WHERE last_ok=1").all<{ job: string }>()).results.map(
        (j) => j.job,
      ),
    ).toEqual(expect.arrayContaining(["silence", "notify"]));
    await tick("12:47");
    expect(calls).toEqual(["api.vercel.com"]);
    await tick("13:07");
    await tick("13:27");
    expect(calls).toEqual(["api.vercel.com", "api.github.com", "api.cloudflare.com"]);
    await tick("14:07");
    expect(calls).toHaveLength(3);
    expect(await env.DB.prepare("SELECT last_ok FROM hub_jobs WHERE job='vercel-billing'").first()).toEqual({
      last_ok: 0,
    });
  },
);

it("GitHub přičte jen zbývající čas podle sedmi celých dní po slevách, bez opakování licencí", async () => {
  const at = new Date("2026-12-30T18:00:00Z");
  const env = { DB: makeDb(), ...github, GITHUB_BUDGET_USD: "23" };
  const [runner, pkg, plan] = report.usageItems;
  const monthly = [
    { ...runner, grossAmount: 100, discountAmount: 80, netAmount: 20 },
    { ...runner, sku: "actions_macos", grossQuantity: 100, grossAmount: 1, discountAmount: 0, netAmount: 1 },
    { ...pkg, grossAmount: 9, discountAmount: 5, netAmount: 4 },
    { ...plan, grossAmount: 12, discountAmount: 2, netAmount: 10 },
  ];
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    calls.push(input);
    const day = Number(new URL(input).searchParams.get("day"));
    if (!day) return Response.json({ ...report, usageItems: monthly });
    const netAmount = [0, 1, 1, 2, 2, 3, 5][day - 23];
    return Response.json({
      ...report,
      timePeriod: { ...report.timePeriod, day },
      usageItems: [
        { ...runner, grossAmount: 10, discountAmount: 10 - netAmount, netAmount },
        { ...pkg, netAmount: 0.5 },
        ...(day === 26 ? [plan] : []),
      ],
    });
  });
  await runBilling(env, at, "github-billing");
  const url = "https://api.github.com/users/demo/settings/billing/usage/summary?year=2026&month=12";
  expect(calls).toEqual([url, ...[29, 28, 27, 26, 25, 24, 23].map((day) => url + "&day=" + day), url.replace("/summary", "")]);
  // 35 USD k 18 UTC + (14 + 3,50) / 7 denně po zbývajících 30 hodin.
  expect((await values(env, at))[2]).toMatchObject({
    amount: 35,
    projected: 38.125,
    charges: { gross: 122, discount: 87 },
    basis: expect.stringContaining("23.–29. 12."),
    items: [
      { name: "Actions · linux", amount: 20, projected: 22.5 },
      { name: "Copilot", amount: 10, projected: 10 },
      { name: "Packages", amount: 4, projected: 4.625 },
      { name: "Actions · macos", amount: 1, projected: 1 },
    ],
  });
  const check = await env.DB.prepare("SELECT value,state,message FROM checks_current").first();
  expect(check).toMatchObject({ value: 21, state: "warn", message: expect.stringContaining("23,50 USD") });
  expect(check?.message).toContain("2100 min");
  expect((await values(env, new Date("2026-12-31T12:00:00Z")))[2]).toMatchObject({ amount: 35 });
  expect(calls).toHaveLength(9);
  expect((await values(env, new Date("2027-01-01T00:00:00Z")))[2]).not.toHaveProperty("charges");
});

it("ověřený den bez položek se pro rozpočet Actions neliší od dne s jiným produktem", async () => {
  const [runner, pkg] = report.usageItems;
  for (const other of [false, true]) {
    const env = { DB: makeDb(), ...github, GITHUB_BUDGET_USD: "3" };
    vi.stubGlobal("fetch", async (raw: string) => {
      const day = Number(new URL(raw).searchParams.get("day")) || undefined;
      const usageItems = day ? (other ? [{ ...pkg, netAmount: 0.1 }] : []) : [runner, ...(other ? [pkg] : [])];
      return Response.json({ ...report, timePeriod: { ...report.timePeriod, day }, usageItems });
    });
    await runBilling(env, now, "github-billing");
    const data = (await values(env))[2];
    expect(data.basis).toContain("9.–15.");
    expect(data.items?.find((i) => i.name === "Actions · linux")?.projected).toBe(2);
    expect(
      await env.DB.prepare("SELECT value,state FROM checks_current WHERE check_id='billing.actions'").first(),
    ).toEqual({ value: 2, state: "ok" });
  }
});

it("za GitHub dočte i zbytek posledního dne, neovlivní nový rozpočet a uzávěrku neopakuje", async () => {
  const env = { DB: makeDb(), ...github, MCP_TOKEN: "m".repeat(40), GITHUB_BUDGET_USD: "8" };
  let december = 0;
  vi.stubGlobal("fetch", async (input: string) => {
    const p = new URL(input).searchParams;
    if (p.has("day")) return new Response(null, { status: 429 });
    if (!input.includes("/summary")) return Response.json({ usageItems: [] });
    const jan = p.get("month") === "1";
    const netAmount = jan ? 1 : ++december === 1 ? 6 : 9;
    return Response.json({
      ...report,
      timePeriod: jan ? { year: 2027, month: 1 } : report.timePeriod,
      usageItems: [{ ...report.usageItems[0], netAmount, grossAmount: 10, discountAmount: 10 - netAmount }],
    });
  });
  await runBilling(env, new Date("2026-12-31T12:00Z"), "github-billing");
  expect(await mcpCosts(env)).toMatchObject([{ amount: 6 }]);
  const first = new Date("2027-01-01T12:00Z");
  await runBilling(env, first, "github-billing");
  expect(await mcpCosts(env)).toMatchObject([{ amount: 9, projected: null }]);
  expect((await values(env, first))[2]).toMatchObject({
    amount: 1,
    projected: null,
    charges: { gross: 10, discount: 9 },
  });
  expect(
    await env.DB.prepare("SELECT value,state FROM checks_current WHERE check_id='billing.actions'").first(),
  ).toEqual({ value: 1, state: "ok" });
  await runBilling(env, new Date("2027-01-02T12:00Z"), "github-billing");
  expect(december).toBe(2);
});

it("prázdná uzávěrka GitHubu zachová starší částku za Actions do platného souhrnu", async () => {
  const env = { DB: makeDb(), ...github, MCP_TOKEN: "m".repeat(40) };
  const id = await account(env.DB, "github-billing", "GitHub Actions", "user/demo", now);
  await env.DB.prepare(
    "INSERT INTO costs(period,service,project_id,currency,amount,measured_at,basis) VALUES('2026-12','GitHub Actions',?,'USD',7,?,'starší údaj')",
  )
    .bind(id, now.toISOString())
    .run();
  await env.DB.prepare(
    "INSERT INTO sources(project_id,source,interval_min,first_attempt_at) VALUES(?,'hub-github-billing',1440,?)",
  )
    .bind(id, now.toISOString())
    .run();
  let december = 0;
  vi.stubGlobal("fetch", async (input: string) => {
    const params = new URL(input).searchParams;
    if (!input.includes("/summary")) return Response.json({ usageItems: [] });
    if (params.get("month") === "1")
      return Response.json({ ...report, timePeriod: { year: 2027, month: 1 }, usageItems: [] });
    return Response.json(++december === 1 ? { ...report, usageItems: [] } : report);
  });
  const first = new Date("2027-01-01T12:00Z");
  await runBilling(env, first, "github-billing");
  expect(await mcpCosts(env)).toMatchObject([{ service: "GitHub Actions", amount: 7 }]);
  expect((await values(env, first))[2]).toMatchObject({ state: "ok", amount: 0 });
  await runBilling(env, new Date("2027-01-02T12:00Z"), "github-billing");
  expect(await mcpCosts(env)).toMatchObject([{ service: "GitHub", amount: 16, projected: null }]);
  expect(december).toBe(2);
});

it("GitHub pro organizaci začíná nový měsíc bez předpovědi a použije jen dostupné celé dny", async () => {
  const env = { DB: makeDb(), ...github, GITHUB_BILLING_ACCOUNT: "org/demo" };
  const recorded: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    recorded.push(input);
    const day = Number(new URL(input).searchParams.get("day")) || undefined;
    const netAmount = day ?? 3;
    return Response.json({
      organization: "DEMO",
      timePeriod: { year: 2028, month: 2, day },
      usageItems: [{ ...report.usageItems[0], netAmount, grossAmount: netAmount, discountAmount: 0 }],
    });
  });
  const first = new Date("2028-02-01T00:00:00Z");
  await runBilling(env, first, "github-billing");
  expect((await values(env, first))[2]).toMatchObject({
    amount: 3,
    projected: null,
    charges: { gross: 3, discount: 0 },
  });
  const third = new Date("2028-02-03T00:00:00Z");
  await runBilling(env, third, "github-billing");
  expect((await values(env, third))[2]).toMatchObject({ amount: 3, projected: 43.5, through: "2028-02-29" });
  const url = "https://api.github.com/organizations/demo/settings/billing/usage/summary?year=2028&month=2";
  const split = url.replace("/summary", "");
  expect(recorded).toEqual([url, split, url, url + "&day=2", url + "&day=1", split]);
});

it("GitHub nezamění chybějící či nekonzistentní slevu za nulovou, platné zdroje sčítá před zaokrouhlením", () => {
  const charge = { ...report.usageItems[0], grossAmount: 6.003, discountAmount: 4.001, netAmount: 2.002 };
  const parse = (last: unknown) => githubCosts({ ...report, usageItems: [charge, last] }, "user/demo", now)?.cost;
  expect(parse(charge)).toMatchObject({ amount: 4.004, detail: { charges: { gross: 12.006, discount: 8.002 } } });
  for (const bad of [{ discountAmount: null }, { discountAmount: -2 }, { grossAmount: "6" }, { grossAmount: 10 }]) {
    const cost = parse({ ...charge, ...bad });
    expect(cost?.amount).toBe(4.004);
    expect(cost?.detail?.charges).toBeUndefined();
  }
  const covered = { ...charge, grossAmount: 5, discountAmount: 5, netAmount: 0 };
  expect(githubCosts({ ...report, usageItems: [covered] }, "user/demo", now)?.cost).toMatchObject({
    amount: 0,
    projected: 0,
    detail: { charges: { gross: 5, discount: 5 } },
  });
});

it("neúplný, cizí či rozporný den neznehodnotí měsíc a nepoužije se ani část týdne", async () => {
  const item = { ...report.usageItems[0], grossAmount: 5, discountAmount: 3, netAmount: 2 };
  const full = { ...report, usageItems: [item] };
  const day = { ...full, timePeriod: { ...report.timePeriod, day: 14 } };
  for (const bad of [
    Response.json(full),
    Response.json({ ...day, user: "other" }),
    Response.json({ ...day, timePeriod: { ...day.timePeriod, day: 15 } }),
    Response.json(day, { headers: { link: '<https://example.org>; rel="next"' } }),
    Response.json({ ...day, usageItems: [{ ...item, netAmount: 0.1, sku: "unknown" }] }),
    Response.json(day), // Součet za dva dny by převýšil celý měsíc.
    new Response("{"),
    new Response(null, { status: 429 }),
  ]) {
    const env = { DB: makeDb(), ...github };
    const read = vi
      .fn()
      .mockResolvedValueOnce(Response.json(full))
      .mockResolvedValueOnce(Response.json({ ...full, timePeriod: { ...day.timePeriod, day: 15 } }))
      .mockResolvedValueOnce(bad);
    vi.stubGlobal("fetch", read);
    await runBilling(env, now, "github-billing");
    expect(read).toHaveBeenCalledTimes(4);
    expect((await values(env))[2]).toMatchObject({
      state: "ok",
      amount: 2,
      projected: 4,
      charges: { gross: 5, discount: 3 },
      basis: expect.stringContaining("Denní souhrny nejsou úplné"),
    });
  }
});

it("Cloudflare čte pouze měřené ceny za uzavřené UTC dny, ověřuje celý výpis, chyby nesmažou poslední částku", async () => {
  const env = { DB: makeDb(), ...cloud, ...vercel };
  const request = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        result: [
          cf,
          { ...cf, BilledCost: 0.5 },
          { ...cf, x_ProductFamilyName: "D1", BilledCost: 0 },
          { ...cf, ChargeClass: "Correction", BilledCost: -0.5 },
        ],
        success: true,
        errors: [],
      }),
    )
    .mockImplementation(async () => new Response("jen-ceny-cloudflare", { status: 403 }));
  vi.stubGlobal("fetch", request);
  await runBilling(env, now, "cloudflare-billing");
  const [url, options] = request.mock.calls[0];
  expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/" + scope + "/billable/usage");
  expect(options).toMatchObject({
    method: "POST",
    redirect: "manual",
    headers: { authorization: "Bearer " + cloud.CF_BILLING_TOKEN },
  });
  expect(JSON.parse(options.body)).toEqual({
    Metric: "cost",
    TimePeriod: {
      From: "2026-12-01T00:00:00.000Z",
      To: "2026-12-16T00:00:00.000Z",
    },
  });
  expect((await values(env))[0]).toMatchObject({
    amount: 1.5,
    projected: 3.633333,
    asOf: "2026-12-15",
    state: "ok",
    model: false,
    items: [
      { name: "Workers", amount: 1.5 },
      { name: "D1", amount: 0, projected: 0 },
    ],
  });
  await expect(runBilling(env, next, "cloudflare-billing")).rejects.toThrow("HTTP 403");
  const stale = await values(env, next);
  expect(stale[0]).toMatchObject({
    state: "stale",
    amount: 1.5,
    projected: null,
    measuredAt: now.toISOString(),
    items: [{ projected: null }, { projected: null }],
  });
  expect(JSON.stringify(stale)).not.toContain("neukladat");
  expect(JSON.stringify(await monitoring(env, next))).not.toContain(cloud.CF_BILLING_TOKEN);
  expect((await values(env, new Date("2027-01-01T12:00Z")))[0].amount).toBeNull();
});

describe("starší výpis Cloudflare po odmítnutí novějšího", () => {
  const day = (d: string) => new Date(d + "T00:00:00Z").toISOString().replace(".000", "");
  const row = (date: string, period: string, cost = 1, family = "Workers") => ({
    BillingAccountId: scope,
    BillingAccountName: "neukladat",
    BillingCurrency: "USD",
    BillingPeriodStart: day(period),
    BilledCost: cost,
    ChargeCategory: "Usage",
    ChargeClass: null,
    ChargePeriodStart: day(date),
    ChargePeriodEnd: new Date(Date.parse(day(date)) + 86400_000).toISOString(),
    ServiceFamilyName: family,
    ServiceName: family + " Standard",
  });
  let started = ["2025-09-30T00:00:00Z"];
  const serve = (...result: unknown[]) => {
    const request = vi.fn(async (url: string, _options?: RequestInit) =>
      url.endsWith("/billable/usage")
        ? new Response(null, { status: 403 })
        : Response.json({
            success: true,
            errors: null,
            result: url.endsWith("/info")
              ? { covered: true, subscriptions: started.map((start_timestamp) => ({ start_timestamp })) }
              : result,
          }),
    );
    vi.stubGlobal("fetch", request);
    return request;
  };
  it("rozdělí zúčtovací období od 30. dne do kalendářních měsíců", async () => {
    const env = { DB: makeDb(), ...cloud };
    const request = serve(
      row("2026-11-30", "2026-11-30", 100),
      row("2026-12-01", "2026-11-30", 1),
      row("2026-12-29", "2026-11-30", 0.5, "D1"),
      row("2026-12-30", "2026-12-30", 0.25),
      row("2026-12-31", "2026-12-30", 100),
    );
    await runBilling(env, new Date("2026-12-31T12:00Z"), "cloudflare-billing");
    expect(request.mock.calls.map((c) => c[0])).toEqual([
      `https://api.cloudflare.com/client/v4/accounts/${scope}/billable/usage`,
      `https://api.cloudflare.com/client/v4/accounts/${scope}/billable-usage?from=2026-10-31&to=2026-12-31`,
    ]);
    expect(request.mock.calls[1][1]).toMatchObject({
      redirect: "manual",
      headers: { authorization: "Bearer " + cloud.CF_BILLING_TOKEN },
    });
    const [shown] = await values(env, new Date("2026-12-31T12:00Z"));
    expect(shown).toMatchObject({
      state: "ok",
      amount: 1.75,
      asOf: "2026-12-30",
      basis: expect.stringContaining("Pevné předplatné v částce není"),
      items: [
        { name: "Workers", amount: 1.25 },
        { name: "D1", amount: 0.5 },
      ],
    });
    expect(JSON.stringify(shown)).not.toContain("neukladat");
  });
  it("po Novém roce uzavře prosinec včetně posledních dvou dnů z dalšího období", async () => {
    const request = serve(
      row("2026-12-01", "2026-11-30", 1),
      row("2026-12-31", "2026-12-30", 2),
      row("2027-01-01", "2026-12-30", 100),
    );
    const cost = await focusCost({ DB: makeDb(), ...cloud }, new Date("2027-01-03T12:00Z"), "cloudflare-billing", scope, true);
    expect(cost).toMatchObject({ period: "2026-12", amount: 3, projected: null });
    expect(request.mock.calls[1][0]).toContain("from=2026-10-31&to=2027-01-01");
  });
  it("bez období z prvního dne měsíce nevydá část za celek a řekne proč", async () => {
    const env = { DB: makeDb(), ...cloud };
    serve(row("2026-12-10", "2026-12-10"));
    await expect(runBilling(env, now, "cloudflare-billing")).resolves.toMatchObject({
      partial: true,
      message: expect.stringContaining("jen část měsíce"),
    });
    expect((await values(env))[0]).toMatchObject({ state: "error", amount: null });
  });
  it("předplatné založené uprostřed měsíce uloží i uzavře bez odhadu a bez falešného poplachu", async () => {
    started = ["2026-12-10T09:30:00Z"];
    const env = { DB: makeDb(), ...cloud };
    serve(row("2026-12-10", "2026-12-10", 2), row("2026-12-15", "2026-12-10", 3));
    await runBilling(env, now, "cloudflare-billing");
    expect((await values(env))[0]).toMatchObject({
      state: "ok",
      amount: 5,
      projected: null,
      basis: expect.stringContaining("Předplatné začalo 2026-12-10"),
    });
    serve(row("2026-12-10", "2026-12-10", 2), row("2026-12-31", "2026-12-10", 20), row("2027-01-02", "2026-12-10", 1));
    await runBilling(env, new Date("2027-01-03T12:00Z"), "cloudflare-billing");
    expect(
      (await env.DB.prepare("SELECT period,amount FROM costs WHERE service='Cloudflare' ORDER BY period").all()).results,
    ).toEqual([
      { period: "2026-12", amount: 22 },
      { period: "2027-01", amount: 1 },
    ]);
    // Starší předplatné vedle nového znamená, že začátek měsíce chybí.
    started = ["2026-12-10T09:30:00Z", "2025-09-30T00:00:00Z"];
    serve(row("2026-12-10", "2026-12-10", 2));
    await expect(focusCost(env, now, "cloudflare-billing", scope)).rejects.toThrow("jen část měsíce");
  });
  it("cizí účet, jiná chyba ani neplatné datum starší výpis neobejde", async () => {
    const env = { DB: makeDb(), ...cloud };
    for (const bad of [{ BillingAccountId: "b".repeat(32) }, { BillingPeriodStart: null }, { ChargePeriodStart: "včera" }]) {
      serve(row("2026-12-01", "2026-11-30"), { ...row("2026-12-02", "2026-11-30"), ...bad });
      await expect(focusCost(env, now, "cloudflare-billing", scope)).rejects.toThrow();
    }
    const down = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", down);
    await expect(focusCost(env, now, "cloudflare-billing", scope)).rejects.toThrow("HTTP 500");
    expect(down).toHaveBeenCalledTimes(1);
  });
});

it("při chybě účtu, měny, času, stránkování nebo ceny nikdy nevydá dílčí částku za součet", async () => {
  const env = { DB: makeDb(), ...cloud };
  const good = { result: [cf], success: true };
  for (const body of [
    { ...good, success: false },
    { ...good, errors: [{}] },
    { ...good, result_info: { total_pages: 2 } },
    { ...good, result_info: { total_count: 7 } },
    { ...good, result_info: { cursors: { after: "x" } } },
    ...[
      { BillingAccountId: "b".repeat(32) },
      { BillingCurrency: null },
      { BilledCost: null },
      { BilledCost: " " },
      { BilledCost: "1 USD" },
      { ChargePeriodStart: "2026-11-30T00:00:00Z" },
      { ChargePeriodEnd: "2026-12-17T00:00:00Z" },
      { x_ProductFamilyName: 3 },
    ].map((x) => ({ ...good, result: [cf, { ...cf, ...x }] })),
  ]) {
    vi.stubGlobal("fetch", async () => Response.json(body));
    await expect(focusCost(env, now, "cloudflare-billing", scope)).rejects.toThrow();
  }
});

it("u smluvních položek a jiných kreditů přizná chybějící část, neověřenou nulu nevydá", async () => {
  const env = { DB: makeDb(), ...cloud };
  const rest = [
    { ...cf, BillingAccountId: undefined, BilledCost: 200 },
    { ...cf, BillingCurrency: "EUR", BilledCost: 20 },
  ];
  const auth = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ success: true, result: [cf, ...rest] }))
    .mockResolvedValueOnce(Response.json({ success: true, result: rest }))
    .mockResolvedValueOnce(
      Response.json({ success: true, result: [{ ...cf, BillingAccountId: "b".repeat(32), BillingCurrency: "EUR" }] }),
    );
  vi.stubGlobal("fetch", auth);
  await runBilling(env, now, "cloudflare-billing");
  expect((await values(env))[0]).toMatchObject({
    state: "partial",
    amount: 1.5,
    projected: null,
    items: [{ projected: null }],
    basis: expect.stringContaining("mimo USD je 2"),
  });
  const empty = { ...env, DB: makeDb() };
  await expect(runBilling(empty, next, "cloudflare-billing")).resolves.toMatchObject({
    message: expect.stringContaining("bez účtu"),
    partial: true,
  });
  expect((await values(empty, next))[0]).toMatchObject({ state: "error", amount: null });
  await expect(runBilling(env, next, "cloudflare-billing")).rejects.toThrow();
});

it("podezřelé názvy nahradí před uložením, v součtu ponechá i jejich cenu", async () => {
  const env = { DB: makeDb(), ...cloud, ...github, ...vercel };
  const names = [
    "Basic Build Minutes",
    "meta-llama/Llama-4-Maverick-17B-128E-Instruct",
    cloud.CF_BILLING_TOKEN,
    "x".repeat(110),
  ];
  vi.stubGlobal("fetch", async (raw: string) => {
    const url = new URL(raw);
    if (url.hostname === "api.github.com")
      return Response.json({
        ...report,
        usageItems: [
          ...names.map((product) => ({ ...report.usageItems[1], product })),
          { ...report.usageItems[0], sku: github.GITHUB_BILLING_TOKEN },
        ],
      });
    if (url.hostname === "api.vercel.com")
      return new Response(jsonl(...names.map((ServiceName) => ({ ...vc, ServiceName }))));
    return Response.json({
      success: true,
      result: names.map((x_ProductFamilyName) => ({ ...cf, x_ProductFamilyName })),
    });
  });
  for (const service of ["cloudflare-billing", "vercel-billing", "github-billing"] as const)
    await runBilling(env, now, service);
  const data = await values(env);
  expect(data.map((x) => x.amount)).toEqual([6, 15, 18]);
  expect(data.map((x) => x.items?.[0].name)).toEqual(["Ostatní", "Ostatní", "Ostatní"]);
  const stored = JSON.stringify((await env.DB.prepare("SELECT detail FROM costs").all()).results);
  for (const secret of [...names, github.GITHUB_BILLING_TOKEN]) expect(stored).not.toContain(secret);
});

it.each(["cloudflare-billing", "vercel-billing"] as const)(
  "jednodenní zpoždění %s nepřepne čerstvá data o půlnoci na stará",
  async (service) => {
    const env = { DB: makeDb(), ...cloud, ...vercel };
    const measured = new Date("2026-12-16T18:00Z");
    const vcDay = {
      ...vc,
      BilledCost: 14,
      ChargePeriodStart: "2026-12-14T08:00:00Z",
      ChargePeriodEnd: "2026-12-15T08:00:00Z",
    };
    const cfDay = {
      ...cf,
      BilledCost: 14,
      ChargePeriodStart: "2026-12-14T00:00:00Z",
      ChargePeriodEnd: "2026-12-15T00:00:00Z",
    };
    const isVc = service === "vercel-billing";
    vi.stubGlobal("fetch", async () =>
      isVc ? new Response(jsonl(vcDay)) : Response.json({ success: true, result: [cfDay] }),
    );
    await runBilling(env, measured, service);
    for (const at of [measured, new Date("2026-12-17T00:05Z"), new Date("2026-12-17T08:05Z")])
      expect((await values(env, at))[isVc ? 1 : 0]).toMatchObject({
        state: "ok",
        amount: 14,
        projected: 31,
        asOf: "2026-12-14",
      });
    const later = new Date("2026-12-18T18:01Z");
    expect((await values(env, later))[isVc ? 1 : 0]).toMatchObject({ state: "stale", projected: null });
    await runBilling(env, later, service);
    expect((await values(env, later))[isVc ? 1 : 0]).toMatchObject(
      isVc
        ? { state: "ok", amount: 14, projected: 25.529412, basis: expect.stringContaining("nevykázal") }
        : { state: "stale", projected: null },
    );
    vi.stubGlobal("fetch", async () => (isVc ? new Response("") : Response.json({ success: true, result: [] })));
    await expect(runBilling(env, new Date("2026-12-19T18:00Z"), service)).rejects.toThrow();
    expect((await values(env, new Date("2026-12-19T18:01Z")))[isVc ? 1 : 0]).toMatchObject({
      state: "stale",
      amount: 14,
      projected: null,
    });
  },
);

it.each(["cloudflare-billing", "vercel-billing"] as const)(
  "dočte prosincovou uzávěrku %s, zopakuje výpadek a lednové ceny tím nezneplatní",
  async (service) => {
    const env = { DB: makeDb(), ...cloud, ...vercel, MCP_TOKEN: "m".repeat(40) };
    const isVc = service === "vercel-billing";
    const start = isVc ? "08" : "00";
    const iso = (date: string) => date + "T" + start + ":00:00.000Z";
    const intervals: string[][] = [];
    let finalReads = 0;
    vi.stubGlobal("fetch", async (input: string, options: RequestInit) => {
      const params = new URL(input).searchParams;
      const { From, To } = isVc
        ? { From: params.get("from"), To: params.get("to") }
        : JSON.parse(String(options.body)).TimePeriod;
      intervals.push([From, To]);
      if (From === iso("2026-12-01") && To === iso("2027-01-01")) {
        finalReads++;
        if (finalReads === 1) return new Response(null, { status: 503 });
        if (finalReads === 2) return isVc ? new Response("") : Response.json({ success: true, result: [] });
      }
      const records = Array.from({ length: (Date.parse(To) - Date.parse(From)) / 86400000 }, (_, i) => ({
        ...(isVc ? vc : cf),
        BilledCost: 1,
        ChargePeriodStart: new Date(Date.parse(From) + i * 86400000).toISOString(),
        ChargePeriodEnd: new Date(Date.parse(From) + (i + 1) * 86400000).toISOString(),
      }));
      return isVc ? new Response(jsonl(...records)) : Response.json({ success: true, result: records });
    });
    const read = async (day: string) => {
      const at = new Date(day + "T12:00Z");
      await runBilling(env, at, service);
      return (await values(env, at))[isVc ? 1 : 0];
    };
    expect(await read("2026-12-31")).toMatchObject({ amount: 30, projected: 31 });
    expect(await read("2027-01-01")).toMatchObject({ state: "waiting", amount: null });
    expect(intervals[1]).toEqual([iso("2026-12-01"), iso("2027-01-01")]);
    expect(await read("2027-01-02")).toMatchObject({ state: "ok", amount: 1, projected: 31 });
    expect(await read("2027-01-03")).toMatchObject({ state: "ok", amount: 2, projected: 31 });
    expect(await read("2027-01-04")).toMatchObject({ state: "ok", amount: 3, projected: 31 });
    expect(finalReads).toBe(3);
    expect(
      await env.DB.prepare(
        "SELECT amount,projected,json_extract(detail,'$.asOf') AS day FROM costs WHERE period='2026-12'",
      ).first(),
    ).toEqual({ amount: 31, projected: null, day: "2026-12-31" });
    expect(await mcpCosts(env)).toMatchObject([{ amount: 31, projected: null }]);
  },
);

it.each(["cloudflare-billing", "vercel-billing"] as const)(
  "první účtovaný den %s až 31. prosince se dostane do historie i bez průběžného součtu",
  async (service) => {
    const env = { DB: makeDb(), ...cloud, ...vercel, MCP_TOKEN: "m".repeat(40) };
    const isVc = service === "vercel-billing";
    const time = isVc ? "08" : "00";
    const row = {
      ...(isVc ? vc : cf),
      ChargePeriodStart: `2026-12-31T${time}:00:00Z`,
      ChargePeriodEnd: `2027-01-01T${time}:00:00Z`,
      BilledCost: 5,
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce(isVc ? new Response("") : Response.json({ success: true, result: [] }))
      .mockResolvedValueOnce(
        isVc
          ? new Response(jsonl(row))
          : Response.json({ success: true, result: [row, { ...row, BillingAccountId: undefined, BilledCost: 30 }] }),
      );
    vi.stubGlobal("fetch", read);
    await runBilling(env, new Date("2026-12-31T12:00Z"), service);
    expect(await mcpCosts(env)).toEqual([]);
    await runBilling(env, new Date("2027-01-01T12:00Z"), service);
    expect(read).toHaveBeenCalledTimes(2);
    const final = await mcpCosts(env);
    expect(final).toMatchObject([{ amount: 5, projected: null }]);
    if (!isVc) expect(final[0].basis).toContain("Jen část výpisu");
  },
);

it("Vercel načítá JSONL po částech, po kreditech, započte jednorázový nákup jen jednou", async () => {
  const env = { DB: makeDb(), ...vercel, ...github };
  const bytes = new TextEncoder().encode(
    jsonl(vc, { ...vc, ServiceName: "Licence", BilledCost: 12, ChargeCategory: "Purchase" }),
  );
  const request = vi.fn(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.subarray(i, i + 1));
            controller.close();
          },
        }),
      ),
  );
  vi.stubGlobal("fetch", request);
  await runBilling(env, now, "vercel-billing");
  const [url, options] = request.mock.calls[0];
  const endpoint = new URL(url);
  expect(endpoint.origin + endpoint.pathname).toBe("https://api.vercel.com/v1/billing/charges");
  expect(Object.fromEntries(endpoint.searchParams)).toEqual({
    teamId: team,
    from: "2026-12-01T08:00:00.000Z",
    to: "2026-12-16T08:00:00.000Z",
  });
  expect(options).toMatchObject({
    method: "GET",
    headers: { authorization: "Bearer " + vercel.VERCEL_BILLING_TOKEN },
    redirect: "manual",
  });
  const result = await values(env);
  expect(result[1]).toMatchObject({
    amount: 15.75,
    projected: 19.75,
    state: "ok",
    items: [
      { name: "Licence", amount: 12, projected: 12 },
      { name: "Výpočty", amount: 3.75, projected: 7.75 },
    ],
  });
  for (const hidden of [team, "neukladat", vercel.VERCEL_BILLING_TOKEN, "org_ukazka"])
    expect(JSON.stringify(result)).not.toContain(hidden);
  expect((await values(env, new Date("2026-12-18T12:01Z")))[1]).toMatchObject({ state: "stale", projected: null });
});

it("Vercel zvládne oba přechody letního času, délku měsíce a místní půlnoc", async () => {
  const env = { DB: makeDb(), ...vercel };
  for (const [time, from, start, end, through] of [
    ["2026-03-09T08:00Z", "2026-03-01T08:00:00.000Z", "2026-03-08T08:00:00Z", "2026-03-09T07:00:00Z", "2026-03-31"],
    ["2026-11-02T09:00Z", "2026-11-01T07:00:00.000Z", "2026-11-01T07:00:00Z", "2026-11-02T08:00:00Z", "2026-11-30"],
    ["2028-03-01T05:30Z", "2028-02-01T08:00:00.000Z", "2028-02-28T08:00:00Z", "2028-02-29T08:00:00Z", "2028-02-29"],
  ]) {
    const request = vi.fn(async () => new Response(jsonl({ ...vc, ChargePeriodStart: start, ChargePeriodEnd: end })));
    vi.stubGlobal("fetch", request);
    const cost = await focusCost(env, new Date(time), "vercel-billing", team);
    const p = new URL(request.mock.calls[0][0]).searchParams;
    expect(p.get("from")).toBe(from);
    expect(p.get("to")).toBe(new Date(end).toISOString());
    expect(cost?.through).toBe(through);
    expect(cost?.projected).toBeCloseTo((3.75 * Number(through.slice(-2))) / Number(start.slice(8, 10)));
  }
});

it.each(["Subscription Licenses", "Observability", null])(
  "pravidelné denní předplatné rozliší od nákupu i od korekce, kategorie %s",
  async (category) => {
    const env = { DB: makeDb(), ...vercel };
    const licence = { ...vc, ChargeCategory: "Purchase", x_ServiceCategory: category, BilledCost: "0.5" };
    const rows = [1, 2].map((d) => ({
      ...licence,
      ChargePeriodStart: `2026-12-0${d}T08:00:00Z`,
      ChargePeriodEnd: `2026-12-0${d + 1}T08:00:00Z`,
    }));
    vi.stubGlobal(
      "fetch",
      async () => new Response(jsonl(...rows, { ...rows[1], ChargeClass: "Correction", BilledCost: -0.1 })),
    );
    const cost = await focusCost(env, new Date("2026-12-03T09:00Z"), "vercel-billing", team);
    expect(cost).toMatchObject({ amount: 0.9, projected: 15.4, detail: { asOf: "2026-12-02" } });
    expect(await focusCost(env, next, "vercel-billing", team)).toMatchObject({ amount: 0.9, projected: 0.9 });
  },
);

it("Vercel po dvou uzavřených dnech přestane číst prázdný minulý měsíc až po úspěšné odpovědi", async () => {
  const env = { DB: makeDb(), ...vercel, MCP_TOKEN: "m".repeat(40) };
  const calls: string[] = [];
  let close = 0;
  vi.stubGlobal("fetch", async (input: string) => {
    const { searchParams } = new URL(input);
    const from = searchParams.get("from")!;
    if (from.startsWith("2026-12") && searchParams.get("to")!.startsWith("2027-01")) {
      if (++close === 3) return new Response(null, { status: 503 });
    }
    calls.push(from.slice(0, 7));
    return new Response("");
  });
  const run = (date: string) => runBilling(env, new Date(date + "T12:00Z"), "vercel-billing");
  await run("2026-12-31");
  for (const day of ["01", "02", "03", "04", "05", "25"]) await run("2027-01-" + day);
  expect(close).toBe(4);
  expect(calls.filter((period) => period === "2027-01")).toHaveLength(5);
  expect(await mcpCosts(env)).toEqual([]);
  await run("2027-02-01");
  expect(calls.filter((period) => period === "2027-01")).toHaveLength(6);
});

it("prázdný výpis Vercelu před druhou půlnocí v Los Angeles nezablokuje opožděnou prosincovou položku", async () => {
  const env = { DB: makeDb(), ...vercel, MCP_TOKEN: "m".repeat(40) };
  let finalReads = 0;
  vi.stubGlobal("fetch", async (input: string) => {
    const params = new URL(input).searchParams;
    if (params.get("from")!.startsWith("2026-12") && params.get("to")!.startsWith("2027-01")) {
      if (++finalReads === 2)
        return new Response(
          jsonl({
            ...vc,
            ChargePeriodStart: "2026-12-31T08:00:00Z",
            ChargePeriodEnd: "2027-01-01T08:00:00Z",
          }),
        );
    }
    return new Response("");
  });
  const read = (time: string) => runBilling(env, new Date(time), "vercel-billing");
  await read("2026-12-31T12:00Z");
  await read("2027-01-03T07:59Z");
  expect(await mcpCosts(env)).toEqual([]);
  await read("2027-01-03T08:00Z");
  await read("2027-01-04T08:00Z");
  expect(finalReads).toBe(2);
  expect(await mcpCosts(env)).toMatchObject([{ service: "Vercel", amount: 3.75, projected: null }]);
});

it("první den a prázdný výpis nic nepředstírají, doložená nula se ale ukáže", async () => {
  const env = { DB: makeDb(), ...vercel };
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(""))
    .mockResolvedValueOnce(new Response(jsonl({ ...vc, BilledCost: 0 })));
  vi.stubGlobal("fetch", request);
  const dayOne = new Date("2026-12-01T22:00Z");
  await runBilling(env, dayOne, "vercel-billing");
  expect(request).not.toHaveBeenCalled();
  await runBilling(env, now, "vercel-billing");
  expect((await values(env))[1]).toMatchObject({ state: "waiting", amount: null, projected: null });
  await runBilling(env, next, "vercel-billing");
  expect((await values(env, next))[1]).toMatchObject({ state: "ok", amount: 0, projected: 0 });
});

it("chybný nebo neúplný proud Vercelu nezapíše první řádek, změna týmu respektuje velikost písmen", async () => {
  const env = { DB: makeDb(), ...vercel };
  const other = { ...env, VERCEL_BILLING_TEAM: "team_demoA" };
  for (const response of [
    new Response(jsonl(vc) + "\n{"),
    new Response(jsonl(vc, { ...vc, SubAccountId: "team_cizi" })),
    new Response(jsonl(vc) + "\n" + "x".repeat(65537)),
    new Response(jsonl(vc), { status: 206 }),
    new Response(jsonl(vc), { headers: { link: '<https://example.org>; rel="next"' } }),
  ]) {
    vi.stubGlobal("fetch", async () => response);
    await expect(runBilling(env, now, "vercel-billing")).rejects.toThrow();
    expect((await values(env))[1]).toMatchObject({ state: "error", amount: null });
  }
  vi.stubGlobal("fetch", async () => new Response(jsonl(vc)));
  await runBilling(env, next, "vercel-billing");
  expect((await values(env, next))[1].amount).toBe(3.75);
  expect((await values(other, next))[1].amount).toBeNull();
  expect((await values({ DB: env.DB }, next))[1].state).toBe("off");
  await disableAccounts({ DB: env.DB });
  await syncEnabled({ DB: env.DB });
  expect((await values(env, next))[1].amount).toBeNull();
});

it("cron čte každý účet zvlášť, chráněné API vrací pouze přehled z D1", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const env = {
    DB: makeDb(),
    ...cloud,
    ...vercel,
    ...github,
    READ_TOKEN: "r".repeat(40),
    MCP_TOKEN: "m".repeat(40),
  };
  const page = (token = "", method = "GET") =>
    handleFetch(
      new Request("https://hub.example.org/v1/costs", {
        method,
        headers: token ? { authorization: "Bearer " + token } : {},
      }),
      env,
    );
  const entries = new Map([
    ["api.cloudflare.com", { token: cloud.CF_BILLING_TOKEN, body: JSON.stringify({ result: [cf], success: true }) }],
    ["api.vercel.com", { token: vercel.VERCEL_BILLING_TOKEN, body: jsonl(vc) }],
    ["api.github.com", { token: github.GITHUB_BILLING_TOKEN, body: JSON.stringify(report) }],
  ]);
  const costs: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (!url.pathname.includes("billing") && !url.pathname.includes("billable")) return new Response("ok");
    const entry = entries.get(url.host)!;
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + entry.token);
    costs.push(url.host);
    if (url.host === "api.github.com" && url.searchParams.has("day"))
      return Response.json({
        ...report,
        timePeriod: { ...report.timePeriod, day: Number(url.searchParams.get("day")) },
        usageItems: report.usageItems.map((item) => ({ ...item, netAmount: 0 })),
      });
    return new Response(entry.body);
  });
  const sites = "weby:\n  - name: example.org\n";
  expect(await handleScheduled(env, now, sites)).toBe(true);
  await handleScheduled(env, new Date("2026-12-16T12:15:00Z"), sites);
  expect(costs.sort()).toEqual([...entries.keys(), ...Array(8).fill("api.github.com")].sort());
  expect((await page()).status).toBe(401);
  expect((await page(env.MCP_TOKEN)).status).toBe(401);
  expect((await page(env.READ_TOKEN, "POST")).status).toBe(405);
  const result = await page(env.READ_TOKEN);
  expect(result.headers.get("cache-control")).toBe("no-store");
  const content = await result.text();
  expect(JSON.parse(content).providers.map((p: any) => p.amount)).toEqual([1.5, 3.75, 16]);
  for (const hidden of [team, scope, ...[...entries.values()].map((x) => x.token), "neukladat", "user/demo"]) {
    expect(content).not.toContain(hidden);
  }
  expect(costs).toHaveLength(11);
  const overview = await handleFetch(
    new Request("https://hub.example.org/v1/overview", {
      headers: { authorization: "Bearer " + env.READ_TOKEN },
    }),
    env,
  );
  expect(await overview.json()).toMatchObject({ costsEnabled: true });
  const stats = (await monitoring(env, now)).items.filter((i) => i.id.endsWith("-billing"));
  expect(stats.map((item) => item.state)).toEqual(["ok", "ok", "ok"]);
});

it("kratší výpis nenahradí známá data, oprava za stejné období smí snížit částku", async () => {
  const env = { DB: makeDb(), ...cloud };
  const read = (item: unknown) => Response.json({ success: true, result: [item] });
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(read(cf))
      .mockResolvedValueOnce(
        read({
          ...cf,
          BilledCost: 0,
          ChargePeriodStart: "2026-12-14T00:00:00Z",
          ChargePeriodEnd: "2026-12-15T00:00:00Z",
        }),
      )
      .mockResolvedValueOnce(read({ ...cf, BilledCost: 0.25 })),
  );
  await runBilling(env, now, "cloudflare-billing");
  await expect(runBilling(env, next, "cloudflare-billing")).rejects.toThrow();
  expect((await values(env, next))[0]).toMatchObject({ state: "stale", amount: 1.5, projected: null });
  const corrected = new Date("2026-12-17T13:00Z");
  await runBilling(env, corrected, "cloudflare-billing");
  expect((await values(env, corrected))[0]).toMatchObject({ state: "ok", amount: 0.25 });
});

it("bez nastavení se nedotkne cizího účtu a neplatné ID ani adresu neodešle", async () => {
  const env = { DB: makeDb(), CF_BILLING_ACCOUNT: scope, VERCEL_BILLING_TOKEN: "ukazka" };
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  expect((await values(env)).map((r) => r.state)).toEqual(["setup", "setup", "off"]);
  expect((await monitoring(env, now)).items.find((x) => x.id === "cloudflare-billing")?.state).toBe("error");
  await expect(focusCost({ ...env, ...vercel }, now, "vercel-billing", "team_neco?a=1")).rejects.toThrow();
  await expect(focusCost({ ...env, ...cloud }, now, "cloudflare-billing", "https://example.org")).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

it("vlastní ceny Cloudflare a účet téhož poskytovatele se v přehledu ani v MCP nesčítají", async () => {
  const env = {
    DB: makeDb(),
    CF_USAGE_TOKEN: "vlastni-sazby",
    CF_CONFIG: JSON.stringify({ account: scope, monthlyBase: 5 }),
    MCP_TOKEN: "m".repeat(40),
  };
  const id = await account(env.DB, "cloudflare", "Cloudflare", scope, now);
  await env.DB.prepare(
    "INSERT INTO costs(period,service,project_id,currency,amount,projected,measured_at,basis) VALUES('2026-12','Cloudflare',?,'USD',5,5,?,'vlastní ceny')",
  )
    .bind(id, now.toISOString())
    .run();
  expect((await values(env))[0]).toMatchObject({ model: true, amount: 5, projected: 5 });
  expect((await values({ ...env, CF_CONFIG: JSON.stringify({ account: scope }) }))[0].state).toBe("off");
  const both = { ...env, ...cloud };
  vi.stubGlobal("fetch", async () => Response.json({ result: [cf], success: true }));
  await runBilling(both, now, "cloudflare-billing");
  expect((await values(both))[0]).toMatchObject({ amount: 1.5, model: false });
  expect(await mcpCosts(both)).toMatchObject([{ service: "Cloudflare", amount: 1.5 }]);
  await env.DB.prepare("UPDATE costs SET amount=42,projected=44 WHERE project_id=?").bind(id).run();
  const withoutToken = { ...both, CF_BILLING_TOKEN: undefined };
  expect((await values(withoutToken))[0]).toMatchObject({ model: true, amount: 42 });
  expect(await mcpCosts(withoutToken)).toMatchObject([{ service: "Cloudflare", amount: 42 }]);
  expect((await values({ ...withoutToken, CF_BILLING_ACCOUNT: "b".repeat(32) }))[0]).toMatchObject({
    state: "setup",
    amount: null,
  });
  expect(await mcpCosts(env)).toMatchObject([{ service: "Cloudflare", amount: 42 }]);
  await disableAccounts(env);
  expect(await mcpCosts(both)).toMatchObject([{ service: "Cloudflare", amount: 42 }]);
  const noRates = { ...env, CF_CONFIG: JSON.stringify({ account: scope }) };
  // Odpojený fakturační účet ani zrušené vlastní sazby nesmí dodat staré částky.
  expect(await mcpCosts(noRates)).toEqual([]);
  expect((await values(env))[0]).toMatchObject({ model: true, amount: 42 });
  await runBilling(both, next, "cloudflare-billing");
  expect(await mcpCosts(both)).toMatchObject([{ service: "Cloudflare", amount: 1.5 }]);
});

async function mcpCosts(env: Env) {
  const response = await handleFetch(
    new Request("https://hub.example.org/v1/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + env.MCP_TOKEN,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        id: 1,
        params: { name: "costs", arguments: { period: "2026-12" } },
      }),
    }),
    { ...env, MCP_SCOPES: "costs" },
  );
  const data = (await response.json()) as any;
  return JSON.parse(data.result.content[0].text).data;
}

describe("náklady podle projektů a růst", () => {
  const usage = (date: string, repositoryName: string | undefined, netAmount: number, sku = "actions_linux") => ({
    date: date + "T00:00:00Z", product: "Actions", sku, unitType: sku === "license" ? "seats" : "minutes", netAmount, repositoryName,
  });

  it("GitHub rozdělí útratu po repozitářích, odhadne ji stejným tempem jako účet a srovná s minulým měsícem", async () => {
    const env = { DB: makeDb(), ...github };
    const before = new Date("2026-11-30T12:00:00Z");
    const month = (input: string) => Number(new URL(input).searchParams.get("month"));
    vi.stubGlobal("fetch", async (input: string) => {
      const day = Number(new URL(input).searchParams.get("day")) || undefined;
      const november = month(input) === 11;
      // Denní souhrny: 7 USD 10. a 15. prosince.
      if (day)
        return Response.json({
          ...report, timePeriod: { year: 2026, month: month(input), day },
          usageItems: !november && [10, 15].includes(day) ? [{ ...report.usageItems[0], netAmount: 7 }] : [],
        });
      if (month(input) === 1) return Response.json({ ...report, user: "jiny" });
      if (input.includes("/summary"))
        return Response.json({
          ...report,
          timePeriod: { year: 2026, month: month(input) },
          usageItems: [{ ...report.usageItems[0], netAmount: november ? 12 : 24 }],
        });
      return Response.json({
        usageItems: november
          ? [usage("2026-11-03", "stary", 9), usage("2026-11-04", "stabilni", 3)]
          : [usage("2026-12-02", "stabilni", 2), usage("2026-12-10", "novy", 7), usage("2026-12-15", "novy", 7), usage("2026-12-01", undefined, 5, "license")],
      });
    });
    await runBilling(env, before, "github-billing");
    await runBilling(env, now, "github-billing");
    const data = (await values(env))[2];
    expect(data).toMatchObject({ amount: 24, previous: { period: "2026-11", amount: 12 } });
    // Nový repozitář: 14 USD dosud + 14 / 7 denně × 15,5 dne. Starý se ukáže s nulou, licence se neopakuje.
    expect(data.projects).toEqual([
      { name: "novy", amount: 14, projected: 45, previous: 0, change: 45 },
      { name: "Bez repozitáře", amount: 5, projected: 5, previous: 0, change: 5 },
      { name: "stabilni", amount: 2, projected: 2, previous: 3, change: -1 },
      { name: "Nepřiřazeno", amount: 3, projected: 3, previous: 0, change: 3 },
      { name: "stary", amount: 0, projected: 0, previous: 9, change: -9 },
    ]);
    // Neuzavřený prosinec se za konečnou částku nevydává.
    const newYear = new Date("2027-01-01T12:00:00Z");
    expect((await values(env, newYear))[2].previous).toBeUndefined();
    // Po uzávěrce nový měsíc bez položek ukáže, za co se platilo v minulém.
    await env.DB.prepare("UPDATE costs SET projected=NULL,measured_at='2027-01-01T10:00:00Z' WHERE period='2026-12'").run();
    const january = (await values(env, newYear))[2];
    expect(january).toMatchObject({ amount: null, previous: { amount: 24 } });
    expect(january.projects?.[0]).toEqual({ name: "novy", amount: null, projected: null, previous: 14 });
  });

  it("rozpis, který nesedí na součet, nebo ho GitHub odmítne, se neukáže a částka zůstane", async () => {
    for (const bad of [Response.json({ usageItems: [usage("2026-12-02", "a", 40)] }), new Response(null, { status: 403 }), Response.json({ usageItems: [usage("2026-11-02", "a", 1)] })]) {
      const env = { DB: makeDb(), ...github };
      vi.stubGlobal("fetch", async (input: string) =>
        new URL(input).searchParams.has("day") ? new Response(null, { status: 429 }) : input.includes("/summary") ? Response.json(report) : bad.clone(),
      );
      await runBilling(env, now, "github-billing");
      const data = (await values(env))[2];
      expect(data).toMatchObject({ state: "ok", amount: 16 });
      expect(data.projects).toBeUndefined();
    }
  });

  it("odhad repozitáře a účtu se shodne i po výpadku denních souhrnů a ověřená nula nechá historii", async () => {
    const env = { DB: makeDb(), ...github };
    let net = 14;
    vi.stubGlobal("fetch", async (input: string) =>
      new URL(input).searchParams.has("day") ? new Response(null, { status: 429 })
        : input.includes("/summary") ? Response.json({ ...report, usageItems: [{ ...report.usageItems[0], netAmount: net }] })
          : Response.json({ usageItems: [usage("2026-12-10", "dilna", 14)] }));
    await runBilling(env, now, "github-billing");
    let data = (await values(env))[2];
    expect(data.projects?.[0].projected).toBe(data.projected);
    const id = (await env.DB.prepare("SELECT project_id FROM costs").first<{ project_id: string }>())!.project_id;
    await closedMonth(env, id, "GitHub", 30, { projects: [{ name: "dilna", amount: 30, projected: null }] });
    net = 0;
    await env.DB.prepare("DELETE FROM costs WHERE period='2026-12'").run();
    await runBilling(env, now, "github-billing");
    data = (await values(env))[2];
    expect(data.projects).toEqual([{ name: "dilna", amount: 0, projected: 0, previous: 30, change: -30 }]);
  });

  const closedMonth = (env: { DB: D1Database }, id: string, service: string, amount: number, detail: object, period = "2026-11") =>
    env.DB.prepare("INSERT INTO costs(period,service,project_id,currency,amount,measured_at,basis,detail) VALUES(?,?,?,'USD',?,?,'x',?)")
      .bind(period, service, id, amount, "2026-12-02T10:00:00Z", JSON.stringify({ asOf: "2026-11-30", items: [], ...detail })).run();

  it("přesun přes hranici ostatních projektů ani dílčí výpis nevypadá jako růst nebo pokles", async () => {
    const env = { DB: makeDb(), ...github, ...cloud };
    vi.stubGlobal("fetch", async (input: string) =>
      input.includes("cloudflare") ? Response.json({ result: [{ ...cf, x_ProductFamilyName: "D1" }, { ...cf, BillingAccountId: null }], success: true })
        : new URL(input).searchParams.has("day") ? new Response(null, { status: 429 })
          : input.includes("/summary") ? Response.json({ ...report, usageItems: [{ ...report.usageItems[0], netAmount: 12 }] })
            : Response.json({ usageItems: [usage("2026-12-10", "stary", 7), usage("2026-12-10", "povyseny", 5)] }));
    await runBilling(env, now, "github-billing");
    await runBilling(env, now, "cloudflare-billing");
    const ids = (await env.DB.prepare("SELECT project_id,service FROM costs").all<{ project_id: string; service: string }>()).results;
    const idOf = (service: string) => ids.find((r) => r.service === service)!.project_id;
    await closedMonth(env, idOf("GitHub"), "GitHub", 11, { projects: [{ name: "stary", amount: 6, projected: null }, { name: "Ostatní projekty", amount: 5, projected: null }] });
    await closedMonth(env, idOf("Cloudflare"), "Cloudflare", 20, { items: [{ name: "Workers", amount: 20, projected: null }] });
    const [cloudflare, , data] = await values(env);
    expect(data.projects?.find((p) => p.name === "povyseny")).not.toHaveProperty("change");
    expect(data.projects?.find((p) => p.name === "stary")).toHaveProperty("change");
    expect(cloudflare).toMatchObject({ state: "partial" });
    expect(cloudflare.items?.map((i) => i.name)).toEqual(["D1"]);
    expect(cloudflare.previous).toBeUndefined();
  });

  it("placený projekt, který hub nehlídá, označí, a bez známých repozitářů nic netvrdí", async () => {
    const env = { DB: makeDb(), ...github, ...vercel };
    vi.stubGlobal("fetch", async (input: string) =>
      input.includes("vercel") ? new Response(jsonl(...["blog", "portal", "zapomenuty", "stary"].map((ProjectName) => ({ ...vc, Tags: { ProjectName } })), { ...vc, Tags: {} }))
        : new URL(input).searchParams.has("day") ? new Response(null, { status: 429 })
          : input.includes("/summary") ? Response.json({ ...report, usageItems: [{ ...report.usageItems[0], netAmount: 9 }] })
            : Response.json({ usageItems: [usage("2026-12-10", "Dilna", 4), usage("2026-12-10", "propr", 3), usage("2026-12-10", undefined, 2)] }));
    await runBilling(env, now, "github-billing");
    await runBilling(env, now, "vercel-billing");
    const sites = async (i: number) => Object.fromEntries((await values(env))[i].projects!.map((p) => [p.name, p.site]));
    expect(await sites(2)).toEqual({ Dilna: undefined, propr: undefined, "Bez repozitáře": undefined });
    await env.DB.prepare(
      "INSERT INTO projects(id,name,repo,level,tier,url,active,updated_at) VALUES('w1','Moje dílna','demo/dilna',1,'weby','https://dilna.cz/',1,'x'),('w3','Cizí','firma/propr',1,'weby','https://cizi.cz/',1,'x'),('portal.vercel.app','portal.vercel.app',NULL,1,'weby','https://portal.vercel.app/',1,'x'),('w2','Blog',NULL,1,'weby','https://www.blog.cz/',1,'x'),('stary','Starý','propr',1,'weby','https://stary.cz/',0,'x')",
    ).run();
    // Vyřazený web už repozitář nezastupuje.
    expect(await sites(2)).toEqual({ Dilna: "Moje dílna", propr: null, "Bez repozitáře": undefined });
    expect(await sites(1)).toEqual({ blog: "Blog", portal: "portal.vercel.app", zapomenuty: null, stary: null, "Společné pro tým": undefined });
  });

  it("drobné částky z rozpisu nezmizí", async () => {
    const env = { DB: makeDb(), ...vercel };
    vi.stubGlobal("fetch", async () => new Response(jsonl(...Array.from({ length: 10 }, (_, i) => ({ ...vc, BilledCost: 0.0001, Tags: { ProjectName: "p" + i } })), { ...vc, BilledCost: 0.005, Tags: {} })));
    const cost = (await focusCost(env, now, "vercel-billing", team))!;
    expect(cost.detail?.projects?.reduce((s, p) => s + p.amount, 0)).toBeCloseTo(cost.amount, 2);
  });

  it("uzávěrku bez rozpisu dočte jednou, aby bylo s čím srovnávat", async () => {
    const env = { DB: makeDb(), ...github };
    const january = new Date("2027-01-02T12:00:00Z");
    const id = await account(env.DB, "github-billing", "GitHub", "user/demo", january);
    await env.DB.prepare(
      "INSERT INTO costs(period,service,project_id,currency,amount,measured_at,basis,detail) VALUES('2026-12','GitHub',?,'USD',16,?,'x',?)",
    ).bind(id, "2027-01-01T10:00:00Z", JSON.stringify({ asOf: "2026-12-31", items: [{ name: "Copilot", amount: 16, projected: null }] })).run();
    await env.DB.prepare("INSERT INTO sources(project_id,source,interval_min,first_attempt_at) VALUES(?,'hub-github-billing',1440,?)")
      .bind(id, "2026-12-15T00:00:00Z").run();
    let december = 0;
    vi.stubGlobal("fetch", async (input: string) => {
      const params = new URL(input).searchParams;
      if (params.get("month") === "1") return Response.json({ ...report, timePeriod: { year: 2027, month: 1 }, usageItems: [] });
      if (input.includes("/summary")) return december++, Response.json(report);
      return Response.json({ usageItems: [usage("2026-12-20", "dilna", 16)] });
    });
    await runBilling(env, january, "github-billing");
    await runBilling(env, new Date("2027-01-03T12:00:00Z"), "github-billing");
    expect(december).toBe(1);
    const stored = await env.DB.prepare("SELECT detail FROM costs WHERE period='2026-12'").first<{ detail: string }>();
    expect(JSON.parse(stored!.detail).projects).toEqual([{ name: "dilna", amount: 16, projected: null }]);
  });

  it("Vercel sečte projekty podle značky, paušál týmu zvlášť a názvy zón Cloudflare neukládá", async () => {
    const env = { DB: makeDb(), ...vercel, ...cloud };
    const row = (ProjectName: string | undefined, BilledCost: number) => ({ ...vc, BilledCost, Tags: ProjectName ? { ProjectName } : {} });
    vi.stubGlobal("fetch", async (input: string) =>
      input.includes("vercel") ? new Response(jsonl(row("dilna", 3), row("dilna", 1), row("blog", 2), row(undefined, 9))) : Response.json({ result: [cf], success: true }),
    );
    const cost = (await focusCost(env, now, "vercel-billing", team))!;
    expect(cost.detail?.projects?.map((p) => [p.name, p.amount])).toEqual([["Společné pro tým", 9], ["dilna", 4], ["blog", 2]]);
    expect(cost.detail!.projects!.reduce((s, p) => s + p.projected!, 0)).toBeCloseTo(cost.projected!, 4);
    const other = (await focusCost(env, now, "cloudflare-billing", scope))!;
    expect(other.detail?.projects).toBeUndefined();
    expect(JSON.stringify(other)).not.toContain("neukladat");
  });
});
