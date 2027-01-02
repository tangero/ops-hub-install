import type { Env, ReportCheck } from "./types";
import { account, publishChecks, remoteJson, RemoteHttpError } from "./accounts";
import { closedGithubCost, github } from "./github-billing";
import { amount, costWrite, dayMs as msDay, month, round, validity, type Cost } from "./costs";
import { focusCost, UnassignedCosts, type History } from "./focus";
export { githubScope, actionsCost, githubCosts } from "./github-billing";

export function billingSources(env: Env) {
  return {
    "github-billing": {
      label: "GitHub",
      check: "billing.actions",
      scope: env.GITHUB_BILLING_ACCOUNT,
      token: env.GITHUB_BILLING_TOKEN,
    },
    "cloudflare-billing": {
      label: "Cloudflare",
      check: "hub.billing.cloudflare",
      scope: env.CF_BILLING_ACCOUNT,
      token: env.CF_BILLING_TOKEN,
    },
    "vercel-billing": {
      label: "Vercel",
      check: "hub.billing.vercel",
      scope: env.VERCEL_BILLING_TEAM,
      token: env.VERCEL_BILLING_TOKEN,
    },
    "railway-usage": {
      label: "Railway",
      check: "billing.railway",
      scope: env.RAILWAY_WORKSPACE,
      token: env.RAILWAY_VIEW_TOKEN,
    },
  };
}
type Service = keyof ReturnType<typeof billingSources>;
export const billingKey = (service: Service, scope: string) =>
  service === "vercel-billing" ? scope : scope.toLowerCase();

