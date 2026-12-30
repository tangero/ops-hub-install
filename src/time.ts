/** Date.parse například 31. únor převádí na jiný den. */
export function calendarDay(day: unknown): day is string {
  if (typeof day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(day)) return false;
  const time = Date.parse(day + "T00:00:00Z");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

/** Výslovný časový posun zaručuje stejné pořadí měření v hubu i u odesílatele. */
export function timestamp(v: unknown, now?: Date): string | undefined {
  if (
    typeof v !== "string" ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d)$/.test(v) ||
    !calendarDay(v.slice(0, 10))
  )
    return;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || (now && ms > now.getTime() + 300_000)) return;
  return new Date(ms).toISOString();
}

/** Posledních sedm kalendářních dnů do konce řady, nikoli sedm libovolných měření.
 * Vstup z databáze nebo konektoru má jeden řádek na den v časovém pořadí. */
export function calendarWeek(series: { day: string; value: number }[]) {
  const day = series.at(-1)?.day;
  if (!day) return null;
  const last = Date.parse(day);
  let current = 0,
    previous = 0,
    count = 0,
    previousCount = 0;
  for (const row of series.slice(-14)) {
    const age = (last - Date.parse(row.day)) / 86_400_000;
    if (age >= 0 && age < 7) {
      current += row.value;
      count++;
    } else if (age >= 7 && age < 14) {
      previous += row.value;
      previousCount++;
    }
  }
  const prev7 = count === 7 && previousCount === 7 ? previous : null;
  return {
    day,
    days_covered: count,
    last7: current,
    prev7,
    change_pct: prev7 ? Math.round(((current - prev7) / prev7) * 100) : null,
  };
}
