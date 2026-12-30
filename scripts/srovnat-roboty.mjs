// Nezávislé srovnání sedmi uzavřených dnů UTC s GraphQL API AI Crawl Control.
// D1 pouze SELECT. Do výstupu nepatří uživatelské agenty, cesty, domény ani IP.
import { execFileSync } from "node:child_process";
import { wranglerArgs } from "./konfigurace.mjs";
import { webScopes, pathConstraints } from "../src/registry.ts";
import { AI_BOTS, PROBE_PATHS, PURPOSES } from "../src/ai-bots.ts";
const col = ["ai.reads.user", "ai.reads.search", "ai.reads.training", "ai.blocked"];
const api = "https://api.cloudflare.com/client/v4";
const groupLimit = 5000;
function ensure(test, why = "Chybí část srovnatelných dat.") {
  if (!test) throw new Error(why);
}
function dayBefore(end, n) {
  return new Date(Date.parse(end + "T00:00:00Z") - n * 86400000).toISOString().slice(0, 10);
}
export function week(end) {
  ensure(/^\d{4}-\d\d-\d\d$/.test(end) && dayBefore(end, 0) === end, "Potřebuji platné datum v UTC.");
  return Array.from({ length: 7 }, (_, i) => dayBefore(end, 6 - i));
}

