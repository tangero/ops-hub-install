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
  detail?: { asOf: string; items: CostPart[]; projects?: CostPart[]; charges?: Charges; omitted?: number };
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

const MAX_PROJECTS = 60;
const SMALL = "Drobné částky";
const UNASSIGNED = "Nepřiřazeno";
export const NO_REPO = "Bez repozitáře";
/** Položky bez projektu jsou hlavně paušál týmu. */
export const SHARED = "Společné pro tým";
/** Sběrná položka. Co je v ní, o tom při srovnání měsíců nevíme, kolik stálo. */
export const OTHER_PROJECTS = "Ostatní projekty";
/** Souhrnné řádky nejsou projekt, nejde o nich říct, zda je hub hlídá. */
export const summaryRow = (name: string) => [SMALL, UNASSIGNED, NO_REPO, SHARED, OTHER_PROJECTS, "Ostatní"].includes(name);
/** Rozpis podle projektů nebo repozitářů. Vedle součtu účtu je jen doplněk: když na něj nesedí, raději chybí. */
export function projectParts(parts: CostPart[], sum: { amount: number; projected: number | null }): CostPart[] | undefined {
  const listed = parts.reduce((s, p) => s + p.amount, 0);
  const gap = sum.amount - listed;
  if (gap < -(0.05 + sum.amount * 0.05)) return;
  const size = (p: CostPart) => Math.max(p.amount, p.projected ?? 0);
  const small = (p: CostPart) => Math.abs(size(p)) < 0.005;
  const sorted = parts.filter((p) => !small(p)).sort((a, b) => size(b) - size(a) || a.name.localeCompare(b.name));
  const rest = sorted.splice(MAX_PROJECTS);
  const add = (name: string, amount: number, projected: number | null) => {
    const same = sorted.find((p) => p.name === name);
    if (!same) return void sorted.push({ name, amount, projected });
    same.amount += amount;
    same.projected = same.projected === null || projected === null ? null : same.projected + projected;
  };
  const merge = (name: string, list: CostPart[]) => {
    const amount = list.reduce((s, p) => s + p.amount, 0);
    const projected = list.some((p) => p.projected === null) ? null : list.reduce((s, p) => s + p.projected!, 0);
    if (Math.max(Math.abs(amount), Math.abs(projected ?? 0)) >= 0.005) add(name, amount, projected);
  };
  merge(OTHER_PROJECTS, rest);
  merge(SMALL, parts.filter(small));
  if (gap > 0.01) add(UNASSIGNED, gap, sum.projected === null ? null : gap);
  return sorted.map((p) => ({ name: p.name, amount: round(p.amount), projected: p.projected === null ? null : round(p.projected) }));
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
