import { calendarWeek } from "./time";
import type { DayValue } from "./traffic";
import type { CheckDetail } from "./types";

/**
 * Odkud lidé přišli (SPEC §4): GA4 i Matomo třídí zdroje jinak, hub je převádí na stejné skupiny.
 * Denní čísla jsou v `metric_daily` jako `traffic.from.<skupina>`.
 */
export const GROUPS = ["search", "referral", "social", "ai", "other"] as const;
export type Group = (typeof GROUPS)[number];
export const GROUP_NAMES: Record<Group, string> = {
  search: "vyhledávače",
  referral: "externí odkazy",
  social: "sociální sítě a video",
  ai: "AI asistenti",
  other: "přímé a ostatní",
};
export const FROM = "traffic.from.";
/** Za kolik dní se ukazují konkrétní weby a vyhledávače. */
export const TOP_DAYS = 28;
const TOP_ITEMS = 10;

export interface Named {
  group: Group;
  name: string;
  visits: number;
}
export interface SourceData {
  byDay: { day: string; group: Group; visits: number }[];
  top: Named[];
}
export interface SourceSummary {
  group: Group;
  name: string;
  day: string;
  days_covered: number;
  last7: number;
  prev7: number | null;
  change_pct: number | null;
  /** Podíl na návštěvách za posledních 7 dní v procentech. */
  share: number;
  days: DayValue[];
}

/** Všechny skupiny přes stejné dny jako návštěvnost; den bez skupiny je nula. */
export function sourceSeries(byDay: SourceData["byDay"], visits: DayValue[]): Record<Group, DayValue[]> {
  const sum = new Map<string, number>();
  for (const r of byDay) sum.set(`${r.group} ${r.day}`, (sum.get(`${r.group} ${r.day}`) ?? 0) + r.visits);
  return Object.fromEntries(
    GROUPS.map((g) => [g, visits.map(({ day }) => ({ day, value: sum.get(`${g} ${day}`) ?? 0 }))]),
  ) as Record<Group, DayValue[]>;
}

/** `null`, když zdroje pro poslední den návštěvnosti chybí: neúplná čísla by vypadala jako propad. */
export function summarizeSources(
  visits: DayValue[],
  rows: { metric: string; day: string; value: number }[],
): SourceSummary[] | null {
  const last = visits.at(-1)?.day;
  if (!last) return null;
  const available = new Set(rows.map((r) => r.day + " " + r.metric));
  const complete = visits.filter(({ day }) => GROUPS.every((g) => available.has(day + " " + FROM + g)));
  // Chybějící kanály v posledním týdnu nejsou nula. Starší mezera
  // zneplatní příslušné porovnání, nikoliv současný úplný týden.
  if (complete.at(-1)?.day !== last || calendarWeek(complete)?.days_covered !== calendarWeek(visits)?.days_covered)
    return null;
  const series = sourceSeries(
    rows.map((r) => ({ day: r.day, group: r.metric.slice(FROM.length) as Group, visits: r.value })),
    complete,
  );
  const weeks = GROUPS.map((group) => ({
    group,
    name: GROUP_NAMES[group],
    days: series[group],
    ...calendarWeek(series[group])!,
  }));
  const all = weeks.reduce((s, w) => s + w.last7, 0);
  return weeks.map((w) => ({ ...w, share: all ? Math.round((100 * w.last7) / all) : 0 }));
}

/** Konkrétní vyhledávače, weby, sítě a asistenti do vysvětlení po kliknutí. */
export function sourceDetails(top: Named[]): CheckDetail[] {
  return GROUPS.filter((g) => g !== "other").flatMap((g) => {
    const by = new Map<string, number>();
    for (const t of top) if (t.group === g && t.visits > 0) by.set(t.name, (by.get(t.name) ?? 0) + t.visits);
    const items = [...by].sort((a, b) => b[1] - a[1]).slice(0, TOP_ITEMS);
    return items.length
      ? [
          {
            title: `${GROUP_NAMES[g][0].toUpperCase()}${GROUP_NAMES[g].slice(1)} za ${TOP_DAYS} dní`,
            lines: items.map(([n, v]) => `${n}: ${v}`),
          },
        ]
      : [];
  });
}