export function referenceQuery(zone, host, days, scope) {
  const base = {
    requestSource: "eyeball",
    clientRequestPath_neq: "/robots.txt",
    date_geq: days[0],
    date_leq: days.at(-1),
    clientRequestHTTPHost_in: [host, host.startsWith("www.") ? host.slice(4) : "www." + host],
  };
  const agents = (purpose) => ({
    OR: AI_BOTS.filter((b) => !purpose || b.purpose === purpose).map((b) => ({ userAgent_like: "%" + b.match + "%" })),
  });
  const scans = { OR: PROBE_PATHS.map((p) => ({ clientRequestPath_like: p })) };
  const filters = { raw: { ...base, ...agents() } };
  for (const purpose of [...PURPOSES, "blocked"]) {
    const block = purpose === "blocked";
    const tag = agents(block ? undefined : purpose),
      kind = block
        ? { edgeResponseStatus_in: [401, 403, 429] }
        : { edgeResponseStatus_geq: 200, edgeResponseStatus_lt: 300 };
    filters[purpose] = { ...base, ...kind, ...tag };
    filters[purpose + "Skip"] = { ...base, ...kind, AND: [tag, scans] };
  }
  if (scope) {
    // Kontrolní součet stejných částí domény. Pro jednoduché prefixy druhý způsob výběru (LIKE).
    const { prefix, exclude } = scope;
    let limits = pathConstraints(scope);
    if ([prefix, ...exclude].every((s) => !/[\\%_]/.test(s))) {
      limits = [
        ...(prefix ? [{ OR: [{ clientRequestPath: prefix }, { clientRequestPath_like: prefix + "/%" }] }] : []),
        ...exclude.map((p) => ({ clientRequestPath_neq: p, clientRequestPath_notlike: p + "/%" })),
      ];
    }
    if (limits.length) for (const f of Object.values(filters)) f.AND = [...(f.AND ?? []), ...limits];
  }
  const names = Object.keys(filters);
  const defs = names.map((n) => "$" + n + ": ZoneHttpRequestsAdaptiveGroupsFilter_InputObject!").join(", ");
  const fields = names
    .map(
      (n) =>
        `${n}: httpRequestsAdaptiveGroups(filter:$${n}, limit:${groupLimit},orderBy:[count_DESC]){count dimensions{date ${n === "raw" ? "edgeResponseStatus" : ""}}}`,
    )
    .join("\n");
  const query = `query Verification($zone: string!, ${defs}) {viewer{zones(filter:{zoneTag:$zone}){${fields}}}}`;
  return { query, variables: { zone, ...filters } };
}
export function compareDays(days, stored, groups) {
  const stats = {
    raw: 0,
    other: 0,
    filtered: 0,
    served: 0,
    refused: 0,
    hubServed: 0,
    hubRefused: 0,
    checked: 0,
    differences: [],
  };
  const series = {};
  for (const label of ["raw", ...[...PURPOSES, "blocked"].flatMap((k) => [k, k + "Skip"])]) {
    const rows = groups?.[label];
    ensure(Array.isArray(rows) && rows.length < groupLimit);
    series[label] = Object.fromEntries(days.map((day) => [day, 0]));
    const keys = new Set();
    for (const g of rows) {
      const { date, edgeResponseStatus: status } = g.dimensions;
      const key = date + "/" + (status ?? "");
      ensure(!keys.has(key) && days.includes(date) && Number.isFinite(g.count) && g.count >= 0);
      keys.add(key);
      series[label][date] += g.count;
      if (label === "raw") {
        ensure(Number.isInteger(status) && status >= 0 && status <= 999);
        stats.raw += g.count;
        if (!(status >= 200 && status < 300) && ![401, 403, 429].includes(status)) stats.other += g.count;
      }
    }
  }
  for (const day of days) {
    for (const [i, purpose] of [...PURPOSES, "blocked"].entries()) {
      const values = stored.filter((s) => s.day === day && s.metric === col[i]);
      ensure(values.length === 1 && Number.isFinite(values[0].value) && values[0].value >= 0);
      const { value } = values[0];
      const skip = series[purpose + "Skip"][day];
      const count = Math.max(0, series[purpose][day] - skip);
      stats.filtered += skip;
      stats[purpose === "blocked" ? "refused" : "served"] += count;
      stats[purpose === "blocked" ? "hubRefused" : "hubServed"] += value;
      stats.checked++;
      if (value !== count) stats.differences.push({ day, metric: col[i], cloudflare: count, hub: value });
    }
  }
  stats.residual = stats.raw - stats.other - stats.filtered - stats.served - stats.refused;
  return stats;
}
async function request(path, token, body) {
  ensure(path === "/graphql" || /^\/zones\?per_page=50&page=\d+$/.test(path));
  const r = await fetch(api + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + token.trim(), "content-type": "application/json" },
    signal: AbortSignal.timeout(25000),
    redirect: "error",
    ...(body && { body: JSON.stringify(body) }),
  });
  ensure(r.ok, "Cloudflare vrátil HTTP " + r.status + ".");
  const value = await r.json();
  ensure(
    !value?.errors?.length && value.success !== false,
    "Cloudflare neposkytl celou odpověď. Ověř čtení zón a analytiky.",
  );
  return value;
}
function select(sql) {
  ensure(sql.startsWith("SELECT ") && !sql.includes(";"));
  let result;
  try {
    result = JSON.parse(
      execFileSync(
        process.execPath,
        wranglerArgs(["d1", "execute", "DB", "--remote", "--json", "--command", sql]),
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30000,
          maxBuffer: 16000000,
          env: { ...process.env, CF_ANALYTICS_TOKEN: "", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
        },
      ),
    )[0];
  } catch {
    throw new Error("D1 nevrátila výsledek. Zkontroluj přihlášení Wrangleru a vazbu DB.");
  }
  ensure(result?.success && Array.isArray(result.results));
  return result.results;
}
export async function audit(token, end, sql = select, cloudflare = request) {
  ensure(token, "Chybí CF_ANALYTICS_TOKEN jen pro čtení.");
  ensure(end < new Date().toISOString().slice(0, 10), "Vyber již uzavřený den UTC.");
  const days = week(end);
  const candidates = sql(
    `SELECT p.id,p.url,c.state FROM projects p LEFT JOIN checks_current c ON p.id=c.project_id AND c.check_id='ai.roboti' WHERE p.active=1 AND p.url IS NOT NULL ORDER BY p.id`,
  );
  const scopes = webScopes(candidates);
  const projects = candidates.filter((p) => p.state);
  ensure(projects.length, "Hub zatím neměří žádný web přes Cloudflare.");
  const metrics = sql(
    `SELECT project_id,day,metric,value FROM metric_daily WHERE metric IN ('ai.reads.training','ai.reads.user','ai.reads.search','ai.blocked') AND day BETWEEN '${days[0]}' AND '${end}'`,
  );
  const zones = [];
  for (let page = 1; page <= 10; page++) {
    const r = await cloudflare("/zones?per_page=50&page=" + page, token);
    ensure(Array.isArray(r.result) && (r.result_info?.total_pages ?? 1) <= 10);
    zones.push(...r.result);
    if (page >= (r.result_info?.total_pages ?? 1)) break;
  }
  const sites = [];
  for (const p of projects) {
    const host = new URL(p.url).hostname.toLowerCase();
    const zone = zones
      .filter((z) => host === z.name || host.endsWith("." + z.name))
      .sort((a, b) => b.name.length - a.name.length)[0];
    const index = sites.length + 1;
    if (!zone || p.state !== "ok") {
      sites.push({ index, error: !zone ? "Zóna není dostupná." : "Hub nemá aktuální výsledek." });
      continue;
    }
    const r = await cloudflare("/graphql", token, referenceQuery(zone.id, host, days, scopes.get(p.id)));
    try {
      const all = r.data.viewer.zones;
      ensure(all.length === 1);
      const result = compareDays(
        days,
        metrics.filter((m) => m.project_id === p.id),
        all[0],
      );
      sites.push({ index, ...result });
    } catch {
      sites.push({ index, error: "Chybějí úplné hodnoty za sedm dní." });
    }
  }
  const totals = Object.fromEntries(
    ["checked", "raw", "other", "filtered", "served", "refused", "hubServed", "hubRefused", "residual"].map((k) => [
      k,
      sites.reduce((sum, s) => sum + (s[k] ?? 0), 0),
    ]),
  );
  return {
    from: days[0],
    through: end,
    sites,
    totals,
    matched: sites.every((s) => !s.error && !s.differences.length && s.residual === 0),
  };
}
if (import.meta.main) {
  try {
    const report = await audit(
      process.env.CF_ANALYTICS_TOKEN,
      process.argv[2] || dayBefore(new Date().toISOString().slice(0, 10), 1),
    );
    console.log(JSON.stringify(report, null, 2));
    if (!report.matched) process.exitCode = 2;
  } catch (e) {
    console.error(
      e instanceof Error && e.constructor === Error
        ? e.message
        : "Čtení se nepodařilo. Zkontroluj přístup ke Cloudflare a volbu týdne.",
    );
    process.exitCode = 1;
  }
}
