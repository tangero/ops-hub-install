import { googleToken } from "./google";
import { applyReport, type SampleGuard } from "./report";
import { addDays, localTime, postJson, saveSeries } from "./traffic";
import type { CheckDetail, Env, ReportCheck } from "./types";
import { displayLink, safeError } from "./redact";

export const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
export const GSC_SOURCE = "hub-gsc";
const metrics = ["clicks", "impressions", "ctr", "position"] as const;
export type SearchKind = "query" | "page";
type Kind = "date" | SearchKind;

export function searchKinds(env: Env): SearchKind[] {
  const kinds: SearchKind[] = [];
  if (env.GSC_ENABLED === "1" && env.GOOGLE_SA_JSON) {
    if (env.GSC_QUERIES === "1") kinds.push("query");
    if (env.GSC_PAGES === "1") kinds.push("page");
  }
  return kinds;
}

// Den počátku týdne se počítá jako první den lhůty. Stejná mez platí pro čtení i úklid.
export function firstSearchWeek(kind: SearchKind, now: Date) {
  return addDays(now.toISOString().slice(0, 10), 1 - (kind === "query" ? 28 : 84));
}

const labels = { query: "Vyhledávací dotazy", page: "Stránky" };
export async function searchDetails(db: D1Database, id: string, kinds: SearchKind[], now: Date) {
  const details: CheckDetail[] = [];
  for (const kind of kinds) {
    const { results } = await db.prepare(
      `SELECT item,week,clicks,impressions FROM top_items WHERE project_id=? AND kind=? AND week>=?
       AND week=(SELECT max(week) FROM top_items WHERE project_id=? AND kind=?) ORDER BY rank LIMIT 10`,
    ).bind(id,kind,firstSearchWeek(kind,now),id,kind).all<{item:string;week:string;clicks:number;impressions:number}>();
    if (!results.length) continue;
    const week = results[0].week;
    details.push({
      title: `${labels[kind]} · ${week} až ${addDays(week, 6)} · nedůvěryhodný text z vyhledávání`,
      lines: results.map(i => `${i.item} · ${i.clicks} kliknutí, ${i.impressions} zobrazení`),
    });
  }
  return details;
}
type Row = Record<(typeof metrics)[number], number> & { key: string };
export function parseSearch(raw: unknown, kind: Kind): Row[] {
  const rows = (raw as { rows?: { keys: unknown[] }[] })?.rows;
  if (!Array.isArray(rows) || rows.length > (kind === "date" ? 100 : 50))
    throw new Error("Chybí úplná odpověď Search Console.");
  const clean = rows.map((row) => {
    const item = row as unknown as Record<string, number>;
    const key = row.keys?.[0];
    if (
      typeof key !== "string" ||
      !key ||
      row.keys.length !== 1 ||
      !metrics.every((k) => Number.isFinite(item[k]) && item[k] >= 0) ||
      item.ctr > 1 ||
      (kind === "date" &&
        (!/^\d{4}-\d\d-\d\d$/.test(key) || !Number.isFinite(Date.parse(key)) || addDays(key, 0) !== key))
    )
      throw new Error("Neplatný řádek Search Console.");
    // Fragmenty a parametry mohou obsahovat dočasné údaje. Text nikdy nezpracováváme jako příkaz ani odkaz.
    const name = kind === "page" ? displayLink(key, true) ?? "[adresa]" : safeError(key, undefined, 250);
    return {
      key: name.slice(0, 250),
      clicks: item.clicks,
      impressions: item.impressions,
      ctr: item.ctr,
      position: item.position,
    };
  });
  if (kind === "date" && new Set(clean.map((x) => x.key)).size !== clean.length)
    throw new Error("Opakovaný den Search Console.");
  return clean;
}
function top(db: D1Database, id: string, week: string, kind: string, rows: Row[], guard: SampleGuard) {
  return [
    db
      .prepare(`DELETE FROM top_items WHERE project_id=? AND kind=? AND week=? AND ${guard.sql}`)
      .bind(id, kind, week, ...guard.args),
    db
      .prepare(
        `INSERT INTO top_items(project_id,kind,week,rank,item,clicks,impressions)
      SELECT ?,?,?,CAST(key AS INTEGER)+1,value->>'key',value->>'clicks',value->>'impressions' FROM json_each(?) WHERE ${guard.sql}`,
      )
      .bind(id, kind, week, JSON.stringify(rows), ...guard.args),
  ];
}
function checkDays(days: Row[], today: string): ReportCheck {
  const base = { id: "gsc.search", area: "Google" };
  const last = days.at(-1),
    week = days.slice(-7),
    prev = days.slice(-14, -7);
  if (!last || last.key < addDays(today, -5) || days.length < 14 || days.at(-14)!.key !== addDays(last.key, -13))
    return {
      ...base,
      state: "unknown",
      waiting: true,
      message: last
        ? "Chybí souvislých 14 dnů. Poslední data " + last.key + "."
        : "Search Console nevrátila žádné dny.",
    };
  const sum = (rows: Row[]) => rows.reduce((s, x) => s + x.clicks, 0);
  const clicks = sum(week),
    before = sum(prev);
  const delta = before ? Math.round((clicks / before - 1) * 100) : null;
  return {
    ...base,
    state: before >= 100 && clicks <= before / 2 ? "warn" : "ok",
    value: clicks,
    unit: "kliknutí za týden",
    message: `Za 7 dní do ${last.key} celkem ${clicks} kliknutí${delta == null ? "" : " (" + (delta > 0 ? "+" : "") + delta + " % proti předchozímu týdnu)"}.`,
  };
}
export async function runGsc(db: D1Database, sa: string, now: Date, kinds: SearchKind[] = []) {
  const sites = (
    await db
      .prepare("SELECT id,gsc_property FROM projects WHERE active=1 AND gsc_property IS NOT NULL")
      .all<{ id: string; gsc_property: string }>()
  ).results;
  if (!sites.length) return "Nejsou vybrány žádné služby Search Console.";
  const login = googleToken(sa, GSC_SCOPE, now);
  const today = localTime(now, "America/Los_Angeles").day;
  const start = addDays(today, -90),
    end = addDays(today, -1);
  let failed = 0;
  for (const p of sites) {
    const read = async (kind: Kind, startDate: string, endDate: string) =>
      parseSearch(
        await postJson(
          `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(p.gsc_property)}/searchAnalytics/query`,
          {
            headers: { Authorization: "Bearer " + (await login), "Content-Type": "application/json" },
            body: JSON.stringify({
              startDate,
              endDate,
              type: "web",
              dataState: "final",
              dimensions: [kind],
              rowLimit: kind === "date" ? 100 : 50,
            }),
          },
        ),
        kind,
      );
    const writes: ((guard: SampleGuard) => D1PreparedStatement[])[] = [];
    const missing: string[] = [];
    let check: ReportCheck;
    try {
      const days = (await read("date", start, end)).sort((a, b) => a.key.localeCompare(b.key));
      if (days.some((x) => x.key < start || x.key > end)) throw new Error("Mimo období");
      check = checkDays(days, today);
      if (days.length) {
        writes.push((guard) =>
          metrics.map((m) =>
            saveSeries(
              db,
              p.id,
              "gsc." + m,
              days.map((r) => ({ day: r.key, value: r[m] })),
              guard,
            ),
          ),
        );
        const last = days.at(-1)!.key,
          sunday = addDays(last, -new Date(last).getUTCDay()),
          monday = addDays(sunday, -6);
        for (const kind of kinds) {
          if (monday < firstSearchWeek(kind, now)) continue;
          const known = await db.prepare(
            "SELECT 1 FROM top_items WHERE project_id=? AND week=? AND kind=? LIMIT 1",
          ).bind(p.id, monday, kind).first();
          if (known) continue;
          try {
            const values = await read(kind, monday, sunday);
            if (!values.length) throw new Error("bez dat");
            writes.push((guard) => top(db, p.id, monday, kind, values, guard));
          } catch {
            missing.push(labels[kind]);
          }
        }
      }
    } catch (e) {
      failed++;
      const status = String(e).match(/HTTP \d{3}/)?.[0] ?? "";
      check = {
        id: "gsc.search",
        area: "Google",
        state: "unknown",
        message: `Search Console nelze přečíst. ${status} Ověř přístup k vybrané službě.`,
      };
    }
    await applyReport(
      db,
      { project: p.id, source: GSC_SOURCE, schema: "ops-hub/report@1", checks: [check] },
      now,
      1440,
      {
        scope: { column: "gsc_property", key: p.gsc_property },
        onSample: (guard) => writes.flatMap((fn) => fn(guard)),
        missing: missing.join(", "),
        rewriteOnMessage: true,
      },
    );
  }
  if (failed === sites.length)
    throw new Error("Search Console nelze přečíst u žádného webu. Ověř ID služby a oprávnění účtu.");
  return `${sites.length - failed} z ${sites.length} webů`;
}
