import { it, expect, vi, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { parseSites, syncRegistry, webScopes, pathConstraints } from "../src/registry";
import { runAiConnector, summarizeAi } from "../src/ai";
import { applyReport } from "../src/report";
import { metricTrend } from "../src/metrics";
import { activeFindings } from "../src/findings";
import { overview } from "../src/api";
const now = new Date("2026-12-29T04:05:06Z");
const base = {
  name: "example.org",
  url: "https://example.org/",
  id: "main",
  ga4_property: 14,
  gsc_property: "sc-domain:example.org",
};
const child = { name: "form", id: "form", url: "https://www.example.org/form/" };
const sites = (...weby: unknown[]) => parseSites(JSON.stringify({ weby }));
afterEach(() => vi.unstubAllGlobals());

it("oddělí část hostu včetně URL bez koncového lomítka, neplete /form s /format a vynechá vnořené projekty", () => {
  const scopes = webScopes(sites(base, child, { ...child, id: "reports", url: "https://example.org/form/moje_data/" }));
  const matches = (f: any, p: string): boolean =>
    (!f.OR || f.OR.some((v: any) => matches(v, p))) &&
    (!f.clientRequestPath || p === f.clientRequestPath) &&
    (!f.clientRequestPath_lt || p < f.clientRequestPath_lt) &&
    (!f.clientRequestPath_geq || p >= f.clientRequestPath_geq) &&
    p !== f.clientRequestPath_neq;
  for (const [p, expected] of [
    ["/", "main"],
    ["/form", "form"],
    ["/form/", "form"],
    ["/format", "main"],
    ["/form/1", "form"],
    ["/form/moje_data", "reports"],
    ["/form/moje_data/a", "reports"],
    ["/form/mojexdata/", "form"],
    ["/form2/", "main"],
  ]) {
    expect(
      [...scopes].filter(([, scope]) => pathConstraints(scope).every((f) => matches(f, p))).map(([id]) => id),
    ).toEqual([expected]);
  }
  const invalid = webScopes([base, { ...base, id: "duplicate" }]);
  expect(() => pathConstraints(invalid.get("main")!)).toThrow();
});

it("při přidání podprojektu oddělí historii obou rozsahů a zapíše požadavek na nový běh", async () => {
  const db = makeDb();
  await syncRegistry(db, sites(base), now);
  for (const metric of ["traffic.visits", "gsc.clicks", "ai.reads.training", "bots.readers"])
    await db.prepare("INSERT INTO metric_daily VALUES('main',?,'2026-12-28',800)").bind(metric).run();
  await db.prepare("INSERT INTO hub_jobs(job,last_run_at,last_ok)VALUES('ai',?,1)").bind(now.toISOString()).run();
  await syncRegistry(db, sites(base, child), now);
  expect((await metricTrend(db, "main", "ai.reads.training", 7)).points).toHaveLength(0);
  expect(await db.prepare("SELECT origin,metric,value FROM metric_archive").first()).toEqual({
    origin: base.url,
    metric: "ai.reads.training",
    value: 800,
  });
  expect(await db.prepare("SELECT last_ok FROM hub_jobs WHERE job='ai'").first()).toEqual({ last_ok: 0 });
  await db.prepare("INSERT INTO metric_daily VALUES('main','ai.reads.training','2026-12-28',200)").run();
  await syncRegistry(db, sites({ ...base, name: "Nový název" }, child), now);
  expect((await metricTrend(db, "main", "ai.reads.training", 7)).points[0].value).toBe(200);
  expect((await db.prepare("SELECT * FROM metric_archive").all()).results).toHaveLength(1);
  await applyReport(
    db,
    {
      project: "main",
      source: "hub-ga4",
      schema: "ops-hub/report@1",
      checks: [{ id: "traffic.visits", state: "warn", message: "Propad dřívějšího měření" }],
    },
    now,
    360,
  );
  expect(await activeFindings(db)).toHaveLength(1);
  await syncRegistry(
    db,
    sites({ ...base, ga4_property: undefined, matomo_site_id: 4, gsc_property: "https://example.org/" }, child),
    now,
  );
  expect(await activeFindings(db)).toHaveLength(0);
  expect(await db.prepare("SELECT event,closed_at FROM findings").first()).toEqual({
    event: "archived",
    closed_at: null,
  });
  expect((await metricTrend(db, "main", "traffic.visits", 7)).points).toEqual([]);
  expect(
    (await db.prepare("SELECT origin FROM metric_archive ORDER BY origin").all()).results.map((r: any) => r.origin),
  ).toEqual(["ga4:14", "gsc:sc-domain:example.org", base.url]);
  expect((await db.prepare("SELECT metric FROM metric_daily ORDER BY metric").all()).results).toEqual([
    { metric: "ai.reads.training" },
    { metric: "bots.readers" },
  ]);
});

it.each([false, true])(
  "všechny dotazy včetně ověření původu dodržují rozsah a vynechaný den nezaloží trend (oddělené dotazy %s)",
  async (split) => {
    const db = makeDb();
    await syncRegistry(db, sites(base, child), now);
    const seen: any[] = [];
    vi.stubGlobal("fetch", async (u: string, i?: RequestInit) => {
      if (u.includes("/zones?")) return Response.json({ success: true, result: [{ id: "z", name: "example.org" }] });
      if (!u.endsWith("/graphql")) return new Response("", { status: 404 });
      const v = JSON.parse(String(i?.body)).variables;
      seen.push(v);
      if (split && v.total && v.ips) return Response.json({ errors: [{ message: "forbidden dimension" }] });
      const x = v.total?.AND?.[0]?.OR?.[0]?.clientRequestPath === "/form" ? 12 : 45;
      return Response.json({
        data: {
          viewer: {
            zones: [
              {
                total: [{ count: 500 }],
                all: [
                  { count: x - 1, confidence: { count: { sampleSize: x - 1 } }, dimensions: { date: "2026-12-28", userAgent: "GPTBot", edgeResponseStatus: 200 } },
                  { count: 1, confidence: { count: { sampleSize: 1 } }, dimensions: { date: "2026-12-28", userAgent: "ChatGPT-User", edgeResponseStatus: 200 } },
                ],
                probes: [],
                ...(v.paths && { paths: [] }),
                ...(v.ips && { ips: [], scans: [] }),
              },
            ],
          },
        },
      });
    });
    await runAiConnector(db, "x", now);
    const fields = ["all", "ips", "paths", "probes", "scans", "total"];
    const selections = seen
      .map((v) =>
        Object.keys(v)
          .filter((k) => k !== "zone")
          .sort()
          .join(","),
      )
      .sort();
    const expected = split ? [fields.join(","), "all,probes,total", "ips,scans", "paths"] : [fields.join(",")];
    expect(selections).toEqual([...expected, ...expected].sort());
    for (const parameters of seen)
      for (const [k, v] of Object.entries(parameters)) {
        if (k === "zone") continue;
        expect((v as any).clientRequestPath_neq).toBe("/robots.txt");
        expect(JSON.stringify((v as any).AND)).toContain("/form");
        if (["scans", "probes"].includes(k)) expect((v as any).AND).toHaveLength(3);
      }
    const rows = (await overview(db, now)).projects;
    expect(rows.find((p) => p.id === "form")?.ai?.last7).toBe(12);
    expect(rows.find((p) => p.id === "main")?.ai?.last7).toBe(45);
    const m = (await db.prepare("SELECT * FROM metric_daily WHERE project_id='form' AND day!='2026-12-26'").all())
      .results;
    expect(summarizeAi(m as any)).toBeNull();
  },
);
