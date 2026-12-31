import { readFileSync, existsSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { it, beforeEach, afterEach, expect, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { parseSites, syncRegistry } from "../src/registry";
import { handleFetch } from "../src/index";
import { collectDefinitions, parseDefinition } from "../src/definitions";
import { runGsc, parseSearch } from "../src/gsc";
import { addDays } from "../src/traffic";
import type { Env } from "../src/types";

const now = new Date("2026-12-29T15:00:00Z");
let env: Env, db: D1Database;
const key = "m".repeat(40);
const site = "weby:\n - {name: demo.example.org, repo: demo, id: demo, gsc_property: 'sc-domain:example.org'}";
beforeEach(async () => {
  db = makeDb();
  env = { DB: db, GOOGLE_SA_JSON: "{}", GSC_ENABLED:"1", GSC_QUERIES:"1", GSC_PAGES:"1", MCP_TOKEN: key, MCP_SCOPES: "metric_trend,top_search,costs,project_definitions", READ_TOKEN: "r".repeat(40), WRITE_TOKEN: "w".repeat(40) };
  await syncRegistry(db, parseSites(site), now);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const send = (method: string, params: unknown = {}, headers: Record<string, string> = {}, token = key) =>
  handleFetch(
    new Request("https://hub.example.org/v1/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        Authorization: "Bearer " + token,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, id: 4, params }),
    }),
    env,
  );
async function call(name: string, args = {}) {
  const r = await send("tools/call", { name, arguments: args });
  const payload = (await r.json()) as any;
  expect(payload.error).toBeUndefined();
  expect(payload.result.isError).toBeFalsy();
  const data = JSON.parse(payload.result.content[0].text);
  expect(data.untrusted).toBe(true);
  return data.data;
}
it("čtecí MCP má oddělené oprávnění a pouze souhrny", async () => {
  for (const token of ["", "cizi", env.READ_TOKEN!, env.WRITE_TOKEN!])
    expect((await send("tools/list", {}, {}, token)).status).toBe(401);
  expect((await send("tools/list", {}, { origin: "https://jinde.example.org" })).status).toBe(403);
  expect(
    (
      await handleFetch(
        new Request("https://hub.example.org/v1/overview", { headers: { authorization: "Bearer " + key } }),
        env,
      )
    ).status,
  ).toBe(401);
  const init = (await (await send("initialize", { protocolVersion: "2025-11-25" })).json()) as any;
  expect(init.result.capabilities.tools).toBeDefined();
  const tools = (await (await send("tools/list")).json()) as any;
  expect(tools.result.tools).toHaveLength(6);
  expect(tools.result.tools.every((t: any) => t.annotations.readOnlyHint)).toBe(true);
  expect(await call("list_projects")).toEqual([
    { id: "demo", level: 0, url: "https://demo.example.org", state: "unknown", to_review: 0, open_advisories: 0 },
  ]);
  for (const [name, args] of [
    ["edit", {}],
    ["metric_trend", { project: "demo", metric: "gsc.clicks", days: 366 }],
    ["project_status", { project: "demo", action: "write" }],
  ]) {
    const r = (await (await send("tools/call", { name, arguments: args })).json()) as any;
    expect(r.error.code).toBe(-32602);
  }
  expect(await db.prepare("SELECT count(*) n FROM finding_events").first()).toEqual({ n: 0 });
});
it("v základu nabízí jen stav webů, omezuje výběr i při přímém volání a odděluje účty", async () => {
  delete env.MCP_SCOPES;
  await db.prepare("INSERT INTO projects(id,name,updated_at,scope) VALUES('jiny','Další',?,'web'),('ucet','Účet',?,'account')")
    .bind(now.toISOString(), now.toISOString()).run();
  const names = async () => ((await (await send("tools/list")).json()) as any).result.tools.map((t: any) => t.name);
  expect(await names()).toEqual(["list_projects", "project_status"]);
  const invoke = async (name:string, args:object) => (await (await send("tools/call",{name,arguments:args})).json()) as any;
  for (const [name,args] of Object.entries({
    costs:{period:"2026-12"},top_search:{project:"demo",kind:"query",weeks:1},
    metric_trend:{project:"demo",metric:"traffic",days:1},project_definitions:{project:"demo"},
  })) expect((await invoke(name,args)).error.code).toBe(-32602);
  expect(await call("list_projects")).toHaveLength(2);
  env.MCP_PROJECTS = "demo";
  expect(await call("list_projects")).toMatchObject([{id:"demo"}]);
  expect((await invoke("project_status",{project:"jiny"})).result.isError).toBe(true);
  expect((await invoke("project_status",{project:"ucet"})).result.isError).toBe(true);
  env.MCP_SCOPES = "costs";
  await db.prepare(`INSERT INTO costs(period,service,project_id,currency,amount,measured_at,basis)
    SELECT '2026-12','Demo',id,'USD',7,updated_at,'soukromý popis' FROM projects`).run();
  const costs = () => call("costs", {period:"2026-12"});
  expect(await costs()).toMatchObject([{project_id:"demo"}]);
  expect((await costs())[0].basis).toBeNull();
  for (env.MCP_PROJECTS of ["", "demo,,jiny", "*,demo", "demo,???"]) {
    expect(await call("list_projects")).toEqual([]);
    expect(await costs()).toEqual([]);
  }
  env.MCP_PROJECTS = "demo,ucet";
  await db.prepare("UPDATE projects SET active=0 WHERE id='demo'").run();
  expect(await costs()).toMatchObject([{project_id:"ucet"}]);
  expect((await invoke("project_status",{project:"demo"})).result.isError).toBe(true);
});

it("detail ani seznam upozornění nevydá pozastavený web a interní pole se nepřenášejí", async () => {
  const read = (path: string) => handleFetch(new Request("https://hub.example.org/v1/" + path,
    {headers:{authorization:"Bearer "+env.READ_TOKEN}}),env);
  await db.prepare("INSERT INTO alerts(project_id,check_id,opened_at,message) VALUES('demo','provoz',?,'zkouška')").bind(now.toISOString()).run();
  await db.prepare("ALTER TABLE projects ADD COLUMN dalsi_neverejne TEXT").run();
  const view = await (await read("projects/demo")).json() as any;
  expect(view.project.id).toBe("demo");
  for (const key of ["gsc_property","ga4_property","health_url","dalsi_neverejne"]) expect(view.project).not.toHaveProperty(key);
  expect(await (await read("alerts")).json()).toHaveLength(1);
  await db.prepare("UPDATE projects SET active=0 WHERE id='demo'").run();
  expect((await read("projects/demo")).status).toBe(404);
  for (const path of ["alerts","alerts?open=1"]) expect(await (await read(path)).json()).toEqual([]);
});

it("podporuje discovery a odmítá rozdílné metody v hlavičce a těle", async () => {
  const v = "2026-07-28",
    params = {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": v,
        "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
  const h = { "Mcp-Protocol-Version": v, "Mcp-Method": "server/discover" };
  expect(await (await send("server/discover", params, h)).json()).toMatchObject({
    result: { resultType: "complete", supportedVersions: expect.arrayContaining([v]) },
  });
  expect(await (await send("tools/list", params, h)).json()).toMatchObject({ error: { code: -32020 } });
});
it("MCP čte popisy jen z mezipaměti a nezpřístupní přihlašovací údaje", async () => {
  env.GITHUB_OWNER = "demo";
  env.GITHUB_DEFINITIONS_TOKEN = "x";
  expect(() => parseDefinition("monitors:\n - {id: test, cost: heavy, interval_min: 5}", "monitors")).toThrow();
  vi.stubGlobal(
    "fetch",
    async (u: string) =>
      new Response(
        u.endsWith("stack.yaml") ? "services:\n - {name: db, token: private}" : "monitors:\n - {id: ping, cost: cheap}",
      ),
  );
  await collectDefinitions(env, now);
  const noFetch = vi.fn();
  vi.stubGlobal("fetch", noFetch);
  const result = await call("project_definitions", { project: "demo" });
  expect(result.complete).toBe(true);
  expect(result.stack).toEqual([{ name: "db" }]);
  expect(noFetch).not.toHaveBeenCalled();
});
it("uzavřené dny, změna, top 50 po týdnech a bezpečné texty", async () => {
  const keys = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  const sa = JSON.stringify({ client_email: "service@example.org", private_key: keys.privateKey });
  let top = 0,
    partial = false;
  const row = (k: string, clicks = 10) => ({ keys: [k], clicks, impressions: 100, ctr: clicks / 100, position: 1.6 });
  vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
    if (u.includes("oauth2")) return Response.json({ access_token: "test" });
    expect(u).toContain("sc-domain%3Aexample.org");
    const body = JSON.parse(String(init.body));
    expect(body.dataState).toBe("final");
    if (body.dimensions[0] === "date")
      return Response.json({
        rows: Array.from({ length: partial ? 11 : 14 }, (_, i) => row(addDays("2026-12-13", i), i < 7 ? 40 : 10)),
      });
    expect(body.rowLimit).toBe(50);
    top++;
    return Response.json({
      rows: [row(body.dimensions[0] === "page" ? "https://demo.example.org/zpravy?key=private" : "<cizí dotaz>")],
    });
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  await runGsc(db, sa, new Date(+now-60000));
  expect(top).toBe(0);
  await runGsc(db, sa, now, ["query","page"]);
  expect(await db.prepare("SELECT state,value FROM checks_current").first()).toMatchObject({
    state: "warn",
    value: 70,
  });
  expect((await call("metric_trend", { project: "demo", metric: "gsc.clicks", days: 7 })).change_pct).toBe(-75);
  const items = (kind: string) => call("top_search", { kind, weeks: 1, project: "demo" });
  expect((await items("query"))[0].item).toBe("<cizí dotaz>");
  expect((await items("page"))[0].item).toBe("https://demo.example.org/zpravy");
  expect(await db.prepare("SELECT details FROM checks_current WHERE source='hub-gsc'").first()).toEqual({ details: null });
  const detail = async (token: string) => (await handleFetch(new Request("https://hub.example.org/v1/projects/demo", {
    headers: { authorization: "Bearer " + token },
  }), env)).text();
  expect(await detail(env.WRITE_TOKEN!)).toContain("<cizí dotaz>");
  expect(await detail(env.READ_TOKEN!)).not.toContain("<cizí dotaz>");
  const request = async (kind: string) => (await (await send("tools/call", {
    name:"top_search", arguments:{ kind, weeks:1,project:"demo" },
  })).json()) as any;
  delete env.GSC_QUERIES;
  expect(await detail(env.WRITE_TOKEN!)).not.toContain("<cizí dotaz>");
  expect((await request("query")).error.code).toBe(-32602);
  expect(await items("page")).toHaveLength(1);
  delete env.GSC_PAGES;
  expect((await request("page")).error.code).toBe(-32602);
  expect(await (await send("tools/list")).text()).not.toContain("top_search");
  env.GSC_QUERIES = "1";
  env.GSC_PAGES = "1";
  vi.setSystemTime(new Date(+now+29*86_400_000));
  expect(await items("query")).toEqual([]);
  expect(await items("page")).toHaveLength(1);
  expect(await detail(env.WRITE_TOKEN!)).not.toContain("<cizí dotaz>");
  vi.setSystemTime(now);
  await runGsc(db, sa, now, ["query","page"]);
  expect(top).toBe(2);
  partial = true;
  await runGsc(db, sa, new Date(now.getTime() + 60000));
  expect(await db.prepare("SELECT state FROM checks_current").first()).toMatchObject({ state: "unknown" });
  expect(await db.prepare("SELECT closed_at FROM findings").first()).toMatchObject({ closed_at: null });
  expect(() => parseSearch({ rows: [row("2026-02-31")] }, "date")).toThrow();
  vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
    if (u.includes("oauth2")) return Response.json({ access_token: "test" });
    const dim = JSON.parse(String(init.body)).dimensions[0];
    if (dim === "date") {
      await syncRegistry(db, parseSites(site.replace("sc-domain:example.org", "sc-domain:example.com")), now);
      return Response.json({ rows: Array.from({ length: 14 }, (_, i) => row(addDays("2026-12-13", i))) });
    }
    return Response.json({ rows: [row("starý údaj")] });
  });
  await runGsc(db, sa, new Date(now.getTime() + 120000), ["query","page"]);
  for (const table of ["metric_daily", "sources", "top_items", "checks_current"])
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).toEqual({ n: 0 });
});

it("ztráta přístupu k definicím je vidět u konkrétního webu, poslední doložená verze má vlastní čas", async () => {
  const { monitoring } = await import("../src/health");
  const { applyReport } = await import("../src/report");
  const { projectDetail } = await import("../src/api");
  const { checkSilence } = await import("../src/silence");
  Object.assign(env, { GITHUB_OWNER: "demo", GITHUB_DEFINITIONS_TOKEN: "cteci-klic-dokumentace" });
  const t = (minutes: number) => new Date(+now + minutes * 60_000);
  let broken: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const stack = url.endsWith("stack.yaml");
    if (broken.includes(stack ? "stack" : "monitors"))
      return new Response("soukromý název klíče a projektu", { status: 403 });
    return new Response(stack ? "services:\n - db" : "monitors:\n - {id: pulse, cost: cheap}", {
      headers: { "github-authentication-token-expiration": t(7 * 1440).toUTCString() },
    });
  });
  const read = async (min: number) => {
    await collectDefinitions(env, t(min));
    await db
      .prepare("INSERT OR REPLACE INTO hub_jobs(job,last_run_at,last_ok) VALUES('definitions',?,1)")
      .bind(t(min).toISOString())
      .run();
    const res = await monitoring(env, t(min));
    return {
      entry: res.items.find((i) => i.id === "definitions"),
      source: res.sources.find((s) => s.source === "hub-definitions"),
    };
  };
  await applyReport(
    db,
    {
      project: "demo",
      source: "push",
      schema: "ops-hub/report@1",
      checks: [
        { id: "pulse", state: "ok" },
        { id: "another", state: "ok" },
      ],
    },
    t(0),
    1440,
  );
  expect((await read(1)).source).toMatchObject({ state: "ok", last_complete_at: t(1).toISOString() });
  expect((await projectDetail(db, "demo", t(1)))?.checks.map((c) => c.defined)).toEqual([0, 1]);
  broken = ["monitors"];
  const partial = await read(2);
  expect(partial.source).toMatchObject({
    state: "partial",
    missing: expect.stringMatching(/monitors.yaml.*403/),
    last_complete_at: t(1).toISOString(),
  });
  expect(partial.entry).toMatchObject({ partial: 1, expires_at: t(7 * 1440).toISOString() });
  expect(JSON.stringify(partial)).not.toContain("soukromý");
  expect(await call("project_definitions", { project: "demo" })).toMatchObject({
    complete: false,
    stack_at: t(2).toISOString(),
    monitors_at: t(1).toISOString(),
    monitors: [{ id: "pulse", cost: "cheap" }],
  });
  expect((await projectDetail(db, "demo", t(2)))?.checks.map((c) => c.defined)).toEqual([null, null]);
  broken = ["stack", "monitors"];
  const { source } = await read(3);
  expect(source).toMatchObject({ state: "error", failures: 1, last_ok_at: t(2).toISOString() });
  await read(4);
  await checkSilence(db, t(4));
  const failures = async () =>
    (
      await db
        .prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NULL AND check_id='hub-definitions:silent'")
        .first<{ n: number }>()
    )?.n;
  expect(await failures()).toBe(0);
  await read(1443);
  await checkSilence(db, t(1443));
  expect(await failures()).toBe(1);
  broken = [];
  await read(1444);
  await checkSilence(db, t(1444));
  expect(await failures()).toBe(0);
  expect(await call("project_definitions", { project: "demo" })).toMatchObject({
    complete: true,
    monitors_at: t(1444).toISOString(),
  });
  env.GITHUB_OWNER = "other";
  expect(await call("project_definitions", { project: "demo" })).not.toHaveProperty("stack");
  env.GITHUB_OWNER = "demo";
  delete env.GITHUB_DEFINITIONS_TOKEN;
  expect(await call("project_definitions", { project: "demo" })).not.toHaveProperty("monitors");
});
it("definice se nesmíchají při změně repozitáře během čtení ani při opožděné odpovědi", async () => {
  Object.assign(env, { GITHUB_OWNER: "demo", GITHUB_DEFINITIONS_TOKEN: "secret" });
  let title = "nová";
  vi.stubGlobal(
    "fetch",
    async (url: string) =>
      new Response(url.endsWith("stack.yaml") ? "services:\n - " + title : "monitors:\n - {id: ping}"),
  );
  await collectDefinitions(env, now);
  title = "stará";
  await collectDefinitions(env, new Date(+now - 120000));
  expect((await call("project_definitions", { project: "demo" })).stack).toEqual([{ name: "nová" }]);
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("monitors.yaml")) await db.prepare("UPDATE projects SET repo='another' WHERE id='demo'").run();
    return new Response(url.endsWith("stack.yaml") ? "services:\n - db" : "monitors:\n - {id: ping}");
  });
  await collectDefinitions(env, new Date(+now + 60000));
  expect(await db.prepare("SELECT * FROM definitions").first()).toBeNull();
  expect(await db.prepare("SELECT * FROM sources WHERE source='hub-definitions'").first()).toBeNull();
});
it("neúplně přečtené definice ani dvě stejná označení neprojdou jako úplné", () => {
  for (const s of [
    " - {id: ping}\n - {id: ping}",
    " - {id: job,interval_min: chybí}",
    " - {id: job,interval_min: 0}",
    " - {id: ping}\n - {neplatné: 5}",
  ]) {
    expect(() => parseDefinition("monitors:\n" + s, "monitors")).toThrow();
  }
  expect(() => parseDefinition("services:\n - " + "x".repeat(40), "stack")).toThrow();
});

