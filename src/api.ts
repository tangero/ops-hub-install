import { GSC_SOURCE, searchDetails, type SearchKind } from "./gsc";
import { guidance } from "./guidance";
import { AI_AREA, summarizeAi } from "./ai";
import { BOT_DAYS, summarizeBots } from "./bots";
import { FROM, summarizeSources } from "./sources";
import { VISITS, addDays, summarize, type DayValue } from "./traffic";
import { groupQueries, groupSites } from "./groups";
import { reviewIndex, reviewQuery } from "./review-counts";
import { SEVERITY, worst, type CheckDetail, type CheckState } from "./types";

interface ProjectRow {
  breakdown_missing?: number;
  scope: "web"|"account";
  id: string; name: string; repo: string | null; level: number; tier: string;
  url: string | null; admin_url: string | null; ga4_property: string | null; matomo_site_id: string | null;
}
interface CheckRow {
  defined:number;
  project_id: string; check_id: string; source: string; area: string | null; state: CheckState;
  value: number | null; unit: string | null; message: string | null; link: string | null;
  observed_at: string; changed_at: string; details: string | null;
}

interface MetricRow { project_id: string; metric: string; day: string; value: number }

interface Problem { check_id: string; area: string; state: CheckState; message: string | null }

/** Matice projekty × oblasti: v buňce nejhorší stav a počet kontrol (SPEC §7). */
export async function overview(db: D1Database, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const [projects, checks, alerts, jobs, traffic, bots, from, ai, decisions, groupNames, groupMembers] = await db.batch([
    db.prepare(`SELECT id, scope, name, repo, level, tier, url, admin_url, ga4_property, matomo_site_id,
      EXISTS(SELECT 1 FROM sources s WHERE s.project_id=p.id AND s.source=CASE
        WHEN p.ga4_property IS NOT NULL THEN 'hub-ga4' WHEN p.matomo_site_id IS NOT NULL THEN 'hub-matomo' END
        AND (s.last_error IS NOT NULL OR coalesce(s.missing,'')<>'')) breakdown_missing
      FROM projects p WHERE active = 1 ORDER BY level DESC, id`),
    db.prepare("SELECT project_id, check_id, area, state, message, value FROM enabled_checks WHERE project_id IN (SELECT id FROM projects WHERE active=1) ORDER BY project_id, check_id"),
    db.prepare("SELECT project_id, COUNT(*) AS n FROM enabled_alerts WHERE closed_at IS NULL GROUP BY project_id"),
    db.prepare("SELECT job, last_run_at, last_ok, last_message FROM hub_jobs ORDER BY job"),
    // Přes projects, aby se použil primární klíč a nečetla celá historie.
    db.prepare(
      `SELECT m.project_id, m.day, m.value FROM projects p
       JOIN metric_daily m ON m.project_id = p.id AND m.metric = ? AND m.day >= ?
       WHERE p.active = 1 ORDER BY m.project_id, m.day`,
    ).bind(VISITS, addDays(today, -31)),
    db.prepare(
      `SELECT m.project_id, m.metric, m.day, m.value FROM projects p
       JOIN metric_daily m ON m.project_id = p.id AND m.metric >= 'bots.' AND m.metric < 'bots/' AND m.day >= ?
       WHERE p.active = 1`,
    ).bind(addDays(today, 1 - BOT_DAYS)),
    // Dva týdny před posledním úplným dnem stačí na podíl i změnu.
    db.prepare(
      `SELECT m.project_id, m.metric, m.day, m.value FROM projects p
       JOIN metric_daily m ON m.project_id = p.id AND m.metric >= 'traffic.from.' AND m.metric < 'traffic.from/' AND m.day >= ?
       WHERE p.active = 1`,
    ).bind(addDays(today, -17)),
    db.prepare(
      `SELECT m.project_id, m.metric, m.day, m.value FROM projects p
       JOIN metric_daily m ON m.project_id = p.id AND m.metric >= 'ai.' AND m.metric < 'ai/' AND m.day >= ?
       WHERE p.active = 1`,
    ).bind(addDays(today, -17)),
    reviewQuery(db),
    ...groupQueries(db),
  ]);
  const { groups, placements } = groupSites(
    (projects.results as unknown as ProjectRow[]).filter((p) => p.scope === "web"),
    groupNames.results as unknown as Parameters<typeof groupSites>[1],
    groupMembers.results as unknown as Parameters<typeof groupSites>[2],
  );
  const byProject = new Map<string, Map<string, CheckState[]>>();
  const areas = new Set<string>();
  const problems = new Map<string, Problem[]>();
  const review = reviewIndex(decisions);
  for (const c of checks.results as Pick<CheckRow, "project_id" | "check_id" | "area" | "state" | "message" | "value">[]) {
    const area = c.area ?? "jiné";
    areas.add(area);
    const m = byProject.get(c.project_id) ?? new Map<string, CheckState[]>();
    m.set(area, [...(m.get(area) ?? []), c.state]);
    byProject.set(c.project_id, m);
    if (c.state !== "ok") {
      problems.set(c.project_id, [...(problems.get(c.project_id) ?? []), { check_id: c.check_id, area, state: c.state, message: c.message }]);
    }
  }
  const openAlerts = new Map((alerts.results as { project_id: string; n: number }[]).map((a) => [a.project_id, a.n]));
  const series = new Map<string, DayValue[]>();
  for (const { project_id, day, value } of traffic.results as { project_id: string; day: string; value: number }[]) {
    series.set(project_id, [...(series.get(project_id) ?? []), { day, value }]);
  }
  const botRows = new Map<string, MetricRow[]>();
  for (const r of bots.results as unknown as MetricRow[]) botRows.set(r.project_id, [...(botRows.get(r.project_id) ?? []), r]);
  const fromRows = new Map<string, MetricRow[]>();
  for (const r of from.results as unknown as MetricRow[]) fromRows.set(r.project_id, [...(fromRows.get(r.project_id) ?? []), r]);
  const aiRows = new Map<string, MetricRow[]>();
  for (const r of ai.results as unknown as MetricRow[]) aiRows.set(r.project_id, [...(aiRows.get(r.project_id) ?? []), r]);
  return {
    generated_at: now.toISOString(),
    areas: [...areas].sort(),
    // Jen skupiny s aspoň dvěma hlídanými weby, web na svou ukazuje v `group`.
    groups,
    projects: (projects.results as unknown as ProjectRow[]).map(({ ga4_property, matomo_site_id, breakdown_missing, ...p }) => {
      const days = series.get(p.id) ?? [];
      const m = byProject.get(p.id) ?? new Map();
      const cells: Record<string, { state: CheckState; count: number }> = {};
      for (const [area, states] of m) cells[area] = { state: worst(states), count: states.length };
      return {
        ...p,
        ...(placements.get(p.id) ?? { group: null, group_manual: false }),
        state: m.size ? worst([...m.values()].flat()) : "unknown",
        reporting: m.size > 0,
        open_alerts: openAlerts.get(p.id) ?? 0,
        ...(review.get(p.id) ?? {to_review:0,open_advisories:0}),
        cells,
        // Vše mimo ok, nejhorší první, aby stránka řekla důvod hned u stavu.
        problems: (problems.get(p.id) ?? []).sort((a, b) => SEVERITY[b.state] - SEVERITY[a.state]),
        // null = web se neměří; summary null = měří se, ale data ještě nejsou.
        traffic: ga4_property || matomo_site_id ? { provider: ga4_property ? "GA4" : "Matomo", summary: summarize(days), days: days.slice(-30),
          // null = zdroje se zatím nenačetly.
          sources: breakdown_missing ? null : summarizeSources(days.slice(-14), fromRows.get(p.id) ?? [])?.map(({ days: _, ...s }) => s) ?? null } : null,
        // null = web o robotech nic neposílá.
        bots: summarizeBots(botRows.get(p.id) ?? []),
        // null = web nejde přes Cloudflare nebo se ještě nenačetl.
        ai: cells[AI_AREA] ? withoutDays(summarizeAi(aiRows.get(p.id) ?? [])) : null,
      };
    }),
    hub_jobs: jobs.results as { job: string; last_run_at: string; last_ok: number; last_message: string | null }[],
  };
}

