import type { Env, ReportCheck } from "./types";
import { account, publishChecks, remoteJson } from "./accounts";
import { credential } from "./health";
import { readJson } from "./http";

type Cost = {
  period: string;
  basis: string;
  amount: number;
  projected: number | null;
  minutes?: number;
  through: string;
};
type Service = "github-billing" | "railway-usage";
const names: Record<Service, string> = { "github-billing": "GitHub Actions", "railway-usage": "Railway" };
const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e10;
const round = (v: number) => Math.round(v * 1e6) / 1e6;
const msDay = 86400_000;
const validity = (ok: unknown): void => {
  if (!ok) throw new Error("Neúplné údaje služby o spotřebě.");
};
function estimate(total: number, start: number, end: number, now: Date) {
  const elapsed = now.getTime() - start;
  return elapsed >= msDay && elapsed < end - start ? round((total * (end - start)) / elapsed) : null;
}
export function githubScope(raw?: string) {
  const match = /^(user|org)\/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)$/.exec(raw ?? "");
  if (!match) throw new Error("Zadej účet GitHub ve tvaru user/jmeno nebo org/jmeno.");
  return { type: match[1], login: match[2] };
}

/** Souhrn používá pro délku běhu hrubé minuty, pro cenu čistou částku po slevách.
 * Započteme i úložiště Actions v USD. Nikdy jeho jednotky nepřičteme k minutám. */
export function actionsCost(value: unknown, scope: string, now: Date): Cost {
  const { type, login } = githubScope(scope);
  const row = value as {
    user?: string;
    organization?: string;
    timePeriod: { year: number; month: number };
    usageItems: {
      product: string;
      unitType: string;
      netAmount: number;
      grossQuantity: number;
      sku: string;
    }[];
  };
  const year = now.getUTCFullYear(),
    month = now.getUTCMonth() + 1;
  const owner = type === "user" ? row?.user : row?.organization;
  validity(
    typeof owner === "string" &&
      owner.toLowerCase() === login.toLowerCase() &&
      row?.timePeriod?.year === year &&
      row.timePeriod.month === month &&
      Array.isArray(row.usageItems),
  );
  let usd = 0,
    minutes = 0;
  for (const item of row.usageItems) {
    validity(
      typeof item?.product === "string" &&
        item.product.toLowerCase() === "actions" &&
        amount(item.netAmount) &&
        amount(item.grossQuantity) &&
        typeof item.unitType === "string" &&
        item.unitType.length > 0 &&
        typeof item.sku === "string" &&
        item.sku.length > 0,
    );
    usd += item.netAmount;
    if (item.unitType.toLowerCase() === "minutes") minutes += item.grossQuantity;
  }
  validity(amount(usd) && amount(minutes));
  const start = Date.UTC(year, month - 1, 1),
    end = Date.UTC(year, month, 1);
  return {
    period: now.toISOString().slice(0, 7),
    basis: "GitHub Actions po slevách. Odhad předpokládá stejné tempo výdajů do konce kalendářního měsíce v UTC.",
    amount: round(usd),
    projected: estimate(usd, start, end, now),
    minutes: round(minutes),
    through: new Date(end - 1).toISOString().slice(0, 10),
  };
}
async function actions(env: Env, now: Date, scope: string) {
  const { type, login } = githubScope(scope);
  const endpoint = new URL(
    `https://api.github.com/${type === "user" ? "users" : "organizations"}/${login}/settings/billing/usage/summary`,
  );
  endpoint.search = new URLSearchParams({
    product: "Actions",
    year: String(now.getUTCFullYear()),
    month: String(now.getUTCMonth() + 1),
  }).toString();
  const r = await fetch(endpoint.toString(), {
    headers: {
      authorization: "Bearer " + env.GITHUB_BILLING_TOKEN!.trim(),
      "user-agent": "ops-hub",
      accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2026-03-10",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok || r.headers.get("link")?.includes('rel="next"')) {
    await r.body?.cancel();
    throw new Error(`GitHub vrátil HTTP ${r.status} nebo neúplný souhrn.`);
  }
  const parsed = await readJson(r, 800000);
  if ("error" in parsed) throw new Error("Neplatná odpověď služby GitHub.");
  const cost = actionsCost(parsed.body, scope, now);
  await credential(env.DB, "github-billing", now, r.headers.get("github-authentication-token-expiration"));
  return cost;
}

const workspaceQuery = `query HubUsage($id:String!) { workspace(workspaceId:$id) { id customer { currentUsage billingPeriod { start end } } } }`;
export function railwayCost(value: unknown, workspace: string, now: Date): Cost {
  const body = value as {
    errors?: unknown[];
    data: {
      workspace: { id: string; customer: { currentUsage: number; billingPeriod: { start: string; end: string } } };
    };
  };
  const selected = body?.data?.workspace;
  const c = selected?.customer;
  validity(!body?.errors?.length && selected?.id === workspace && amount(c?.currentUsage) && !!c?.billingPeriod);
  const { start, end } = c.billingPeriod;
  const from = Date.parse(start),
    until = Date.parse(end);
  validity(
    typeof start === "string" &&
      typeof end === "string" &&
      from <= now.getTime() &&
      until > now.getTime() &&
      until - from <= 35 * msDay,
  );
  const first = new Date(from).toISOString().slice(0, 10),
    last = new Date(until - 1).toISOString().slice(0, 10);
  return {
    period: first.slice(0, 7),
    amount: round(c.currentUsage),
    projected: estimate(c.currentUsage, from, until, now),
    through: last,
    basis: `Spotřeba Railway od ${first} do ${last} UTC. Odhad podle dosavadního tempa v tomto zúčtovacím období. Nezohledňuje případné dobropisy ani paušál.`,
  };
}
async function railway(env: Env, now: Date, workspace: string) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(workspace)) throw new Error("Zadej ID prostoru Railway.");
  // Vždy jediný čtecí dotaz na pevnou adresu, bez projektů a proměnných.
  const body = await remoteJson(
    "https://backboard.railway.com/graphql/v2",
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + env.RAILWAY_VIEW_TOKEN!.trim() },
      body: JSON.stringify({ query: workspaceQuery, variables: { id: workspace } }),
    },
    100000,
  );
  return railwayCost(body, workspace, now);
}