it("definice čte jen z vybraného repozitáře, po vyřazení ukončí hlídání a zpřístupní pouze novou volbu", async () => {
  const { monitoring } = await import("../src/health");
  const { checkSilence } = await import("../src/silence");
  const { applyReport } = await import("../src/report");
  const sites =
    site +
    "\n - {name: other.example.org, repo: other, id: other}\n - {name: portal.example.org,repo: other, id: portal}";
  await syncRegistry(db, parseSites(sites), now);
  Object.assign(env, {
    GITHUB_OWNER: "demo",
    GITHUB_DEFINITIONS_TOKEN: "pravo-jen-na-cteni",
    GITHUB_DEFINITIONS_REPOS: "Demo",
  });
  let broken = false;
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (u: string) => {
    requests.push(u);
    return broken
      ? new Response("", { status: 404 })
      : new Response(u.endsWith("stack.yaml") ? "services:\n - db" : "monitors:\n - {id: pulse, cost: cheap}");
  });
  const read = async (n: number) => {
    const at = new Date(+now + n * 60000);
    await collectDefinitions(env, at);
    await db
      .prepare("INSERT OR REPLACE INTO hub_jobs(job,last_run_at,last_ok) VALUES('definitions',?,1)")
      .bind(at.toISOString())
      .run();
    await checkSilence(db, at);
    return (await monitoring(env, at)).items.find((v) => v.id === "definitions");
  };
  await applyReport(
    db,
    { project: "demo", source: "push", schema: "ops-hub/report@1", checks: [{ id: "pulse", state: "ok" }] },
    now,
  );
  expect(await read(0)).toMatchObject({ state: "ok", measured: 1, missing: [] });
  expect(requests).toHaveLength(2);
  expect(requests.every((x) => x.startsWith("https://api.github.com/repos/demo/demo/contents/ops/"))).toBe(true);
  expect(await call("project_definitions", { project: "demo" })).toHaveProperty("stack");
  expect(await call("project_definitions", { project: "other" })).not.toHaveProperty("monitors");
  broken = true;
  await read(1);
  await read(2);
  expect(await db.prepare("SELECT failures FROM sources WHERE source='hub-definitions'").first()).toEqual({ failures: 1 });
  await read(1441);
  expect(
    await db
      .prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NULL AND check_id='hub-definitions:silent'")
      .first(),
  ).toEqual({ n: 1 });
  requests.length = 0;
  env.GITHUB_DEFINITIONS_REPOS = "other";
  expect(await call("project_definitions", { project: "demo" })).not.toHaveProperty("stack");
  broken = false;
  expect(await read(1442)).toMatchObject({ state: "ok", measured: 2, missing: [] });
  expect(requests).toHaveLength(2);
  expect(requests.every((x) => x.includes("/demo/other/"))).toBe(true);
  expect((await call("project_definitions", { project: "portal" })).complete).toBe(true);
  expect(
    await db
      .prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NULL AND check_id='hub-definitions:silent'")
      .first(),
  ).toEqual({ n: 0 });
  expect(await db.prepare("SELECT * FROM definitions WHERE project_id='demo'").first()).toBeNull();
  expect(
    await db.prepare("SELECT * FROM sources WHERE project_id='demo' AND source='hub-definitions'").first(),
  ).toBeNull();
  expect(
    await db.prepare("SELECT defined FROM checks_current WHERE project_id='demo' AND check_id='pulse'").first(),
  ).toEqual({ defined: 0 });
});
it("prázdný, chybný nebo neznámý výběr definic nerozšíří přístup ani nehlásí úspěch", async () => {
  Object.assign(env, { GITHUB_OWNER: "demo", GITHUB_DEFINITIONS_TOKEN: "read-only" });
  const read = vi.fn();
  vi.stubGlobal("fetch", read);
  for (const list of ["", "*", "/", "demo,oops/dalsi", "demo,,b", "..", "demo,demo", "neexistuje"]) {
    env.GITHUB_DEFINITIONS_REPOS = list;
    await expect(collectDefinitions(env, now)).rejects.toThrow();
  }
  expect(read).not.toHaveBeenCalled();
});
it("změna výběru během čtení nepřijme dobíhající odpověď ani starší úlohu", async () => {
  await syncRegistry(db, parseSites(site + "\n - {name: other.example.org, repo: other, id: other}"), now);
  const old = { ...env, GITHUB_OWNER: "demo", GITHUB_DEFINITIONS_TOKEN: "read", GITHUB_DEFINITIONS_REPOS: "demo" };
  const next = { ...old, GITHUB_DEFINITIONS_REPOS: "other" };
  let lateCount = 0;
  const reply = (u: string) => new Response(u.endsWith("stack.yaml") ? "services:\n - db" : "monitors:\n - {id: ping}");
  vi.stubGlobal("fetch", async (u: string) => {
    if (u.includes("/demo/demo/") && lateCount++ === 0) await collectDefinitions(next, new Date(+now + 60_000));
    return reply(u);
  });
  await collectDefinitions(old, now);
  await collectDefinitions(old, new Date(+now - 120_000));
  expect(
    await db
      .prepare("SELECT repo FROM definitions ORDER BY repo")
      .all()
      .then((r) => r.results),
  ).toEqual([{ repo: "other" }]);
  expect(lateCount).toBe(2);
});

