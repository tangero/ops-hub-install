import { accountId } from "./accounts";
import { billingKey, billingSources } from "./billing";
import type { CfConfig } from "./cf/config";
import { dayMs, month, type Cost } from "./costs";
import type { Env } from "./types";

type Reading = {
  amount: number | null;
  projected: number | null;
  basis: string;
  detail: string | null;
  measured_at: string | null;
  failed: number;
  incomplete: number;
};

export function priceModel(env: Env) {
  if (!env.CF_USAGE_TOKEN || !env.CF_CONFIG) return;
  try {
    const config: CfConfig = JSON.parse(env.CF_CONFIG);
    if (
      typeof config.account === "string" &&
      /^[0-9a-f]{32}$/.test(config.account) &&
      (config.monthlyBase != null || Object.values(config.meters ?? {}).some((m) => m.perMillion != null))
    )
      return config.account;
  } catch {
    // Neplatné nastavení hlásí konektor Cloudflare v Měření.
  }
}

export function costsEnabled(env: Env) {
  return !!(
    env.GITHUB_BILLING_ACCOUNT ||
    env.GITHUB_BILLING_TOKEN ||
    env.VERCEL_BILLING_TEAM ||
    env.VERCEL_BILLING_TOKEN ||
    env.CF_BILLING_ACCOUNT ||
    env.CF_BILLING_TOKEN ||
    priceModel(env)
  );
}

/** Jen vybraný účet a jeho aktuální kalendářní měsíc. Změna účtu nebo vypnutí
 * klíče se projeví už při čtení, tedy i před následujícím průchodem cronu. */
export async function costOverview(env: Env, now = new Date()) {
  const sources = billingSources(env);
  const services = ["cloudflare-billing", "vercel-billing", "github-billing"] as const;
  const providers = await Promise.all(
    services.map(async (service) => {
      const config = sources[service];
      const m = month(now, service === "vercel-billing");
      const rates = service === "cloudflare-billing" && !config.token?.trim() ? priceModel(env) : undefined;
      // Po samotném odebrání klíče smějí naskočit vlastní sazby jen pro tentýž účet.
      const model = !config.scope?.trim() || config.scope.trim() === rates ? rates : undefined;
      const base = { name: config.label, period: m.period, through: m.through, model: !!model };
      const scope = model || config.scope?.trim();
      if (!scope || (!model && !config.token?.trim()))
        return { ...base, state: config.token || scope ? "setup" : "off", amount: null, projected: null };

      const job = model ? "cloudflare" : service;
      const id = await accountId(job, billingKey(service, scope));
      const data = await env.DB.prepare(
        `SELECT c.amount,c.projected,c.measured_at,c.basis,c.detail,
        (s.last_error IS NOT NULL OR (s.source='hub-github-billing' AND s.missing IS NOT NULL)
          OR (j.last_ok=0 AND j.last_run_at>=coalesce(s.last_seen_at,''))) AS failed,
        (k.state='unknown' OR (s.last_ok_at>c.measured_at AND ?=0)) AS incomplete
       FROM projects p
       LEFT JOIN costs c ON c.project_id=p.id AND c.period=? AND c.service=? AND c.currency='USD'
       LEFT JOIN sources s ON s.project_id=p.id AND s.source=?
       LEFT JOIN checks_current k ON k.project_id=p.id AND k.check_id=?
       LEFT JOIN hub_jobs j ON j.job=?
       WHERE p.id=? AND p.scope='account' AND p.active=1`,
      )
        .bind(model ? 1 : 0, m.period, config.label, "hub-" + job, model ? "cf.cost" : config.check, job, id)
        .first<Reading>();

      if (data?.amount == null || !data.measured_at)
        return { ...base, state: data?.failed ? "error" : "waiting", amount: null, projected: null };

      const detail: Cost["detail"] = data.detail ? JSON.parse(data.detail) : undefined;
      const age = now.getTime() - Date.parse(data.measured_at);
      const stale =
        data.failed ||
        data.incomplete ||
        !(age >= 0 && age <= (model ? 3 * 3600_000 : 2 * dayMs)) ||
        (detail &&
          service !== "vercel-billing" &&
          Date.parse(month(new Date(data.measured_at)).today) - Date.parse(detail.asOf) > 2 * dayMs);
      const early = model && m.closed === 0;
      return {
        ...base,
        state: stale ? "stale" : detail?.omitted ? "partial" : "ok",
        amount: data.amount,
        projected: stale || early ? null : data.projected,
        measuredAt: data.measured_at,
        asOf: detail?.asOf,
        basis: data.basis,
        charges: service === "github-billing" ? detail?.charges : undefined,
        items: (detail?.items ?? []).map((item) => (stale || early ? { ...item, projected: null } : item)),
      };
    }),
  );
  return { providers };
}
