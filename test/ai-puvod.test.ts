import { afterEach, describe, it, vi, expect } from "vitest";
import { runtime, Reply } from "./runtime";
import { summary } from "./summary-fixture";
import { makeDb } from "./d1-shim";
import { runAiConnector } from "../src/ai";
import { projectDetail } from "../src/api";
import { syncRegistry, parseSites } from "../src/registry";

const now = new Date("2026-12-30T06:00:00Z");
const member = "192.0.2.1";
const other = "203.0.113.12";
const bot = "GPTBot";
const agent = (name: string, count: number, clientIp: string) => ({ count, dimensions: { userAgent: name, clientIp } });
const response = (data: unknown) => Response.json({ data: { viewer: { zones: [data] } } });
async function read({
  groups = [agent(bot, 90, member), agent(bot, 10, other)],
  probes = [],
  aliases = [bot],
  prefixes = [{ ipv4Prefix: "192.0.2.0/24" }],
  denied = false,
  omitList = false,
  redirected = false,
  extraProbe = false,
  reads = 100,
}: {
  groups?: unknown[];
  probes?: unknown[];
  aliases?: string[];
  prefixes?: unknown[];
  denied?: boolean;
  omitList?: boolean;
  redirected?: boolean;
  extraProbe?: boolean;
  reads?: number;
} = {}) {
  const db = makeDb();
  await syncRegistry(db, parseSites("weby:\n  - name: example.org\n    id: demo"), now);
  const external = new Set<string>();
  const calls = vi.fn(async (url: string, init: RequestInit) => {
    if (url.includes("/zones?")) return Response.json({ success: true, result: [{ name: "example.org", id: "z" }] });
    if (url.endsWith("/graphql")) {
      const { variables } = JSON.parse(String(init.body));
      if (variables.ips && denied) return new Response(null, { status: 403 });
      return response({
        ...(variables.ips ? { ips: groups, scans: probes } : {}),
        ...(variables.paths ? { paths: extraProbe ? [null] : [] } : {}),
        total: [{ count: 5000, confidence: { count: { sampleSize: 5000 } } }],
        probes: [],
        all: aliases.map((userAgent) => ({
          count: reads,
          confidence: { count: { sampleSize: reads } },
          dimensions: { date: "2026-12-29", userAgent, edgeResponseStatus: 200 },
        })),
      });
    }
    external.add(url);
    if (redirected) return new Response(null, { status: 302, headers: { location: "https://example.net" } });
    if (omitList) return new Response(null, { status: 503 });
    return Response.json({ prefixes });
  });
  vi.stubGlobal("fetch", calls);
  await runAiConnector(db, "private-header", now);
  const d = await projectDetail(db, "demo", now);
  const src = await db
    .prepare("SELECT missing,first_result FROM sources WHERE project_id='demo' AND source='hub-ai'")
    .first<{ missing: string | null; first_result: string }>();
  const saved = JSON.stringify(
    (
      await db.batch(
        ["checks_current", "sources", "check_events", "findings", "metric_daily"].map((t) =>
          db.prepare("SELECT * FROM " + t),
        ),
      )
    ).map((q) => q.results),
  );
  expect(saved).not.toContain(member);
  expect(saved).not.toContain(other);
  expect(saved).not.toContain("private-header");
  return {
    src,
    lines: d!.checks[0].details.flatMap((x) => x.lines).join("\n"),
    state: d!.checks[0].state,
    external,
    calls,
    source: d!.ai,
  };
}
afterEach(() => vi.unstubAllGlobals());

