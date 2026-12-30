import type { DayValue } from "./traffic";

/**
 * Provoz robotů (SPEC §4, „Roboti“). Čísla počítá a posílá web, hub je jen ukládá do metric_daily a ukazuje.
 * Požadavky za den: čtenáři, užiteční roboti (vyhledávače), nežádoucí roboti a z nich zablokovaní webem.
 */
export const BOT_METRICS = [
  "bots.readers",
  "bots.useful",
  "bots.unwanted",
  "bots.blocked",
  "bots.proposed",
  "bots.enforce",
] as const;
export type BotMetric = (typeof BOT_METRICS)[number];
export const BOT_AREA = "roboti";
/** Web, který tak dlouho nic neposlal, se ukáže jako „nehlásí“. */
export const BOT_DAYS = 30;

/** Bez nich se den neukáže. */
const REQUIRED: BotMetric[] = ["bots.readers", "bots.useful", "bots.unwanted", "bots.enforce"];

export interface MetricValue extends DayValue {
  metric: BotMetric;
}
export interface BotDay {
  day: string;
  readers: number;
  useful: number;
  unwanted: number;
  blocked: number;
  proposed: number;
}
export interface BotSummary {
  /** monitor = jen navrhuje, enforce = sám omezuje. */
  mode: "monitor" | "enforce";
  days: BotDay[];
}

/** Uloží denní čísla; nezměněná hodnota se nezapisuje. */
export function saveMetrics(
  db: D1Database,
  projectId: string,
  metrics: MetricValue[],
  guard: import("./report").SampleGuard,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO metric_daily (project_id, metric, day, value)
       SELECT ?, json_extract(value, '$.metric'), json_extract(value, '$.day'), json_extract(value, '$.value') FROM json_each(?)
       WHERE ${guard.sql}
       ON CONFLICT (project_id, metric, day) DO UPDATE SET value = excluded.value WHERE metric_daily.value <> excluded.value`,
    )
    .bind(projectId, JSON.stringify(metrics), ...guard.args);
}

export function summarizeBots(rows: { metric: string; day: string; value: number }[]): BotSummary | null {
  const by = new Map<string, Record<string, number>>();
  for (const r of rows) by.set(r.day, { ...by.get(r.day), [r.metric]: r.value });
  // Neúplný den by dal falešný podíl i režim.
  const all = [...by].filter(([, d]) => REQUIRED.every((m) => m in d)).sort(([a], [b]) => (a < b ? -1 : 1));
  if (!all.length) return null;
  const v = (d: Record<string, number>, m: BotMetric) => d[m] ?? 0;
  return {
    mode: v(all.at(-1)![1], "bots.enforce") ? "enforce" : "monitor",
    days: all.map(([day, d]) => ({
      day,
      readers: v(d, "bots.readers"),
      useful: v(d, "bots.useful"),
      unwanted: v(d, "bots.unwanted"),
      blocked: v(d, "bots.blocked"),
      proposed: v(d, "bots.proposed"),
    })),
  };
}