const withoutDays = (s: ReturnType<typeof summarizeAi>) => s && { ...s, purposes: s.purposes.map(({ days: _, ...p }) => p) };

export async function projectDetail(db: D1Database, id: string, now = new Date(), definitionKey:string|null = null, kinds: SearchKind[] = []) {
  const row = await db.prepare(
    "SELECT id,scope,name,repo,level,tier,url,admin_url,ga4_property,matomo_site_id FROM projects WHERE id=? AND active=1",
  ).bind(id).first<ProjectRow>();
  if (!row) return null;
  const { ga4_property, matomo_site_id, ...project } = row;
  const [checks, sources, alerts, events, bots, traffic, ai, described, decisions, jobs] = await db.batch([
    db.prepare("SELECT project_id,check_id,source,area,state,value,unit,message,link,defined,observed_at,changed_at,details FROM enabled_checks WHERE project_id = ? ORDER BY area, check_id").bind(id),
    db.prepare("SELECT source, interval_min, last_seen_at, last_sample_at, last_error, missing FROM sources WHERE project_id = ? ORDER BY source").bind(id),
    db.prepare("SELECT id,project_id,check_id,opened_at,closed_at,muted_until,message FROM enabled_alerts WHERE project_id = ? AND closed_at IS NULL ORDER BY opened_at").bind(id),
    db.prepare("SELECT check_id, from_state, to_state, at, message FROM check_events WHERE project_id = ? ORDER BY at DESC LIMIT 50").bind(id),
    db.prepare("SELECT metric, day, value FROM metric_daily WHERE project_id = ? AND metric >= 'bots.' AND metric < 'bots/' AND day >= ?")
      .bind(id, addDays(now.toISOString().slice(0, 10), 1 - BOT_DAYS)),
    db.prepare("SELECT metric, day, value FROM metric_daily WHERE project_id = ? AND metric >= 'traffic.' AND metric < 'traffic/' AND day >= ? ORDER BY day")
      .bind(id, addDays(now.toISOString().slice(0, 10), -31)),
    db.prepare("SELECT metric, day, value FROM metric_daily WHERE project_id = ? AND metric >= 'ai.' AND metric < 'ai/' AND day >= ?")
      .bind(id, addDays(now.toISOString().slice(0, 10), -31)),
    db.prepare(`SELECT 1 FROM definitions WHERE project_id=? AND owner IS NOT NULL AND monitors_at=checked_at
       AND checked_at>=? AND NOT EXISTS(SELECT 1 FROM paused_sources WHERE source='hub-definitions')
       AND (? IS NULL OR EXISTS (SELECT 1 FROM definition_scope WHERE id=1 AND selection=?))`)
      .bind(id,new Date(+now-48*3600_000).toISOString(),definitionKey,definitionKey),
    reviewQuery(db,id),
    db.prepare("SELECT id,name FROM watched_jobs WHERE project_id=?").bind(id),
  ]);
  // Úloha má v hubu jen náhodné id, člověku patří její název.
  const titles = new Map((jobs.results as { id: string; name: string }[]).map((j) => [j.id, `Úloha „${j.name}“`]));
  const search = kinds.length && (checks.results as unknown as CheckRow[]).some(c => c.source === GSC_SOURCE)
    ? await searchDetails(db, id, kinds, now) : [];
  const metrics = traffic.results as unknown as MetricRow[];
  const provider = ga4_property ? "hub-ga4" : matomo_site_id ? "hub-matomo" : null;
  const partial = (sources.results as {source:string;last_error:string|null;missing:string|null}[]).some(s=>s.source===provider && (s.last_error||s.missing));
  const visits = metrics.filter((m) => m.metric === VISITS).map(({ day, value }) => ({ day, value })).slice(-30);
  return {
    project,
    ...(reviewIndex(decisions).get(id) ?? {to_review:0, open_advisories:0}),
    checks: (checks.results as unknown as CheckRow[]).map((c) => ({
      ...c, title: titles.get(c.check_id.replace(/:silent$/, "")), defined:described.results.length && !c.source.startsWith("hub-") && c.source!=="hub" ? c.defined : null, guidance:guidance(c.check_id), area: c.area ?? "jiné",
      details: c.source === GSC_SOURCE ? search : c.details ? (JSON.parse(c.details) as CheckDetail[]) : [],
    })),
    sources: (sources.results as { source: string }[]).map((s) => ({ ...s, title: titles.get(s.source) })),
    open_alerts: alerts.results,
    recent_events: events.results,
    bots: summarizeBots(bots.results as unknown as MetricRow[]),
    ai: (checks.results as unknown as CheckRow[]).some((c) => c.area === AI_AREA) ? summarizeAi(ai.results as unknown as MetricRow[]) : null,
    traffic_sources: partial ? null : summarizeSources(visits, metrics.filter((m) => m.metric.startsWith(FROM))),
  };
}

export async function listAlerts(db: D1Database, openOnly: boolean) {
  const select = `SELECT a.id,a.project_id,a.check_id,a.opened_at,a.closed_at,a.muted_until,a.message
    FROM enabled_alerts a JOIN projects p ON p.id=a.project_id AND p.active=1`;
  const sql = select + (openOnly
    ? " WHERE a.closed_at IS NULL ORDER BY a.opened_at DESC"
    : " ORDER BY a.opened_at DESC LIMIT 200");
  return (await db.prepare(sql).all()).results;
}
