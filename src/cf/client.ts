import type { Env, ReportCheck } from "../types";
import { account, publishChecks, remoteJson } from "../accounts";
import { detectConfig } from "./auto";
import { parseCf, type CfConfig } from "./config";

const root = "https://api.cloudflare.com/client/v4";
export const datasets = {
  workersInvocationsAdaptive: "dimensions {datetimeHour scriptName} sum {requests cpuTimeUs}",
  workersInvocationsScheduled: "scriptName cron scheduledDatetime status",
  d1AnalyticsAdaptiveGroups: "dimensions {datetimeHour databaseId} sum {rowsRead rowsWritten}",
  d1QueriesAdaptiveGroups: "dimensions {databaseId} sum {rowsRead rowsReturned}",
  queueBacklogAdaptiveGroups: "dimensions {queueId datetimeHour} avg {messages}",
  queueMessageOperationsAdaptiveGroups:
    "dimensions {queueId datetimeHour actionType outcome} sum {billableOperations} count",
  r2OperationsAdaptiveGroups: "dimensions {bucketName datetimeHour} sum {requests}",
};
export type SetName = keyof typeof datasets;
export type Point = {
  dimensions: Record<string, string>;
  sum: Record<string, number>;
  avg: Record<string, number>;
  count: number;
};
export type Invocation = { scriptName: string; cron: string; scheduledDatetime: string; status: string };
type Result = {
  success: boolean;
  result: unknown;
  result_info?: { total_pages?: number; total_count?: number; page?: number; per_page?: number };
};
const incomplete = () => new Error("Cloudflare vrátil neúplná data.");
export class OutOfRequests extends Error {}
/** `limit` je pro čtení, na které čeká něco důležitějšího: společný počet požadavků, velikost odpovědi a přerušení. */
export function cfClient(token: string, accountId: string, limit?: { signal: AbortSignal; left: number; max: number }) {
  const headers = { authorization: "Bearer " + token.trim(), "content-type": "application/json" };
  const path = (p: string) => root + (/^\/(?:zones|accounts)[/?]/.test(p) ? p : "/accounts/" + accountId + p);
  const read = async (p: string) => {
    if (limit && limit.left-- <= 0) throw new OutOfRequests();
    const body = (await remoteJson(path(p), { headers, signal: limit?.signal }, limit?.max)) as Result;
    if (body?.success !== true || body.result == null) throw incomplete();
    return body;
  };
  return {
    async get<T>(p: string) {
      return (await read(p)).result as T;
    },
    async list<T>(p: string) {
      const rows: T[] = [];
      for (let page = 1; page <= 10; page++) {
        const { result, result_info: i } = await read(
          p + (page > 1 ? (p.includes("?") ? "&" : "?") + "page=" + page : ""),
        );
        if (!Array.isArray(result) || (i?.page && i.page !== page)) throw incomplete();
        rows.push(...result);
        if (
          i?.total_pages != null
            ? page >= i.total_pages
            : i?.total_count != null
              ? rows.length >= i.total_count
              : !i?.per_page || result.length < i.per_page
        ) {
          if (i?.total_count != null && rows.length !== i.total_count) throw incomplete();
          return rows;
        }
      }
      throw incomplete();
    },
    async data<K extends SetName>(
      name: K,
      start: Date,
      end: Date,
    ): Promise<K extends "workersInvocationsScheduled" ? Invocation[] : Point[]> {
      const type = "Account" + name[0].toUpperCase() + name.slice(1) + "Filter_InputObject!";
      const query = `query Measure($id:string!, $filter:${type}) {
      viewer { accounts(filter:{accountTag:$id}) { rows: ${name}(filter:$filter, limit:10000){ ${datasets[name]} } } }
    }`;
      const variables = {
        id: accountId,
        filter: { datetime_geq: start.toISOString(), datetime_lt: end.toISOString() },
      };
      const body = (await remoteJson(
        root + "/graphql",
        { headers, method: "POST", body: JSON.stringify({ query, variables }) },
        5_000_000,
      )) as { errors?: unknown[]; data?: { viewer?: { accounts?: { rows: unknown }[] } } };
      const accounts = body?.data?.viewer?.accounts,
        rows = accounts?.[0]?.rows;
      if (body?.errors?.length || accounts?.length !== 1 || !Array.isArray(rows) || rows.length >= 10000)
        throw incomplete();
      return rows as K extends "workersInvocationsScheduled" ? Invocation[] : Point[];
    },
  };
}

