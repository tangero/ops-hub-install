import { safeError } from "./redact";
import { isJobCheck } from "./check-id";
import { keyTitle } from "./keys";
import { checkTitle, guidance } from "./guidance";
import { alertDeploy, OUTAGE_CHECKS } from "./outage";
import { sha256Hex } from "./auth";
import { readJson, readText } from "./http";
import type { Release } from "./release-format";
import type { Env } from "./types";

export const REMIND_AFTER_MS = 24 * 3600_000;

interface AlertRow {
  id: number;
  finding_id: number | null;
  source: string | null;
  project_id: string;
  check_id: string;
  opened_at: string;
  closed_at: string | null;
  last_notified_at: string | null;
  muted_until: string | null;
  message: string | null;
  remind_due: number;
  recovery_sent: string | null;
  recurred: number;
  title: string | null;
  gap_since: string | null;
  evidence: string | null;
  job: string | null;
  deploy: string | null;
}

export interface Notification {
  alertId: number;
  kind: "open" | "remind" | "close";
  text: string;
  summary?: string;
  findingId?: number;
  detail?: string;
  advice?: string;
  /** Poslední nasazení před výpadkem, vlastní text hubu. */
  deploy?: string;
}

/** Co poslat: nové alerty, připomínky po 24 h, návrat do ok (jen u alertů, o kterých už šla zpráva). */
type Channel = "email" | "slack" | "discord" | "telegram";

export async function pendingNotifications(
  db: D1Database,
  now: Date,
  channel: Channel = "email",
): Promise<Notification[]> {
  const { results } = await db
    .prepare(
      `SELECT a.id,a.project_id,a.check_id,a.opened_at,a.closed_at,a.muted_until,a.message,a.deploy,
      coalesce(d.last_sent,CASE WHEN ?='email' THEN a.last_notified_at END) AS last_notified_at,
      d.remind_due,d.recovery_sent,f.id AS finding_id,f.source,f.title,f.gap_since,f.evidence,
      (SELECT j.name FROM watched_jobs j WHERE j.id=substr(a.check_id,1,20)) AS job,
      EXISTS(SELECT 1 FROM alerts newer WHERE newer.project_id=a.project_id AND newer.check_id=a.check_id AND newer.id>a.id) recurred
    FROM enabled_alerts a LEFT JOIN deliveries d ON d.alert_id=a.id AND d.channel=?
    LEFT JOIN enabled_findings f ON f.project_id=a.project_id AND
      (f.fingerprint='check:'||a.check_id OR (f.kind='advisory' AND 'finding:'||f.id=a.check_id))
    LEFT JOIN projects p ON p.id=a.project_id
    WHERE coalesce(p.active,1)=1 AND (a.closed_at IS NULL OR (
      d.recovery_sent IS NULL AND (d.last_sent IS NOT NULL OR (?='email' AND a.last_notified_at IS NOT NULL))
      AND ((f.kind='advisory' AND EXISTS(SELECT 1 FROM finding_events fe WHERE fe.finding_id=f.id
            AND fe.at=a.closed_at AND fe.event='verified' AND fe.phase='verified'))
           OR EXISTS(SELECT 1 FROM check_events e WHERE e.project_id=a.project_id AND e.check_id=a.check_id
             AND e.at=a.closed_at AND e.to_state='ok'))))
    ORDER BY a.opened_at,a.id`,
    )
    .bind(channel, channel, channel)
    .all<AlertRow>();
  const out: Notification[] = [];
  for (const a of results) {
    if (!a.closed_at && a.muted_until && Date.parse(a.muted_until) > now.getTime()) continue;
    // Název úlohy zadal správce hubu, není to text z webu.
    const label = a.job ? `${a.project_id} · Úloha „${a.job}“` : keyTitle(a.check_id) ?? `${a.project_id} · ${(a.title && a.title !== a.check_id && a.title) || checkTitle(a.check_id) || a.check_id}${a.check_id.endsWith(":silent") ? ` (${a.check_id.slice(0, -7)})` : ""}`;
    const extra = a.message && a.message !== a.title ? ` · ${a.message}` : "";
    const late = a.job ? " se neozvala včas" : "";
    let kind: Notification["kind"], summary: string;
    if (a.closed_at) {
      if (a.recovery_sent || !a.last_notified_at) continue;
      kind = "close";
      summary = a.recurred
        ? `${label} · předchozí problém skončil ${a.closed_at.slice(0, 16)}Z a později se vrátil`
        : `✅ ${label} je zase v pořádku`;
    } else if (!a.last_notified_at || a.remind_due) {
      kind = "open";
      summary = `🔴 ${label}${late}`;
    } else if (!a.check_id.startsWith("hub:missing:") && now.getTime() - Date.parse(a.last_notified_at) >= REMIND_AFTER_MS) {
      kind = "remind";
      summary = `🔴 ${label}${late} · od ${a.opened_at.slice(0, 16)}Z`;
    } else continue;
    if (kind !== "close" && a.gap_since) summary += " · čeká na nové měření";
    const detail = kind === "open" && extra && !a.job ? mailDetail(a.source, a.check_id, a.message) : "";
    out.push({
      alertId: a.id,
      kind,
      summary,
      text: summary + (kind === "open" ? extra : ""),
      ...(a.finding_id ? { findingId: a.finding_id } : {}),
      ...(detail ? { detail } : {}),
      // Rada je vlastní text hubu, nic z odpovědi webu v ní není.
      ...(kind === "open" ? { advice: guidance(a.source === "security" || a.check_id.startsWith("finding:") ? "security.alerts" : a.check_id, a.evidence ? JSON.parse(a.evidence) : undefined).action } : {}),
      ...(kind === "open" && OUTAGE_CHECKS.includes(a.check_id) ? { deploy: alertDeploy(a.deploy, a.opened_at, now) } : {}),
    });
  }
  return out;
}