describe("Původ požadavků AI robotů", () => {
  it("ukazuje doložený podíl z odpovědí 2xx, neukládá jednotlivé adresy", async () => {
    const r = await read();
    expect(r.lines).toContain("shoda adres 90/100 (90 %)");
    expect(r.src?.first_result).toBe("ok");
    expect(r.source?.last7).toBe(100);
    for (const [url, opts] of r.calls.mock.calls)
      if (r.external.has(url)) {
        expect(opts.redirect).toBe("manual");
        expect(opts.headers).toBeUndefined();
      }
  });
  it("rozlišuje shodu v minulém týdnu a počet zpřístupněných požadavků", async () => {
    const r = await read({ groups: [agent(bot, 90, member), agent(bot, 12, other)], probes: [agent(bot, 2, other)] });
    expect(r.lines).toContain("90/100");
    const q = await read({ groups: [agent(bot, 73, other)] });
    expect(q.lines).toContain("0/73 (0 %)");
    expect(q.lines).toContain("GPTBot: 100");
  });
  it("započte provoz i za původním stropem a zamlčí podíl při vyčerpání rozsahu", async () => {
    const group = (i: number) => agent(bot, 1, i < 500 ? "192.0.2." + (1 + (i % 254)) : other);
    const request = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        ...group(i),
        dimensions: { ...group(i).dimensions, userAgent: bot + "/" + i },
      }));
    const ok = await read({ groups: request(1000) });
    expect(ok.lines).toContain("500/1000 (50 %)");
    const large = await read({ groups: request(5000) });
    expect(large.state).toBe("ok");
    expect(large.src?.first_result).toBe("partial");
    expect(large.src?.missing).toContain("limit");
    expect(large.lines).not.toMatch(/shoda adres \d/);
    expect(large.lines).toContain("původ nelze ověřit");
  });
  it.each([
    { denied: true },
    { omitList: true },
    { redirected: true },
    { groups: [] },
    { groups: [null] },
    { groups: [agent(bot, 1, ""), agent(bot, 99, member)] },
    { groups: [agent(bot, 100, "0.0.0.0")] },
    { groups: [agent(bot, 101, "::")] },
    { prefixes: [{ ipv4Prefix: "192.0.2.0/24" }, { ipv4Prefix: "špatně" }] },
    { prefixes: [{ ipv4Prefix: "0.0.0.0/0" }] },
    { prefixes: [{ ipv4Prefix: "192.0.2.0/24" }, { ipv4Prefix: "2001:db8::/32" }] },
    { prefixes: [{ ipv4Prefix: "192.0.2.0/24", ipv6Prefix: "2001:db8::/32" }] },
  ])("neúplný původ číslo nepotvrdí, počty zůstanou v přehledu č. %#", async (input) => {
    const r = await read(input);
    expect(r.state).toBe("ok");
    expect(r.source?.last7).toBe(100);
    expect(r.src?.first_result).toBe("partial");
    expect(r.src?.missing).toMatch(/původ|adres/);
    expect(r.lines).toContain("původ nelze ověřit");
    expect(r.lines).not.toMatch(/shoda adres \d/);
  });
  it("robot s pár návštěvami, který z rozpisu adres vypadl, není mezera v měření", async () => {
    const few = await read({ groups: [], reads: 5 });
    expect(few.src?.first_result).toBe("ok");
    expect(few.lines).toContain("GPTBot: 5, původ nelze ověřit");
    expect((await read({ groups: [], reads: 50 })).src?.first_result).toBe("partial");
    // Nedostupný seznam adres mezerou zůstává i u malého počtu.
    expect((await read({ omitList: true, reads: 5 })).src?.missing).toContain("seznam adres");
  });
  it("robot bez podporovaného seznamu zůstává rozpoznán podle jména", async () => {
    const r = await read({ groups: [], aliases: ["Bytespider"] });
    expect(r.src?.first_result).toBe("ok");
    expect(r.lines).toContain("Bytespider: 100, jen podle jména");
    expect(r.external.size).toBe(0);
  });
  it("zachová počet při nečitelném doplňkovém rozpisu cest", async () => {
    const r = await read({ aliases: ["ChatGPT-User"], extraProbe: true });
    expect(r.src?.missing).toContain("navštívené stránky");
    expect(r.source?.last7).toBe(100);
    expect(r.state).toBe("ok");
  });
  it("ověřuje i příslušné další seznamy IPv4 a IPv6", async () => {
    const names = ["MistralAI-User", "DuckAssistBot", "CCBot", "Applebot", "Amzn-SearchBot", "Amazonbot"];
    const r = await read({
      aliases: names,
      groups: names.map((n) => agent(n, 100, "2001:db8:0:1::11")),
      prefixes: [{ ipv6Prefix: "2001:db8::/32" }],
    });
    for (const name of names) expect(r.lines).toContain(name + ": 100, shoda adres 100/100 (100 %)");
    expect(r.src?.first_result).toBe("ok");
    expect(r.external.size).toBe(6);
    expect(r.calls.mock.calls.filter(([url]) => url.endsWith("/graphql"))).toHaveLength(1);
  });
});

