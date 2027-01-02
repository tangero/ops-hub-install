import { manageFeedback, managesFeedback, submitFeedback } from "./feedback";
import { citationLink } from "./proposal";
import { metricTrend } from "./metrics";
import { billingSources, runBilling } from "./billing";
import { costOverview, costsEnabled } from "./cost-view";
import { runDomains } from "./domains";
import { runUsage } from "./cf/usage";
import { runInventory } from "./cf/inventory";
import { disableAccounts, runAmbersight } from "./accounts";
import { mcp } from "./mcp";
import { handleAgents, handleOauth } from "./oauth";
import { runGsc, searchKinds } from "./gsc";
import { cleanup } from "./retention";
import { definitionScope } from "./definition-scope";
import { collectDefinitions } from "./definitions";
import { sameOriginWrite, author, canRead, loginHint, bearer, pushIdentity, sha256Hex } from "./auth";
import { handlePasskey, passkeyState, rememberCodes } from "./passkey";
import { checkRelease, refreshRelease, releaseState } from "./releases";
import { applyReport, validateReport, MAX_BODY_BYTES } from "./report";
import { checkSilence } from "./silence";
import { channelStates, notificationReport, sendTest } from "./alerts";
import { parseInventory, parseSites, parseStoredSites, syncRegistry } from "./registry";
import { addedSites, changeSites, rememberAddress, siteList, withAddress } from "./sites";
import { changeGroups } from "./groups";
import { handleJobs, ping } from "./jobs";
import { overview, projectDetail, listAlerts } from "./api";
import { runWebConnector } from "./web";
import { ACCOUNT_CRON, withCfToken } from "./cf/auto";
import { explainOutages } from "./cf/deploys";
import { findSites, probeSites, findHealth } from "./cf/discover";
import { runGa4Connector } from "./ga4";
import { runMatomoConnector } from "./matomo";
import { AI_INTERVAL_MIN, runAiConnector } from "./ai";
import { runSecurityConnector } from "./security";
import { digestDue, sendDigest } from "./digest";
import { TRAFFIC_INTERVAL_MIN } from "./traffic";
import type { Env } from "./types";

import { checkExpirations, configurations, monitoring, safeError, syncEnabled, verifyCredentials } from "./health";
import { fetchRepoFile, json, readJson } from "./http";
import { brief, guidance } from "./guidance";
import { activeFindings, taskGroups, changes, grouped, history, one, present, revisit, writeFinding } from "./findings";

export async function handleReport(req: Request, env: Env, now = new Date()): Promise<Response> {
  const token = bearer(req);
  if (!token) return json({ error: "chybí bearer token" }, 401);
  const identity = await pushIdentity(env.DB, token);
  if (!identity) return json({ error: "neplatný token" }, 401);

  const parsed = await readJson(req, MAX_BODY_BYTES);
  if ("error" in parsed) return parsed.error;
  const { body } = parsed;
  const v = validateReport(body, now);
  if (!v.ok) return json({ error: "neplatný report", details: v.errors }, 400);
  const { projectId, hash } = identity;
  if (v.report.project !== projectId) return json({ error: "token patří jinému projektu" }, 403);
  try {
    const result = await applyReport(env.DB, v.report, now, undefined, { pushHash: hash });
    if (result.rejected === 401) return json({ error: "neplatný token" }, 401);
    if (result.rejected === 404) return json({ error: "projekt není v registru" }, 404);
  } catch (error) {
    if (error instanceof Error && error.message.includes("check_source_conflict"))
      return json({ error: "Stejné id kontroly používá jiný zdroj webu. Zvol jiný název kontroly." }, 409);
    throw error;
  }
  return new Response(null, { status: 202 });
}

/** Ručně spouštěná akce nejvýš jednou za danou dobu. */
async function oncePer(env: Env, action: "verify" | "test" | "release", ms: number, now = new Date()) {
  const lock = await env.DB.prepare(
    `INSERT INTO dispatch(channel,last_attempt) VALUES(?,?)
    ON CONFLICT(channel) DO UPDATE SET last_attempt=excluded.last_attempt WHERE last_attempt<?`,
  )
    .bind(action, now.toISOString(), new Date(now.getTime() - ms).toISOString())
    .run();
  return !!lock.meta.changes;
}