export const esc = (t: string) =>
  t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Do e-mailu se dostanou jen popisy sestavené hubem. Volný text kontrol zdraví
// a libovolná hlášení webů zůstávají uvnitř, včetně starších už uložených hlášení.
export function mailDetail(source: string | null | undefined, id: string, message: string | null | undefined) {
  if (!message || !(source?.startsWith("hub-") || isJobCheck(id)) || id === "web.health") return "";
  return safeError(message);
}
export function mailHome(url?: string) {
  if (!url || !/^https:\/\/[\w.-]+\/?$/.test(url) || !URL.canParse(url)) return null;
  return new URL(url).href;
}

/** Jeden e-mail za běh cronu se všemi novinkami (ne zpráva na každý alert). */
export function buildEmail(list: Notification[], hubUrl?: string): { subject: string; html: string } {
  const opened = list.filter((n) => n.kind === "open").length;
  const closed = list.filter((n) => n.kind === "close").length;
  const remind = list.length - opened - closed;
  const parts = [
    opened && (opened === 1 ? "1 nový problém" : opened < 5 ? `${opened} nové problémy` : `${opened} nových problémů`),
    remind && `${remind} trvá`,
    closed && `${closed} vyřešeno`,
  ].filter(Boolean);
  const home = mailHome(hubUrl);
  const items = list
    .map((n) => {
      const title = esc(n.summary ?? safeError(n.text));
      const label = home && n.findingId ? `<a href="${home}#nalezy/${n.findingId}">${title}</a>` : title;
      return `<li>${label}${n.detail ? " · " + esc(n.detail) : ""}${n.deploy ? "<br>" + esc(n.deploy) : ""}${n.advice ? `<br><strong>Co udělat:</strong> ${esc(n.advice)}` : ""}</li>`;
    })
    .join("");
  const link = home ? `<p><a href="${home}">Otevřít ops-hub</a></p>` : "";
  return {
    subject: `ops-hub: ${parts.join(", ")}`,
    html: `<div style="font:14px/1.5 system-ui,sans-serif"><ul>${items}</ul>${link}</div>`,
  };
}

export const canEmail = (env: Env): boolean =>
  !!((env.RESEND_API_KEY || env.EMAIL) && env.ALERT_EMAIL_FROM && env.ALERT_EMAIL_TO);

const recipients = (env: Env) =>
  env
    .ALERT_EMAIL_TO!.split(",")
    .map((a) => a.trim())
    .filter(Boolean);

/** Vazba nemá vlastní časový limit. Z chyby bereme jen kód, text by mohl obsahovat adresu příjemce. */
async function sendViaCloudflare(env: Env, subject: string, html: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject({ code: "E_TIMEOUT" }), 12000);
  });
  let id: unknown;
  try {
    const sent = env.EMAIL!.send({ from: env.ALERT_EMAIL_FROM!, to: recipients(env), subject, html });
    id = (await Promise.race([sent, limit]))?.messageId;
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    throw new Error("Cloudflare Email " + (typeof code === "string" && /^E_[A-Z_]{1,60}$/.test(code) ? code : "E_UNKNOWN"));
  } finally {
    clearTimeout(timer);
  }
  if (typeof id !== "string" || !id.trim()) throw new Error("Cloudflare Email nepotvrdil přijetí zprávy");
}

