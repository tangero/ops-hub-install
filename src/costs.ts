import { localTime } from "./traffic";
import type { SampleGuard } from "./report";
import { safeError } from "./redact";
import type { Env } from "./types";

export type CostPart = { name: string; amount: number; projected: number | null };
export type Charges = { gross: number; discount: number };
export type Cost = {
  period: string;
  basis: string;
  amount: number;
  projected: number | null;
  minutes?: number;
  through: string;
  detail?: { asOf: string; items: CostPart[]; charges?: Charges; omitted?: number };
};

export const dayMs = 86_400_000;
export const round = (n: number) => Math.round(n * 1e6) / 1e6;
export const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e10;
export function validity(ok: unknown): asserts ok {
  if (!ok) throw new Error("Neúplné údaje služby o spotřebě.");
}

/** Změna názvu kvůli redakci nesmí vyřadit částku z výpisu. */
export function costName(name: string, env?: Env) {
  return name.length <= 100 && safeError(name, env) === name ? name : "Ostatní";
}

export function month(now: Date, pacific = false) {
  const today = pacific ? localTime(now, "America/Los_Angeles").day : now.toISOString().slice(0, 10);
  const period = today.slice(0, 7);
  const start = Date.parse(period + "-01");
  const until = new Date(start);
  until.setUTCMonth(until.getUTCMonth() + 1);
  const end = until.getTime();
  return {
    today,
    period,
    start,
    end,
    days: (end - start) / dayMs,
    closed: Number(today.slice(-2)) - 1,
    through: new Date(end - 1).toISOString().slice(0, 10),
  };
}

/** Součty počítej z nezaokrouhlených hodnot, drobné položky se jinak ztratí. */
export function total(items: CostPart[], asOf: string) {
  const sum = items.reduce((s, item) => s + item.amount, 0);
  const projected = items.some((item) => item.projected === null)
    ? null
    : items.reduce((s, item) => s + item.projected!, 0);
  validity(items.length <= 250 && amount(Math.abs(sum)) && (projected === null || amount(Math.abs(projected))));
  return {
    amount: round(sum),
    projected: projected === null ? null : round(projected),
    detail: {
      asOf,
      items: items
        .map((item) => ({
          name: item.name,
          amount: round(item.amount),
          projected: item.projected === null ? null : round(item.projected),
        }))
        .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name)),
    },
  };
}

export function costWrite(db: D1Database, cost: Cost, service: string, id: string, ts: string, guard?: SampleGuard) {
  return db
    .prepare(
      `INSERT INTO costs(period,service,project_id,currency,amount,projected,measured_at,basis,detail)
     SELECT ?,?,?,'USD',?,?,?,?,? WHERE ${guard?.sql ?? "1"} ON CONFLICT(period,service,project_id,currency)
     DO UPDATE SET amount=excluded.amount,projected=excluded.projected,measured_at=excluded.measured_at,
       basis=excluded.basis,detail=excluded.detail WHERE costs.measured_at<=excluded.measured_at
       AND coalesce(json_extract(costs.detail,'$.asOf'),'')<=coalesce(json_extract(excluded.detail,'$.asOf'),'')`,
    )
    .bind(
      cost.period,
      service,
      id,
      cost.amount,
      cost.projected,
      ts,
      cost.basis,
      cost.detail ? JSON.stringify(cost.detail) : null,
      ...(guard?.args ?? []),
    );
}
