import type { ReportCheck } from "../types";
import { sha256Hex } from "../auth";
import { missing, waiting, type Results, type Invocation } from "./client";

const mins = 60_000,
  hour = 60 * mins;
const months = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
const weekdays = "SUN MON TUE WED THU FRI SAT".split(" ");
function num(s: string, lo: number, hi: number, names: string[] = []) {
  const n = names.includes(s) ? names.indexOf(s) + 1 : /^\d+$/.test(s) ? Number(s) : NaN;
  if (!(n >= lo && n <= hi)) throw new Error("Hodnota cronu je mimo rozsah");
  return n;
}
function parts(expr: string, lo: number, hi: number, names: string[] = []) {
  const values = new Set<number>();
  for (const term of expr.split(",")) {
    const [span, step, extra] = term.split("/");
    const [a, b, other] = span.split("-");
    if (extra != null || other != null || (a === "*" && b != null)) throw new Error("Neplatný interval");
    const from = a === "*" ? lo : num(a, lo, hi, names),
      to = b == null ? (a === "*" || step != null ? hi : from) : num(b, lo, hi, names);
    if (to < from) throw new Error("Obrácený interval");
    const by = step == null ? 1 : num(step, 1, hi - lo + 1);
    for (let i = from; i <= to; i += by) values.add(i);
  }
  return values;
}
/** Pět polí UTC. Cloudflare čísluje dny 1 (neděle) až 7 (sobota). */
export function cronMatches(expression: string) {
  const fields = expression.trim().toUpperCase().split(/\s+/);
  if (fields.length !== 5 || expression.length > 90) throw new Error("Neznámý formát plánu");
  const [minute, h, day, month, dow] = fields;
  const mm = parts(minute, 0, 59),
    hh = parts(h, 0, 23),
    mo = parts(month, 1, 12, months);
  const work = /^(L|\d{1,2})W$/.exec(day);
  const dom = day === "L" || work ? null : parts(day, 1, 31);
  const special = /^([A-Z]{3}|[1-7])(?:L|#([1-5]))$/.exec(dow);
  const wd = special ? num(special[1], 1, 7, weekdays) : null;
  const days = special ? null : parts(dow === "L" ? "7" : dow, 1, 7, weekdays);
  return (d: Date) => {
    if (!mm.has(d.getUTCMinutes()) || !hh.has(d.getUTCHours()) || !mo.has(d.getUTCMonth() + 1)) return false;
    const today = d.getUTCDate(),
      weekday = d.getUTCDay() + 1,
      year = d.getUTCFullYear(),
      m = d.getUTCMonth();
    const last = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
    if (dom ? !dom.has(today) : day === "L" && today !== last) return false;
    if (work) {
      let n = work[1] === "L" ? last : num(work[1], 1, 31);
      if (n > last) return false;
      const w = new Date(Date.UTC(year, m, n)).getUTCDay();
      if (w === 6) n += n === 1 ? 2 : -1;
      if (w === 0) n += n === last ? -2 : 1;
      if (n !== today) return false;
    }
    if (special) return wd === weekday && (special[2] ? Math.ceil(today / 7) === Number(special[2]) : today + 7 > last);
    return days!.has(weekday);
  };
}
interface Schedule {
  cron: string;
  created_on?: string;
  modified_on?: string;
}
interface Last {
  expr: string;
  item: ReportCheck;
  at: string;
}
const norm = (s: string) => s.toUpperCase().trim().replace(/\s+/g, " ");
const failed =
  /^(exception|scriptThrewException|exceededResources|exceededCpu|exceededMemory|exceededWallTime|internalError|canceled|cancelled|clientDisconnected|scriptNotFound|resourceLimitExceeded|error|failed|failure)$/i;
export function evaluate(expr: string, events: Invocation[], from: number, to: number) {
  const matches = cronMatches(expr);
  const logs = new Map<number, string[]>();
  for (const entry of events) {
    if (norm(entry.cron) !== norm(expr)) continue;
    const t = Math.floor(Date.parse(entry.scheduledDatetime) / mins) * mins;
    if (!Number.isFinite(t) || typeof entry.status !== "string") throw new Error();
    logs.set(t, [...(logs.get(t) ?? []), entry.status]);
  }
  let due = 0,
    errors = 0,
    missed = 0,
    last = 0;
  for (let t = Math.ceil(from / mins) * mins; t < to; t += mins) {
    if (!matches(new Date(t))) continue;
    due++;
    last = t;
    const runs = logs.get(t);
    if (!runs) missed++;
    else if (runs.some((r) => failed.test(r))) errors++;
    else if (!runs.every((r) => /^(ok|success)$/i.test(r))) throw new Error("Neznámý stav spuštění");
  }
  return { due, errors, missed, last };
}

export async function collectCrons(out: Results) {
  const { client, db, config, now } = out.ctx;
  const workers = config.workers ?? [];
  if (!workers.length) return;
  // Dozvuk analytiky a předchozí hodinové okno. Po přerušení doplníme až den.
  const end = Math.floor((now.getTime() - 15 * mins) / mins) * mins;
  const prev = await db
    .prepare("SELECT last_ok_at FROM hub_jobs WHERE job='cloudflare'")
    .first<{ last_ok_at: string | null }>();
  const from = Math.max(
    end - 23 * hour,
    Math.min(end - hour, prev?.last_ok_at ? Date.parse(prev.last_ok_at) - 16 * mins : end - hour),
  );
  const events = await client.data("workersInvocationsScheduled", new Date(from), now).catch(() => null);
  for (const w of workers) {
    const key = "cron:" + w.name;
    const saved = await db
      .prepare("SELECT data FROM account_snapshots WHERE project_id=? AND resource=? AND kind='cron'")
      .bind(w.project, key)
      .first<{ data: string }>();
    const previous: Last[] = saved ? JSON.parse(saved.data) : [];
    const current = await client
      .get<{ schedules: Schedule[] }>(`/workers/scripts/${w.name}/schedules`)
      .catch(() => null);
    const schedules =
      Array.isArray(current?.schedules) && current.schedules.every((s) => typeof s?.cron === "string")
        ? current.schedules
        : null;
    const expected = new Set([
      ...(w.crons ?? []).map(norm),
      ...(schedules ?? []).map((s) => norm(s.cron)),
      ...previous.map((p) => p.expr),
    ]);
    const snapshot: Last[] = [];
    if (!expected.size) {
      const id = "cf.crons:" + w.name;
      out.add(
        w.project,
        schedules
          ? { id, state: "ok", message: `${w.name} nemá plánovanou úlohu.` }
          : missing(id, `Nelze přečíst plán úloh ${w.name}.`),
      );
    }
    for (const expr of expected) {
      const id = `cf.crons:${w.name}:${(await sha256Hex(expr)).slice(0, 12)}`;
      const schedule = schedules?.find((s) => norm(s.cron) === expr);
      const label = `${w.name} (${expr} UTC)`;
      const old = previous.find((p) => p.expr === expr);
      let item: ReportCheck,
        at = old?.at ?? "";
      if (!schedules || !events) {
        item = missing(id, `${label} · chybí seznam úloh nebo historie spuštění.`);
      } else if (!schedule) {
        // Výslovný seznam v konfiguraci lze změnit i při úmyslném odebrání úlohy.
        if (w.crons && !w.crons.map(norm).includes(expr)) continue;
        item = { id, state: "fail", message: `${label} · úloha už není v nastavení Workeru.` };
      } else
        try {
          const created = Date.parse(schedule.modified_on || schedule.created_on || "");
          const start = Number.isFinite(created) ? Math.max(from, created + 15 * mins) : from;
          const r = evaluate(
            expr,
            events.filter((e) => e.scriptName === w.name),
            start,
            end,
          );
          if (!r.due) {
            item =
              old?.item ??
              waiting(id, `${label} · v kontrolovaném intervalu neměla úloha běžet. Čekáme na první výsledek.`);
          } else {
            at = new Date(r.last).toISOString();
            let result = "Výsledek práce web nedoložil.";
            if (w.resultCheck) {
              const row = await db
                .prepare(
                  `SELECT c.state,CASE WHEN c.check_id='web.health' THEN s.last_ok_at ELSE c.observed_at END AS last_ok_at,s.last_error,s.missing FROM checks_current c JOIN sources s
             ON s.project_id=c.project_id AND s.source=c.source WHERE c.project_id=? AND c.check_id=?`,
                )
                .bind(w.project, w.resultCheck)
                .first<{
                  state: string;
                  last_ok_at: string | null;
                  last_error: string | null;
                  missing: string | null;
                }>();
              if (
                row &&
                !row.missing &&
                !row.last_error &&
                row.last_ok_at &&
                row.last_ok_at >= at &&
                row.state !== "unknown"
              )
                result = `Web samostatně hlásí ${w.resultCheck} = ${row.state} (${row.last_ok_at.slice(0, 16)} UTC).`;
            }
            item = {
              id,
              state: r.missed || r.errors ? "fail" : "ok",
              value: r.missed + r.errors,
              unit: "běhů",
              message: `${label} · plánovaných běhů ${r.due}, bez záznamu ${r.missed}, neúspěšných ${r.errors}. Plán do ${at.slice(0, 16)} UTC. ${result}`,
            };
          }
        } catch {
          item = missing(id, `${label} · neznámý formát plánu nebo výsledku spuštění.`);
        }
      out.add(w.project, item);
      snapshot.push(item.state === "unknown" && old ? old : { expr, item, at });
    }
    if (schedules)
      await db
        .prepare(
          `INSERT INTO account_snapshots VALUES(?,?,'cron',?,?) ON CONFLICT(project_id,resource,kind)
    DO UPDATE SET data=excluded.data,observed_at=excluded.observed_at WHERE observed_at<=excluded.observed_at`,
        )
        .bind(w.project, key, now.toISOString(), JSON.stringify(snapshot))
        .run();
  }
}