/** Změna seznamu platí hned: registr se přepíše v odpovědi, nový nebo jinak nastavený web se změří za ní. */
async function handleSites(req: Request, env: Env, sites?: Sites, ctx?: Pick<ExecutionContext, "waitUntil">) {
  if (req.method !== "POST") return json({ error: "Jen POST." }, 405);
  if (!sameOriginWrite(req, env) || !(await author(req, env))) return json({ error: "Jen pro vlastníka." }, 403);
  const parsed = await readJson(req, 16_384);
  if ("error" in parsed) return parsed.error;
  const now = new Date();
  const body = parsed.body as { add?: unknown; remove?: unknown; retire?: unknown; set?: unknown } | null;
  // Web mohl mezitím přejít do souboru. Trvalé odebrání by mu odvolalo klíč, proto se soubor načte napřed.
  if (sites !== null && body?.retire === true && !(await runRegistry(env, now, sites, true)))
    return json({ error: "Soubor se seznamem webů se nepodařilo načíst, web proto zatím neodeberu. Zkus to za chvíli, nebo web jen pozastav." }, 502);
  const result = await changeSites(env.DB, parsed.body, now, sites !== null);
  if ("error" in result) return json({ error: result.error }, result.status);
  // Uložený seznam převezme nejpozději další cron, i kdyby se teď převzít nepodařil.
  const active = await runRegistry(env, now, sites, true);
  // Seznam z GitHubu výsledky zmizelého webu nechává, web odebraný na stránce po návratu začíná novým měřením.
  if (sites === undefined && body?.remove !== undefined)
    await env.DB.batch(
      ["checks_current", "sources"].map((table) =>
        env.DB.prepare(`DELETE FROM ${table} WHERE project_id=? AND project_id IN (SELECT id FROM projects WHERE active=0)`).bind(result.id),
      ),
    );
  const list = { ...(await siteList(env.DB, true)), ...(sites !== null && { file: true }) };
  // Co hub našel v souboru, ze seznamu zase zmizelo. Stránka nesmí potvrdit nastavení, které by neplatilo.
  if (body?.remove === undefined && !list.items.some((s) => (result.ids ?? [result.id]).includes(s.id)))
    return json({ error: "Tenhle web už hlídám podle souboru se seznamem webů, uprav ho tam. Obnov stránku." }, 409);
  // Víc webů najednou změří až cron, jinak by odpověď přesáhla limit požadavků tarifu Free.
  if (active && (result.ids?.length ?? 1) === 1 && (body?.add !== undefined || body?.set !== undefined)) {
    const measured = runWebConnector(env.DB, now, result.id).catch((e) => console.error(safeError(e, env)));
    if (ctx) ctx.waitUntil(measured);
    else await measured;
  }
  // Znovu přidaný web nesmí čekat zónu Cloudflare, ze které mezitím odešel (requireKnownZones).
  if (env.CF_TOKEN && body?.remove !== undefined)
    await env.DB.prepare("DELETE FROM checks_current WHERE project_id=? AND source IN ('hub-inventory','hub-ai')")
      .bind(result.id)
      .run();
  return json({ ...result, active, sites: list });
}

/** Skupiny jsou v D1 u všech druhů hubu, i když je seznam webů jinde. */
async function handleGroups(req: Request, env: Env) {
  if (req.method !== "POST") return json({ error: "Jen POST." }, 405);
  if (!sameOriginWrite(req, env) || !(await author(req, env))) return json({ error: "Jen pro vlastníka." }, 403);
  const parsed = await readJson(req, 16_384);
  if ("error" in parsed) return parsed.error;
  const result = await changeGroups(env.DB, parsed.body);
  return "error" in result ? json({ error: result.error }, result.status) : json(result);
}

/** Nabídka webů z Cloudflare a Vercelu a jejich zkouška. Hub při tom nic neukládá. */
async function handleFind(req: Request, env: Env, step: string, sites?: Sites) {
  if (req.method !== "POST") return json({ error: "Jen POST." }, 405);
  if (!sameOriginWrite(req, env) || !(await author(req, env))) return json({ error: "Jen pro vlastníka." }, 403);
  const parsed = await readJson(req, 4096);
  if ("error" in parsed) return parsed.error;
  const probe = step !== "find";
  const result = step === "health"
    ? await findHealth((parsed.body as { url?: unknown } | null)?.url)
    : probe
    ? await probeSites((parsed.body as { urls?: unknown } | null)?.urls)
    : // Instalace z terminálu ukládá klíče vlastním příkazem, stránka ji odkáže na návod.
      { ...(await findSites(env, new URL(req.url).hostname, (parsed.body as { check?: unknown } | null)?.check === true)), terminal: typeof sites === "string" };
  return json(result, "error" in result ? (probe ? 400 : 502) : 200);
}

