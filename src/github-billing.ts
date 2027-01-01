import type { Env } from "./types";
import { credential } from "./health";
import { readJson } from "./http";
import { amount, costName, dayMs, month, NO_REPO, projectParts, round, total, validity, type Charges, type Cost, type CostPart } from "./costs";

export function githubScope(raw?: string) {
  const match = /^(user|org)\/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)$/.exec(raw ?? "");
  if (!match) throw new Error("Zadej účet GitHub ve tvaru user/jmeno nebo org/jmeno.");
  return { type: match[1], login: match[2] };
}

type Product = { actions: boolean; net: number; variable: number };
type Summary = { items: Map<string, Product>; minutes: number; charges?: Charges; onlyActions?: boolean };

function license(unit: string, sku: string) {
  const key = (s: string) =>
    s
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
  return (
    /^(?:(?:users?|seats?|licenses?)(?:_months?)?|months?)$/.test(key(unit)) ||
    /^(?:ghec_licenses|ghas_licenses|copilot_for_business|copilot_for_enterprise)$/.test(key(sku))
  );
}

/** Všechny souhrny musí patřit právě vybranému účtu a přesnému období v UTC. */
function summary(value: unknown, scope: string, now: Date, env?: Env, day?: number, onlyActions = false): Summary {
  const { type, login } = githubScope(scope);
  const row = value as {
    user?: string;
    organization?: string;
    timePeriod: { year: number; month: number; day?: number };
    usageItems: {
      product: string;
      sku: string;
      unitType: string;
      netAmount: number;
      grossAmount?: number;
      discountAmount?: number;
      grossQuantity: number;
    }[];
  };
  const owner = type === "user" ? row?.user : row?.organization;
  validity(
    typeof owner === "string" &&
      owner.toLowerCase() === login.toLowerCase() &&
      row?.timePeriod?.year === now.getUTCFullYear() &&
      row.timePeriod.month === now.getUTCMonth() + 1 &&
      (row.timePeriod.day ?? undefined) === day &&
      Array.isArray(row.usageItems),
  );
  const items = new Map<string, Product>();
  let minutes = 0,
    gross = 0,
    discount = 0,
    complete = row.usageItems.length > 0;
  for (const i of row.usageItems) {
    validity(typeof i?.product === "string" && i.product.trim());
    const actions = i.product.trim().toLowerCase() === "actions";
    if (onlyActions && !actions) continue;
    // Po odečtení celé slevy se v odpovědi může objevit záporná odchylka výpočtu.
    const net = typeof i.netAmount === "number" && i.netAmount < 0 && i.netAmount >= -1e-12 ? 0 : i.netAmount;
    validity(
      typeof i.sku === "string" && i.sku.trim() && typeof i.unitType === "string" && i.unitType.trim() && amount(net),
    );
    const name = actions
      ? "Actions · " +
        costName(
          costName(i.sku, env)
            .replace(/^actions_/i, "")
            .replaceAll("_", " "),
          env,
        )
      : costName(i.product, env);
    if (actions) {
      validity(amount(i.grossQuantity));
      if (i.unitType.toLowerCase() === "minutes") minutes += i.grossQuantity;
    }
    const item = items.get(name) ?? { actions, net: 0, variable: 0 };
    validity(item.actions === actions);
    item.net += net;
    if (!license(i.unitType, i.sku)) item.variable += net;
    items.set(name, item);
    // Měsíční netAmount je samostatný údaj. Neúplný rozpis slev nedopočítáváme.
    if (amount(i.grossAmount) && amount(i.discountAmount) && Math.abs(i.grossAmount - i.discountAmount - net) <= 1e-6) {
      gross += i.grossAmount;
      discount += i.discountAmount;
    } else complete = false;
  }
  validity(
    amount(minutes) && items.size <= 250 && amount(Array.from(items.values()).reduce((s, item) => s + item.net, 0)),
  );
  const charges =
    complete && amount(gross) && amount(discount) ? { gross: round(gross), discount: round(discount) } : undefined;
  return { items, minutes, charges, onlyActions };
}

/** Chybná položka jiného produktu nesmí vypnout hlídání rozpočtu Actions.
 * Při opakovaném průchodu ověříme znovu účet, období i jednoznačnost každého produktu. */
function monthly(value: unknown, scope: string, now: Date, env?: Env) {
  try {
    return summary(value, scope, now, env);
  } catch {
    return summary(value, scope, now, env, undefined, true);
  }
}

type Trend = { days: number; variable: Map<string, number> };

