import { accountId } from "./accounts";
import { billingKey, billingSources } from "./billing";
import type { CfConfig } from "./cf/config";
import { dayMs, month, OTHER_PROJECTS, round, summaryRow, type Cost, type CostPart } from "./costs";
import type { Env } from "./types";

type Reading = {
  amount: number | null;
  projected: number | null;
  basis: string;
  detail: string | null;
  measured_at: string | null;
  failed: number;
  incomplete: number;
  previous_amount: number | null;
  previous_detail: string | null;
  previous_measured: string | null;
  previous_projected: number | null;
};

type ViewPart = { name: string; amount: number | null; projected: number | null; previous?: number; change?: number; site?: string | null };
/** Řádky obou měsíců vedle sebe. Růst počítáme až po třech uzavřených dnech, dřív by ho určil jediný den. */
function compared(now: CostPart[] | undefined, before: CostPart[] | undefined, known: boolean, forecast: boolean, closed: number): ViewPart[] {
  const old = new Map(before?.map((p) => [p.name, p.amount]));
  const rows: ViewPart[] = (now ?? []).map((p) => ({ name: p.name, amount: p.amount, projected: forecast ? p.projected : null }));
  if (!before) return rows;
  const names = new Set(rows.map((p) => p.name));
  // Kdo je v jednom měsíci schovaný mezi ostatními, u toho rozdíl neznáme a nesmí vypadat jako růst od nuly.
  const hidden = { now: names.has(OTHER_PROJECTS), before: old.has(OTHER_PROJECTS) };
  for (const [name, amount] of old)
    if (!names.has(name) && amount >= 0.005 && !hidden.now && (!known || now)) rows.push({ name, amount: known ? 0 : null, projected: known && forecast ? 0 : null });
  for (const row of rows) {
    if (hidden.before && !old.has(row.name)) continue;
    row.previous = old.get(row.name) ?? 0;
    if (row.name !== OTHER_PROJECTS && row.projected !== null && closed >= 3) row.change = round(row.projected - row.previous);
  }
  return rows;
}

