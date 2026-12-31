import type { Env, ReportCheck } from "../types";
import { connect, Results, missing, waiting, type Point, type SetName } from "./client";
import { collectCrons } from "./cron";
import { counters, type Meter, type Counter } from "./config";
import { costWrite, total, type CostPart } from "../costs";

const hour = 3600_000,
  day = 24 * hour;
const floors: Record<Counter, number> = {
  requests: 1000,
  cpuMs: 10000,
  rowsRead: 100000,
  rowsWritten: 1000,
  r2Requests: 1000,
  queueOperations: 1000,
};
const labels: Record<Counter, string> = {
  requests: "Požadavky Workers",
  cpuMs: "Čas CPU v ms",
  rowsRead: "Přečtené řádky D1",
  rowsWritten: "Zapsané řádky D1",
  r2Requests: "Požadavky R2",
  queueOperations: "Operace front",
};
const series: Record<Counter, [Exclude<SetName, "workersInvocationsScheduled">, string, string]> = {
  requests: ["workersInvocationsAdaptive", "requests", "scriptName"],
  cpuMs: ["workersInvocationsAdaptive", "cpuTimeUs", "scriptName"],
  rowsRead: ["d1AnalyticsAdaptiveGroups", "rowsRead", "databaseId"],
  rowsWritten: ["d1AnalyticsAdaptiveGroups", "rowsWritten", "databaseId"],
  r2Requests: ["r2OperationsAdaptiveGroups", "requests", "bucketName"],
  queueOperations: ["queueMessageOperationsAdaptiveGroups", "billableOperations", "queueId"],
};
const nonneg = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const iso = (ts: number) => new Date(ts).toISOString();
const display = (n: number) => Math.round(n * 100) / 100;

export function threshold(
  metric: Counter,
  meter: Meter,
  current: number,
  history: number[],
  daily: number,
  until: string,
): ReportCheck {
  const values = history.slice().sort((a, b) => a - b);
  const baseline = values.length >= 7 ? values[Math.floor(values.length / 2)] : null;
  const spike =
    baseline !== null &&
    current >= 5 * baseline &&
    current - baseline >= (meter.floor ?? floors[metric]) &&
    current > baseline;
  const fraction = meter.day ? daily / meter.day : 0;
  const limit = meter.day ? ` z limitu ${meter.day} (${display(100 * fraction)} %)` : "";
  const comparison =
    baseline === null
      ? `Pro porovnání máme ${values.length} ze 7 potřebných hodin.`
      : `Medián ve stejnou hodinu ${display(baseline)} z ${values.length} dní.${spike ? " Spotřeba výrazně stoupla." : ""}`;
  return {
    id: "cf.usage:" + metric,
    state: fraction >= 1 ? "fail" : fraction >= 0.8 || spike ? "warn" : "ok",
    value: display(daily),
    message: `${labels[metric]} · za den do ${until} UTC přibližně ${display(daily)}${limit}. Za uzavřenou hodinu ${display(current)}. ${comparison}`,
  };
}

type Hour = { metric: string; hour: string; value: number };
async function storeHours(out: Results, rows: Hour[]) {
  const { db, id } = out.ctx;
  for (let i = 0; i < rows.length; i += 320)
    await db
      .prepare(
        `INSERT INTO usage_hourly(project_id,metric,hour,value)
  SELECT ?,value->>'metric',value->>'hour',value->>'value' FROM json_each(?) WHERE true
  ON CONFLICT(project_id,metric,hour) DO UPDATE SET value=excluded.value WHERE value<>excluded.value AND excluded.value>0`,
      )
      .bind(id, JSON.stringify(rows.slice(i, i + 320)))
      .run();
}

