import { RemoteHttpError } from "../accounts";
import { channels } from "../alerts";
import { DEPLOY_WINDOW_MS, LOOKUP_MS, OUTAGE_CHECKS, type Deploy } from "../outage";
import { safeError } from "../redact";
import type { Env } from "../types";
import { detectConfig } from "./auto";
import { cfClient, OutOfRequests } from "./client";
import { parseCf, type CfConfig } from "./config";

/** Hledání nesmí zdržet upozornění, které na něj čeká. */
const TOTAL_MS = 4000;
/** Tarif Free dovolí 50 požadavků na jeden běh, upozornění z nich musí vždy zbýt. */
const FREE_REQUESTS = 50;
const MAX_REQUESTS = 15;
const MIN_REQUESTS = 4;
const MAX_BYTES = 500_000;
/** Úlohy, které volají ven nejvýš párkrát a jsou započtené v `reserve`. */
const LIGHT = ["registry", "web", "domains", "release", "silence", "revisit", "retention", "digest", "notify", "heartbeat"];

type Alert = { id: number; project_id: string; url: string; opened_at: string };
type Target = { kind: "Worker" | "Pages"; name: string };
type Version = { version: string; at: number };
type WorkerDomain = { hostname?: string; service?: string; enabled?: boolean };
type Page = { name?: string; subdomain?: string; domains?: string[] };
type WorkerDeployment = { created_on?: string; versions?: { version_id?: string; percentage?: number }[] };
type PageDeployment = {
  id?: string;
  created_on?: string;
  latest_stage?: { name?: string; status?: string; ended_on?: string | null };
};

const reserve = (env: Env) =>
  // Registr, nová verze, souhrn a dohled po jednom, ověření domén nejvýš devět (seznam IANA a osm registrů), chat posílá až čtyři zprávy.
  4 + (env.DOMAINS_ENABLED === "1" ? 9 : 0) + channels(env).reduce((n, c) => n + (c === "email" ? 1 : 4), 0);
const plain = (host: string) => host.toLowerCase().replace(/^www\./, "");
const safe = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(v);
/** Pages vrací konec sestavení bez časového pásma, je v UTC. */
const time = (v: unknown) => (typeof v === "string" ? Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(v) ? v : v + "Z") : NaN);

function failure(e: unknown): Deploy | null {
  // Na zbytek dojde v dalším běhu.
  if (e instanceof OutOfRequests) return null;
  const denied = e instanceof RemoteHttpError && (e.status === 401 || e.status === 403);
  return { state: "unknown", why: denied ? "permission" : "read" };
}

/** Čte jen čas a verzi. Popis nasazení a jeho autor jsou cizí text a dál nejdou. */
async function versions(client: ReturnType<typeof cfClient>, t: Target): Promise<Version[]> {
  let rows: { version?: string; at: number }[];
  if (t.kind === "Worker") {
    const { deployments } = await client.get<{ deployments: WorkerDeployment[] }>(`/workers/scripts/${t.name}/deployments`);
    if (!Array.isArray(deployments)) throw new Error("Cloudflare vrátil neúplná data.");
    const live = (d?: WorkerDeployment) =>
      (d?.versions ?? []).filter((v) => (v.percentage ?? 0) > 0).sort((a, b) => b.percentage! - a.percentage!);
    rows = [...deployments]
      .sort((a, b) => time(b.created_on) - time(a.created_on))
      .map((d, i, all) => {
        // Při postupném nasazení je stopou nově zavedená verze, i když má zatím menší podíl.
        const before = live(all[i + 1]).map((v) => v.version_id);
        const added = all[i + 1] && live(d).find((v) => !before.includes(v.version_id));
        return { version: (added ?? live(d)[0])?.version_id, at: time(d.created_on) };
      });
  } else {
    const list = await client.get<PageDeployment[]>(`/pages/projects/${t.name}/deployments?env=production&per_page=10`);
    if (!Array.isArray(list)) throw new Error("Cloudflare vrátil neúplná data.");
    // Neúspěšné ani rozběhnuté sestavení web nezměnilo.
    rows = list
      .filter((d) => d.latest_stage?.name === "deploy" && d.latest_stage.status === "success")
      .map((d) => ({ version: d.id, at: time(d.latest_stage?.ended_on ?? d.created_on) }));
  }
  return rows.filter((r): r is Version => safe(r.version) && Number.isFinite(r.at)).sort((a, b) => b.at - a.at);
}