type Site = { id: string; name: string; repo: string | null; url: string | null; vercel_project: string | null; cost_repo: string | null };
/** Ke každému placenému projektu web, který hub hlídá, nebo `null`. Bez jediného známého repozitáře nejde u GitHubu říct nic. */
function siteFinder(sites: Site[], service: string, owner?: string) {
  const key = (s: string) => s.trim().toLowerCase();
  const names = new Map<string, string>();
  const add = (raw: string | null | undefined, site: Site) => {
    if (raw && !names.has(key(raw))) names.set(key(raw), site.name);
  };
  const github = service === "github-billing";
  if (!github) for (const site of sites) add(site.vercel_project, site);
  if (github && !sites.some((s) => s.repo || s.cost_repo)) return;
  // Kdo má projekt na Vercelu uvedený, u toho se podle repozitáře ani domény nehádá.
  const guessed = github ? sites : sites.filter((s) => !s.vercel_project);
  for (const site of guessed) for (const repo of [site.cost_repo, site.repo]) {
    const [name, login] = (repo ?? "").split("/").reverse();
    // Stejnojmenný repozitář jiného vlastníka je jiný repozitář.
    if (!github || !login || !owner || key(login) === key(owner)) add(name, site);
  }
  if (!github) {
    for (const site of guessed) {
      add(site.id, site);
      add(site.name, site);
      if (site.url && URL.canParse(site.url)) add(new URL(site.url).hostname.replace(/^www\./, ""), site);
    }
    // Web přidaný na stránce zná jen doménu. Projekt `blog` mívá blog.cz nebo blog.vercel.app, přesná shoda má přednost.
    for (const site of guessed) {
      const host = site.url && URL.canParse(site.url) ? new URL(site.url).hostname.replace(/^www\./, "") : "";
      if (/^[^.]+\.(?:[^.]+|vercel\.app)$/.test(host)) add(host.split(".")[0], site);
    }
  }
  return (part: ViewPart): ViewPart => (summaryRow(part.name) ? part : { ...part, site: names.get(key(part.name)) ?? null });
}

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
  const { results: sites } = await env.DB.prepare(
    "SELECT id,name,repo,url,vercel_project,cost_repo FROM projects WHERE scope='web' AND active=1 ORDER BY id",
  ).all<Site>();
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
      const find = siteFinder(sites, service, env.GITHUB_BILLING_ACCOUNT?.split("/")[1]);
      const withSites = (parts?: ViewPart[]) => (find ? parts?.map(find) : parts);
      const before = month(new Date(m.start - 1)).period;
      const data = await env.DB.prepare(
        `SELECT c.amount,c.projected,c.measured_at,c.basis,c.detail,
        b.amount AS previous_amount,b.detail AS previous_detail,b.measured_at AS previous_measured,b.projected AS previous_projected,
        (s.last_error IS NOT NULL OR (s.source='hub-github-billing' AND s.missing IS NOT NULL)
          OR (j.last_ok=0 AND j.last_run_at>=coalesce(s.last_seen_at,''))) AS failed,
        (k.state='unknown' OR (s.last_ok_at>c.measured_at AND ?=0)) AS incomplete
       FROM projects p
       LEFT JOIN costs c ON c.project_id=p.id AND c.period=? AND c.service=? AND c.currency='USD'
       LEFT JOIN costs b ON b.project_id=p.id AND b.period=? AND b.service=? AND b.currency='USD'
       LEFT JOIN sources s ON s.project_id=p.id AND s.source=?
       LEFT JOIN checks_current k ON k.project_id=p.id AND k.check_id=?
       LEFT JOIN hub_jobs j ON j.job=?
       WHERE p.id=? AND p.scope='account' AND p.active=1`,
      )
        .bind(model ? 1 : 0, m.period, config.label, before, config.label, "hub-" + job, model ? "cf.cost" : config.check, job, id)
        .first<Reading>();

      const old: Cost["detail"] = data?.previous_detail ? JSON.parse(data.previous_detail) : undefined;
      // Srovnáváme jen s uzávěrkou načtenou až po konci měsíce. Vlastní sazby a dílčí výpis srovnat nejdou.
      const closed =
        data?.previous_projected === null &&
        !!data.previous_measured &&
        month(new Date(data.previous_measured), service === "vercel-billing").start >= m.start;
      const current: Cost["detail"] = data?.detail ? JSON.parse(data.detail) : undefined;
      const comparable = !model && data?.previous_amount != null && closed && !old?.omitted && !current?.omitted;
      const previous = comparable ? { period: before, amount: data.previous_amount } : undefined;
      if (data?.amount == null || !data.measured_at)
        return {
          ...base,
          state: data?.failed ? "error" : "waiting",
          amount: null,
          projected: null,
          previous,
          items: comparable ? compared(undefined, old?.items, false, false, 0) : undefined,
          projects: withSites(comparable ? compared(undefined, old?.projects, false, false, 0) : undefined),
        };

      const detail = current;
      const age = now.getTime() - Date.parse(data.measured_at);
      const stale =
        data.failed ||
        data.incomplete ||
        !(age >= 0 && age <= (model ? 3 * 3600_000 : 2 * dayMs)) ||
        (detail &&
          service !== "vercel-billing" &&
          Date.parse(month(new Date(data.measured_at)).today) - Date.parse(detail.asOf) > 2 * dayMs);
      const early = model && m.closed === 0;
      const forecast = !stale && !early && data.projected != null;
      return {
        ...base,
        state: stale ? "stale" : detail?.omitted ? "partial" : "ok",
        amount: data.amount,
        projected: stale || early ? null : data.projected,
        measuredAt: data.measured_at,
        asOf: detail?.asOf,
        basis: data.basis,
        charges: service === "github-billing" ? detail?.charges : undefined,
        previous,
        change:
          previous && !stale && data.projected != null && m.closed >= 3 ? round(data.projected - previous.amount!) : undefined,
        items: compared(detail?.items ?? [], comparable ? old?.items : undefined, true, forecast, m.closed),
        projects: withSites(detail?.projects && compared(detail.projects, comparable ? old?.projects : undefined, true, forecast, m.closed)),
      };
    }),
  );
  return { providers };
}