async function cost(out: Results, end: number, missingData: Set<Counter>) {
  const { db, id, config } = out.ctx;
  const prices = Object.entries(config.meters ?? {}).filter(([, m]) => m.perMillion != null) as [Counter, Meter][];
  if (!prices.length && config.monthlyBase == null) return;
  const period = iso(end - 1).slice(0, 7),
    start = Date.parse(period + "-01"),
    next = new Date(start);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const expected = (end - start) / hour;
  const { results } = await db
    .prepare(
      `SELECT metric,COUNT(*) n,SUM(value) total FROM usage_hourly
    WHERE project_id=? AND hour>=? AND hour<? GROUP BY metric`,
    )
    .bind(id, iso(start), iso(end))
    .all<{ metric: string; n: number; total: number }>();
  const items: CostPart[] = [];
  if (config.monthlyBase != null) items.push({ name: "Paušál", amount: config.monthlyBase, projected: config.monthlyBase });
  for (const [key, meter] of prices) {
    const row = results.find((r) => r.metric === key);
    if (!row || row.n !== expected || missingData.has(key)) {
      out.add(
        id,
        (missingData.has(key) ? missing : waiting)(
          "cf.cost",
          `Odhad za ${period} vyžaduje souvislá hodinová data od začátku měsíce. ${labels[key]} · pokryto ${row?.n ?? 0} z ${expected} hodin.`,
        ),
      );
      return;
    }
    const charge = (n: number) => (Math.max(0, n - (meter.included ?? 0)) * meter.perMillion!) / 1_000_000;
    const used = charge(row.total);
    const forecast = charge((row.total * (next.getTime() - start)) / (end - start));
    items.push({ name: labels[key], amount: used, projected: forecast });
  }
  const basis = `Lineární odhad v UTC podle zadaného paušálu a cen. Měřené hodiny ${expected}. ${prices.map(([m]) => labels[m]).join(", ")}`;
  const ts = iso(end);
  const sum = total(items, iso(end - 1).slice(0, 10));
  const money = (usd: number) => usd > 0 && usd < 0.005 ? "méně než 0,01" : display(usd);
  await costWrite(db, {
    period, ...sum, through: iso(next.getTime() - 1).slice(0, 10), basis,
  }, "Cloudflare", id, ts).run();
  const projected = sum.projected!;
  out.add(id, {
    id: "cf.cost",
    state: config.monthlyBudget != null && projected > config.monthlyBudget ? "warn" : "ok",
    value: projected,
    unit: "USD",
    message: `${period} · dosud asi ${money(sum.amount)} USD, odhad na celý měsíc ${money(projected)} USD. ${basis}`,
  });
}

