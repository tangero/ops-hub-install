import { addDays } from "./traffic";
export async function metricTrend(db: D1Database, id: string, metric: string, n: number) {
  const series = (
    await db
      .prepare("SELECT day,value FROM metric_daily WHERE project_id=? AND metric=? ORDER BY day DESC LIMIT ?")
      .bind(id, metric, n * 2)
      .all<{ day: string; value: number }>()
  ).results;
  const last = series[0]?.day;
  const points = series.filter((x) => x.day > addDays(last, -n)).reverse();
  const complete = series.length === 2 * n && series.at(-1)!.day === addDays(last, 1 - 2 * n);
  const mean = (values: typeof series) => values.reduce((sum, r) => sum + r.value, 0) / n;
  const prev = complete ? mean(series.slice(n)) : null;
  return {
    metric,
    points,
    comparison_days: n,
    previous_mean: prev,
    change_pct: prev ? Math.round((mean(points) / prev - 1) * 1000) / 10 : null,
    complete,
  };
}