export async function handleFetch(
  req: Request,
  env: Env,
  sites?: Sites,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  const url = new URL(req.url);
  if (env.MAINTENANCE === "1" && url.pathname.startsWith("/v1/"))
    return json({ error: "Probíhá údržba hubu. Zkus to později." }, 503);
  if (sites === null) env = { ...env, PASSKEYS: true };
  if (url.pathname === "/v1/verify") {
    if (req.method !== "POST") return json({ error: "Jen POST." }, 405);
    if (!sameOriginWrite(req, env) || !(await author(req, env))) return json({ error: "Jen pro vlastníka." }, 403);
    const parsed = await readJson(req, 512);
    if ("error" in parsed) return parsed.error;
    const now = new Date();
    if (!(await oncePer(env, "verify", 60_000, now))) return json({ error: "Ověření proběhlo před méně než minutou." }, 429);
    await handleScheduled(env, now, sites, true);
    return json(await monitoring(env));
  }
  if (url.pathname === "/v1/notify-test") {
    if (req.method !== "POST") return json({ error: "Jen POST." }, 405);
    if (!sameOriginWrite(req, env) || !(await author(req, env))) return json({ error: "Jen pro vlastníka." }, 403);
    const parsed = await readJson(req, 512);
    if ("error" in parsed) return parsed.error;
    if (!(await oncePer(env, "test", 20_000)))
      return json({ error: "Poslední zkouška byla před chvílí, zkus to za 20 sekund." }, 429);
    return json({ results: await sendTest(sites === null ? await withAddress(env) : env) });
  }
  if (url.pathname === "/v1/release" && sites !== undefined) {
    if (req.method !== "POST") return json({ error: "Jen POST." }, 405);
    if (!sameOriginWrite(req, env) || !(await author(req, env))) return json({ error: "Jen pro vlastníka." }, 403);
    const parsed = await readJson(req, 512);
    if ("error" in parsed) return parsed.error;
    if (!(await oncePer(env, "release", 20_000))) return json({ error: "Poslední kontrola byla před chvílí, zkus to za 20 sekund." }, 429);
    if (!(await refreshRelease(env, new Date())))
      return json({ error: "Seznam verzí se z GitHubu nepodařilo načíst. Zkus to za chvíli, hub ho jinak čte sám každou hodinu." }, 502);
    return json({ release: await releaseState(env, sites === null) });
  }
  // Včetně neúplné adresy, aby odpověď neprozradila, co v ní chybí.
  if (/^\/v1\/ping(?:\/|$)/.test(url.pathname)) return ping(req, env);
  if (url.pathname === "/v1/jobs") return handleJobs(req, env);
  if (url.pathname === "/v1/groups") return handleGroups(req, env);
  if (url.pathname === "/v1/sites") return handleSites(req, env, sites, ctx);
  if (["/v1/sites/find", "/v1/sites/probe", "/v1/sites/health"].includes(url.pathname))
    return handleFind(req, env, url.pathname.slice("/v1/sites/".length), sites);
  if (/^\/v1\/passkey(?:\/|$)/.test(url.pathname) && sites === null) return handlePasskey(req, env);
  if (url.pathname === "/v1/feedback") return submitFeedback(req,env);
  if (url.pathname === "/v1/feedback/inbox") return manageFeedback(req,env);
  if (url.pathname === "/v1/mcp") return mcp(req, env);
  if (url.pathname === "/v1/agents" || url.pathname.startsWith("/v1/agents/")) return handleAgents(req, env);
  const oauth = await handleOauth(req, env);
  if (oauth) return oauth;
  if (url.pathname === "/v1/report") {
    if (req.method !== "POST") return json({ error: "jen POST" }, 405);
    return handleReport(req, env);
  }
  if (url.pathname.startsWith("/v1/")) {
    const finding = /^\/v1\/findings\/([1-9]\d{0,14})$/.exec(url.pathname);
    if (finding && req.method === "POST") return writeFinding(req, env, Number(finding[1]));
    if (req.method !== "GET") return json({ error: "jen GET" }, 405);
    if (!(await canRead(req, env)))
      return sites === null
        ? json({ error: "nepřihlášen", hint: loginHint(req, env), key: (env.WRITE_TOKEN ?? "").length >= 32 || !!env.READ_TOKEN, passkey: await passkeyState(req, env) }, 401)
        : json({ error: "nepřihlášen", hint: null }, 401);
    if (url.pathname === "/v1/costs") return json(await costOverview(env));
    if (url.pathname === "/v1/monitoring") {
      // Stránka čte měření po každém přihlášení. Adresu smí určit jen ověřený správce.
      const admin = !!(await author(req, env));
      if (admin && sites === null) await rememberAddress(env, url.origin);
      const [state, list] = await Promise.all([
        monitoring(env),
        // Nečitelný seznam nesmí skrýt stav měření, chybu ukáže úloha registry.
        siteList(env.DB, admin).then((l) => (sites === null ? l : { ...l, file: true })).catch(() => null),
      ]);
      // Vlastní hub autorů se vydává jinak, nové verze v něm nemají co nabízet.
      const release = sites === undefined ? null : await releaseState(env, sites === null).catch(() => null);
      return json({ ...state, sites: list, channels: channelStates(env), release, ...(await managesFeedback(req,env) ? { feedbackAdmin:true } : {}) });
    }
    if (url.pathname === "/v1/findings" || url.pathname === "/v1/changes") {
      const cursor = url.searchParams.get("since");
      if (cursor !== null && !/^\d{1,15}$/.test(cursor)) return json({ error: "Neplatná pozice historie." }, 400);
      const delta = await changes(env.DB, cursor === null ? null : Number(cursor));
      if (url.pathname === "/v1/changes") return json(delta);
      if (url.searchParams.get("view") === "tasks")
        return json({writable:!!(await author(req,env)),delta,...await taskGroups(env.DB)});
      const rows = await activeFindings(env.DB);
      return json({
        writable: !!(await author(req, env)),
        delta,
        groups: grouped(rows).map((items) => items.map(present)),
      });
    }
    if (finding) {
      const id = Number(finding[1]),
        f = await one(env.DB, id);
      const repairOwner = env.GITHUB_OWNER || env.REGISTRY_REPO?.split("/")[0];
      const before = Number(url.searchParams.get("before") || Number.MAX_SAFE_INTEGER);
      if (!Number.isSafeInteger(before) || before < 1) return json({ error: "Neplatná revize." }, 400);
      return f
        ? json({
            finding: present(f),
            brief: brief(f),
            history: await history(env.DB, id, before),
            repairOwner,
            citationLink: citationLink(repairOwner, f),
          })
        : json({ error: "Neznámý nález." }, 404);
    }
    const series = /^\/v1\/projects\/([a-z0-9._:-]{1,80})\/metrics$/.exec(url.pathname.replace(/%3A/gi, ":"));
    if (series) {
      const metric = url.searchParams.get("metric") ?? "",
        days = Number(url.searchParams.get("days") ?? 30);
      if (!/^[a-z0-9][a-z0-9_.:-]{0,79}$/.test(metric) || !Number.isInteger(days) || days < 1 || days > 90)
        return json({ error: "Zadej metriku a 1 až 90 dnů." }, 400);
      if (!(await env.DB.prepare("SELECT 1 FROM projects WHERE active=1 AND id=?").bind(series[1]).first()))
        return json({ error: "Neznámý projekt." }, 404);
      return json(await metricTrend(env.DB, series[1], metric, days));
    }
    if (url.pathname === "/v1/overview") return json({ ...await overview(env.DB), costsEnabled: costsEnabled(env) });
    if (url.pathname === "/v1/alerts") return json(await listAlerts(env.DB, url.searchParams.get("open") === "1"));
    const m = /^\/v1\/projects\/([a-z0-9._:-]+)$/.exec(url.pathname.replace(/%3A/gi, ":"));
    if (m) {
      const selection = env.GITHUB_DEFINITIONS_TOKEN ? definitionScope(env).key : null;
      const kinds = searchKinds(env);
      const permitted = kinds.length && await author(req, env) ? kinds : [];
      const d = await projectDetail(env.DB, m[1], new Date(), selection ?? "", permitted);
      return d ? json(d) : json({ error: "neznámý projekt" }, 404);
    }
    return json({ error: "neznámá cesta" }, 404);
  }
  return env.ASSETS ? env.ASSETS.fetch(req) : new Response("Not found", { status: 404 });
}