async function lookup(env: Env, alerts: Alert[], limit: { signal: AbortSignal; left: number; max: number }, save: (a: Alert, d: Deploy | null) => void) {
  const key = (env.CF_USAGE_TOKEN || env.CF_TOKEN)!;
  const fail = (list: Alert[], e: unknown) => list.forEach((a) => save(a, failure(e)));
  const { results } = await env.DB.prepare("SELECT id,url FROM projects WHERE scope='web' AND active=1 ORDER BY id").all<{
    id: string;
    url: string | null;
  }>();
  let config: CfConfig;
  try {
    config = env.CF_CONFIG
      ? parseCf(env.CF_CONFIG, new Set(results.map((r) => r.id)))
      : await detectConfig(cfClient(key, "", limit), results);
  } catch (e) {
    return fail(alerts, e);
  }
  const client = cfClient(key, config.account, limit);
  // Každý seznam nejvýš jednou a jen když je potřeba. Chyba jednoho nebrání najít web ve druhém.
  const once = <T>(read: () => Promise<T>) => {
    let result: Promise<T> | undefined;
    return () => (result ??= read());
  };
  const workers = once(() => client.list<WorkerDomain>("/workers/domains"));
  const pages = once(() => client.list<Page>("/pages/projects"));
  const suffix = once(async () => (await client.get<{ subdomain?: string }>("/workers/subdomain")).subdomain + ".workers.dev");

  const find = async (project: string, host: string): Promise<Target | Deploy | null> => {
    const errors: unknown[] = [];
    const attempt = <T>(p: Promise<T>) => p.catch((e) => (errors.push(e), null));
    type Candidate = { kind: Target["kind"]; name: unknown; hosts: unknown[] };
    const list: Candidate[] = [];
    const exact = () => list.find((x) => x.hosts.includes(host));
    let target: Pick<Candidate, "kind" | "name"> | undefined;
    if (host.endsWith(".workers.dev")) {
      const name = host.slice(0, host.indexOf("."));
      if (host === name + "." + (await attempt(suffix()))) target = { kind: "Worker", name };
    } else {
      if (!host.endsWith(".pages.dev"))
        for (const d of (await attempt(workers())) ?? [])
          if (d?.enabled !== false) list.push({ kind: "Worker", name: d?.service, hosts: [d?.hostname] });
      if (!exact())
        for (const p of (await attempt(pages())) ?? [])
          list.push({ kind: "Pages", name: p?.name, hosts: [p?.subdomain, ...(p?.domains ?? [])] });
      target = exact();
      // Shoda až na www platí, jen když přesná není ani v jednom seznamu a oba se přečetly.
      if (!target && !errors.length)
        target = list.find((x) => x.hosts.some((h) => typeof h === "string" && plain(h) === plain(host)));
    }
    if (!target) {
      // Web na Workeru přes routu: přiřazení zná jen CF_CONFIG, a to jen když je jednoznačné.
      const own: Target[] = [
        ...(config.workers ?? []).filter((w) => w.project === project).map((w) => ({ kind: "Worker" as const, name: w.name })),
        ...(config.pages ?? []).filter((p) => p.project === project).map((p) => ({ kind: "Pages" as const, name: p.name })),
      ];
      if (own.length === 1) return own[0];
      if (!errors.length) return { state: "unknown", why: "address" };
      return failure(errors.find((e) => e instanceof OutOfRequests) ?? errors[0]);
    }
    return safe(target.name) ? { kind: target.kind, name: target.name } : { state: "unknown", why: "read" };
  };

  // Kontrola zdraví může běžet na jiné adrese než web, a tedy v jiném Workeru.
  const groups = new Map<string, Alert[]>();
  for (const a of alerts) {
    const group = a.project_id + " " + (URL.canParse(a.url) ? new URL(a.url).hostname : "");
    groups.set(group, [...(groups.get(group) ?? []), a]);
  }
  for (const own of groups.values()) {
    try {
      const target = await find(own[0].project_id, new URL(own[0].url).hostname);
      if (!target || "state" in target) {
        own.forEach((a) => save(a, target));
        continue;
      }
      const list = await versions(client, target);
      for (const a of own) {
        const start = Date.parse(a.opened_at);
        const last = list.find((v) => v.at <= start);
        save(
          a,
          last && last.at >= start - DEPLOY_WINDOW_MS
            ? { state: "found", ...target, version: last.version, at: new Date(last.at).toISOString() }
            : { state: "none", ...target },
        );
      }
    } catch (e) {
      fail(own, e);
    }
  }
}