function estimate(total: number, start: number, end: number, now: Date) {
  const elapsed = now.getTime() - start;
  return elapsed >= msDay && elapsed < end - start ? round((total * (end - start)) / elapsed) : null;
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

/** Opravu historie provádíme po uložení aktuálního výsledku. Zpoždění uzávěrky
 * nesmí vynulovat ani označit za vadný nový měsíc. */
async function closePrevious(env: Env, now: Date, service: Service, scope: string, id: string, label: string) {
  if (service === "railway-usage") return "";
  const pacific = service === "vercel-billing";
  const current = month(now, pacific);
  const m = month(new Date(current.start - 1));
  try {
    const stored = await env.DB.prepare(
      `SELECT json_extract(c.detail,'$.asOf') AS day,coalesce(c.measured_at,a.measured_at) AS measured_at,
              c.projected,c.amount,json_extract(c.detail,'$.projects') IS NULL AS unsplit,a.amount AS actions_amount,s.first_attempt_at,s.empty_billing_period
       FROM sources s LEFT JOIN costs c ON c.project_id=s.project_id AND c.period=? AND c.service=? AND c.currency='USD'
       LEFT JOIN costs a ON s.source='hub-github-billing' AND a.project_id=s.project_id AND a.period=?
         AND a.service='GitHub Actions' AND a.currency='USD'
       WHERE s.project_id=? AND s.source=?`,
    )
      .bind(m.period, label, m.period, id, "hub-" + service)
      .first<{
        day: string | null;
        measured_at: string | null;
        projected: number | null;
        amount: number | null;
        unsplit: number;
        actions_amount: number | null;
        first_attempt_at: string | null;
        empty_billing_period: string | null;
      }>();
    if (!stored) return "";
    if (!stored.measured_at) {
      // První spotřeba mohla přijít až poslední den. Nově připojenému účtu do minulosti nesaháme.
      if (!stored.first_attempt_at || month(new Date(stored.first_attempt_at), pacific).start >= m.end) return "";
      if (pacific && stored.empty_billing_period === m.period) return "";
    } else if (!(stored.unsplit && stored.amount && service !== "cloudflare-billing")) {
      // Uzávěrku z doby před rozpisem podle projektů načteme ještě jednou, jinak by nebylo s čím srovnat růst.
      const read = month(new Date(stored.measured_at), pacific);
      // GitHub uvádí i rozpracovaný den, proto samotné datum posledního dne nestačí.
      if (stored.day === m.through && read.start >= m.end) return "";
      if (pacific && read.start === m.end && read.closed >= 2 && stored.projected === null) return "";
    }
    const final =
      service === "github-billing"
        ? await closedGithubCost(env, now, scope)
        : await focusCost(env, now, service, scope, true);
    if (!final && !stored.measured_at) {
      // Vercel vynechává neúčtované dny. Ulož jen období, za které vrátil prázdný výpis
      // i po dvou uzavřených dnech. Chybu čtení zopakujeme, částku 0 do historie nevkládáme.
      if (pacific && current.closed >= 2)
        await env.DB.prepare(
          `UPDATE sources SET empty_billing_period=? WHERE project_id=? AND source='hub-vercel-billing'
           AND (empty_billing_period IS NULL OR empty_billing_period<?)`,
        )
          .bind(m.period, id, m.period)
          .run();
      return "";
    }
    if (final?.detail && (!stored.day || stored.day <= final.detail.asOf)) {
      if ((stored.amount || stored.actions_amount) && !final.detail.items.length)
        return ` Výpis za ${m.period} se zatím nepodařilo doplnit.`;
      const writes = [costWrite(env.DB, final, label, id, now.toISOString())];
      if (service === "github-billing") {
        writes.push(
          env.DB.prepare(
            "DELETE FROM costs WHERE period=? AND service='GitHub Actions' AND project_id=? AND currency='USD' AND measured_at<=?",
          ).bind(m.period, id, now.toISOString()),
        );
      }
      await env.DB.batch(writes);
      return "";
    }
  } catch {
    // Při dalším denním čtení se pokusíme znovu, bez předání chybového těla poskytovatele.
  }
  return ` Výpis za ${m.period} se zatím nepodařilo doplnit.`;
}

/** Jen uzávěrka načtená po konci měsíce a bez vynechaných položek. */
async function lastMonth(env: Env, now: Date, service: Service, label: string, id: string): Promise<History | undefined> {
  const pacific = service === "vercel-billing";
  const m = month(now, pacific),
    before = month(new Date(m.start - 1));
  const row = await env.DB.prepare(
    "SELECT detail,measured_at FROM costs WHERE period=? AND service=? AND project_id=? AND currency='USD' AND projected IS NULL",
  )
    .bind(before.period, label, id)
    .first<{ detail: string | null; measured_at: string }>();
  if (!row?.detail || month(new Date(row.measured_at), pacific).start < m.start) return;
  const detail: NonNullable<Cost["detail"]> = JSON.parse(row.detail);
  if (detail.omitted) return;
  const map = (parts?: { name: string; amount: number }[]) =>
    new Map(parts?.map((p) => [p.name, p.amount]));
  return { days: before.days, items: map(detail.items), projects: map(detail.projects) };
}

export async function runBilling(env: Env, now: Date, service: Service) {
  const target = billingSources(env)[service];
  const scope = target.scope?.trim();
  if (!scope || !target.token?.trim()) throw new Error("Chybí účet nebo klíč pro čtení spotřeby.");
  const label = target.label;
  const id = await account(env.DB, service, label, billingKey(service, scope), now);
  const base = { id: target.check, area: "Náklady" };
  let cost: Cost | null, actions: Cost | undefined;
  try {
    if (service === "github-billing") {
      ({ cost, actions } = await github(env, now, scope));
    } else if (service === "railway-usage") cost = await railway(env, now, scope);
    else {
      cost = await focusCost(env, now, service, scope, false, await lastMonth(env, now, service, label, id));
      // Zpětná sleva může snížit částku. Prázdný či kratší výpis po měření ale není takovou opravou.
      const previous = await env.DB.prepare(
        "SELECT json_extract(detail,'$.asOf') AS day FROM costs WHERE period=? AND service=? AND project_id=? AND currency='USD'",
      )
        .bind(month(now, service === "vercel-billing").period, label, id)
        .first<{ day: string | null }>();
      validity(!previous || (cost?.detail && (!previous.day || previous.day <= cost.detail.asOf)));
    }
  } catch (err) {
    const reason =
      err instanceof RemoteHttpError || err instanceof UnassignedCosts
        ? err.message
        : err instanceof Error && /^GitHub vrátil HTTP \d{3} nebo neúplný souhrn\.$/.test(err.message)
          ? err.message
          : "Zkontroluj účet, oprávnění a zúčtovací období.";
    const message = `Spotřebu ${label} se nepodařilo načíst. ${reason}`;
    await publishChecks(env.DB, id, service, [{ ...base, state: "unknown", message }], now, 1440, { error: message });
    // Opakování téhož výpisu za pár minut smluvní položky k účtu nepřiřadí.
    if (err instanceof UnassignedCosts) return { message, partial: true };
    throw new Error(message);
  }
  const monitored = actions ?? cost;
  if (!monitored) {
    // Před první půlnocí se služba vůbec nečetla. Dřívější chybu, ticho ani
    // poplach nemůže ukončit samotná změna kalendáře. Nezapisuj ani úspěch úlohy.
    if (!month(now, service === "vercel-billing").closed) {
      const source = "hub-" + service;
      const unresolved = await env.DB.prepare(
        `SELECT 1 FROM sources s LEFT JOIN checks_current c
           ON c.project_id=s.project_id AND c.check_id=s.source || ':silent'
         WHERE s.project_id=? AND s.source=? AND
           (s.last_error IS NOT NULL OR s.failures>0 OR c.state='fail')`,
      )
        .bind(id, source)
        .first();
      if (unresolved) return false as const;
    }
    const message = `${label} zatím nemá vykázané položky za tento měsíc.`;
    // Žádný problém k řešení ani potvrzené měření. Předchozí last_ok_at se neposune.
    await publishChecks(env.DB, id, service, [{ ...base, state: "ok", message }], now, 1440, { waiting: true });
    return message + (await closePrevious(env, now, service, scope, id, label));
  }
  const ts = now.toISOString(),
    show = (n: number) => n.toLocaleString("cs-CZ", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  const budget = actions ? env.GITHUB_BUDGET_USD : service === "railway-usage" ? env.RAILWAY_BUDGET_USD : undefined;
  if (budget && (!amount(Number(budget)) || Number(budget) === 0))
    throw new Error("Rozpočet musí být kladná částka v USD.");
  const over = !!budget && Math.max(monitored.amount, monitored.projected || 0) > Number(budget);
  const message = [
    actions ? `Běhy Actions celkem ${actions.minutes} min.` : "",
    monitored.detail ? `Data k ${monitored.detail.asOf}.` : "",
    `Dosud ${show(monitored.amount)} USD.`,
    monitored.projected != null
      ? `Odhad do ${monitored.through} je ${show(monitored.projected)} USD.`
      : "Na odhad zatím chybí dostatek čerstvých údajů.",
    budget ? `Rozpočet ${show(Number(budget))} USD.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const check: ReportCheck = {
    ...base,
    state: over ? "warn" : "ok",
    message,
    value: monitored.amount,
    unit: "USD",
    details: [{ title: "Jak částka vznikla", lines: [monitored.basis] }],
  };
  if (!cost) {
    const missing = "Chybí součet za všechny produkty GitHubu. Rozpočet Actions se dál hlídá.";
    await publishChecks(env.DB, id, service, [check], now, 1440, { missing });
    return { message: missing, partial: true };
  }
  const missing = cost.detail?.omitted
    ? "Cloudflare uvádí i položky bez účtu nebo mimo USD. V součtu nejsou zahrnuté."
    : "";
  await publishChecks(env.DB, id, service, [check], now, 1440, {
    missing,
    onSample: (guard) => {
      const writes = [costWrite(env.DB, cost, label, id, ts, guard)];
      // Starší vydání uložilo jen Actions. Po úspěšném čtení měsíce je už zahrnuje GitHub.
      if (actions)
        writes.push(
          env.DB.prepare(
            `DELETE FROM costs WHERE period=? AND project_id=? AND service='GitHub Actions' AND measured_at<=? AND ${guard.sql}`,
          ).bind(cost.period, id, ts, ...guard.args),
        );
      return writes;
    },
  });
  const note = await closePrevious(env, now, service, scope, id, label);
  if (missing) return { message: missing + note, partial: true };
  return `${label} · spotřeba za období od ${cost.period} uložena.` + note;
}