const DAY_MS = 24 * 3600_000;
// Cron startuje s odchylkou sekund. Přesná hodina by občas vynechala běh a čekalo by se o čtvrt hodiny déle.
const RELEASE_MS = 55 * 60_000;

async function jobDue(env: Env, job: string, now: Date, everyMs: number) {
  if (!everyMs) return true;
  const last = await env.DB.prepare("SELECT last_run_at, last_ok FROM hub_jobs WHERE job = ?")
    .bind(job)
    .first<{ last_run_at: string; last_ok: number }>();
  return !last?.last_ok || now.getTime() - Date.parse(last.last_run_at) >= everyMs;
}

async function runJob(
  env: Env,
  job: string,
  now: Date,
  everyMs: number,
  fn: () => Promise<string | { message: string; partial: boolean } | null | false>,
): Promise<boolean> {
  if (!(await jobDue(env, job, now, everyMs))) return true;
  let ok = true;
  let partial = false;
  let message: string;
  try {
    const result = await fn();
    // Souběžné spuštění bez vlastní práce nesmí přepsat výsledek druhého běhu.
    if (result === null) return true;
    // Známá porucha bez nového pokusu se hlásí dohledu, v hub_jobs se nic nemění.
    if (result === false) return false;
    if (typeof result === "string") message = result;
    else ({ message, partial } = result);
  } catch (e) {
    ok = false;
    message = safeError(e, env);
  }
  await env.DB.prepare(
    `INSERT INTO hub_jobs (job,last_run_at,last_ok,last_message,first_attempt_at,first_result,last_ok_at,failures)
     VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT (job) DO UPDATE SET last_run_at = excluded.last_run_at, last_ok = excluded.last_ok, last_message=excluded.last_message,
       first_attempt_at=coalesce(first_attempt_at,excluded.first_attempt_at),first_result=coalesce(first_result,excluded.first_result),
       last_ok_at=coalesce(excluded.last_ok_at,last_ok_at),failures=CASE WHEN excluded.last_ok=1 THEN 0 WHEN last_ok=0 AND last_run_at=excluded.last_run_at THEN failures ELSE failures+1 END
       WHERE last_run_at<=excluded.last_run_at`,
  )
    .bind(
      job,
      now.toISOString(),
      ok ? 1 : 0,
      safeError(message, env),
      now.toISOString(),
      ok ? (partial ? "partial" : "ok") : "error",
      ok ? now.toISOString() : null,
      ok ? 0 : 1,
    )
    .run();
  return ok;
}