function prices(current: Summary, now: Date, trend?: Trend) {
  const m = month(now);
  const remaining = (m.end - now.getTime()) / dayMs;
  const elapsed = (now.getTime() - m.start) / dayMs;
  let spent = 0,
    expected = 0,
    dailyTotal = 0,
    dailyActions = 0;
  const parts = Array.from(current.items, ([name, item]) => {
    const daily = trend ? (trend.variable.get(name) ?? 0) / trend.days : m.closed ? item.variable / elapsed : 0;
    dailyTotal += daily;
    const projected = m.closed ? item.net + daily * remaining : null;
    if (item.actions) {
      spent += item.net;
      expected += projected ?? 0;
      dailyActions += daily;
    }
    return { name, amount: item.net, projected };
  });
  function basis(daily: number) {
    if (!m.closed) return "Na odhad čekáme do konce prvního dne v UTC.";
    if (!current.items.size) return "Ve výpisu za tento měsíc zatím není vykázaná spotřeba.";
    if (!trend) return "Denní souhrny nejsou úplné. Odhad vychází z dosavadního průměru za měsíc v UTC.";
    const first = trend.days > 1 ? `${m.closed - trend.days + 1}.–` : "";
    const dates = `${first}${m.closed}. ${now.getUTCMonth() + 1}.`;
    const rate =
      daily > 0 && daily < 0.005
        ? "pod 0,01"
        : daily.toLocaleString("cs-CZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `Denní průměr spotřeby po slevách za ${dates} (UTC) je ${rate} USD. Tímto tempem dopočítáme zbývající část měsíce.`;
  }
  const period = { period: m.period, through: m.through };
  const sum = total(parts, m.today);
  const cost: Cost = {
    ...period,
    ...sum,
    projected: m.closed ? sum.projected : null,
    detail: { ...sum.detail, charges: current.charges },
    basis: basis(dailyTotal) + " Licence započítáme jednou.",
  };
  const actions: Cost = {
    ...period,
    amount: round(spent),
    projected: m.closed ? round(expected) : null,
    minutes: current.minutes,
    basis: "GitHub Actions. " + basis(dailyActions),
  };
  return { cost: current.onlyActions ? null : cost, actions };
}

export function actionsCost(value: unknown, scope: string, now: Date): Cost {
  const current = summary(value, scope, now);
  validity(Array.from(current.items.values()).every((item) => item.actions));
  return prices(current, now).actions;
}

export function githubCosts(value: unknown, scope: string, now: Date, env?: Env) {
  return prices(monthly(value, scope, now, env), now);
}

/** Podrobný výpis má u každého řádku repozitář. Měsíční součet ani rozpočet na něm nestojí, při chybě jen chybí rozpis. */
async function githubProjects(env: Env, now: Date, scope: string, cost: Cost, pace: "week" | "month" | null): Promise<CostPart[] | undefined> {
  const { type, login } = githubScope(scope);
  const m = month(now);
  try {
    const url = new URL(`https://api.github.com/${type === "user" ? "users" : "organizations"}/${login}/settings/billing/usage`);
    url.searchParams.set("year", m.period.slice(0, 4));
    url.searchParams.set("month", String(Number(m.period.slice(5))));
    const r = await fetch(url.toString(), { headers: headers(env), redirect: "manual", signal: AbortSignal.timeout(15000) });
    if (r.status !== 200 || r.headers.has("content-range") || r.headers.get("link")?.includes('rel="next"')) {
      await r.body?.cancel();
      return;
    }
    const parsed = await readJson(r, 4_000_000);
    validity("body" in parsed);
    const rows = (parsed.body as { usageItems?: Record<string, unknown>[] } | null)?.usageItems;
    validity(Array.isArray(rows));
    // Stejné tempo jako u součtu účtu, jinak by si odhady odporovaly: poslední týden, při jeho výpadku průměr měsíce.
    const week = pace === "week",
      days = week ? Math.min(7, m.closed) : (now.getTime() - m.start) / dayMs,
      recent = week ? new Date(Date.parse(m.today) - days * dayMs).toISOString().slice(0, 10) : "",
      remaining = (m.end - now.getTime()) / dayMs;
    const parts = new Map<string, CostPart>();
    for (const row of rows) {
      const { date, netAmount: net, repositoryName: repo, unitType, sku } = row;
      validity(typeof date === "string" && date.startsWith(m.period) && typeof net === "number" && amount(Math.abs(net)));
      const name = typeof repo === "string" && repo.trim() ? costName(repo, env) : NO_REPO;
      const part = parts.get(name) ?? { name, amount: 0, projected: !pace || !m.closed ? null : 0 };
      part.amount += net;
      if (part.projected !== null) {
        const day = date.slice(0, 10);
        part.projected += net;
        if (day >= recent && (!week || day < m.today) && !license(String(unitType), String(sku))) part.projected += (net / days) * remaining;
      }
      parts.set(name, part);
    }
    return projectParts([...parts.values()], cost);
  } catch {
    return;
  }
}

const headers = (env: Env) => ({
  authorization: "Bearer " + env.GITHUB_BILLING_TOKEN!.trim(),
  "user-agent": "ops-hub",
  accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2026-03-10",
});

/** Dotaz na den vrací stejné SKU jako měsíc. */
function githubReader(env: Env, now: Date, scope: string, historical = false) {
  const { type, login } = githubScope(scope);
  const endpoint = new URL(
    `https://api.github.com/${type === "user" ? "users" : "organizations"}/${login}/settings/billing/usage/summary`,
  );
  endpoint.searchParams.set("year", String(now.getUTCFullYear()));
  endpoint.searchParams.set("month", String(now.getUTCMonth() + 1));
  return async function read(signal: AbortSignal, day?: number, onlyActions = false) {
    const url = new URL(endpoint);
    if (day != null) url.searchParams.set("day", String(day));
    const r = await fetch(url.toString(), {
      headers: headers(env),
      redirect: "manual",
      signal,
    });
    if (r.status !== 200 || r.headers.has("content-range") || r.headers.get("link")?.includes('rel="next"')) {
      await r.body?.cancel();
      throw new Error(`GitHub vrátil HTTP ${r.status} nebo neúplný souhrn.`);
    }
    const parsed = await readJson(r, 800000);
    validity("body" in parsed);
    const data =
      day == null ? monthly(parsed.body, scope, now, env) : summary(parsed.body, scope, now, env, day, onlyActions);
    if (day == null && !historical)
      await credential(env.DB, "github-billing", now, r.headers.get("github-authentication-token-expiration"));
    return data;
  };
}

/** Jediný měsíční dotaz, bez přepočtu aktuálního rozpočtu, platnosti klíče a denních odhadů. */
export async function closedGithubCost(env: Env, now: Date, scope: string): Promise<Cost | null> {
  const end = new Date(month(now).start - 1);
  const read = githubReader(env, end, scope, true);
  const data = await read(AbortSignal.timeout(15000));
  validity(!data.onlyActions);
  const parts = Array.from(data.items, ([name, item]) => ({ name, amount: item.net, projected: null }));
  const { period, through } = month(end);
  const sum = total(parts, through);
  const cost: Cost = {
    period,
    through,
    ...sum,
    projected: null,
    detail: { ...sum.detail, charges: data.charges },
    basis: "GitHub za uzavřený měsíc v UTC po odečtení slev.",
  };
  cost.detail!.projects = await githubProjects(env, end, scope, cost, null);
  return cost;
}

export async function github(env: Env, now: Date, scope: string) {
  const { pace, ...result } = await githubPrices(env, now, scope);
  // Ověřená nula nemá co dělit, minulý měsíc se k ní ale srovnat dá.
  if (result.cost?.detail) result.cost.detail.projects = result.cost.amount > 0 ? await githubProjects(env, now, scope, result.cost, pace) : [];
  return result;
}

async function githubPrices(env: Env, now: Date, scope: string) {
  const read = githubReader(env, now, scope);
  const current = await read(AbortSignal.timeout(15000));
  const { closed } = month(now);
  if (!closed || !current.items.size) return { ...prices(current, now), pace: "month" as const };
  const days = Math.min(7, closed);
  const variable = new Map<string, number>();
  // Společný časový limit pro všechny dny. Chyba ukončí čtení, měsíční částka zůstává platná.
  try {
    const signal = AbortSignal.timeout(15000);
    for (let day = closed; day > closed - days; day--) {
      const daily = await read(signal, day, current.onlyActions);
      // I prázdný souhrn s ověřeným účtem a přesným datem je den s nulovou útratou.
      for (const [name, item] of daily.items) {
        const monthly = current.items.get(name);
        const sum = (variable.get(name) ?? 0) + item.variable;
        validity(monthly && monthly.actions === item.actions && sum <= monthly.variable + 1e-6);
        variable.set(name, sum);
      }
    }
  } catch {
    return { ...prices(current, now), pace: "month" as const };
  }
  return { ...prices(current, now, { days, variable }), pace: "week" as const };
}