export async function runBilling(env: Env, now: Date, service: Service) {
  const github = service === "github-billing";
  const scope = (github ? env.GITHUB_BILLING_ACCOUNT : env.RAILWAY_WORKSPACE)?.trim();
  if (!scope) throw new Error("Chybí účet pro čtení spotřeby.");
  const label = names[service];
  const id = await account(env.DB, service, label, scope.toLowerCase(), now);
  const base = { id: github ? "billing.actions" : "billing.railway", area: "Náklady" };
  let cost: Cost;
  try {
    cost = github ? await actions(env, now, scope) : await railway(env, now, scope);
  } catch (err) {
    const reason =
      err instanceof Error && /^GitHub vrátil HTTP \d{3} nebo neúplný souhrn\.$/.test(err.message)
        ? err.message
        : "Zkontroluj účet, oprávnění a zúčtovací období.";
    const message = `Spotřebu ${label} se nepodařilo načíst. ${reason}`;
    await publishChecks(env.DB, id, service, [{ ...base, state: "unknown", message }], now, 1440, { error: message });
    throw new Error(message);
  }
  const ts = now.toISOString(),
    show = (n: number) => n.toLocaleString("cs-CZ", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  const budget = github ? env.GITHUB_BUDGET_USD : env.RAILWAY_BUDGET_USD;
  if (budget && (!amount(Number(budget)) || Number(budget) === 0))
    throw new Error("Rozpočet musí být kladná částka v USD.");
  const over = !!budget && Math.max(cost.amount, cost.projected || 0) > Number(budget);
  const message = [
    cost.minutes != null ? `Běhy celkem ${cost.minutes} min.` : "",
    `Dosud ${show(cost.amount)} USD.`,
    cost.projected != null
      ? `Odhad do ${cost.through} je ${show(cost.projected)} USD.`
      : "Odhad je dostupný po celém dni.",
    budget ? `Rozpočet ${show(Number(budget))} USD.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const check: ReportCheck = {
    ...base,
    state: over ? "warn" : "ok",
    message,
    value: cost.amount,
    unit: "USD",
    details: [{ title: "Jak částka vznikla", lines: [cost.basis] }],
  };
  const before = [
    env.DB.prepare(
      `INSERT INTO costs(period,service,project_id,currency,amount,projected,measured_at,basis)
   VALUES(?,?,?,'USD',?,?,?,?) ON CONFLICT(period,service,project_id,currency)
   DO UPDATE SET amount=excluded.amount,projected=excluded.projected,measured_at=excluded.measured_at,basis=excluded.basis
   WHERE costs.measured_at<=excluded.measured_at`,
    ).bind(cost.period, label, id, cost.amount, cost.projected, ts, cost.basis),
  ];
  await publishChecks(env.DB, id, service, [check], now, 1440, { before });
  return `${label} · spotřeba za období od ${cost.period} uložena.`;
}
