import { keyReaders } from "./keys";
import type { Env, ReportCheck } from "./types";
import { applyReport } from "./report";
import { readJson } from "./http";
import { sha256Hex } from "./auth";

export async function accountId(provider: string, key: string) {
  return "account:" + provider + ":" + (await sha256Hex(key)).slice(0, 20);
}

/** Účet nesmí změnou výběru převzít příběh předchozího účtu. */
export async function account(db: D1Database, provider: string, label: string, key: string, now: Date) {
  const prefix = `account:${provider}:`,
    id = await accountId(provider, key);
  await db.batch([
    db
      .prepare("UPDATE projects SET active=0 WHERE scope='account' AND id LIKE ? AND id<>? AND active=1")
      .bind(prefix + "%", id),
    db
      .prepare(
        `INSERT INTO projects(id,name,tier,updated_at,scope) VALUES(?,?,'účet',?,'account')
      ON CONFLICT(id) DO UPDATE SET active=1,name=excluded.name,updated_at=excluded.updated_at
      WHERE scope='account' AND (active=0 OR name<>excluded.name)`,
      )
      .bind(id, label, now.toISOString()),
  ]);
  return id;
}

export async function disableAccounts(e: Env) {
  const enabled = [
    keyReaders(e).some((k) => k.enabled) && "credentials",
    e.AMBERSIGHT_URL && e.AMBERSIGHT_TOKEN && "ambersight",
    e.CF_USAGE_TOKEN && "cloudflare",
    e.GITHUB_BILLING_TOKEN && "github-billing",
    e.CF_BILLING_TOKEN && "cloudflare-billing",
    e.VERCEL_BILLING_TOKEN && "vercel-billing",
    e.RAILWAY_VIEW_TOKEN && "railway-usage",
  ].filter(Boolean);
  await e.DB.prepare(
    `UPDATE projects SET active=0 WHERE scope='account' AND active=1
    AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE projects.id LIKE 'account:'||j.value||':%')`,
  )
    .bind(JSON.stringify(enabled))
    .run();
}

/** Nepropíšeme tělo chyby od poskytovatele ani adresu požadavku. */
export class RemoteHttpError extends Error {
  constructor(readonly status: number, readonly retryAfter: string | null) {
    super(`Služba vrátila HTTP ${status}.`);
  }
}

export async function remoteJson(url: string | URL, options: RequestInit = {}, max = 2_000_000): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      ...options,
      redirect: "manual",
      signal: AbortSignal.any([AbortSignal.timeout(15000), ...(options.signal ? [options.signal] : [])]),
    });
  } catch {
    throw new Error("Spojení se službou selhalo.");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new RemoteHttpError(response.status, response.headers.get("retry-after"));
  }
  const parsed = await readJson(response, max);
  if ("error" in parsed) throw new Error("Odpověď je příliš velká nebo neplatná.");
  return parsed.body;
}

export async function publishChecks(
  db: D1Database,
  project: string,
  source: string,
  checks: ReportCheck[],
  now: Date,
  interval: number,
  opts: Parameters<typeof applyReport>[4] = {},
) {
  await applyReport(db, { project, source: "hub-" + source, schema: "ops-hub/report@1", checks }, now, interval, {
    rewriteOnMessage: true,
    ...opts,
  });
}

/** Rozhraní Ambersight 1.1.7. Jen agregace bez názvů, URL a cizích zpráv. */
export async function runAmbersight(env: Env, now: Date) {
  const origin = new URL(env.AMBERSIGHT_URL!);
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    throw new Error("Zadej jen základní adresu Ambersightu s HTTPS.");
  const target = env.AMBERSIGHT_ACCOUNT;
  const get = async (path: string, accountId = target) => {
    const url = new URL(path, origin);
    if (accountId) url.searchParams.set("account", accountId);
    return remoteJson(url, { headers: { authorization: "Bearer " + env.AMBERSIGHT_TOKEN!.trim() } });
  };
  const id = await account(env.DB, "ambersight", "Ambersight", origin.host + "/" + (target || "default"), now);
  const check = { id: "ambersight.summary", area: "Ambersight" };
  let response: ReportCheck, at: string;
  try {
    const view = (await get("/api/overview")) as {
      account?: { id: string };
      accountCount: number;
      setupDone: boolean;
      scanHealth?: { failures: number; lastError: string | null };
      lastScanAt?: string;
      findings?: unknown[];
    };
    const acct = view?.account?.id;
    const sampled = Date.parse(view.lastScanAt ?? "");
    const age = now.getTime() - sampled;
    if (
      !view.setupDone ||
      typeof acct !== "string" ||
      !acct ||
      (target && acct !== target) ||
      (!target && view.accountCount !== 1)
    )
      throw new Error("Zkontroluj výběr jednoho účtu Ambersightu.");
    if (view.scanHealth?.failures !== 0 || view.scanHealth.lastError || !(age >= -60000 && age <= 3 * 3600000))
      throw new Error("Kontrola v Ambersightu selhala nebo je starší než tři hodiny.");
    at = new Date(sampled).toISOString();
    const previous = await env.DB.prepare(
      "SELECT last_ok_at FROM sources WHERE project_id=? AND source='hub-ambersight'",
    )
      .bind(id)
      .first<{ last_ok_at: string | null }>();
    if (previous?.last_ok_at && previous.last_ok_at > at) throw new Error("Starší výsledek Ambersightu.");
    const rows = await get("/api/findings?status=open", acct);
    if (
      !Array.isArray(rows) ||
      rows.length >= 200 ||
      !Array.isArray(view.findings) ||
      rows.some(
        (f) =>
          !f ||
          typeof f.id !== "string" ||
          !["critical", "warning", "info"].includes(f.severity) ||
          (f.status && f.status !== "open"),
      ) ||
      new Set(rows.map((f) => f.id)).size !== rows.length ||
      view.findings.some((f) => !rows.some((r) => r.id === (f as { id?: string })?.id))
    )
      throw new Error("Výpis Ambersightu je neúplný nebo se při čtení změnil.");
    const critical = rows.filter((f) => f.severity === "critical").length,
      warnings = rows.filter((f) => f.severity === "warning").length;
    response = {
      ...check,
      state: critical ? "fail" : warnings ? "warn" : "ok",
      value: rows.length,
      message: `Otevřených hlášení ${rows.length}, z toho kritických ${critical} a varování ${warnings}. Kontrola ${at.slice(0, 16).replace("T", " ")} UTC.`,
    };
  } catch (e) {
    const reason = e instanceof Error && !(e instanceof TypeError) ? e.message : "Neplatná odpověď Ambersightu.";
    await publishChecks(env.DB, id, "ambersight", [{ ...check, state: "unknown", message: reason }], now, 60, {
      error: reason,
    });
    throw new Error(reason);
  }
  // Po krátké chybě API může znovu přijít čitelný stav ze stejné původní kontroly.
  await publishChecks(env.DB, id, "ambersight", [response], now, 60, { measuredAt: at, retryReading: true });
  return response.message!;
}