export type Client = ReturnType<typeof cfClient>;
export type Context = { id: string; config: CfConfig; client: Client; now: Date; db: D1Database };
export async function connect(env: Env, now: Date): Promise<Context> {
  const db = env.DB;
  const { results } = await db.prepare("SELECT id,url FROM projects WHERE scope='web' AND active=1 ORDER BY id").all<{ id: string; url: string | null }>();
  const config =
    env.CF_TOKEN && !env.CF_CONFIG
      ? await detectConfig(cfClient(env.CF_USAGE_TOKEN!, ""), results)
      : parseCf(env.CF_CONFIG, new Set(results.map((r) => r.id)));
  const id = await account(db, "cloudflare", "Cloudflare", config.account, now);
  return { id, config, client: cfClient(env.CF_USAGE_TOKEN!, config.account), now, db };
}

export const missing = (id: string, message: string): ReportCheck => ({
  id,
  area: "Cloudflare",
  state: "unknown",
  message,
});
export function blockedRead(id: string, subject: string, permission: string, error: unknown): ReportCheck {
  const http = error instanceof Error ? error.message.match(/HTTP (401|403|404|429|5\d{2})\b/)?.[0] : null;
  const action =
    http === "HTTP 403" || http === "HTTP 401"
      ? `Ověř CF_USAGE_TOKEN (po instalaci tlačítkem CF_TOKEN), vybraný účet a zóny. Potřebuješ oprávnění ${permission} pro čtení.`
      : http === "HTTP 429"
        ? "Služba omezila počet čtení. Vyčkej na další běh."
        : `Zkontroluj dostupnost a čtení ${permission}.`;
  return missing(id, `${subject} · čtení selhalo${http ? " (" + http + ")" : ""}. ${action}`);
}
export const waiting = (id: string, message: string): ReportCheck => ({ ...missing(id, message), waiting: true });
export class Results {
  private readonly checks = new Map<string, ReportCheck[]>();
  constructor(
    readonly ctx: Context,
    readonly job: "cloudflare" | "inventory",
  ) {}
  add(project: string, ...items: ReportCheck[]) {
    if (items.length)
      this.checks.set(project, [
        ...(this.checks.get(project) ?? []),
        ...items.map((c) => ({ area: "Cloudflare", ...c })),
      ]);
  }
  async save() {
    const { db, now } = this.ctx;
    let gaps = 0,
      count = 0,
      pending = 0;
    // Úklid jen po úspěšném načtení konfigurace. Výpadek poskytovatele se oznamuje jako unknown.
    const keep: Record<string, string[]> = {};
    for (const [project, checks] of this.checks) {
      pending += checks.filter((c) => c.waiting).length;
      gaps += checks.filter((c) => c.state === "unknown").length;
      count += checks.length;
      keep[project] = checks.map((c) => c.id);
      const missingDetails = checks
        .filter((c) => c.state === "unknown")
        .map((c) => c.message || c.id)
        .join(" ");
      await publishChecks(db, project, this.job, checks, now, this.job === "inventory" ? 1440 : 60, {
        missing: missingDetails,
      });
    }
    const source = "hub-" + this.job;
    const keys = JSON.stringify(keep);
    await db.batch([
      db
        .prepare(
          `DELETE FROM checks_current WHERE (source=? OR check_id=?) AND check_id NOT LIKE 'hub.expiry:%'
       AND project_id IN (SELECT id FROM projects WHERE active=1)
       AND NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE j.key=checks_current.project_id AND
         (checks_current.check_id=? OR checks_current.check_id IN (SELECT value FROM json_each(j.value))))`,
        )
        .bind(source, source + ":silent", keys, source + ":silent"),
      db
        .prepare(
          `DELETE FROM sources WHERE source=? AND project_id IN (SELECT id FROM projects WHERE active=1)
       AND project_id NOT IN (SELECT key FROM json_each(?))`,
        )
        .bind(source, keys),
    ]);
    if (gaps && !pending && gaps === count)
      throw new Error(
        `Cloudflare nevrátil ověřitelný výsledek pro ${gaps} kontrol. Ověř oprávnění a dostupnost analytiky.`,
      );
    return `Kontrol ${count}, z nich bez výsledku ${gaps}.`;
  }
}
