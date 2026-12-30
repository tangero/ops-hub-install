import { it, expect, vi, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { parseSites, syncRegistry } from "../src/registry";
import { activeFindings, present } from "../src/findings";
import { access } from "../src/cf/access";
import { runInventory, certificate } from "../src/cf/inventory";
import { handleFetch } from "../src/index";
import { cfClient } from "../src/cf/client";
const account = "a".repeat(32),
  zone = { id: "b".repeat(32), project: "demo", host: "example.org", dns: true, certificates: true, bots: true };
const config = {
  account,
  workers: [{ name: "app", project: "demo", staging: "stage" }],
  pages: [{ name: "docs", project: "demo" }],
  zones: [zone],
  access: true,
};
const at = (n: number) => new Date(Date.parse("2026-12-10T00:00:00Z") + n * 86400000);
const rule = { decision: "allow", include: [{ email_domain: { domain: "example.org" } }] };
const host = "app.team.workers.dev";
const app = { domain: host, policies: [rule] };
afterEach(() => vi.unstubAllGlobals());

it("rozliší výchozí adresu, náhledy, výjimku a neověřitelný přístup", () => {
  expect(access(host, null)[0]).toBe("unknown");
  expect(access(host, [])[0]).toBe("unknown");
  expect(access(host, [app])[0]).toBe("ok");
  expect(access(host, [{ ...app, domain: "*.team.workers.dev" }])[0]).toBe("ok");
  expect(access("docs.pages.dev", [{ ...app, domain: "*.docs.pages.dev" }])[0]).toBe("warn");
  expect(access("*-" + host, [app], "app", true)[0]).toBe("warn");
  expect(
    access(
      "*-" + host,
      [{ policies: [rule], destinations: [{ type: "preview_worker", worker_id: "app" }] }],
      "app",
      true,
    )[0],
  ).toBe("ok");
  expect(access(host, [{ ...app, domain: host + "/private" }])[0]).toBe("unknown");
  expect(access(host, [app, { domain: host + "/open", policies: [{ decision: "bypass" }] }])[0]).toBe("warn");
  expect(access(host, [{ ...app, policies: [{ decision: "allow", include: [{ everyone: {} }] }] }])[0]).toBe("warn");
  expect(access(host, [{ policies: [rule], destinations: [{ type: "all_workers", overrides: [{}] }] }], "app")[0]).toBe(
    "warn",
  );
  expect(access(host, [{ domain: host, policies: [{}] }])[0]).toBe("unknown");
});
it("chybějící nebo nesouvisející certifikát není důkaz platnosti", () => {
  const pack = (t: number) => ({
    hosts: ["*.example.org"],
    status: "active",
    certificates: [{ status: "active", expires_on: at(t).toISOString() }],
  });
  expect(certificate([pack(40)], zone, at(0)).state).toBe("unknown");
  for (const [t, state] of [
    [-1, "fail"],
    [10, "warn"],
    [40, "ok"],
  ] as const)
    expect(certificate([pack(t)], { ...zone, host: "www.example.org" }, at(0)).state).toBe(state);
});
it("zkontroluje také druhou stránku a odmítne neúplný seznam", async () => {
  const client = cfClient("read", account);
  let incomplete = false;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const page = Number(new URL(url).searchParams.get("page") ?? 1);
      return Response.json({
        success: true,
        result: [page],
        result_info: { page, total_pages: 2, total_count: incomplete ? 3 : 2 },
      });
    }),
  );
  expect(await client.list("/pages/projects")).toEqual([1, 2]);
  incomplete = true;
  await expect(client.list("/pages/projects")).rejects.toThrow("neúplná");
});
it("zmizelá vazba se sama neodsouhlasí, DNS po odstranění cíle varuje, chyba oprávnění nedokládá nápravu", async () => {
  const db = makeDb(),
    env = { DB: db, CF_USAGE_TOKEN: "read-only", CF_CONFIG: JSON.stringify(config), READ_TOKEN: "r".repeat(48) };
  await syncRegistry(db, parseSites("weby:\n  - {name: example.org, id: demo}"), at(0));
  let n = 0,
    broken = false;
  const request = vi.fn((url: string, init: RequestInit) => {
    expect(init.method ?? "GET").toBe("GET");
    const path = new URL(url).pathname.replace(/^\/client\/v4\/accounts\/[a-f0-9]+/, "");
    const success = (result: unknown) => Response.json({ success: true, result });
    if (broken) return new Response("private", { status: 403 });
    if (path === "/workers/subdomain") return success({ subdomain: "team" });
    if (path === "/access/apps") return success([app]);
    if (path === "/pages/projects") return success([{ name: "docs", subdomain: "docs.pages.dev" }]);
    if (path === "/workers/scripts") return success(n ? [{ id: "app" }] : [{ id: "app" }, { id: "past" }]);
    if (path.endsWith("/subdomain")) return success({ enabled: true, previews_enabled: true });
    if (path.endsWith("/deployments"))
      return success({
        deployments: [
          {
            id: "deploy-" + n,
            created_on: at(n - 0.01).toISOString(),
            versions: [{ version_id: "v" + n, percentage: 100 }],
            author_email: "private@example.org",
          },
        ],
      });
    if (path.includes("/versions/"))
      return success({
        resources: {
          bindings:
            n && path.includes("/app/")
              ? []
              : [
                  { type: "secret_text", name: "API", text: "private" },
                  { type: "d1", name: "DB", id: "private" },
                ],
        },
      });
    if (path.endsWith("/dns_records"))
      return success([{ name: "alias.example.org", content: "past.team.workers.dev." }]);
    if (path.endsWith("/ssl/certificate_packs"))
      return success([
        {
          status: "active",
          hosts: ["example.org"],
          certificates: [{ status: "active", expires_on: at(15).toISOString() }],
        },
      ]);
    if (path.endsWith("/bot_management"))
      return success({
        ai_search: "disabled",
        ai_user: "disabled",
        ai_training: n ? "block" : "disallow",
        unknown: "private",
      });
    throw Error(path);
  });
  vi.stubGlobal("fetch", request);
  await runInventory(env, at(0));
  const read = async () =>
    Object.fromEntries(
      (
        await db.prepare("SELECT check_id,state FROM checks_current").all<{ check_id: string; state: string }>()
      ).results.map((r) => [r.check_id, r.state]),
    );
  expect(await read()).toMatchObject({
    "cf.preview:worker:app:versions": "warn",
    "cf.preview:worker:app:default": "ok",
    ["cf.dns:" + zone.id]: "ok",
    ["cf.certificates:" + zone.id]: "ok",
    "cf.bindings:app": "ok",
  });
  n = 1;
  await runInventory(env, at(n));
  expect(await read()).toMatchObject({
    ["cf.dns:" + zone.id]: "warn",
    ["cf.certificates:" + zone.id]: "warn",
    "cf.bindings:app": "warn",
  });
  const f = (await activeFindings(db)).find((f) => f.check_id === "cf.bindings:app")!;
  expect(present(f).prior_deploy.version).toBe("deploy-1");
  expect(present(f).evidence.message).toMatch(/secret_text:API/);
  n = 2;
  await runInventory(env, at(n));
  expect((await read())["cf.bindings:app"]).toBe("warn");
  for (const table of ["findings", "account_snapshots", "account_events", "checks_current", "deployments"])
    expect(JSON.stringify(await db.prepare("SELECT * FROM " + table).all())).not.toContain("private");
  const row = await db.prepare("SELECT id FROM projects WHERE scope='account'").first<{ id: string }>();
  expect(
    (
      await handleFetch(
        new Request("https://hub.example.org/v1/projects/" + encodeURIComponent(row!.id), {
          headers: { authorization: "Bearer " + env.READ_TOKEN },
        }),
        env,
      )
    ).status,
  ).toBe(200);
  broken = true;
  await expect(runInventory(env, at(3))).rejects.toThrow("Cloudflare");
  expect((await activeFindings(db)).find((a) => a.id === f.id)?.gap_since).toBe(at(3).toISOString());
});

it("při zamítnutí čtení vysvětlí potřebná oprávnění a nepřevezme odpověď služby", async () => {
  const db = makeDb(),
    env = { DB: db, CF_CONFIG: JSON.stringify({ account, zones: [zone] }), CF_USAGE_TOKEN: "demo-test" };
  await syncRegistry(db, parseSites("weby:\n  - id: demo\n    name: example.org"), at(0));
  vi.stubGlobal("fetch", () =>
    Promise.resolve(Response.json({ errors: [{ message: "secret-do-not-use" }] }, { status: 403 })),
  );
  await expect(runInventory(env, at(0))).rejects.toThrow("oprávnění");
  const source = await db
    .prepare("SELECT missing FROM sources WHERE project_id='demo' AND source='hub-inventory'")
    .first<{ missing: string }>();
  for (const term of ["HTTP 403", "DNS", "SSL and Certificates", "Bot Management"])
    expect(source?.missing).toContain(term);
  expect(source?.missing).not.toContain("secret-do-not-use");
});