async function measure(out: Results) {
  const { id, client, now, config, db } = out.ctx;
  // Neuzavřená hodina vstupuje pouze do denního limitu. Posledních deset minut necháváme na zpracování.
  const until = now.getTime() - 600_000,
    end = Math.floor(until / hour) * hour,
    from = end - 23 * hour;
  const enabled = new Set<Counter>(["requests", ...(Object.keys(config.meters ?? {}) as Counter[])]);
  if (config.databases?.length) enabled.add("rowsRead").add("rowsWritten");
  if (config.buckets?.length) enabled.add("r2Requests");
  if (config.queues?.length) enabled.add("queueOperations");
  const needed = new Set([...enabled].map((key) => series[key][0]));
  const data = new Map<SetName, Point[]>(),
    absent = new Set<Counter>();
  await Promise.all(
    [...needed].map(async (name) => {
      const rows = await client.data(name, new Date(from), new Date(until)).catch(() => null);
      if (
        rows?.every((r) => {
          const h = Date.parse(r?.dimensions?.datetimeHour);
          return h >= from && h < until && h % hour === 0;
        })
      )
        data.set(name, rows);
    }),
  );
  const samples: Hour[] = [];
  for (const metric of counters.filter((x) => enabled.has(x))) {
    const [set, field, dimension] = series[metric],
      rows = data.get(set);
    if (!rows?.length || !rows.every((r) => nonneg(r.sum?.[field]) && typeof r.dimensions[dimension] === "string")) {
      absent.add(metric);
      out.add(id, missing("cf.usage:" + metric, `${labels[metric]} · chybí úplná hodinová data.`));
      continue;
    }
    const resources =
      metric === "requests"
        ? config.workers?.map((w) => w.name)
        : metric === "rowsRead" || metric === "rowsWritten"
          ? config.databases?.map((d) => d.id)
          : metric === "r2Requests"
            ? config.buckets?.map((b) => b.name)
            : [];
    const sums = new Map<number, number>(),
      detail = new Map<string, number>();
    for (const row of rows) {
      const h = Date.parse(row.dimensions.datetimeHour),
        v = row.sum[field] / (metric === "cpuMs" ? 1000 : 1);
      sums.set(h, (sums.get(h) ?? 0) + v);
      const key = `${row.dimensions[dimension]}:${h}`;
      detail.set(key, (detail.get(key) ?? 0) + v);
    }
    for (let t = from; t < end; t += hour) {
      samples.push({ metric, hour: iso(t), value: sums.get(t) ?? 0 });
      for (const ref of resources ?? [])
        samples.push({ metric: metric + ":" + ref, hour: iso(t), value: detail.get(`${ref}:${t}`) ?? 0 });
    }
    const history = await db
      .prepare(
        `SELECT value FROM usage_hourly WHERE project_id=? AND metric=? AND hour>=? AND hour<?
      AND substr(hour,12,2)=? ORDER BY hour DESC LIMIT 28`,
      )
      .bind(id, metric, iso(end - hour - 28 * day), iso(end - hour), iso(end - hour).slice(11, 13))
      .all<{ value: number }>();
    const today = [...sums]
      .filter(([h]) => iso(h).slice(0, 10) === iso(until).slice(0, 10))
      .reduce((n, [, v]) => n + v, 0);
    out.add(
      id,
      threshold(
        metric,
        config.meters?.[metric] ?? {},
        sums.get(end - hour) ?? 0,
        history.results.map((r) => r.value),
        today,
        iso(until).slice(0, 16).replace("T", " "),
      ),
    );
  }
  await storeHours(out, samples);
  await cost(out, end, absent);
  await resources(out, end, absent);
  return data.get("queueMessageOperationsAdaptiveGroups");
}

async function resources(out: Results, end: number, gaps: Set<Counter>) {
  const { id, db, config } = out.ctx;
  const refs = [
    ...(config.workers ?? []).map((w) => ({ ref: w.name, project: w.project, kind: "Worker", keys: ["requests"] })),
    ...(config.buckets ?? []).map((b) => ({ ref: b.name, project: b.project, kind: "R2", keys: ["r2Requests"] })),
    ...(config.databases ?? []).map((d) => ({
      ref: d.id,
      project: d.project,
      kind: "D1",
      keys: ["rowsRead", "rowsWritten"],
    })),
  ];
  if (!refs.length) return;
  const { results } = await db
    .prepare(
      `SELECT metric,COUNT(*) n,SUM(value) total FROM usage_hourly
  WHERE project_id=? AND hour>=? AND hour<? AND metric LIKE '%:%' GROUP BY metric`,
    )
    .bind(id, iso(end - 7 * day), iso(end))
    .all<{ metric: string; n: number; total: number }>();
  const summary = new Map(results.map((r) => [r.metric, r]));
  for (const r of refs) {
    const lines = r.keys.map((k) => summary.get(k + ":" + r.ref));
    const observed = lines.some((l) => l && l.total > 0);
    const full = lines.every((l) => l?.n === 168) && !r.keys.some((k) => gaps.has(k as Counter));
    const cid = `cf.unused:${r.kind}:${r.ref}`;
    if (r.keys.some((k) => gaps.has(k as Counter)) || (!full && !observed)) {
      out.add(
        r.project,
        (r.keys.some((k) => gaps.has(k as Counter)) ? missing : waiting)(
          cid,
          `${r.kind} ${r.ref} · pro závěr o nečinnosti je potřeba sedm dní souvislého měření.`,
        ),
      );
    } else
      out.add(r.project, {
        id: cid,
        state: observed ? "ok" : "warn",
        message: `${r.kind} ${r.ref} · ${observed ? "analytika zaznamenala provoz." : "sedm dní bez pozorované aktivity. Ověř účel a pokrytí metrik."}`,
      });
  }
}

