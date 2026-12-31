import { parse } from "tldts";
import { RemoteHttpError } from "../accounts";
import { address, knownAddresses, siteFromInput } from "../sites";
import type { CheckState, Env } from "../types";
import { measureAddress } from "../web-probe";
import { detectConfig } from "./auto";
import { cfClient } from "./client";
import { parseCf } from "./config";

/** Jedna dávka zkoušek. Adresa stojí nejvýš 6 požadavků, tarif Free jich dovolí 50 na jedno volání. */
export const PROBE_BATCH = 5;
/** Stránka čeká na odpověď 20 sekund, pomalý web nesmí zahodit výsledky ostatních. */
const PROBE_MS = 15_000;

type Zone = { id: string; name: string; status?: string; account?: { id?: string } };
type Page = { name: string; subdomain?: string; domains?: string[] };
type WorkerDomain = { hostname: string; service?: string; enabled?: boolean };
export type Found = { url: string; name: string; from: "Workers" | "Pages" | "doména"; trial: boolean };

const TRIAL = /(?:^|[.-])(?:test|testing|dev|devel|staging|stage|preview|beta|demo|sandbox)\d*(?=[.-]|$)/;
const TRIAL_DOMAIN = /-(?:test|staging|stage|preview|beta|demo|sandbox)\d*$/;
const parsed = (host: string) => parse(host, { allowPrivateDomains: true });
function isTrial(host: string) {
  const { isPrivate, subdomain, domainWithoutSuffix } = parsed(host);
  return !!isPrivate || TRIAL.test(subdomain ?? "") || TRIAL_DOMAIN.test(domainWithoutSuffix ?? "");
}

function reason(e: unknown, permission: string) {
  if (!(e instanceof RemoteHttpError)) return e instanceof Error ? e.message : "Čtení selhalo.";
  if (e.status === 401) return "Klíč CF_TOKEN neplatí. Vytvoř nový podle návodu.";
  if (e.status === 403) return `Klíči CF_TOKEN chybí oprávnění ${permission} pro čtení.`;
  if (e.status === 429) return "Cloudflare omezil počet čtení. Zkus to za pár minut.";
  return `Cloudflare odpověděl chybou HTTP ${e.status}. Zkus to za chvíli.`;
}

/** Weby z účtu Cloudflare, které hub ještě nezná. Nic neukládá, výběr potvrzuje správce. */
export async function findSites(env: Env, ownHost: string) {
  if (!env.CF_TOKEN) return { error: "Chybí klíč CF_TOKEN, weby v Cloudflare proto nenajdu. Vlož adresy ručně." };
  const { results } = await env.DB.prepare("SELECT id,url FROM projects WHERE scope='web' AND active=1 ORDER BY id").all<{
    id: string;
    url: string | null;
  }>();
  const key = env.CF_USAGE_TOKEN || env.CF_TOKEN;
  // Neúplná nabídka je lepší než žádná, chybějící část ale musí být vidět.
  const problems: string[] = [];
  let account: string,
    zones: Zone[] = [];
  try {
    zones = await cfClient(key, "").list<Zone>("/zones?per_page=50");
  } catch (e) {
    // Bez CF_CONFIG se účet pozná jen podle domén, dál se tedy nedostaneme.
    if (!env.CF_CONFIG) return { error: reason(e, "Zone") };
    problems.push(`Domény se nepodařilo načíst. ${reason(e, "Zone")}`);
  }
  try {
    account = env.CF_CONFIG
      ? parseCf(env.CF_CONFIG, new Set(results.map((r) => r.id))).account
      : (await detectConfig(cfClient(key, ""), results)).account;
  } catch (e) {
    return { error: reason(e, "Account Settings") };
  }
  const client = cfClient(key, account);
  const part = <T>(path: string, label: string, permission: string) =>
    client.list<T>(path).catch((e) => {
      problems.push(`${label} se nepodařilo načíst. ${reason(e, permission)}`);
      return [] as T[];
    });
  const [workers, pages] = await Promise.all([
    part<WorkerDomain>("/workers/domains", "Domény Workerů", "Workers Scripts"),
    part<Page>("/pages/projects", "Projekty Pages", "Cloudflare Pages"),
  ]);
  const found = new Map<string, Found>();
  const add = (host: unknown, from: Found["from"]) => {
    const made = siteFromInput(host);
    if ("error" in made || made.site.name === ownHost) return;
    const { name, url } = made.site;
    const same = found.get(address(url));
    // Z dvojice s www a bez www stačí jedna, přesměrování mezi nimi měření zvládne.
    if (same && (from === "doména" || !same.name.startsWith("www.") || name.startsWith("www."))) return;
    found.set(address(url), { url: url!, name, from, trial: isTrial(name) });
  };
  for (const w of workers) if (w?.enabled !== false) add(w?.hostname, "Workers");
  for (const p of pages) {
    const own = (p?.domains ?? []).filter((d) => d !== p.subdomain && !d.endsWith(".pages.dev"));
    for (const host of own.length ? own : [p?.subdomain]) add(host, "Pages");
  }
  for (const z of zones) if (z?.account?.id === account && (z.status ?? "active") === "active") add(z.name, "doména");

  const known = await knownAddresses(env.DB);
  const hidden = { watched: 0, paused: 0, retired: 0 };
  const items = [...found]
    .filter(([a]) => {
      const why = (["watched", "paused", "retired"] as const).find((k) => known[k].has(a));
      if (why) hidden[why]++;
      return !why;
    })
    .map(([a, item]) => ({ item, host: a, domain: parsed(a).domain ?? a }))
    .sort((a, b) => a.domain.localeCompare(b.domain) || a.host.length - b.host.length || a.host.localeCompare(b.host))
    .map(({ item }) => item);
  return { items, hidden, problems };
}

/** Vyzkouší, co z nabídky odpovídá. Výsledek se neukládá. */
export async function probeSites(input: unknown): Promise<{ results: { url: string; state: CheckState; message: string }[] } | { error: string }> {
  if (!Array.isArray(input) || !input.length || input.length > PROBE_BATCH)
    return { error: `Pošli 1 až ${PROBE_BATCH} adres.` };
  const urls: string[] = [];
  for (const value of input) {
    const made = siteFromInput(value);
    if ("error" in made) return { error: made.error };
    urls.push(made.site.url!);
  }
  return {
    results: await Promise.all(
      urls.map(async (url) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<null>((done) => (timer = setTimeout(() => done(null), PROBE_MS)));
        const r = await Promise.race([measureAddress(url, false), late]);
        clearTimeout(timer);
        return r
          ? { url, state: r.check.state, message: r.check.message ?? "" }
          : { url, state: "fail" as const, message: "nedostupný: do 15 sekund neodpověděl" };
      }),
    ),
  };
}