it("dvojice ukázkových souborů z instalace projde skutečným zpracováním a odpovědí MCP", async () => {
  const root = existsSync("priklady/ops/") ? "priklady/ops/" : "instalace/priklady/ops/";
  Object.assign(env, { GITHUB_OWNER: "demo", GITHUB_DEFINITIONS_TOKEN: "read", GITHUB_DEFINITIONS_REPOS: "demo" });
  vi.stubGlobal(
    "fetch",
    async (u: string) =>
      new Response(readFileSync(root + (u.endsWith("stack.yaml") ? "stack" : "monitors") + ".yaml", "utf8")),
  );
  await collectDefinitions(env, new Date());
  const result = await call("project_definitions", { project: "demo" });
  expect(result.complete).toBe(true);
  expect(result.stack).toMatchObject([{ name: "Web" }, { name: "Přihlášky" }]);
  expect(result.monitors).toMatchObject([{ id: "prihlasky.prijem" }, { id: "prihlasky.fronta" }]);
});

it("čtení stavu uvádí čekající posouzení i u bezchybně přečteného souhrnu", async () => {
  const { applyReport } = await import("../src/report");
  await applyReport(
    db,
    {
      project: "demo",
      source: "hub-security",
      schema: "ops-hub/report@1",
      checks: [
        { id: "security.triage", area: "bezpečnost", state: "ok", value: 3, message: "ukazkovy-soukromy-podklad" },
      ],
    },
    now,
    1440,
  );
  const list = await call("list_projects");
  const status = await call("project_status", { project: "demo" });
  for (const entry of [list[0], status]) {
    expect(entry).toMatchObject({ to_review: 3, open_advisories: 0 });
    expect(JSON.stringify(entry)).not.toContain("ukazkovy-soukromy-podklad");
  }
});

