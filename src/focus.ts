import { RemoteHttpError } from "./accounts";
import { amount, costName, dayMs, month, projectParts, SHARED, total, validity, type Cost, type CostPart } from "./costs";
import { readJson } from "./http";
import { timestamp } from "./time";
import type { Env } from "./types";

type Source = "vercel-billing" | "cloudflare-billing";
type Product = { sum: number; variable: number; subscription: number; days: Set<number> };

export class UnassignedCosts extends Error {
  constructor(
    message = "Cloudflare uvádí jen položky bez účtu nebo v jiné měně. Pro tento účet nelze určit částku v USD.",
  ) {
    super(message);
  }
}

function previousMonth(now: Date, source: Source) {
  const prev = month(new Date(month(now, source === "vercel-billing").start - 1));
  return { ...prev, closed: prev.days };
}

/** Vercel účtuje po dnech v Los Angeles. V den změny času má den 23 nebo 25 hodin.
 * V 00 UTC je tam ještě předchozí den a do místní půlnoci se posun nezmění. */
function midnights(m: ReturnType<typeof month>, pacific: boolean) {
  const hour = pacific
    ? new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" })
    : null;
  return Array.from({ length: m.closed + 1 }, (_, day) => {
    const utc = m.start + day * dayMs;
    const offset = hour ? 24 - Number(hour.format(utc)) : 0;
    return new Date(utc + offset * 3_600_000).toISOString();
  });
}

function dollars(value: unknown) {
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) value = Number(value);
  validity(typeof value === "number" && amount(Math.abs(value)));
  return value;
}

/** JSONL může mít i pro jeden tým několik MB. Držíme jen rozpracovaný řádek a součty.
 * Chybná odpověď, včetně useknutého posledního řádku, zneplatní celý snímek. */
async function lines(response: Response, add: (value: unknown) => void) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0,
    pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      validity(bytes <= 32 * 1024 * 1024);
      const parts = (pending + decoder.decode(value, { stream: true })).split("\n");
      pending = parts.pop()!;
      validity(pending.length <= 64 * 1024);
      for (const line of parts) {
        validity(line.length <= 64 * 1024);
        if (line.trim()) add(JSON.parse(line));
      }
    }
    pending += decoder.decode();
    if (pending.trim()) add(JSON.parse(pending));
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  }
}