it("ve Workers spojí šest výběrů na web a přes více webů přečte společný seznam adres pouze jednou", async () => {
  const network: string[] = [];
  const unknown: string[] = [];
  let leaks = 0,
    combined = 0;
  await runtime(
    "src/index.ts",
    {
      REGISTRY_REPO: "owner/registry",
      REGISTRY_PATH: "inventory.yml",
      CF_ANALYTICS_TOKEN: "testovy-pristup-do-cloudflare",
    },
    async (req) => {
      const u = new URL(req.url);
      if (u.host === "api.github.com")
        return u.pathname.endsWith("/summary.json")
          ? Reply.json(summary())
          : new Reply("tier1:\n  - name: a.example.org\n  - name: b.example.org\n");
      if (req.headers.has("authorization") && u.hostname !== "api.cloudflare.com") leaks++;
      if (["a.example.org", "b.example.org"].includes(u.hostname)) return new Reply("ok");
      if (u.pathname.endsWith("/tokens/verify")) return Reply.json({ success: true, result: { status: "active" } });
      network.push(u.hostname + u.pathname);
      if (u.hostname === "api.cloudflare.com" && u.pathname.endsWith("/zones"))
        return Reply.json({ success: true, result: [{ name: "example.org", id: "z" }] });
      if (u.hostname === "api.cloudflare.com" && u.pathname.endsWith("/graphql")) {
        const { variables } = (await req.json()) as { variables: Record<string, { date_leq: string }> };
        if (
          ["total", "all", "probes", "ips", "scans", "paths"].every(
            (key) => variables[key]?.date_leq === variables.total.date_leq,
          )
        )
          combined++;
        const n = 3600;
        const zone = {
          total: [{ count: n }],
          all: [
            {
              count: n,
              confidence: { count: { sampleSize: n } },
              dimensions: { date: variables.total.date_leq, edgeResponseStatus: 200, userAgent: "Claude-User" },
            },
          ],
          probes: [],
          ips: Array.from({ length: n }, (_, i) => agent("Claude-User/" + i, 1, i % 10 === 0 ? other : member)),
          scans: [],
          paths: [{ count: 17, dimensions: { clientRequestPath: "/clanek" } }],
        };
        return Reply.json({ data: { viewer: { zones: [zone] } } });
      }
      if (u.hostname === "claude.com" && u.pathname === "/crawling/bots.json")
        return Reply.json({ prefixes: [{ ipv4Prefix: "192.0.2.0/24" }] });
      unknown.push(u.hostname);
      return new Reply(null, { status: 401 });
    },
    async (mf, db) => {
      const w = await mf.getWorker();
      expect((await w.scheduled({ cron: "*/15 * * * *" })).outcome).toBe("ok");
      expect(unknown).toEqual([]);
      expect(leaks).toBe(0);
      expect(network).toHaveLength(4);
      expect(combined).toBe(2);
      const rows = (
        await db
          .prepare("SELECT value,details FROM checks_current WHERE check_id='ai.roboti'")
          .all<{ value: number; details: string }>()
      ).results;
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.value).toBe(3600);
        expect(row.details).toContain("3240/3600 (90 %)");
        expect(row.details).not.toContain(member);
        expect(row.details).not.toContain(other);
        expect(row.details).toContain("/clanek");
      }
    },
  );
}, 30000);