/** Text je obsah weby.yml nasazený s hubem, `null` seznam uložený v D1. Bez hodnoty se čte inventory.yml z GitHubu. */
export type Sites = string | null;

async function runRegistry(env: Env, now: Date, sites?: Sites, force = false): Promise<boolean> {
  if (sites === undefined) {
    return runJob(env, "registry", now, force ? 0 : DAY_MS, async () => {
      if (!env.REGISTRY_REPO || !env.REGISTRY_PATH) throw new Error("chybí REGISTRY_REPO nebo REGISTRY_PATH");
      const projects = parseInventory(await fetchRepoFile(env.REGISTRY_REPO, env.REGISTRY_PATH, env.GITHUB_TOKEN));
      const added = await addedSites(env.DB, projects, now);
      await syncRegistry(env.DB, [...projects, ...added], now);
      // Web, který z registru zmizel, nesmí dál vyžadovat svou zónu Cloudflare (requireKnownZones).
      if (env.CF_TOKEN)
        await env.DB.prepare(
          "DELETE FROM checks_current WHERE source IN ('hub-inventory','hub-ai') AND project_id IN (SELECT id FROM projects WHERE active=0 AND scope='web')",
        ).run();
      return `${projects.length + added.length} projektů`;
    });
  }
  const stored = sites === null;
  let list: string | null;
  try {
    list = (await env.DB.prepare("SELECT body FROM site_list WHERE id = 1").first<{ body: string }>())?.body ?? null;
  } catch (e) {
    // Chyba patří k úloze. Dosavadní weby se změří a upozornění odejdou i bez čtení seznamu.
    return runJob(env, "registry", now, 0, async () => {
      throw e;
    });
  }
  // Weby přidané na stránce doplňují soubor, změna kteréhokoli z obou se proto musí poznat.
  const text = stored ? list : list === null ? sites : sites + "\n" + list;
  if (text === null) {
    return runJob(env, "registry", now, 0, async () => {
      // Hub, který dosud četl weby.yml, nesmí po přepnutí vstupu potichu přestat hlídat.
      if (await env.DB.prepare("SELECT 1 FROM projects WHERE active = 1 AND scope = 'web' LIMIT 1").first())
        throw new Error("Seznam webů v D1 chybí, hlídám dál dosavadní weby");
      return "zatím žádný web";
    });
  }
  // Otisk ve zprávě úlohy: změněný seznam se načte hned v dalším běhu, stejný se znovu nezapisuje.
  const version = `${stored ? "seznam v D1" : "weby.yml"} ${(await sha256Hex(text)).slice(0, 8)}`;
  const last = await env.DB.prepare("SELECT last_message FROM hub_jobs WHERE job = 'registry'").first<{
    last_message: string | null;
  }>();
  const same = !!last?.last_message?.endsWith(version);
  return runJob(env, "registry", now, same && !force ? DAY_MS : 0, async () => {
    // Hub dosud četl soubor a v D1 má jen doplněk. Po přepnutí vstupu by ostatní weby potichu přestal hlídat.
    if (stored && !last?.last_message?.includes("seznam v D1")) {
      const listed = new Set(parseStoredSites(text).map((p) => p.id));
      const { results } = await env.DB.prepare("SELECT id FROM projects WHERE active=1 AND scope='web'").all<{ id: string }>();
      if (results.some((p) => !listed.has(p.id)))
        throw new Error("Seznam webů v D1 neobsahuje všechny dosavadní weby, hlídám dál původní seznam");
    }
    const file = stored ? [] : parseSites(sites);
    const projects = stored ? parseStoredSites(text) : [...file, ...(await addedSites(env.DB, file, now))];
    await syncRegistry(env.DB, projects, now, !same);
    return `${projects.length} webů, ${version}`;
  });
}