/** Resend má přednost, aby přidaná vazba nezměnila odesílatele u dřívější instalace. */
export async function sendEmail(env: Env, subject: string, html: string, key?: string): Promise<void> {
  if (!env.RESEND_API_KEY) return sendViaCloudflare(env, subject, html);
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    signal: AbortSignal.timeout(12000),
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: env.ALERT_EMAIL_FROM,
      to: recipients(env),
      subject,
      html,
    }),
  });
  if (!r.ok) throw new Error(`Resend ${r.status}`);
  const data = await readJson(r, 16384);
  const id = "body" in data && (data.body as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || !id.trim()) throw new Error("Resend nepotvrdil přijetí zprávy");
}

export function channels(env: Env) {
  const result: Channel[] = [];
  if (canEmail(env)) result.push("email");
  if (env.SLACK_WEBHOOK) result.push("slack");
  if (env.DISCORD_WEBHOOK) result.push("discord");
  if (env.TELEGRAM_BOT_TOKEN || env.TELEGRAM_CHAT_ID) result.push("telegram");
  return result;
}

/** Tvar nastavení chatu. Podle něj se posílá i ukazuje stav na stránce. */
const FORMAT = {
  SLACK_WEBHOOK: /^https:\/\/hooks\.slack\.com\/services\/[\w-]+\/[\w-]+\/[\w-]+$/,
  DISCORD_WEBHOOK: /^https:\/\/discord\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w.-]+$/,
  TELEGRAM_BOT_TOKEN: /^\d+:[\w-]+$/,
  TELEGRAM_CHAT_ID: /^(?:-?\d+|@[\w]+)$/,
};
const valid = (env: Env, name: keyof typeof FORMAT) => FORMAT[name].test(env[name] ?? "");

/** Stav kanálů pro stránku. Obsahuje jen názvy chybějících a chybných nastavení, nikdy hodnoty. */
export function channelStates(env: Env) {
  const state = (id: Channel, needs: [string, unknown][], started = needs.some(([, v]) => v)) => {
    const missing = started ? needs.filter(([, v]) => !v).map(([name]) => name) : [];
    const invalid = needs
      .filter(([name, v]) => v && name in FORMAT && !valid(env, name as keyof typeof FORMAT))
      .map(([name]) => name);
    return { id, state: !started ? "off" : missing.length || invalid.length ? "incomplete" : "on", missing, invalid };
  };
  const from = env.ALERT_EMAIL_FROM,
    to = env.ALERT_EMAIL_TO;
  return [
    // Samotná vazba EMAIL ještě neznamená, že správce e-maily zapínal.
    state(
      "email",
      [["vazba EMAIL", env.RESEND_API_KEY || env.EMAIL], ["ALERT_EMAIL_FROM", from], ["ALERT_EMAIL_TO", to]],
      !!(env.RESEND_API_KEY || from || to),
    ),
    state("telegram", [["TELEGRAM_BOT_TOKEN", env.TELEGRAM_BOT_TOKEN], ["TELEGRAM_CHAT_ID", env.TELEGRAM_CHAT_ID]]),
    state("discord", [["DISCORD_WEBHOOK", env.DISCORD_WEBHOOK]]),
    state("slack", [["SLACK_WEBHOOK", env.SLACK_WEBHOOK]]),
  ];
}