/**
 * K čerstvým výpadkům doplní poslední nasazení. Volá se těsně před odesláním upozornění, proto má krátký
 * časový limit, nikdy nevyhodí chybu a při nedostatku požadavků počká na další běh.
 * `spent` je počet požadavků, které už v tomto běhu spotřebovalo měření webů.
 */
export async function explainOutages(env: Env, now: Date, spent: number) {
  try {
    const { results: alerts } = await env.DB.prepare(
      // I výpadek, který mezitím skončil: upozornění mohlo slíbit, že se nasazení doplní do detailu.
      `SELECT a.id,a.project_id,a.opened_at,
         CASE WHEN a.check_id='web.health' THEN coalesce(p.health_url,p.url) ELSE coalesce(p.url,p.health_url) END url FROM enabled_alerts a
       JOIN projects p ON p.id=a.project_id AND p.active=1
       WHERE a.deploy IS NULL AND a.opened_at>? AND a.check_id IN (SELECT value FROM json_each(?))
         AND coalesce(p.url,p.health_url) IS NOT NULL ORDER BY a.id`,
    )
      .bind(new Date(+now - LOOKUP_MS).toISOString(), JSON.stringify(OUTAGE_CHECKS))
      .all<Alert>();
    if (!alerts.length) return;
    const write = (rows: [number, Deploy | null][]) =>
      env.DB.prepare(
        `UPDATE alerts SET deploy=(SELECT j.value->>'$[1]' FROM json_each(?1) j WHERE j.value->>'$[0]'=alerts.id)
         WHERE id IN (SELECT value->>'$[0]' FROM json_each(?1))`,
      )
        .bind(JSON.stringify(rows.map(([id, d]) => [id, d && JSON.stringify(d)])))
        .run();
    const all = (d: Deploy) => alerts.map((a): [number, Deploy] => [a.id, d]);
    if (!env.CF_USAGE_TOKEN && !env.CF_TOKEN) return void (await write(all({ state: "unknown", why: "key" })));

    const left = Math.min(MAX_REQUESTS, FREE_REQUESTS - spent - reserve(env));
    if (left < MIN_REQUESTS) return;
    // Kolik spotřebovaly ostatní konektory, nevíme. Zpráva proto odejde bez nasazení a detail ho dostane příště.
    // Platí i pro starší výpadek, ve stejném běhu může čekat na odeslání jiný poplach.
    const busy = await env.DB.prepare(
      "SELECT 1 FROM hub_jobs WHERE last_run_at=? AND job NOT IN (SELECT value FROM json_each(?)) LIMIT 1",
    )
      .bind(now.toISOString(), JSON.stringify(LIGHT))
      .first();
    if (busy) return;
    // Kdyby čtení ukončilo celý běh, další už ho nezopakuje a upozornění odejde.
    const found = new Map<number, Deploy | null>(all({ state: "unknown", why: "read" }));
    await write([...found]);
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined,
      late = false;
    const timeout = new Promise<void>((done) => {
      timer = setTimeout(() => {
        late = true;
        stop.abort();
        done();
      }, TOTAL_MS);
    });
    const work = lookup(env, alerts, { signal: stop.signal, left, max: MAX_BYTES }, (a, d) => {
      if (!late) found.set(a.id, d);
    });
    try {
      await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
      work.catch(() => {});
    }
    await write([...found]);
  } catch (e) {
    console.error("Poslední nasazení: " + safeError(e, env));
  }
}