it("prázdná Search Console není poruchou, odmítnutí přístupu poruchou je", async () => {
  const { checkSilence } = await import("../src/silence");
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  const sa = JSON.stringify({ client_email: "service@example.org", private_key: pair.privateKey });
  let denied = false;
  vi.stubGlobal("fetch", async (u: string) => u.includes("oauth2")
    ? Response.json({ access_token: "test" })
    : denied ? new Response("", { status: 403 }) : Response.json({ rows: [] }));
  const read = async (n: number) => {
    const t = new Date(+now + n * 86400_000);
    if (denied) await expect(runGsc(db, sa, t)).rejects.toThrow("Search Console");
    else await runGsc(db, sa, t);
    await checkSilence(db, t);
  };
  await read(0);
  await read(1);
  expect(await db.prepare("SELECT failures,last_error,last_ok_at,last_complete_at FROM sources WHERE source='hub-gsc'").first())
    .toEqual({ failures: 0, last_error: null, last_ok_at: null, last_complete_at: null });
  expect(await db.prepare("SELECT count(*) n FROM alerts").first()).toEqual({ n: 0 });
  denied = true;
  await read(2);
  await read(3);
  expect(await db.prepare("SELECT check_id FROM alerts WHERE closed_at IS NULL").first()).toEqual({ check_id: "hub-gsc:silent" });
});

it("oba volitelné soubory mohou chybět, když lze potvrdit oprávnění ke čtení repozitáře", async () => {
  const { checkSilence } = await import("../src/silence");
  Object.assign(env, { GITHUB_OWNER: "demo", GITHUB_DEFINITIONS_TOKEN: "cteni" });
  const reads: string[] = [];
  vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
    reads.push((init.method ?? "GET") + " " + u);
    return new Response(null, { status: init.method === "HEAD" ? 200 : 404 });
  });
  for (const n of [0, 1]) {
    const t = new Date(+now + n * 86400_000);
    await collectDefinitions(env, t);
    await checkSilence(db, t);
  }
  expect(await db.prepare("SELECT failures,last_error,last_ok_at,last_complete_at,missing FROM sources WHERE source='hub-definitions'").first())
    .toMatchObject({ failures: 0, last_error: null, last_ok_at: null, last_complete_at: null, missing: expect.stringContaining("stack.yaml") });
  expect(await db.prepare("SELECT count(*) n FROM alerts").first()).toEqual({ n: 0 });
  expect(reads.filter(r => r.startsWith("HEAD "))).toEqual(Array(2).fill("HEAD https://api.github.com/repos/demo/demo/contents"));
});