/** Výpis může začínat až po prvním dni měsíce jen tehdy, když dřív žádné předplatné neběželo. */
async function subscribedFrom(scope: string, token: string, opened: string) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${scope}/billable-usage/info`, {
    headers: { authorization: "Bearer " + token },
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new RemoteHttpError(response.status, response.headers.get("retry-after"));
  }
  const parsed = await readJson(response, 200_000);
  validity("body" in parsed);
  const body = parsed.body as { success?: boolean; result?: { subscriptions?: { start_timestamp?: unknown }[] } };
  const list = body?.result?.subscriptions;
  validity(body?.success === true && Array.isArray(list) && list.length);
  return list.every((s) => {
    const start = timestamp(s?.start_timestamp);
    validity(start);
    return start.slice(0, 10) >= opened.slice(0, 10);
  });
}

/** Uzávěrka minulého měsíce po produktech a projektech. */
export type History = { days: number; items: Map<string, number>; projects: Map<string, number> };

/** Oba zdroje poskytují denní náklady ve formátu FOCUS. Měsíc čteme pokaždé
 * celý, aby se uplatnila i zpětná změna ceny nebo přiřazení kreditů. */
export async function focusCost(
  env: Env,
  now: Date,
  source: Source,
  scope: string,
  previous = false,
  history?: History,
): Promise<Cost | null> {
  const vercel = source === "vercel-billing";
  validity(vercel ? /^team_[A-Za-z0-9]{1,64}$/.test(scope) : /^[0-9a-f]{32}$/.test(scope));
  const m = previous ? previousMonth(now, source) : month(now, vercel);
  if (!m.closed) return null;
  const dates = midnights(m, vercel);
  const from = dates[0],
    to = dates[m.closed];
  const token = (vercel ? env.VERCEL_BILLING_TOKEN : env.CF_BILLING_TOKEN)?.trim();
  validity(token);
  const url = vercel
    ? "https://api.vercel.com/v1/billing/charges?" + new URLSearchParams({ teamId: scope, from, to })
    : "https://api.cloudflare.com/client/v4/accounts/" + scope + "/billable/usage";
  let response = await fetch(url, {
    method: vercel ? "GET" : "POST",
    headers: { authorization: "Bearer " + token, ...(vercel ? {} : { "content-type": "application/json" }) },
    // POST Cloudflare je čtecí dotaz. Granularity by vynechala některé typy kreditů.
    body: vercel ? undefined : JSON.stringify({ Metric: "cost", TimePeriod: { From: from, To: to } }),
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  // Novější výpis Cloudflare zpřístupnil jen některým účtům, ostatní mají první verzi se stejnými částkami.
  // Ta vrací celá zúčtovací období, jejichž první den spadá do dotazu. Období začaté v minulém měsíci by jinak
  // chybělo, proto se ptáme o 31 dní dřív a dny mimo kalendářní měsíc vynecháme.
  const older = !vercel && response.status === 403;
  if (older) {
    await response.body?.cancel();
    const day = (iso: string) => iso.slice(0, 10);
    const query = new URLSearchParams({ from: day(new Date(m.start - 31 * dayMs).toISOString()), to: day(to) });
    response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${scope}/billable-usage?${query}`, {
      headers: { authorization: "Bearer " + token },
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
  }
  if (
    response.status !== 200 ||
    response.headers.has("content-range") ||
    response.headers.get("link")?.includes('rel="next"')
  ) {
    await response.body?.cancel();
    throw new RemoteHttpError(response.status, response.headers.get("retry-after"));
  }

  const products = new Map<string, Product>();
  // Totéž zvlášť pro každý projekt Vercelu. Cloudflare projekt ani Worker ve výpisu neuvádí.
  const perProject = new Map<string, Map<string, Product>>();
  const buckets = new Map(dates.map((date, index) => [date, index]));
  function bucket(value: unknown) {
    if (typeof value !== "string") return;
    // U většího týmu se týž čas opakuje v tisících řádků.
    return buckets.get(value) ?? buckets.get(timestamp(value) ?? "");
  }
  let last = 0,
    omitted = 0,
    opened = "";
  function add(value: unknown) {
    const row = value as Record<string, unknown>;
    validity(row && typeof row === "object" && !Array.isArray(row));
    if (vercel) validity(row.SubAccountId === scope && row.BillingCurrency === "USD");
    else {
      // U smluvních položek může účet chybět. Cizí explicitní účet vždy zneplatní výpis.
      validity(row.BillingAccountId == null || row.BillingAccountId === scope);
      if (row.BillingAccountId == null || (typeof row.BillingCurrency === "string" && row.BillingCurrency !== "USD")) {
        omitted++;
        return;
      }
      validity(row.BillingCurrency === "USD");
    }
    if (older) {
      const period = timestamp(row.BillingPeriodStart),
        start = timestamp(row.ChargePeriodStart);
      validity(period && start);
      if (!opened || period < opened) opened = period;
      if (start < from || start >= to) return;
    }
    const day = bucket(row.ChargePeriodStart);
    validity(day != null && day < m.closed && bucket(row.ChargePeriodEnd) === day + 1);
    last = Math.max(last, day + 1);
    const name = vercel ? row.ServiceName : (row.x_ProductFamilyName ?? row.x_BillableMetricName ?? row.ServiceFamilyName ?? row.ServiceName);
    validity(typeof name === "string" && name.trim());
    const category = row.ChargeCategory;
    validity(
      category === "Usage" ||
        category === "Purchase" ||
        category === "Credit" ||
        category === "Adjustment" ||
        category === "Tax",
    );
    validity(row.ChargeClass == null || row.ChargeClass === "Correction");
    const usd = dollars(row.BilledCost);
    const count = (into: Map<string, Product>) => {
      const item = into.get(name) ?? { sum: 0, variable: 0, subscription: 0, days: new Set<number>() };
      item.sum += usd;
      if (row.ChargeClass !== "Correction") {
        if (category === "Usage") item.variable += usd;
        if (vercel && category === "Purchase") {
          item.subscription += usd;
          item.days.add(day);
        }
      }
      into.set(name, item);
    };
    count(products);
    validity(products.size <= 250);
    if (vercel && usd) {
      const tag = (row.Tags as { ProjectName?: unknown } | null | undefined)?.ProjectName;
      const project = typeof tag === "string" && tag.trim() ? tag : SHARED;
      const own = perProject.get(project) ?? new Map<string, Product>();
      count(own);
      perProject.set(project, own);
    }
  }
  if (vercel) {
    await lines(response, add);
  } else {
    const parsed = await readJson(response, 8_000_000);
    validity("body" in parsed);
    const body = parsed.body as {
      success: boolean;
      errors?: unknown[];
      result: unknown[];
      result_info?: { total_pages?: number; total_count?: number; cursors?: { after?: string } };
    };
    const info = body?.result_info;
    validity(
      body?.success === true &&
        (!body.errors || (Array.isArray(body.errors) && !body.errors.length)) &&
        Array.isArray(body.result) &&
        (info?.total_pages ?? 1) <= 1 &&
        !info?.cursors?.after &&
        (info?.total_count == null || info.total_count === body.result.length),
    );
    for (const row of body.result) add(row);
  }
  // Bez období, které běželo prvního, by částka tiše vynechala začátek měsíce.
  const fresh = opened > from;
  if (fresh && !(await subscribedFrom(scope, token, opened)))
    throw new UnassignedCosts("Cloudflare vrátil jen část měsíce. Hub to při dalším denním čtení zkusí znovu.");
  if (!last && omitted) throw new UnassignedCosts();
  // Prázdný výpis není potvrzená nulová cena.
  if (!last) return null;
  // Jeden den může mít výkaz zpoždění. Další dny bez položek Vercel podle FOCUS vynechává.
  const idle = vercel && m.closed - last > 1;
  const covered = idle ? m.closed : last;
  const forecast = !previous && !omitted && !fresh && (vercel || m.closed - last <= 1);
  // Jeden den o měsíci nic neřekne. Chybějící dny okna doplní průměr minulého měsíce. Cloudflare účtuje
  // až po vyčerpání objemu v ceně, často jen pár dnů v měsíci, proto má okno celý měsíc.
  const span = vercel ? 7 : m.days;
  const filled = history && covered < span ? span - covered : 0;
  const recurring = (name: string, p: Product) => {
    if (p.days.size !== covered) return false;
    if (covered >= 2) return true;
    // První den paušál pozná podle stejné denní částky v minulém měsíci.
    const before = (history?.items.get(name) ?? 0) / (history?.days ?? 1);
    return p.subscription > 0 && Math.abs(before - p.subscription) <= p.subscription * 0.15;
  };
  // Služby se stejným náhradním názvem spojíme až po rozpoznání jejich vlastního paušálu.
  const rest = m.days - covered;
  const items = new Map<string, CostPart>();
  const fixed = new Set<string>();
  // Letošní tempo patří projektům, které produkt používají. Doplněk z minulého měsíce produkt u projektu nezná.
  const pace = new Map<string, { usage: number; positive: number }>();
  let past = 0;
  const addPart = (into: Map<string, CostPart>, name: string, amount: number, extra: number) => {
    const item = into.get(name) ?? { name, amount: 0, projected: forecast ? 0 : null };
    item.amount += amount;
    if (item.projected != null) item.projected += amount + extra;
    into.set(name, item);
  };
  const seen = new Set<string>();
  for (const [raw, p] of products) {
    const name = costName(raw, env);
    const flat = recurring(name, p);
    if (flat) fixed.add(raw);
    // Nákup, který není paušál, se neopakuje ani podle minulého měsíce. Sloučený název srovnáme jen jednou.
    const before = flat || p.subscription || seen.has(name) ? 0 : (history?.items.get(name) ?? 0) / (history?.days ?? 1);
    seen.add(name);
    const usage = (Math.max(0, p.variable) * rest) / (covered + filled);
    const added = (Math.max(0, before) * filled * rest) / (covered + filled);
    past += added;
    pace.set(raw, { usage, positive: 0 });
    addPart(items, name, p.sum, usage + added + (flat ? (p.subscription * rest) / covered : 0));
  }
  for (const own of perProject.values()) for (const [product, p] of own) pace.get(product)!.positive += Math.max(0, p.variable);
  const projects = new Map<string, CostPart>();
  const old = new Map(history?.projects);
  for (const [raw, own] of perProject) {
    const name = costName(raw, env);
    for (const [product, p] of own) {
      const { usage, positive } = pace.get(product)!;
      const flat = fixed.has(product);
      addPart(projects, name, p.sum, (positive ? (Math.max(0, p.variable) / positive) * usage : 0) + (flat ? (p.subscription * rest) / covered : 0));
      // Paušál se prodlužuje sám, do podílu na spotřebě minulého měsíce nepatří.
      if (flat) old.set(name, (old.get(name) ?? 0) - (history?.items.get(costName(product, env)) ?? 0));
    }
  }
  // Doplněk se dělí podle minulé útraty. Dostane ho i projekt, který zatím kryjí kredity a ve výpisu chybí.
  if (!old.size) for (const [name, p] of projects) old.set(name, p.amount);
  const weights = [...old].filter(([name, n]) => n >= 0.005 && (name !== SHARED || projects.has(name)));
  const weight = weights.reduce((s, [, n]) => s + n, 0);
  if (past && weight) for (const [name, n] of weights) addPart(projects, name, 0, (n / weight) * past);
  const sum = total([...items.values()], dates[last - 1].slice(0, 10));
  const basis = vercel
    ? "Vercel po kreditech za uzavřené dny v Los Angeles."
    : "Cloudflare uvádí cenu měřené spotřeby za uzavřené dny v UTC. " +
      (older ? "Pevné předplatné v částce není." : "Paušály mohou chybět.");
  const note = omitted
    ? `Jen část výpisu. Počet vynechaných položek bez účtu nebo mimo USD je ${omitted}.`
    : previous
      ? `Výpis za uzavřený měsíc. Poslední položka je z ${sum.detail.asOf}.`
      : vercel
        ? "Odhad prodlužuje tempo spotřeby a denně vykázaných paušálů. " +
          (filled ? "Než uplyne prvních sedm dnů, chybějící dny doplňuje průměr minulého měsíce. " : "") +
          "Jednorázové nákupy počítá jednou."
        : fresh
          ? `Předplatné začalo ${opened.slice(0, 10)}, odhad bude od příštího měsíce.`
          : filled
            ? "Odhad vychází z průměru za den, chybějící dny měsíce doplňuje průměr minulého měsíce. Spotřeba v ceně tarifu se totiž vyčerpá až v jeho průběhu."
            : "Odhad vychází z průměru za den.";
  return {
    period: m.period,
    through: m.through,
    ...sum,
    detail: { ...sum.detail, projects: vercel ? projectParts([...projects.values()], sum) : undefined, omitted: omitted || undefined },
    basis: basis + " " + note + (idle ? " Po poslední položce Vercel další spotřebu nevykázal." : ""),
  };
}
