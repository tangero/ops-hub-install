// Kopie z tlačítka: jediný klíč CF_TOKEN bez CF_CONFIG.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { createHub, handleAccount } from "../src/index";
import { cfClient } from "../src/cf/client";
import { ACCOUNT_CRON, detectConfig, withCfToken } from "../src/cf/auto";
import { configurations, verifyCredentials } from "../src/health";
import { buttonFeatures, cloudflareLink } from "../scripts/pristupy.mjs";
import type { Env } from "../src/types";

const A = "a".repeat(32),
  B = "b".repeat(32),
  Z1 = "1".repeat(32),
  Z2 = "2".repeat(32),
  Z3 = "3".repeat(32);
const zone = (id: string, name: string, account: string) => ({ id, name, account: { id: account } });
let zones: unknown[], accounts: unknown[], packs: unknown[], calls: string[];
beforeEach(() => {
  zones = [];
  accounts = [{ id: A }];
  packs = [];
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const u = new URL(String(input));
      calls.push(u.pathname);
      const ok = (result: unknown) => Response.json({ success: true, result, result_info: { page: 1, total_pages: 1 } });
      if (u.hostname !== "api.cloudflare.com") return new Response("ok");
      if (u.pathname.endsWith("/v4/zones")) return ok(zones);
      if (u.pathname.endsWith("/v4/accounts")) return ok(accounts);
      if (u.pathname.endsWith("/tokens/verify")) return ok({ status: "active" });
      if (u.pathname.endsWith("/workers/subdomain")) return ok({ subdomain: "tym" });
      if (u.pathname.endsWith("certificate_packs")) return ok(packs);
      if (/scripts$|projects$|dns_records$/.test(u.pathname)) return ok([]);
      return new Response("", { status: 403 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());
const detect = (...hosts: string[]) =>
  detectConfig(
    cfClient("klic", ""),
    hosts.map((h) => ({ id: h, url: `https://${h}/` })),
  );

it("účet a zóny najde podle hlídaných webů, web mimo Cloudflare vynechá", async () => {
  zones = [zone(Z1, "a.cz", A), zone(Z2, "b.cz", A), zone(Z3, "cizi.cz", B)];
  expect(await detect("blog.a.cz", "www.a.cz", "b.cz", "jinde.cz")).toEqual({
    account: A,
    zones: [
      { id: Z2, project: "b.cz", host: "b.cz", dns: true, certificates: true },
      { id: Z1, project: "www.a.cz", host: "www.a.cz", dns: true, certificates: true },
      { id: Z1, project: "blog.a.cz", host: "blog.a.cz", dns: false, certificates: true },
    ],
  });
  expect(calls).toEqual(["/client/v4/zones"]);
  await expect(detect("a.cz", "cizi.cz")).rejects.toThrow("víc účtů");
});
it("bez webů v Cloudflare vezme jediný viditelný účet, z víc účtů nehádá", async () => {
  expect(await detect("jinde.cz")).toEqual({ account: A, zones: [] });
  accounts = [{ id: A }, { id: B }];
  await expect(detect("jinde.cz")).rejects.toThrow("víc účtů");
  accounts = [];
  await expect(detect()).rejects.toThrow("nevidí žádný účet");
});
it("samostatné klíče mají přednost a společný se ověří jedním požadavkem pro obě služby", async () => {
  const env = withCfToken({ CF_TOKEN: " spolecny\n", CF_USAGE_TOKEN: "ucet" } as Env);
  expect(env).toMatchObject({ CF_TOKEN: "spolecny", CF_ANALYTICS_TOKEN: "spolecny", CF_USAGE_TOKEN: "ucet" });
  expect(withCfToken({ CF_TOKEN: "  " } as Env).CF_USAGE_TOKEN).toBeUndefined();
  const one = withCfToken({ CF_TOKEN: "x", DB: makeDb() } as Env);
  expect(configurations(one).cloudflare[2]).toContain("CF_TOKEN");
  // Dobíhající platnost dřívějšího samostatného klíče nesmí zůstat viset.
  await one.DB.prepare("INSERT INTO credentials VALUES('ai','2026-12-01T00:00:00.000Z','2026-12-02T00:00:00.000Z')").run();
  await verifyCredentials(one, new Date());
  expect(calls).toEqual(["/client/v4/user/tokens/verify"]);
  const { results } = await one.DB.prepare("SELECT source,expires_at FROM credentials ORDER BY source").all();
  expect(results).toEqual([{ source: "ai", expires_at: null }, { source: "cloudflare", expires_at: null }]);
});

const WRITE = "w".repeat(40);
const run = async (env: Env, cron = "*/15 * * * *", sites: string | null = null) => {
  const waiting: Promise<unknown>[] = [];
  createHub(sites).scheduled({ cron } as ScheduledController, env, { waitUntil: (p: Promise<unknown>) => waiting.push(p) } as any);
  await Promise.all(waiting);
  const { results } = await env.DB.prepare("SELECT * FROM hub_jobs").all<any>();
  return Object.fromEntries(results.map((r) => [r.job, r]));
};
const change = (env: Env, body: unknown) =>
  createHub(null).fetch(
    new Request("https://hub.example.org/v1/sites", {
      method: "POST",
      headers: { origin: "https://hub.example.org", "x-ops-hub": "1", "content-type": "application/json", authorization: "Bearer " + WRITE },
      body: JSON.stringify(body),
    }),
    env,
    { waitUntil: () => {} } as any,
  );
const fresh = (): Env => ({ DB: makeDb(), WRITE_TOKEN: WRITE, CF_TOKEN: "klic-pro-cteni" });
const checks = async (env: Env, project: string) =>
  (await env.DB.prepare("SELECT check_id,state FROM checks_current WHERE project_id=?").bind(project).all<any>()).results;

it("účet čte vlastní cron po jedné úloze, hlídání webů se ho netýká", async () => {
  const env = fresh();
  const main = await run(env);
  for (const job of ["inventory", "ai", "cloudflare"]) expect(main).not.toHaveProperty(job);
  expect(calls.filter((c) => !/\/(?:tokens\/verify|verze\.json)$/.test(c))).toEqual([]);
  expect(Object.keys(await run(env, ACCOUNT_CRON))).toContain("inventory");
  const second = await run(env, ACCOUNT_CRON);
  expect(second.ai).toMatchObject({ last_ok: 1, last_message: expect.stringContaining("není kde měřit") });
  expect(second).not.toHaveProperty("cloudflare");
  expect(await run(env, ACCOUNT_CRON)).toHaveProperty("cloudflare");
});
it("po změně webů načte účet znovu a neztratí čas prvního měření", async () => {
  const env = fresh();
  for (let i = 0; i < 3; i++) await run(env, ACCOUNT_CRON);
  const first = (await run(env, ACCOUNT_CRON)).inventory.first_attempt_at;
  await env.DB.prepare("UPDATE hub_jobs SET last_ok=1,last_run_at='2026-12-01T00:00:00.000Z' WHERE job='inventory'").run();
  zones = [zone(Z1, "a.cz", A)];
  packs = [{ status: "active", hosts: ["a.cz"], certificates: [{ status: "active", expires_on: new Date(Date.now() + 5 * 86400_000).toISOString() }] }];
  expect((await change(env, { revision: 0, add: "a.cz" })).status).toBe(200);
  expect((await run(env, ACCOUNT_CRON)).inventory.first_attempt_at).toBe(first);
  expect(await checks(env, "a.cz")).toContainEqual({ check_id: "cf.certificates:" + Z1, state: "warn" });
});
it("ztracená zóna je chyba a nález zůstane, odebraný a znovu přidaný web už zónu nečeká", async () => {
  const env = withCfToken(fresh());
  const wait = () => env.DB.prepare("UPDATE hub_jobs SET last_run_at='2026-12-01T00:00:00.000Z' WHERE job='inventory'").run();
  zones = [zone(Z1, "a.cz", A)];
  packs = [{ status: "active", hosts: ["a.cz"], certificates: [{ status: "active", expires_on: new Date(Date.now() + 5 * 86400_000).toISOString() }] }];
  await change(env, { revision: 0, add: "a.cz" });
  for (let i = 0; i < 3; i++) await handleAccount(env); // každá úloha jednou, inventory první
  expect(await checks(env, "a.cz")).toContainEqual({ check_id: "cf.certificates:" + Z1, state: "warn" });
  await env.DB.prepare("UPDATE hub_jobs SET last_ok=1,last_run_at='2999-01-01T00:00:00.000Z' WHERE job<>'inventory'").run();
  zones = [];
  await wait();
  expect(await handleAccount(env)).toBe(false);
  const job = await env.DB.prepare("SELECT last_message FROM hub_jobs WHERE job='inventory'").first<any>();
  expect(job.last_message).toContain("už nevidí doménu webu a.cz");
  expect(await checks(env, "a.cz")).toContainEqual({ check_id: "cf.certificates:" + Z1, state: "warn" });
  await change(env, { revision: 1, remove: "a.cz" });
  await change(env, { revision: 2, add: "a.cz" });
  await wait();
  expect(await handleAccount(env)).toBe(true);
});
it("bez klíče a mimo kopii z tlačítka se nic z Cloudflare nečte", async () => {
  for (const cron of ["*/15 * * * *", ACCOUNT_CRON]) {
    expect(await run({ DB: makeDb(), WRITE_TOKEN: WRITE }, cron)).not.toHaveProperty("cloudflare");
    expect(await run(fresh(), cron, "weby:\n  - name: a.cz\n")).not.toHaveProperty("ai");
  }
  expect(calls.filter((c) => c.startsWith("/client"))).toEqual([]);
});
it("odkaz na klíč žádá jen čtení a je stejný ve formuláři tlačítka", () => {
  const link = cloudflareLink(buttonFeatures);
  const rights = JSON.parse(new URL(link).searchParams.get("permissionGroupKeys")!);
  expect(rights).toHaveLength(8);
  expect(rights.every((r: { type: string }) => r.type === "read")).toBe(true);
  const { bindings } = JSON.parse(readFileSync("package.json", "utf8")).cloudflare;
  expect(Object.keys(bindings)).toEqual(["CF_TOKEN", "SETUP_CODE"]);
  expect(bindings.SETUP_CODE.description).toMatch(/jednorázov/i);
  expect(bindings.CF_TOKEN.description).toContain(`(${link})`);
});
