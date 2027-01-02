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
type Summary = { items: Map<string, Product>; minutes: number; charges?: Charges; onlyActions?: boolean; covered?: boolean };

function license(unit: string, sku: string) {
  return (
    /^(?:(?:users?|seats?|licenses?)(?:_months?)?|months?)$/.test(key(unit)) ||
    /^(?:ghec_licenses|ghas_licenses|copilot_for_business|copilot_for_enterprise)$/.test(key(sku))
  );
}

/** Souhrn píše `actions_linux` a `user-months`, podrobný výpis `Actions Linux` a `UserMonths`. */
const key = (s: string) =>
  s
    .trim()
    .replace(/([a-z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

function itemName(product: string, sku: string, env?: Env) {
  if (product.trim().toLowerCase() !== "actions") return costName(product, env);
  return "Actions · " + costName(costName(sku, env).replace(/^actions_/i, "").replaceAll("_", " "), env);
}

/** Všechny souhrny musí patřit právě vybranému účtu a přesnému období v UTC. */
function summary(value: unknown, scope: string, now: Date, env?: Env, onlyActions = false): Summary {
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
      row.timePeriod.day == null &&
      Array.isArray(row.usageItems),
  );
  const items = new Map<string, Product>();
  let minutes = 0,
    used = 0,
    paid = 0,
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
    const name = itemName(i.product, i.sku, env);
    if (actions) {
      validity(amount(i.grossQuantity));
      if (i.unitType.toLowerCase() === "minutes") minutes += i.grossQuantity;
      if (amount(i.grossAmount)) used += i.grossAmount;
      paid += net;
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
  return { items, minutes, charges, onlyActions, covered: used >= 0.005 && paid === 0 };
}

/** Chybná položka jiného produktu nesmí vypnout hlídání rozpočtu Actions.
 * Při opakovaném průchodu ověříme znovu účet, období i jednoznačnost každého produktu. */
function monthly(value: unknown, scope: string, now: Date, env?: Env) {
  try {
    return summary(value, scope, now, env);
  } catch {
    return summary(value, scope, now, env, true);
  }
}

type Pace = { drawn: number; other: number };
/** Denní tempo za posledních sedm uzavřených dnů, i z minulého měsíce, před odečtením běhů v ceně tarifu. */
type Trend = {
  from: string;
  to: string;
  /** `drawn` čerpá částku v ceně, `other` se platí vždy (úložiště, jiné produkty). */
  items: Map<string, Pace & { actions: boolean }>;
  projects: Map<string, Pace>;
  plan: number;
  exact: boolean;
  left: number;
  spent: Map<string, number>;
};

const usd = (n: number) => n.toLocaleString("cs-CZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dayLabel = (day: string) => `${Number(day.slice(8))}. ${Number(day.slice(5, 7))}.`;

/** Kolik z budoucích běhů Actions se bude platit, když se nejdřív dočerpá zbytek částky v ceně. */
function paidShare(trend: Trend, remaining: number) {
  let coming = 0;
  for (const item of trend.items.values()) coming += item.drawn * remaining;
  return coming > trend.left ? (coming - trend.left) / coming : 0;
}

function prices(current: Summary, now: Date, trend?: Trend) {
  const m = month(now);
  const remaining = (m.end - now.getTime()) / dayMs;
  const elapsed = (now.getTime() - m.start) / dayMs;
  const share = trend ? paidShare(trend, remaining) : 1;
  // Dokud slevy kryjí všechny běhy, tempo po slevách o zbytku měsíce nic neříká. Nula by byla vymyšlená.
  const covered = !trend && current.covered;
  let spent = 0,
    expected = 0,
    dailyTotal = 0,
    dailyActions = 0;
  // Tempo ukaž celé, i když ho pokryje částka v ceně a položka vlastní řádek nemá.
  for (const { actions, drawn, other } of trend?.items.values() ?? []) {
    dailyTotal += drawn + other;
    if (actions) dailyActions += drawn + other;
  }
  const items = new Map(current.items);
  // Co běželo minulý týden, ale v tomto měsíci ještě ne, má jen odhad.
  for (const [name, { actions, drawn, other }] of trend?.items ?? [])
    if (!items.has(name) && (drawn * share + other) * remaining >= 0.005) items.set(name, { actions, net: 0, variable: 0 });
  const parts = Array.from(items, ([name, item]) => {
    const pace = trend ? trend.items.get(name) : { drawn: 0, other: m.closed ? item.variable / elapsed : 0 };
    const { drawn, other } = pace ?? { drawn: 0, other: 0 };
    if (!trend) dailyTotal += other;
    const projected = !m.closed || (covered && item.actions) ? null : item.net + (drawn * share + other) * remaining;
    if (item.actions) {
      spent += item.net;
      expected += projected ?? 0;
      if (!trend) dailyActions += other;
    }
    return { name, amount: item.net, projected };
  });
  function basis(daily: number) {
    if (!m.closed) return "Na odhad čekáme do konce prvního dne v UTC.";
    if (!current.items.size && !trend) return "Ve výpisu za tento měsíc zatím není vykázaná spotřeba.";
    if (covered)
      return "Běhy zatím kryje částka v ceně tarifu. Podrobný výpis se nepodařilo načíst, proto nevíme, kdy dojde, a odhad chybí. Hub to zkusí znovu při dalším denním čtení.";
    if (!trend) return "Podrobný výpis není úplný. Odhad vychází z dosavadního průměru za měsíc v UTC.";
    const rate = daily > 0 && daily < 0.005 ? "pod 0,01" : usd(daily);
    const dates = trend.from === trend.to ? dayLabel(trend.to) : `${dayLabel(trend.from)} až ${dayLabel(trend.to)}`;
    return (
      `Spotřeba za ${dates} (UTC) byla průměrně ${rate} USD denně, bez běhů, které jsou zdarma (hlavně veřejné repozitáře). Tímto tempem dopočítáme zbytek měsíce. ` +
      (trend.left
        ? `Od běhů Actions odečteme ${usd(trend.left)} USD, které zbývají z ${usd(trend.plan)} USD v ceně tarifu${trend.exact ? "" : " (tarif odhadujeme podle výpisu)"}.`
        : "Běhy Actions v ceně tarifu jsou už vyčerpané.")
    );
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
    projected: m.closed && !covered ? round(expected) : null,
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

type Row = { day: string; item: string; actions: boolean; minutes: boolean; larger: boolean; license: boolean; repo: string; gross: number; discount: number; net: number };

async function getJson(env: Env, url: URL, signal: AbortSignal, limit: number) {
  const r = await fetch(url.toString(), { headers: headers(env), redirect: "manual", signal });
  if (r.status !== 200 || r.headers.has("content-range")) {
    await r.body?.cancel();
    throw new Error("GitHub nevrátil úplnou odpověď.");
  }
  const more = !!r.headers.get("link")?.includes('rel="next"');
  const parsed = await readJson(r, limit);
  validity("body" in parsed);
  return { body: parsed.body as unknown, more };
}

/** Podrobný výpis má u každého řádku den a repozitář. Měsíční součet na něm nestojí, při chybě chybí jen rozpis a přesnější odhad. */
async function usageRows(env: Env, scope: string, at: Date, signal: AbortSignal, onlyActions = false): Promise<Row[]> {
  const { type, login } = githubScope(scope);
  const { period } = month(at);
  const url = new URL(`https://api.github.com/${type === "user" ? "users" : "organizations"}/${login}/settings/billing/usage`);
  url.searchParams.set("year", period.slice(0, 4));
  url.searchParams.set("month", String(Number(period.slice(5))));
  const { body, more } = await getJson(env, url, signal, 4_000_000);
  const list = (body as { usageItems?: Record<string, unknown>[] } | null)?.usageItems;
  validity(!more && Array.isArray(list));
  const rows: Row[] = [];
  for (const row of list) {
    const { date, product, netAmount: net, grossAmount: gross, discountAmount: discount, repositoryName: repo } = row;
    const actions = typeof product === "string" && product.trim().toLowerCase() === "actions";
    if (onlyActions && !actions) continue;
    const sku = key(String(row.sku));
    validity(typeof date === "string" && date.startsWith(period) && typeof net === "number" && amount(Math.abs(net)));
    rows.push({
      day: date.slice(0, 10),
      // Velikost běžného stroje („macOS 3-core“) měsíční souhrn v názvu nemá.
      item: itemName(String(product), sku.replace(/^(actions_macos)_3_core$/, "$1"), env),
      actions,
      minutes: key(String(row.unitType)) === "minutes",
      // Větší stroje se platí i ve veřejných repozitářích a čerpají stejnou částku v ceně.
      larger: !/^(?:actions_)?macos_4_core$/.test(sku) && /_(?:[4-9]|\d{2,})_core|gpu|large|advanced|_x?l$/.test(sku),
      license: license(String(row.unitType), sku),
      repo: typeof repo === "string" ? repo.trim() : "",
      gross: amount(gross) ? gross : Math.max(0, net),
      discount: amount(discount) ? discount : 0,
      net,
    });
  }
  return rows;
}

const repoKey = (repo: string) => repo.split("/").pop()!.toLowerCase();

/** Běhy veřejných repozitářů jsou zdarma a částku v ceně tarifu neubírají. */
async function publicRepos(env: Env, scope: string, signal: AbortSignal) {
  const { type, login } = githubScope(scope);
  const names = new Set<string>();
  for (let page = 1; page <= 10; page++) {
    const url = new URL(`https://api.github.com/${type === "user" ? "users" : "orgs"}/${login}/repos`);
    url.searchParams.set("type", type === "user" ? "owner" : "public");
    url.searchParams.set("per_page", "100");
    url.searchParams.set("page", String(page));
    const { body, more } = await getJson(env, url, signal, 2_000_000);
    validity(Array.isArray(body));
    for (const repo of body as { name?: unknown; private?: unknown }[])
      if (typeof repo?.name === "string" && repo.private === false) names.add(repo.name.toLowerCase());
    if (!more) return names;
  }
  throw new Error("Příliš mnoho repozitářů.");
}

/** Měsíční částka za běhy Actions v ceně tarifu v USD (docs.github.com/en/billing/concepts/product-billing/github-actions). */
const PLANS: Record<string, number> = { free: 12, pro: 18, team: 18, enterprise: 300 };

/** Tarif vidí jen klíč s příslušným právem, bez něj odpověď pole `plan` nemá. */
async function planAllowance(env: Env, scope: string, signal: AbortSignal) {
  const { type, login } = githubScope(scope);
  try {
    const { body } = await getJson(env, new URL(`https://api.github.com/${type === "user" ? "users" : "orgs"}/${login}`), signal, 200_000);
    const name = (body as { plan?: { name?: unknown } } | null)?.plan?.name;
    return typeof name === "string" ? PLANS[name.toLowerCase()] : undefined;
  } catch {
    return;
  }
}

/** Kolik z částky v ceně se v měsíci vyčerpalo a od kterého dne se platí. */
function allowanceUse(rows: Row[], open: Set<string>) {
  const own = (r: Row) => r.actions && r.minutes && (r.larger || r.net > 1e-9 || !open.has(repoKey(r.repo)));
  const paidFrom = rows.reduce((first, r) => (own(r) && r.net > 1e-9 && r.day < first ? r.day : first), "9999");
  // Po vyčerpání zůstávají zdarma třeba běhy Dependabota, ty z částky neubírají.
  const used = rows.reduce((sum, r) => sum + (own(r) && r.day <= paidFrom ? r.discount : 0), 0);
  /** Cena řádku, jako by v tarifu žádné běhy nebyly. */
  const value = (r: Row) => (r.license ? 0 : own(r) && r.day <= paidFrom ? r.gross : Math.max(0, r.net));
  return { used, exhausted: paidFrom !== "9999", value, own };
}

async function trendOf(env: Env, now: Date, scope: string, rows: Row[], onlyActions?: boolean): Promise<Trend> {
  const m = month(now);
  const signal = AbortSignal.timeout(15000);
  validity(m.closed);
  const [open, known] = await Promise.all([publicRepos(env, scope, signal), planAllowance(env, scope, signal)]);
  const before = m.closed < 7 || !known ? await usageRows(env, scope, new Date(m.start - 1), signal, onlyActions).catch(() => []) : [];
  const use = allowanceUse(rows, open),
    last = allowanceUse(before, open);
  // Vyčerpaná částka z minulého měsíce tarif prozradí. Jinak platí nejnižší, do kterého se spotřeba vešla.
  const seen = Math.max(use.used, last.used);
  const tiers = [12, 18, 300];
  const plan =
    known ??
    (last.exhausted || use.exhausted
      ? tiers.reduce((a, b) => (Math.abs(b - seen) < Math.abs(a - seen) ? b : a))
      : (tiers.find((t) => seen <= t) ?? 300));
  const days = before.length ? 7 : Math.min(7, m.closed);
  const day = (back: number) => new Date(Date.parse(m.today) - back * dayMs).toISOString().slice(0, 10);
  const from = day(days);
  const items: Trend["items"] = new Map(),
    projects: Trend["projects"] = new Map(),
    spent: Trend["spent"] = new Map();
  for (const [list, { value, own }] of [[before, last], [rows, use]] as const)
    for (const r of list) {
      const repo = r.repo ? costName(r.repo, env) : NO_REPO;
      if (list === rows) spent.set(repo, (spent.get(repo) ?? 0) + r.net);
      if (r.day < from || r.day >= m.today) continue;
      const daily = value(r) / days;
      const item = items.get(r.item) ?? { actions: r.actions, drawn: 0, other: 0 };
      const kind = own(r) ? "drawn" : "other";
      item[kind] += daily;
      items.set(r.item, item);
      const project = projects.get(repo) ?? { drawn: 0, other: 0 };
      project[kind] += daily;
      projects.set(repo, project);
    }
  return { from, to: day(1), items, projects, spent, plan, exact: !!known, left: use.exhausted ? 0 : Math.max(0, plan - use.used) };
}

/** Stejné tempo i odečet jako u součtu účtu, jinak by si odhady odporovaly. */
function trendProjects(trend: Trend, now: Date, cost: Cost) {
  const remaining = (month(now).end - now.getTime()) / dayMs;
  const share = paidShare(trend, remaining);
  return projectParts(
    [...new Set([...trend.spent.keys(), ...trend.projects.keys()])].map((name) => {
      const amount = trend.spent.get(name) ?? 0,
        pace = trend.projects.get(name);
      return { name, amount, projected: amount + ((pace?.drawn ?? 0) * share + (pace?.other ?? 0)) * remaining };
    }),
    cost,
  );
}

/** Bez tempa platí průměr od začátku měsíce, u uzavřeného měsíce se neodhaduje. */
function plainProjects(rows: Row[], env: Env, now: Date, cost: Cost) {
  const m = month(now),
    grow = (m.end - now.getTime()) / (now.getTime() - m.start);
  const parts = new Map<string, CostPart>();
  for (const r of rows) {
    const name = r.repo ? costName(r.repo, env) : NO_REPO;
    const part = parts.get(name) ?? { name, amount: 0, projected: cost.projected === null ? null : 0 };
    part.amount += r.net;
    if (part.projected !== null) part.projected += r.net * (r.license ? 1 : 1 + grow);
    parts.set(name, part);
  }
  return projectParts([...parts.values()], cost);
}

const headers = (env: Env) => ({
  authorization: "Bearer " + env.GITHUB_BILLING_TOKEN!.trim(),
  "user-agent": "ops-hub",
  accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2026-03-10",
});

function githubReader(env: Env, now: Date, scope: string, historical = false) {
  const { type, login } = githubScope(scope);
  const endpoint = new URL(
    `https://api.github.com/${type === "user" ? "users" : "organizations"}/${login}/settings/billing/usage/summary`,
  );
  endpoint.searchParams.set("year", String(now.getUTCFullYear()));
  endpoint.searchParams.set("month", String(now.getUTCMonth() + 1));
  return async function read(signal: AbortSignal) {
    const r = await fetch(endpoint.toString(), {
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
    const data = monthly(parsed.body, scope, now, env);
    if (!historical)
      await credential(env.DB, "github-billing", now, r.headers.get("github-authentication-token-expiration"));
    return data;
  };
}

/** Jediný měsíční dotaz, bez přepočtu aktuálního rozpočtu, platnosti klíče a odhadů. */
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
  try {
    cost.detail!.projects = plainProjects(await usageRows(env, scope, end, AbortSignal.timeout(15000)), env, end, cost);
  } catch {
    // Rozpis je jen doplněk, uzávěrka platí i bez něj.
  }
  return cost;
}

export async function github(env: Env, now: Date, scope: string) {
  const current = await githubReader(env, now, scope)(AbortSignal.timeout(15000));
  const { closed } = month(now);
  const empty = !current.items.size;
  // Ověřená nula nemá co dělit. Začátkem měsíce ale o tempu vypovídá i minulý týden, po týdnu klidu platí nula.
  const rows = empty ? [] : await usageRows(env, scope, now, AbortSignal.timeout(15000), current.onlyActions).catch(() => undefined);
  const known = empty ? closed > 0 && closed < 7 : closed > 0 && !!rows?.length;
  let trend = known ? await trendOf(env, now, scope, rows!, current.onlyActions).catch(() => undefined) : undefined;
  if (empty && !trend?.items.size) trend = undefined;
  const result = prices(current, now, trend);
  if (rows && result.cost?.detail)
    result.cost.detail.projects = trend ? trendProjects(trend, now, result.cost) : plainProjects(rows, env, now, result.cost);
  return result;
}