/** Hlavní cron hubu (SPEC §6). Každá úloha si hlídá vlastní takt v hub_jobs. */
export async function handleScheduled(env: Env, now = new Date(), sites?: Sites, verify = false): Promise<boolean> {
  if (env.MAINTENANCE === "1") return false;
  if (sites === null) env = await withAddress(env);
  if (sites === null && !verify && (env.SETUP_CODE || env.RECOVERY_CODE)) {
    try {
      await rememberCodes(env, now.getTime());
    } catch {
      console.warn("Nepodařilo se uložit lhůtu přihlašovacího kódu.");
    }
  }
  const digest = !verify && (await digestDue(env, now));
  const interval = (ms: number) => (verify ? 0 : ms);
  // S jediným klíčem z tlačítka má čtení účtu vlastní cron, viz handleAccount. Ruční ověření pustí všechno.
  const apart = !!env.CF_TOKEN && !verify;
  // Tlačítko nastaví ACCOUNT_CRON i bez CF_TOKEN. Velký výpis nesmí ukončit běh s upozorněními.
  const separateBilling = !verify && (sites === null || !!env.CF_TOKEN);
  await disableAccounts(env);
  await syncEnabled(env, now);
  // Externí dohled může hlídat samotný běh. Dílčí závady dál uvidíme v hub_jobs,
  // v přehledu měření a v návratové hodnotě. Nedokončený běh neodešle žádný signál.
  let running = true;
  const core = (ok: boolean) => {
    if (!ok) running = false;
    return ok;
  };
  const meter = { requests: 0 };
  const results = [
    await runRegistry(env, now, sites, verify),
    core(await runJob(env, "web", now, 0, () => runWebConnector(env.DB, now, null, meter))),
    // Bez klíče se úloha ani nezapíše, aby po jeho doplnění běžela hned v dalším běhu cronu.
    env.DOMAINS_ENABLED !== "1" ||
      (await runJob(env, "domains", now, 0, () => runDomains(env.DB, now, verify))),
    separateBilling ||
      !env.GITHUB_BILLING_TOKEN ||
      (await runJob(env, "github-billing", now, interval(DAY_MS), () => runBilling(env, now, "github-billing"))),
    !env.RAILWAY_VIEW_TOKEN ||
      (await runJob(env, "railway-usage", now, interval(DAY_MS), () => runBilling(env, now, "railway-usage"))),
    apart || !env.CF_USAGE_TOKEN || (await runJob(env, "inventory", now, interval(DAY_MS), () => runInventory(env, now))),
    apart || !env.CF_USAGE_TOKEN || (await runJob(env, "cloudflare", now, interval(3600_000), () => runUsage(env, now))),
    !env.AMBERSIGHT_URL ||
      !env.AMBERSIGHT_TOKEN ||
      (await runJob(env, "ambersight", now, interval(3600_000), () => runAmbersight(env, now))),
    !env.GITHUB_DEFINITIONS_TOKEN ||
      (await runJob(env, "definitions", now, interval(DAY_MS), () => collectDefinitions(env, now))),
    env.GSC_ENABLED !== "1" ||
      !env.GOOGLE_SA_JSON ||
      (!verify && now.getUTCHours() < 6) ||
      (await runJob(
        env,
        "gsc",
        now,
        interval(now.getTime() - Date.parse(now.toISOString().slice(0, 10) + "T06:00:00Z") + 1),
        () => runGsc(env.DB, env.GOOGLE_SA_JSON!, now, searchKinds(env)),
      )),
    !env.GOOGLE_SA_JSON ||
      (await runJob(env, "ga4", now, interval(TRAFFIC_INTERVAL_MIN * 60_000), () =>
        runGa4Connector(env.DB, env.GOOGLE_SA_JSON!, now),
      )),
    !env.MATOMO_TOKEN ||
      !env.MATOMO_URL ||
      (await runJob(env, "matomo", now, interval(TRAFFIC_INTERVAL_MIN * 60_000), () =>
        runMatomoConnector(env.DB, env.MATOMO_URL!, env.MATOMO_TOKEN!, now),
      )),
    apart ||
      !env.CF_ANALYTICS_TOKEN ||
      (await runJob(env, "ai", now, interval(AI_INTERVAL_MIN * 60_000), () =>
        runAiConnector(env.DB, env.CF_ANALYTICS_TOKEN!, now, !!env.CF_TOKEN),
      )),
    // Před souhrnem vždy čerstvě, jinak stačí jednou za hodinu.
    !env.REGISTRY_REPO ||
      (await runJob(env, "security", now, verify || digest ? 0 : 3600_000, () => runSecurityConnector(env, now))),
    !configurations(env).credentials[1] ||
      (await runJob(env, "credentials", now, interval(DAY_MS), async () => {
        await verifyCredentials(env, now);
        return "Kontrola klíčů proběhla.";
      })),
    // Neodeslaná zpráva o nové verzi se zopakuje, dohled nad hubem se kvůli ní ozvat nesmí.
    sites === undefined || verify || (await runJob(env, "release", now, RELEASE_MS, () => checkRelease(env, now))) || true,
    core(await runJob(env, "silence", now, 0, async () => {
      const expiring=await checkExpirations(env,now);
      return `${await checkSilence(env.DB, now)} změn, ${expiring} končících klíčů`;
    })),
    verify || (await runJob(env, "revisit", now, 0, async () => `${await revisit(env.DB, now)} k novému posouzení`)),
    verify ||
      (await runJob(env, "retention", now, DAY_MS, () => cleanup(env, now))),
    !digest || (await runJob(env, "digest", now, 0, () => sendDigest(env, now))),
    verify || core(await runJob(env, "notify", now, 0, async () => {
      await explainOutages(env, now, meter.requests);
      return notificationReport(env, now);
    })),
    separateBilling ||
      !env.CF_BILLING_TOKEN ||
      (await runJob(env, "cloudflare-billing", now, interval(DAY_MS), () => runBilling(env, now, "cloudflare-billing"))),
    separateBilling ||
      !env.VERCEL_BILLING_TOKEN ||
      (await runJob(env, "vercel-billing", now, interval(DAY_MS), () => runBilling(env, now, "vercel-billing"))),
  ];
  const allOk = results.every(Boolean);
  if (!verify && env.HEARTBEAT_URL) {
    // Dead-man: když hub nedoběhne nebo hlásí chybu, alert pošle externí služba.
    const sent = await runJob(env, "heartbeat", now, 0, async () => {
      const url = new URL(env.HEARTBEAT_URL!);
      if (url.protocol !== "https:" || url.username || url.password)
        throw new Error("Dohled nad hubem vyžaduje HTTPS bez přihlašovacích údajů v adrese");
      const signalOk = env.HEARTBEAT_MODE === "provoz" ? running : allOk;
      if (!signalOk) url.pathname = url.pathname.replace(/\/$/, "") + "/fail";
      const r = await fetch(url.href, { redirect: "manual", signal: AbortSignal.timeout(8000) });
      await r.body?.cancel();
      if (!r.ok) throw new Error(`Dohled nad hubem nepřijal zprávu (HTTP ${r.status})`);
      if (!signalOk) return "Porucha běhu oznámena";
      return allOk ? "Běh potvrzen" : "Běh potvrzen s výpadkem dílčího zdroje";
    });
    return allOk && sent;
  }
  return allOk;
}