/** Do chatu jde jen krátká identifikace. Volné texty z odpovědí webů se neposílají. */
async function chat(env: Env, channel: Exclude<Channel, "email">, list: Notification[]) {
  const clean = (t: string) => t.replace(/[<>@`*_~[\]\\\r\n]/g, " ").slice(0, 270);
  const lines = list.map(
    (n) => (n.alertId ? "#" + n.alertId + " " : "") + clean(n.summary ?? "") + (n.deploy ? " · " + clean(n.deploy) : ""),
  );
  const link = env.HUB_URL && /^https:\/\/[\w.-]+\/?$/.test(env.HUB_URL) ? env.HUB_URL : "";
  let text = "Ops hub";
  let count = 0;
  for (const line of lines) {
    if (text.length + line.length > 1770) break;
    text += "\n" + line;
    count++;
  }
  if (count < lines.length) text += "\nZbývá odeslat " + (lines.length - count) + " položek.";
  if (link && link.length < 140) text += "\n" + link;
  let url: string, body: unknown;
  if (channel === "slack") {
    url = env.SLACK_WEBHOOK!;
    if (!valid(env, "SLACK_WEBHOOK"))
      throw new Error("Nastavení Slacku");
    body = { text, unfurl_links: false, unfurl_media: false, mrkdwn: false };
  } else if (channel === "discord") {
    url = env.DISCORD_WEBHOOK!;
    if (!valid(env, "DISCORD_WEBHOOK"))
      throw new Error("Nastavení Discordu");
    url += "?wait=true";
    body = { content: text, allowed_mentions: { parse: [] }, flags: 4 };
  } else {
    if (!valid(env, "TELEGRAM_BOT_TOKEN") || !valid(env, "TELEGRAM_CHAT_ID"))
      throw new Error("Nastavení Telegramu");
    url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
    body = { chat_id: env.TELEGRAM_CHAT_ID, text, link_preview_options: { is_disabled: true } };
  }
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
    redirect: "manual",
  });
  if (!r.ok) throw new Error("Odeslání selhalo");
  if (channel === "slack") {
    const ack = await readText(r, 128);
    if (!("content" in ack) || ack.content.trim() !== "ok") throw new Error("Slack nepotvrdil přijetí");
  } else {
    const value = await readJson(r, 64 * 1024);
    if (!("body" in value)) throw new Error("Chybí potvrzení");
    const ack = value.body as { ok?: boolean; id?: string; result?: { message_id?: number } } | null;
    if (
      channel === "telegram"
        ? ack?.ok !== true || !Number.isSafeInteger(ack.result?.message_id)
        : !(typeof ack?.id === "string" && /^\d+$/.test(ack.id))
    )
      throw new Error("Chybí potvrzení");
  }
  return count;
}

/** Jednorázová zpráva o nové verzi. */
export function announce(env: Env, channel: Channel, list: Release[]) {
  const title = `Nová verze ops-hubu ${list[0].verze}: ${list[0].nazev}`;
  if (channel !== "email") return chat(env, channel, [{ alertId: 0, kind: "open", text: title, summary: title }]);
  const items = (name: string, rows: string[]) =>
    rows.length ? `<p><strong>${name}</strong></p><ul>${rows.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : "";
  const home = mailHome(env.HUB_URL);
  const html = list
    .slice(0, 10)
    .map(
      (r) =>
        `<h3>${esc(r.verze)} · ${esc(r.nazev)}</h3>` +
        items("Nově", r.novinky) + items("Opraveno", r.opravy),
    )
    .join("");
  const todo = items("Co po aktualizaci udělat", [...new Set([...list].reverse().flatMap((r) => r.udelej))]);
  return sendEmail(
    env,
    "ops-hub: " + title,
    `<div style="font:14px/1.5 system-ui,sans-serif">${html}${todo}<p>Nic se nezmění, dokud aktualizaci nepotvrdíš.</p>` +
      (home ? `<p><a href="${home}">Otevřít ops-hub</a></p>` : "") + "</div>",
  );
}

/** Zkušební zpráva do všech zapnutých kanálů. Upozornění ani jejich stav nemění. */
export async function sendTest(env: Env) {
  const text = "Zkušební zpráva: upozornění z ops-hubu fungují.";
  const enabled = channels(env);
  const results = await Promise.allSettled(
    enabled.map((c) =>
      c === "email"
        ? sendEmail(env, "ops-hub: zkušební zpráva", `<p>${text}</p><p>Takhle přijde zpráva, když web spadne.</p>`)
        : chat(env, c, [{ alertId: 0, kind: "open", text, summary: text }]),
    ),
  );
  return enabled.map((channel, i) => {
    const r = results[i];
    if (r.status === "fulfilled") return { channel, ok: true };
    // U chatu může chyba nést adresu webhooku, u e-mailu jsou texty naše.
    const known = channel === "email" && r.reason instanceof Error && /^(?:Resend|Cloudflare Email) /.test(r.reason.message);
    return { channel, ok: false, error: known ? (r.reason as Error).message : "Odeslání selhalo" };
  });
}

async function deliver(env: Env, now: Date, channel: Channel) {
  const db = env.DB;
  const empty = { sent: 0, waiting: 0 };
  if (!(await pendingNotifications(db, now, channel)).length) return empty;
  const lease = crypto.randomUUID(),
    iso = now.toISOString(),
    end = new Date(now.getTime() + 120000).toISOString();
  const lock = await db
    .prepare(
      `INSERT INTO dispatch(channel,lease,lease_until,last_attempt) VALUES(?,?,?,?)
    ON CONFLICT(channel) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until,last_attempt=excluded.last_attempt
    WHERE lease IS NULL OR lease_until<=excluded.last_attempt`,
    )
    .bind(channel, lease, end, iso)
    .run();
  if (!lock.meta.changes) return empty;
  try {
    let sent = 0,
      waiting = 0;
    // Krátké dávky, aby 4 pokusy s časovým limitem 12 s nepřesáhly zámek.
    // Mezi zprávami znovu zkontrolujeme, co je ještě aktuální.
    for (let i = 0; i < 4; i++) {
      if (i) await new Promise<void>((resolve) => setTimeout(resolve, 1100));
      const pending = await pendingNotifications(db, now, channel);
      waiting = pending.length;
      if (!waiting) break;
      let list: Notification[];
      if (channel === "email") {
        list = pending.slice(0, 500);
        const { subject, html } = buildEmail(list, env.HUB_URL);
        const key = await sha256Hex(
          JSON.stringify([env.ALERT_EMAIL_FROM, env.ALERT_EMAIL_TO, iso.slice(0, 10), list, subject, html]),
        );
        await sendEmail(env, subject, html, "ops-hub/" + key);
      } else list = pending.slice(0, await chat(env, channel, pending));
      waiting -= list.length;
      const ids = JSON.stringify(list.map((n) => ({ id: n.alertId, close: n.kind === "close" ? 1 : 0 })));
      const writes = [
        db
          .prepare(
            `INSERT INTO deliveries(alert_id,channel,last_sent,recovery_sent)
        SELECT a.id,?,?,CASE WHEN json_extract(j.value,'$.close')=1 THEN ? END
        FROM json_each(?) j JOIN enabled_alerts a ON a.id=json_extract(j.value,'$.id')
        WHERE EXISTS(SELECT 1 FROM dispatch WHERE channel=? AND lease=?)
        ON CONFLICT(alert_id,channel) DO UPDATE SET last_sent=excluded.last_sent,recovery_sent=excluded.recovery_sent,remind_due=0`,
          )
          .bind(channel, iso, iso, ids, channel, lease),
        db
          .prepare(`UPDATE dispatch SET last_error=NULL,last_success=?,failures=0 WHERE channel=? AND lease=?`)
          .bind(iso, channel, lease),
      ];
      if (channel === "email")
        writes.unshift(
          db
            .prepare(
              `UPDATE alerts SET last_notified_at=? WHERE id IN (SELECT value->>'id' FROM json_each(?))
      AND EXISTS(SELECT 1 FROM dispatch WHERE channel=? AND lease=?)`,
            )
            .bind(iso, ids, channel, lease),
        );
      const committed = await db.batch(writes);
      if (!committed.at(-1)?.meta.changes) throw new Error("Doručování převzal jiný běh");
      sent += list.length;
      if (!waiting || channel === "email") break;
    }
    await db
      .prepare("UPDATE dispatch SET lease=NULL,lease_until=NULL WHERE channel=? AND lease=?")
      .bind(channel, lease)
      .run();
    return { sent, waiting };
  } catch {
    // Odpověď služby ani URL webhooku nesmí skončit v logu hubu.
    await db
      .prepare(
        `UPDATE dispatch SET lease=NULL,lease_until=NULL,last_error='Doručení se nezdařilo',failures=failures+1
      WHERE channel=? AND lease=?`,
      )
      .bind(channel, lease)
      .run();
    throw new Error(channel);
  }
}

async function broadcast(env: Env, now: Date) {
  const enabled = channels(env);
  const results = await Promise.allSettled(enabled.map((c) => deliver(env, now, c)));
  const errors = enabled.filter((_, i) => results[i].status === "rejected");
  if (errors.length)
    throw new Error("Nedoručeno přes " + errors.join(", ") + ". Další běh zopakuje pouze neúspěšná doručení.");
  return results.reduce(
    (stats, x) => {
      if (x.status === "fulfilled") {
        stats.sent += x.value.sent;
        stats.waiting += x.value.waiting;
      }
      return stats;
    },
    { sent: 0, waiting: 0 },
  );
}

export async function sendNotifications(env: Env, now: Date) {
  return (await broadcast(env, now)).sent;
}

export async function notificationReport(env: Env, now: Date) {
  const { sent, waiting } = await broadcast(env, now);
  return `Doručeno položek ${sent}` + (waiting ? `. Na další běh čeká ${waiting} položek.` : "");
}
