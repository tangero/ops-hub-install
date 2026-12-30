import { it, expect } from "vitest";
import { makeDb } from "./d1-shim";
import { runtime, Reply } from "./runtime";
import { addDays, summarize, evaluate, lastCompleteDay } from "../src/traffic";
import { FROM, GROUPS, summarizeSources } from "../src/sources";
import { syncRegistry, parseSites } from "../src/registry";
import { overview, projectDetail } from "../src/api";
import { buildDigest } from "../src/digest";

const end = "2026-03-30";
const rows = Array.from({ length: 16 }, (_, i) => ({ day: addDays(end, i - 15), value: i < 9 ? 100 : 10 }));
const channels = rows.flatMap((r) =>
  GROUPS.map((group) => ({ day: r.day, metric: FROM + group, value: group === "ai" ? r.value : 0 })),
);
it("kalendářní týden s mezerami nezapočte starší dny a nesrovnává celky za různá období", () => {
  const gap = rows.filter((_, i) => i !== 12);
  expect(summarize(gap)).toMatchObject({ day: end, days_covered: 6, last7: 60, prev7: null, change_pct: null });
  const source = summarizeSources(gap, channels)!.find((s) => s.group === "ai");
  expect(source).toMatchObject({ day: end, days_covered: 6, last7: 60, prev7: null, change_pct: null, share: 100 });
  expect(evaluate("Zdroj", gap, [])).toMatchObject({ message: expect.stringContaining("6 ze 7 dní"), value: 60 });
  expect(summarize(rows.filter((_, i) => i !== 7))).toMatchObject({
    days_covered: 7,
    last7: 70,
    prev7: null,
    change_pct: null,
  });
  expect(summarize(rows)).toMatchObject({ days_covered: 7, last7: 70, prev7: 700, change_pct: -90 });
});
it("chybějící starší rozpis neruší úplný týden, ale nesmí vyrobit údaj o změně", () => {
  const without = (i: number) => channels.filter((r) => r.day !== rows[i].day || r.metric !== FROM + "ai");
  expect(summarizeSources(rows, without(5))?.find((s) => s.group === "ai")).toMatchObject({
    last7: 70,
    prev7: null,
    change_pct: null,
  });
  expect(summarizeSources(rows, without(14))).toBeNull();
  expect(summarizeSources(rows, without(1))?.find((s) => s.group === "ai")).toMatchObject({
    last7: 70,
    prev7: 700,
    change_pct: -90,
  });
});
it("nový web se dvěma dny měření nepředstírá celý týden v e-mailu ani při vysvětlení", async () => {
  const day = new Date(end + "T09:00:00Z");
  const db = makeDb();
  await syncRegistry(db, parseSites("weby:\n  - {name: ukazka.example.org, id: web, ga4_property: '123'}"), day);
  await db.batch(
    [...rows.slice(-2).map((r) => ({ ...r, metric: "traffic.visits" })), ...channels.slice(-2 * GROUPS.length)].map(
      (r) =>
        db
          .prepare("INSERT INTO metric_daily(project_id,day,metric,value) VALUES ('web',?,?,?)")
          .bind(r.day, r.metric, r.value),
    ),
  );
  const o = await overview(db, day);
  expect(o.projects[0].traffic!.summary).toMatchObject({ days_covered: 2, last7: 20 });
  expect(o.projects[0].traffic!.sources!.find((s) => s.group === "ai")).toMatchObject({
    days_covered: 2,
    day: end,
    last7: 20,
  });
  expect((await projectDetail(db, "web", day))!.traffic_sources![0]).toMatchObject({ days_covered: 2, day: end });
  expect(buildDigest({ overview: o, checks: [], events: [] }, day).html).toContain("20 (2 ze 7 dní)");
  expect(evaluate("Zdroj", rows.slice(-2), [])).toMatchObject({
    message: expect.stringContaining("2 ze 7 dní"),
    unit: "návštěv / 2 dny",
  });
});

it("plánovač v prostředí Workers uzavře pokles Matoma až po návratu zdrojů návštěv", async () => {
  let phase = 0;
  let reads = 0;
  const other: string[] = [];
  const now = new Date();
  const to = lastCompleteDay(now, "Europe/Prague", 0);
  const dates = Array.from({ length: 20 }, (_, i) => addDays(to, i - 19));
  const read = "t".repeat(48);
  await runtime(
    "src/index.ts",
    { MATOMO_URL: "https://analytics.example.org", MATOMO_TOKEN: "jen-mistni", READ_TOKEN: read },
    async (req) => {
      const url = new URL(req.url);
      if (url.href === "https://web.example.org/") return new Reply("stránka");
      if (url.href === "https://analytics.example.org/index.php" && req.method === "POST") {
        const body = new URLSearchParams(await req.text());
        const method = body.get("method");
        if (method === "VisitsSummary.getVisits") {
          reads++;
          return Reply.json(Object.fromEntries(dates.map((d) => [d, 40])));
        }
        if (method === "Referrers.getReferrerType") {
          if (phase === 1 || phase === 2) return new Reply("přístup chybí", { status: 403 });
          return Reply.json(
            Object.fromEntries(
              dates.map((day, i) => {
                const search = phase === 0 && i >= 13 ? 5 : 30;
                return [
                  day,
                  [
                    { referrer_type: 2, nb_visits: search },
                    { referrer_type: 1, nb_visits: 40 - search },
                  ],
                ];
              }),
            ),
          );
        }
        if (method?.startsWith("Referrers.")) return Reply.json([]);
      }
      other.push(url.hostname);
      return new Reply("", { status: 404 });
    },
    async (mf, db) => {
      await syncRegistry(db, parseSites("weby:\n  - {name: web.example.org, id: web, matomo_site_id: 7}"), now);
      await db
        .prepare("INSERT INTO hub_jobs(job,last_run_at,last_ok) VALUES('registry',?,1)")
        .bind(now.toISOString())
        .run();
      const worker = await mf.getWorker();
      for (phase = 0; phase < 4; phase++) {
        await db.prepare("UPDATE hub_jobs SET last_run_at='2000-01-01T00:00:00.000Z' WHERE job='matomo'").run();
        expect((await worker.scheduled({ cron: "*/15 * * * *" })).outcome).toBe("ok");
        expect(reads).toBe(phase + 1);
        const response = await mf.dispatchFetch("https://hub.example.org/v1/projects/web", {
          headers: { authorization: "Bearer " + read },
        });
        expect(response.status).toBe(200);
        const result = (await response.json()) as {
          checks: { check_id: string; state: string }[];
          traffic_sources: unknown;
        };
        expect(result.checks.find((c) => c.check_id === "traffic.visits")?.state).toBe(
          ["warn", "unknown", "unknown", "ok"][phase],
        );
        expect(result.traffic_sources === null).toBe(phase === 1 || phase === 2);
        const active = await db
          .prepare("SELECT count(*) n FROM findings WHERE check_id='traffic.visits' AND closed_at IS NULL")
          .first();
        expect(active).toEqual({ n: phase < 3 ? 1 : 0 });
      }
      expect(other).toEqual([]);
      expect(
        await db
          .prepare(
            "SELECT event FROM finding_events WHERE finding_id=(SELECT id FROM findings WHERE check_id='traffic.visits') ORDER BY id",
          )
          .all<{ event: string }>()
          .then((r) => r.results.map((e) => e.event)),
      ).toEqual(["new", "gap", "verified"]);
    },
  );
}, 25000);
