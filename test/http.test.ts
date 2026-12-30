import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { github } from "./summary-fixture";
import { handleFetch, handleScheduled } from "../src/index";
import { sha256Hex } from "../src/auth";
import type { Env } from "../src/types";

const INV = "tier1:\n  - name: web-a.com\n    ops: { id: web-a, level: 2, sources: [{ id: api-cron, interval_min: 15 }] }\n";

let env: Env;
beforeEach(async () => {
  env = { DB: makeDb(), REGISTRY_REPO: "o/security-watch", REGISTRY_PATH: "inventory.yml", READ_TOKEN: "r".repeat(40) };
  await env.DB.prepare("INSERT INTO push_tokens (project_id, token_sha256, created_at) VALUES ('web-a', ?, '2026-12-15')")
    .bind(await sha256Hex("push-token")).run();
  await env.DB.prepare("INSERT INTO push_tokens (project_id, token_sha256, created_at) VALUES ('jiny', ?, '2026-12-15')")
    .bind(await sha256Hex("jiny-token")).run();
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const report = (token: string, body: unknown) =>
  handleFetch(new Request("https://hub/v1/report", {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }), env);
const body = { schema: "ops-hub/report@1", project: "web-a", source: "api-cron", checks: [{ id: "api.health", state: "fail" }] };

function stubFetch() {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(url);
    if (url.includes("api.resend.com")) return Response.json({id:"mail"});
    if (url.includes("api.github.com")) return github(url, INV);
    return new Response("ok");
  }));
  return calls;
}

describe("POST /v1/report", () => {
  it("401 bez tokenu a se špatným tokenem, 403 cizí projekt, 404 mimo registr", async () => {
    expect((await handleFetch(new Request("https://hub/v1/report", { method: "POST", body: "{}" }), env)).status).toBe(401);
    expect((await report("spatny", body)).status).toBe(401);
    expect((await report("jiny-token", body)).status).toBe(403);
    expect((await report("push-token", body)).status).toBe(404);
  });
  it("400 s popisem chyby, 202 po zápisu", async () => {
    stubFetch();
    await handleScheduled(env, new Date());
    const bad = await report("push-token", { ...body, checks: [{ id: "x", state: "zelena" }] });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).toContain("state");
    expect((await report("push-token", body)).status).toBe(202);
  });
});

describe("GET /v1/*", () => {
  it("bez READ_TOKEN ani Access 401, s tokenem přehled", async () => {
    stubFetch();
    await handleScheduled(env, new Date());
    await report("push-token", body);
    expect((await handleFetch(new Request("https://hub/v1/overview"), env)).status).toBe(401);
    const r = await handleFetch(new Request("https://hub/v1/overview", { headers: { Authorization: `Bearer ${env.READ_TOKEN}` } }), env);
    const o = (await r.json()) as { projects: { id: string; state: string; open_alerts: number; cells: Record<string, unknown> }[] };
    expect(o.projects[0]).toMatchObject({ id: "web-a", state: "fail", open_alerts: 1 });
    expect(Object.keys(o.projects[0].cells)).toContain("api");
    const d = await handleFetch(new Request("https://hub/v1/projects/web-a", { headers: { Authorization: `Bearer ${env.READ_TOKEN}` } }), env);
    expect(d.status).toBe(200);
  });
  it("hlavička Access bez nastavení AUD nestačí", async () => {
    const r = await handleFetch(new Request("https://hub/v1/overview", { headers: { "Cf-Access-Jwt-Assertion": "a.b.c" } }), env);
    expect(r.status).toBe(401);
  });
});

describe("cron", () => {
  it("načte registr jednou denně, pingne heartbeat, při chybě /fail", async () => {
    env.HEARTBEAT_URL = "https://hc-ping.com/abc";
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-15T06:00:00Z") });
    const calls = stubFetch();
    expect(await handleScheduled(env, new Date("2026-12-15T06:00:00Z"))).toBe(true);
    await handleScheduled(env, new Date("2026-12-15T06:15:00Z"));
    expect(calls.filter((c) => c.endsWith("inventory.yml")).length).toBe(1);
    expect(calls.at(-1)).toBe("https://hc-ping.com/abc");

    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("github") ? new Response("x", { status: 500 }) : new Response("ok"))));
    const ok = await handleScheduled(env, new Date("2026-12-16T07:00:00Z"));
    expect(ok).toBe(false);
    const job = await env.DB.prepare("SELECT last_ok, last_message FROM hub_jobs WHERE job = 'registry'").first<{ last_ok: number; last_message: string }>();
    expect(job).toMatchObject({ last_ok: 0 });
    expect(job?.last_message).toContain("500");
  });
  it("bez Resend secrets nic neposílá, alert zůstane v D1", async () => {
    const calls = stubFetch();
    await handleScheduled(env, new Date());
    await report("push-token", body);
    await handleScheduled(env, new Date(Date.now() + 1000));
    expect(calls.some((c) => c.includes("resend"))).toBe(false);
  });
  it("s Resendem pošle otevření jednou", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-15T05:00:00Z") }); // před denním souhrnem
    env.RESEND_API_KEY = "k"; env.ALERT_EMAIL_FROM = "hub@example.com"; env.ALERT_EMAIL_TO = "a@example.com";
    const calls = stubFetch();
    await handleScheduled(env, new Date());
    await report("push-token", body);
    await handleScheduled(env, new Date(Date.now() + 1000));
    await handleScheduled(env, new Date(Date.now() + 2000));
    expect(calls.filter((c) => c.includes("api.resend.com")).length).toBe(1);
  });
});
