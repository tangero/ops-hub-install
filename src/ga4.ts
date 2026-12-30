import { ANALYTICS_SCOPE, googleToken } from "./google";
import { TOP_DAYS, type Group, type SourceData } from "./sources";
import { HISTORY_DAYS, addDays, fillDays, lastCompleteDay, postJson, runTraffic, type TrafficData } from "./traffic";

/** Konektor `ga4` (SPEC §4): návštěvy z Google Analytics u webů, které mají v registru `ga4_property`. */
export const GA4_SOURCE = "hub-ga4";
/** Google má včerejšek (v pásmu property) úplný až kolem poledne, dřív by vypadal jako propad. */
const COMPLETE_FROM_HOUR = 12;

interface Ga4Response {
  rows?: { dimensionValues: { value: string }[]; metricValues: { value: string }[] }[];
  rowCount?: number;
  metadata?: {
    timeZone?: string;
    subjectToThresholding?: boolean;
    dataLossFromOtherRow?: boolean;
    samplingMetadatas?: unknown[];
  };
}

function rowsOf(report: Ga4Response, complete = true) {
  const rows = report?.rows ?? [];
  if (
    !report ||
    typeof report !== "object" ||
    Array.isArray(report) ||
    !Array.isArray(rows) ||
    (complete && report.rowCount !== undefined && report.rowCount !== rows.length)
  )
    throw new Error("neúplná nebo nečekaná odpověď Google Analytics");
  return rows;
}
function count(value: string) {
  const n = Number(value);
  if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(n))
    throw new Error("neplatný počet z Google Analytics");
  return n;
}
function date(value: string) {
  if (typeof value !== "string" || !/^\d{8}$/.test(value)) throw new Error("neplatný den Google Analytics");
  const day = value.slice(0, 4) + "-" + value.slice(4, 6) + "-" + value.slice(6);
  if (!Number.isFinite(Date.parse(day)) || addDays(day, 0) !== day) throw new Error("neplatný den Google Analytics");
  return day;
}
export function parseGa4(res: Ga4Response, now: Date): TrafficData & { engaged: { day: string; value: number }[] } {
  const visits = new Map<string, number>();
  const engaged = new Map<string, number>();
  const zone = res?.metadata?.timeZone ?? "Europe/Prague";
  const end = lastCompleteDay(now, zone, COMPLETE_FROM_HOUR);
  const from = addDays(end, -HISTORY_DAYS);
  for (const r of rowsOf(res)) {
    const day = date(r.dimensionValues[0].value);
    if (visits.has(day) || day < from || day > addDays(end, 1))
      throw new Error("opakovaný den nebo jiný rozsah Google Analytics");
    visits.set(day, count(r.metricValues[0].value));
    engaged.set(day, count(r.metricValues[1].value));
  }
  const series = fillDays(visits, end);
  if (res.metadata?.subjectToThresholding && series.some((d) => !visits.has(d.day)))
    throw new Error("část dní může podléhat omezení Google Analytics");
  return {
    visits: series,
    engaged: series.map(({ day }) => ({ day, value: engaged.get(day) ?? 0 })),
    end,
    note: res.metadata?.samplingMetadatas?.length ? "Google použil vzorek dat." : undefined,
  };
}

/** Výchozí skupiny kanálů GA4; co tu není (Direct, Email, Display, Unassigned…), jde do „přímé a ostatní“. */
const CHANNELS: Record<string, Group> = {
  "Organic Search": "search",
  "Paid Search": "search",
  "Organic Shopping": "search",
  "Paid Shopping": "search",
  Referral: "referral",
  Affiliates: "referral",
  "Organic Social": "social",
  "Paid Social": "social",
  "Organic Video": "social",
  "Paid Video": "social",
  "AI Assistant": "ai",
};
const group = (channel: string): Group => (Object.hasOwn(CHANNELS, channel) ? CHANNELS[channel] : "other");

/** Odpověď batchRunReports: [den × kanál, kanál × zdroj]. */
export function parseGa4Sources(res: { reports?: Ga4Response[] }): SourceData {
  if (res?.reports?.length !== 2) throw new Error("nečekaná odpověď Google Analytics");
  const pair = (r: Ga4Response, complete: boolean) =>
    rowsOf(r, complete).map((x) => {
      const a = x.dimensionValues[0]?.value,
        b = x.dimensionValues[1]?.value;
      if (typeof a !== "string" || typeof b !== "string") throw new Error("nečekaná odpověď Google Analytics");
      return { a, b, visits: count(x.metricValues[0].value) };
    });
  const daily = pair(res.reports[0], true);
  if (new Set(daily.map((x) => JSON.stringify([x.a, x.b]))).size !== daily.length)
    throw new Error("opakovaný den a kanál");
  return {
    byDay: daily.map((r) => ({ day: date(r.a), group: group(r.b), visits: r.visits })),
    top: pair(res.reports[1], false).map((r) => ({ group: group(r.a), name: r.b.slice(0, 100), visits: r.visits })),
  };
}

export function runGa4Connector(db: D1Database, saJson: string, now: Date): Promise<string> {
  return runTraffic(
    db,
    {
      name: "Google Analytics",
      source: GA4_SOURCE,
      column: "ga4_property",
      link: (id) => `https://analytics.google.com/analytics/web/#/p${id}/reports/intelligenthome`,
      connect: async () => {
        const token = await googleToken(saJson, ANALYTICS_SCOPE, now);
        const call = (id: string, method: string, body: unknown) =>
          postJson(`https://analyticsdata.googleapis.com/v1beta/properties/${id}:${method}`, {
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
        const since = (days: number) => [{ startDate: `${days}daysAgo`, endDate: "yesterday" }];
        // Součet za období už nejde ořezat, proto musí skončit posledním úplným dnem jako denní řada.
        const channel = { name: "sessionDefaultChannelGroup" },
          sessions = [{ name: "sessions" }];
        return {
          visits: async (id) =>
            parseGa4(
              (await call(id, "runReport", {
                dateRanges: since(HISTORY_DAYS),
                dimensions: [{ name: "date" }],
                metrics: [...sessions, { name: "engagedSessions" }],
              })) as Ga4Response,
              now,
            ),
          sources: async (id, end) =>
            parseGa4Sources(
              (await call(id, "batchRunReports", {
                requests: [
                  { dateRanges: since(HISTORY_DAYS), dimensions: [{ name: "date" }, channel], metrics: sessions },
                  {
                    dateRanges: [{ startDate: addDays(end, 1 - TOP_DAYS), endDate: end }],
                    dimensions: [channel, { name: "sessionSource" }],
                    metrics: sessions,
                    orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
                    limit: 500,
                  },
                ],
              })) as { reports?: Ga4Response[] },
            ),
        };
      },
    },
    now,
  );
}
