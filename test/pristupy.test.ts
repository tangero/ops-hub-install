import { it, expect, vi, afterEach } from "vitest";
import { permissions, githubLink, cloudflareLink, pinIds, inspectHub } from "../scripts/pristupy.mjs";
import { makeDb } from "./d1-shim";
import { handleFetch } from "../src/index";
import { parseSites, syncRegistry } from "../src/registry";
import { applyReport } from "../src/report";

afterEach(() => vi.unstubAllGlobals());
it("připraví jen čtení požadovaných skupin, GitHub hlídače oddělí od hubu", () => {
  const keys = (features: string[]) =>
    JSON.parse(new URL(cloudflareLink(features)).searchParams.get("permissionGroupKeys")!);
  expect(keys(["ai"])).toEqual([
    { key: "zone", type: "read" },
    { key: "analytics", type: "read" },
  ]);
  expect(keys(["usage", "dns", "certificates"])).toEqual([
    { key: "account_analytics", type: "read" },
    { key: "zone", type: "read" },
    { key: "dns", type: "read" },
    { key: "ssl_and_certificates", type: "read" },
  ]);
  const watch = new URL(githubLink("owner", "watch")).searchParams;
  const summary = new URL(githubLink("owner", "summary")).searchParams;
  expect(watch.get("vulnerability_alerts")).toBe("read");
  expect(summary.has("vulnerability_alerts")).toBe(false);
  for (const p of [watch, summary]) {
    expect(p.get("target_name")).toBe("owner");
    expect(p.get("contents")).toBe("read");
    expect(p.toString()).not.toContain("write");
  }
});
it("při změně domény ponechá historii pod stálým označením", async () => {
  const sites = pinIds("# Držet historii\nweby:\n - name: obchod.cz\n");
  expect(sites).toContain("# Držet historii");
  expect(pinIds(sites)).toBe(sites);
  const db = makeDb(),
    now = new Date();
  await syncRegistry(db, parseSites(sites), now);
  await applyReport(
    db,
    { project: "obchod", source: "hub-web", schema: "ops-hub/report@1", checks: [{ id: "web.uptime", state: "fail" }] },
    now,
  );
  await syncRegistry(db, parseSites(sites.replace("obchod.cz", "jinadomena.cz")), now);
  expect(
    await db
      .prepare("SELECT p.name,f.project_id FROM findings f JOIN projects p ON p.id=f.project_id AND p.active=1")
      .first(),
  ).toEqual({ name: "jinadomena.cz", project_id: "obchod" });
});
it("instalační ověření měří a bez vedlejšího rozesílání zapíše výsledek jen správci", async () => {
  const root = "https://moje.demo.workers.dev",
    token = "w".repeat(40);
  const env = {
    DB: makeDb(),
    HUB_URL: root,
    WRITE_TOKEN: token,
    READ_TOKEN: "r".repeat(40),
    ALERT_EMAIL_FROM: "x",
    ALERT_EMAIL_TO: "y",
    RESEND_API_KEY: "test",
    HEARTBEAT_URL: "https://example.org/ping",
  };
  const external = vi.fn(async () => new Response("ok"));
  vi.stubGlobal("fetch", external);
  const sites = "weby:\n - name: web.example.org\n";
  const proxy = (u: string, init: RequestInit) => handleFetch(new Request(u, init), env, sites);
  const opts = { name: "moje", url: root, token, start: true };
  await expect(inspectHub({ ...opts, url: "https://example.org/" }, proxy)).rejects.toThrow("domény");
  await expect(inspectHub({ ...opts, token: env.READ_TOKEN }, proxy)).rejects.toThrow("403");
  const result = await inspectHub(opts, proxy);
  expect(result.sources).toMatchObject([
    { project_id: "web-example", source: "hub-web", state: "ok", first_result: "ok" },
  ]);
  expect(external).toHaveBeenCalledTimes(1);
  expect(external.mock.calls[0][0]).toBe("https://web.example.org/");
  await expect(inspectHub(opts, proxy)).rejects.toThrow("429");
  expect((await inspectHub({ ...opts, start: false, token: env.READ_TOKEN }, proxy)).sources).toHaveLength(1);
});

it("předvyplní čtení Pages a Bot Management a upozorní na ruční omezení zóny", () => {
  const lines = permissions(["--ucet"], [], "", {
    access: true,
    account: "a".repeat(32),
    zones: [{ host: "demo.example.org", id: "b".repeat(32), dns: true, certificates: true, bots: true }],
  });
  const q = new URL(lines[1]).searchParams;
  expect(q.get("accountId")).toBe("a".repeat(32));
  expect(q.get("zoneId")).toBe("b".repeat(32));
  const params = JSON.parse(q.get("permissionGroupKeys")!);
  expect(new Set(params.map((v: any) => v.key))).toEqual(
    new Set([
      "account_analytics",
      "workers_scripts",
      "page",
      "zone",
      "dns",
      "ssl_and_certificates",
      "access",
      "bot_management",
    ]),
  );
  expect(params.every((v: any) => v.type === "read")).toBe(true);
  expect(lines.join(" ")).toContain("Specific zone");
  expect(lines.join(" ")).toContain("demo.example.org");
  expect(lines.join(" ")).toContain("Cloudflare Pages");
  expect(lines.join(" ")).toContain("Bot Management Read");
  expect(permissions(["--ucet"], [], "", {}).join(" ")).not.toContain("Bot Management");
});

it("nepřipojí oprávnění ke čtení obsahu D1 nebo R2 ke statistikám a nevybere jen první zónu", () => {
  const account = "a".repeat(32);
  const zones = ["prvni", "druha"].map((n, i) => ({ host: n + ".example.org", id: String(i).repeat(32), bots: true }));
  const lines = permissions(["--ucet"], [], "", { account, zones, buckets: [{ name: "b" }], databases: [{ id: "d" }] });
  const params = new URL(lines[1]).searchParams;
  expect(params.get("accountId")).toBe(account);
  expect(params.get("zoneId")).toBe("all");
  const keys = JSON.parse(params.get("permissionGroupKeys")!).map((e: any) => e.key);
  expect(keys.sort()).toEqual(["account_analytics", "bot_management", "zone"]);
  expect(lines.join("\n")).toContain("prvni.example.org, druha.example.org");
  expect(permissions(["--ai"], []).join("\n")).toContain("Specific zone");
  expect(() => cloudflareLink(["ai"], { account: "pokus" })).toThrow();
});