async function queues(out: Results, rows: Point[] | undefined) {
  const { client, config, now } = out.ctx;
  if (!config.queues?.length) return;
  const end = Math.floor((now.getTime() - 600_000) / hour) * hour;
  const backlog = await client
    .data("queueBacklogAdaptiveGroups", new Date(end - 3 * hour), new Date(end))
    .catch(() => null);
  for (const q of config.queues) {
    const id = "cf.queues:" + q.id;
    const pending = backlog?.filter((r) => r?.dimensions?.queueId === q.id);
    const counts = [3, 2, 1].map(
      (n) => pending?.find((r) => Date.parse(r.dimensions.datetimeHour) === end - n * hour)?.avg?.messages,
    );
    if (!counts.every(nonneg))
      out.add(q.project, missing(id + ":backlog", "Chybí tři po sobě jdoucí hodinové údaje o frontě."));
    else {
      const [a, b, c] = counts;
      out.add(q.project, {
        id: id + ":backlog",
        state: c >= 100 && c > b && b > a && c - a >= 50 ? "warn" : "ok",
        value: display(c),
        unit: "zpráv",
        message: `Fronta ${q.id} · průměr čekajících zpráv za tři předchozí hodiny ${counts.map(display).join(" → ")}.`,
      });
    }
    const deleted = rows?.filter(
      (r) =>
        r.dimensions.queueId === q.id &&
        r.dimensions.actionType === "DeleteMessage" &&
        Date.parse(r.dimensions.datetimeHour) >= end - hour &&
        Date.parse(r.dimensions.datetimeHour) < end,
    );
    if (
      !deleted ||
      !deleted.every((r) => nonneg(r.count) && ["success", "fail", "dlq"].includes(r.dimensions.outcome)) ||
      (!deleted.length && !counts.every(nonneg))
    ) {
      out.add(q.project, missing(id + ":lost", "Nelze ověřit výsledek doručení zpráv."));
      continue;
    }
    const n = (v: string) => deleted.reduce((sum, r) => sum + (r.dimensions.outcome === v ? r.count : 0), 0);
    const lost = n("fail"),
      dlq = n("dlq");
    out.add(q.project, {
      id: id + ":lost",
      state: lost ? "fail" : dlq ? "warn" : "ok",
      value: lost,
      message: `Fronta ${q.id} · za uzavřenou hodinu odpovědí se ztrátou ${lost}, přesunů do fronty nedoručených ${dlq}, vyřízeno ${n("success")}.`,
    });
  }
}

async function databases(out: Results) {
  const { client, config, now } = out.ctx;
  if (!config.databases?.length) return;
  const end = Math.floor((now.getTime() - 600_000) / hour) * hour;
  const stats = await client.data("d1QueriesAdaptiveGroups", new Date(end - hour), new Date(end)).catch(() => null);
  for (const d of config.databases) {
    const id = "cf.d1:" + d.id;
    const rows = stats?.filter((r) => r?.dimensions?.databaseId === d.id);
    if (!rows?.length || !rows.every((r) => nonneg(r.sum?.rowsRead) && nonneg(r.sum?.rowsReturned))) {
      out.add(d.project, missing(id, "V této hodině chybí statistika dotazů D1."));
      continue;
    }
    const read = rows.reduce((n, r) => n + r.sum.rowsRead, 0),
      returned = rows.reduce((n, r) => n + r.sum.rowsReturned, 0);
    out.add(d.project, {
      id,
      state: read >= 100000 && read >= 100 * Math.max(1, returned) ? "warn" : "ok",
      message: `D1 ${d.id} · přečteno ${read} řádků, vráceno ${returned}. Souhrn za hodinu, konkrétní dotazy ověř v D1 Insights.`,
    });
  }
}

export async function runUsage(env: Env, now: Date) {
  const out = new Results(await connect(env, now), "cloudflare");
  const operations = await measure(out);
  await Promise.all([collectCrons(out), databases(out), queues(out, operations)]);
  return out.save();
}