// V každém běhu ACCOUNT_CRON nejvýše jedna úloha. Velký výpis může vyčerpat CPU dřív, než
// se stihne zapsat pokus. Proto má každá služba vlastní čas a nemůže blokovat ostatní.
const priceSlots: Partial<Record<number, keyof ReturnType<typeof billingSources>>> = {
  7: "github-billing",
  27: "cloudflare-billing",
  47: "vercel-billing",
};
export async function handleAccount(env: Env, now = new Date()): Promise<boolean> {
  if (env.MAINTENANCE === "1") return false;
  const slot = priceSlots[now.getUTCMinutes()];
  if (slot && billingSources(env)[slot].token && (await jobDue(env, slot, now, DAY_MS)))
    return runJob(env, slot, now, 0, () => runBilling(env, now, slot));
  if (!env.CF_TOKEN) return true;
  const { results } = await env.DB.prepare(
    `SELECT job,last_run_at,last_ok,(SELECT updated_at FROM site_list WHERE id=1) AS changed FROM hub_jobs
     WHERE job IN ('inventory','ai','cloudflare')`,
  ).all<{ job: string; last_run_at: string; last_ok: number; changed: string | null }>();
  const jobs: [string, number, () => Promise<string>][] = [
    ["inventory", DAY_MS, () => runInventory(env, now)],
    ["ai", AI_INTERVAL_MIN * 60_000, () => runAiConnector(env.DB, env.CF_ANALYTICS_TOKEN!, now, true)],
    ["cloudflare", 3600_000, () => runUsage(env, now)],
  ];
  const due = jobs
    .map(([job, every, run]) => ({ job, every, run, last: results.find((r) => r.job === job) }))
    // Změněný seznam webů se načte hned, ne až za několik hodin.
    .filter(
      ({ every, last }) =>
        !last?.last_ok || +now - Date.parse(last.last_run_at) >= every || (last.changed ?? "") > last.last_run_at,
    )
    // Nejdéle čekající první, aby opakovaně neúspěšná úloha nezdržela ostatní.
    .sort((a, b) => (a.last?.last_run_at ?? "").localeCompare(b.last?.last_run_at ?? ""))[0];
  return !due || runJob(env, due.job, now, 0, due.run);
}

export const createHub = (sites?: Sites) => {
  // Instalace z terminálu má samostatné klíče a jediný cron, CF_TOKEN by v ní zastavil čtení účtu.
  const own = (env: Env) => (typeof sites === "string" ? { ...env, CF_TOKEN: undefined } : withCfToken(env));
  return {
    fetch: (req: Request, env: Env, ctx: ExecutionContext) => handleFetch(req, own(env), sites, ctx),
    scheduled: (c: ScheduledController, env: Env, ctx: ExecutionContext) => {
      if (env.MAINTENANCE === "1") return;
      ctx.waitUntil(
        c.cron === ACCOUNT_CRON
          ? handleAccount(own(env), new Date(c.scheduledTime ?? Date.now()))
          : handleScheduled(own(env), new Date(), sites),
      );
    },
  } satisfies ExportedHandler<Env>;
};

export default createHub();
