import { activeFindings, grouped, type FindingRow } from "./findings";
import { guidance } from "./guidance";
import { monitoring } from "./health";
import { sha256Hex } from "./auth";
import { canEmail, esc, sendEmail, mailDetail, mailHome } from "./alerts";
import { overview } from "./api";
import { fetchSummary, isStale, waitingAction, waitingState, waitingTitle, type SecuritySummary } from "./security";
import { czDay, localTime } from "./traffic";
import type { CheckState, Env } from "./types";

/**
 * Denní souhrn (SPEC §6): jeden e-mail ráno s otevřenými problémy, změnami od minulého souhrnu, návštěvností
 * a novými kartami Zero Wire. Chodí i když je vše v pořádku, aby jeho absence byla vidět.
 */
export const DIGEST_HOUR = 8;
const TIME_ZONE = "Europe/Prague";
const DAY_MS = 24 * 3600_000;
const MAX_ROWS = 30;
const WEEKLY = new Set(["roboti.provoz"]);

/** Jednou za pražský den od DIGEST_HOUR; neúspěšné odeslání se zopakuje v dalším běhu cronu. */
export async function digestDue(env: Env, now: Date): Promise<boolean> {
  if (!canEmail(env)) return false;
  const local = localTime(now, TIME_ZONE);
  if (local.hour < DIGEST_HOUR) return false;
  const last = (await env.DB.prepare("SELECT last_at FROM digest_state").first<{ last_at: string | null }>())?.last_at;
  return !last || localTime(new Date(last), TIME_ZONE).day < local.day;
}

interface CheckLine {
  /** Srozumitelný název pravidelné úlohy, jinak se ukáže id kontroly. */
  title?: string | null;
  source?: string;
  name: string;
  check_id: string;
  state: CheckState;
  message: string | null;
  link: string | null;
  changed_at: string;
}
interface EventLine {
  title?: string | null;
  project_id?: string;
  name: string;
  check_id: string;
  from_state: CheckState | null;
  to_state: CheckState;
}
export interface DigestData {
  checks: CheckLine[]; // jen mimo ok
  events: EventLine[]; // v pořadí vložení
  since?: string;
  overview: Awaited<ReturnType<typeof overview>>;
  /** null = nepodařilo se načíst, undefined = security-watch není připojený. */
  security?: SecuritySummary | null;
  search?: { name: string; message: string }[];
  findings?: FindingRow[];
  monitoring?: Awaited<ReturnType<typeof monitoring>>;
}

const STATE_CS: Record<CheckState, string> = {
  ok: "v pořádku",
  warn: "varování",
  fail: "problém",
  unknown: "nezjištěno",
};
const plural = (n: number, one: string, few: string, many: string) =>
  `${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;
const link = (href: string | null, label: string) =>
  href?.startsWith("https://") ? `<a href="${esc(href)}">${esc(label)}</a>` : esc(label);
const num = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, "\u00a0");
const when = (iso: string) => {
  const t = localTime(new Date(iso), TIME_ZONE);
  return `${czDay(t.day)} ${t.hour}:${t.minute}`;
};

/** Změna mezi začátkem a koncem období. Krátké výpadky uvádíme samostatně. */
export function netChanges(events: EventLine[]): EventLine[] {
  const by = new Map<string, EventLine>();
  for (const e of events) {
    const key = `${e.project_id ?? e.name}\n${e.check_id}`;
    by.set(key, { ...e, from_state: by.has(key) ? by.get(key)!.from_state : e.from_state });
  }
  return [...by.values()].filter((e) => e.from_state && e.from_state !== e.to_state);
}

export function buildDigest(d: DigestData, now: Date, hubUrl?: string, compact = false): { subject: string; html: string } {
  const out: string[] = [];
  const section = (title: string, rows: string[]) => {
    if (!rows.length) return;
    const rest = rows.length - MAX_ROWS;
    out.push(
      `<h3 style="margin:1.2em 0 .3em">${esc(title)}</h3><ul style="margin:0;padding-left:1.2em">` +
        rows
          .slice(0, MAX_ROWS)
          .map((r) => `<li>${r}</li>`)
          .join("") +
        (rest > 0 ? `<li>a další: ${rest}</li>` : "") +
        "</ul>",
    );
  };
  const lines = (state: CheckState) =>
    d.checks
      .filter((c) => c.state === state)
      .map((c) => {
        const what = mailDetail(c.source, c.check_id, c.message);
        const href = c.source?.startsWith("hub-") && c.link && !/[?#@]/.test(c.link) ? c.link : null;
        return `<b>${esc(c.name)}</b> · ${link(href, c.title ?? c.check_id)}${what ? `: ${esc(what)}` : ""} (od ${when(c.changed_at)})`;
      });
  const findings = d.findings ?? [];
  // Stejná knihovna znamená jeden úkol. Stav každého webu a hlášení se dál řeší zvlášť.
  const from = d.since ? Date.parse(d.since) : now.getTime() - DAY_MS;
  const weekday = new Intl.DateTimeFormat("en", { weekday: "short", timeZone: TIME_ZONE }).format(now);
  // Dlouhodobý stav, se kterým se nedá nic udělat hned: ohlásit při vzniku a pak jednou týdně.
  const quiet = (f: FindingRow) =>
    WEEKLY.has(f.check_id) && f.severity === "warn" && !f.gap_since && weekday !== "Mon" && Date.parse(f.opened_at) <= from;
  const byGroup = grouped(
    findings.filter((f) => !f.revisit_at && !quiet(f)),
    "task",
  );
  const home = mailHome(hubUrl);
  const sectionFor = (items: FindingRow[]) => {
    const priority = items[0].severity;
    if (priority === "review" && items.every((x) => x.phase === "deployed" || x.phase === "prepared"))
      return items.every((x) => x.phase === "deployed") ? "deployed" : "prepared";
    return priority;
  };
  const rows = (severity: string) =>
    byGroup
      .filter((items) => sectionFor(items) === severity)
      .map((items) => {
        const f = items[0],
          proofs = items.map((x) => JSON.parse(x.evidence)),
          evidence = proofs[0],
          g = guidance(f.check_id, evidence);
        const advice = () => {
          if (items.some((x) => x.gap_since)) return "Ověř aktuální stav u zdroje, část měření chybí.";
          if (items.every((x) => x.phase === "deployed"))
            return "Porovnej nasazenou verzi s výsledkem následné kontroly.";
          if (items.every((x) => x.phase === "prepared" || x.phase === "deployed"))
            return "Po nasazení ulož přesnou revizi a vyčkej na ověření oprav.";
          if (f.kind === "advisory") {
            const missing = proofs.filter((p) => Array.isArray(p.fixed) && !p.fixed.length).length;
            if (missing && missing !== items.length)
              return "Pro část hlášení chybí opravená verze. Zkontroluj každé zvlášť.";
          }
          return g.action;
        };
        const reports = new Set(proofs.map((p) => p.ghsa)).size;
        const title =
          f.kind === "advisory"
            ? reports > 1
              ? `${evidence.package} · ${reports} hlášení`
              : f.title
            : g.title === "Hlášení webu"
              ? f.check_id
              : g.title;
        const sites = new Map<string, string>();
        for (const x of items)
          if (!sites.has(x.project_id) || x.gap_since)
            sites.set(x.project_id, esc(x.name) + (x.gap_since ? " (chybí ověření)" : ""));
        const who = [...sites.values()].join(", ");
        const detail = (x: FindingRow, i: number) =>
          x.kind === "check" ? mailDetail(x.source, x.check_id, proofs[i].message) : "";
        const single = items.length === 1 ? detail(f, 0) : "";
        // Společný úkol může mít u každého webu jiný důvod i termín. Bez nich by nešlo poznat, co spěchá.
        const each =
          items.length === 1
            ? []
            : items.flatMap((x, i) => {
                const text = detail(x, i);
                return text ? [`<br>${esc(x.name)}${x.gap_since ? " (chybí ověření)" : ""}: ${esc(text)}`] : [];
              });
        const what = single ? " · " + esc(single) : "";
        return `<b>${link(home && home + "#nalezy/" + f.id, title)}</b>${each.length === items.length ? "" : ` · ${who}${what}`}${each.join("")}<br>${esc(advice())}`;
      });
  const fail = d.findings ? rows("fail") : lines("fail"),
    warn = d.findings ? rows("warn") : lines("warn");

  const hub = d.overview.hub_jobs
    .filter(
      (j) => !j.last_ok && j.job !== "digest" && !d.monitoring?.items.some((c) => c.id === j.job && c.state === "off"),
    )
    .map((j) => `úloha <b>${esc(j.job)}</b>: ${esc(j.last_message ?? "chyba")}`);
  const websites = d.overview.projects.filter((p) => p.scope !== "account");
  if (!websites.length) hub.push("Žádný web v registru. Zkontroluj seznam webů.");
  const silent = websites.filter((p) => !p.reporting);
  if (silent.length) hub.push("Weby bez výsledku kontroly · " + silent.map((p) => esc(p.name)).join(", "));
  if (d.security === null) hub.push("výsledek security-watch se nepodařilo načíst");
  else if (d.security && isStale(d.security, now))
    hub.push(`security-watch neběží, stav bezpečnosti je z ${when(d.security.generated_at)}`);
  hub.push(...(d.security?.errors ?? []).map((e) => `security-watch: ${esc(e)}`));

  for (const item of d.monitoring?.items ?? []) {
    if (
      (item.key_state || item.state === "expired" || item.state === "expiring") &&
      !findings.some((f) => f.check_id === "hub.expiry:" + item.id)
    )
      hub.push(esc(item.label) + " · ověř platnost klíče do " + when(item.expires_at!));
    if (
      item.state === "error" &&
      item.id !== "digest" &&
      !d.overview.hub_jobs.some((j) => j.job === item.id && !j.last_ok)
    )
      hub.push(esc(item.label) + " · " + esc(item.action));
    if (item.state === "late") hub.push(esc(item.label) + " · kontrola má zpoždění");
    if (item.state === "partial" && item.id !== "security") {
      // U AI robotů jsou v missing weby mimo Cloudflare, ty mezerou nejsou.
      const names = [...item.gaps.map((g) => g.name), ...(item.id === "ai" ? [] : item.missing)];
      hub.push(esc(item.label) + " · údaje nejsou úplné" + (names.length ? ": " + esc(names.slice(0, 3).join(", ")) + (names.length > 3 ? ` a další (${names.length - 3})` : "") : ""));
    }
  }
  for (const f of findings.filter((x) => x.gap_since))
    hub.push(`${esc(f.name)} · ${esc(f.title)} · ověření chybí od ${when(f.gap_since!)}`);
  const waiting = d.security?.waiting ?? [];
  const released = waiting.filter((w) => w.ready),
    overdue = waiting.filter((w) => w.due),
    pendingFix = waiting.filter((w) => !w.ready && !w.due);
  const waitingRow = (w: (typeof waiting)[number]) =>
    `<b>${link(w.url, waitingTitle(w))}</b> · ${esc(w.repo)}<br>${esc(waitingState(w))} ${esc(waitingAction(w))}`;
  section("K řešení", fail);
  // Opakuje se každý den, dokud položka nezmizí ze seznamu v hlídači. Jedna přehlédnutá zpráva tak nevadí.
  section(
    "Vyšla oprava, na kterou čekáme",
    released.map(waitingRow),
  );
  section("Varování", warn);
  section("Hlídání má mezery", hub);
  const review = d.overview.projects.filter(
    (p) => p.to_review && !findings.some((f) => f.project_id === p.id && f.kind === "advisory"),
  );
  const toReview = rows("review"),
    watch = rows("watch");
  const prepared = rows("prepared"),
    deployed = rows("deployed");
  section("K posouzení", [...toReview, ...overdue.map(waitingRow)]);
  section("Opravy k dokončení", prepared);
  section("Opravy čekající na ověření", deployed);
  section("Dřívější nálezy ke sledování", watch);
  if (review.length)
    section("Zranitelnosti k posouzení", [
      `${review.map((p) => `${esc(p.name)} ${p.to_review}`).join(", ")}. Postup je v hubu u bezpečnosti.`,
    ]);

  const deferred = findings.filter((f) => f.revisit_at);
  const steady = findings.filter((f) => !f.revisit_at && quiet(f));
  section("Teď není co dělat", [
    ...(deferred.length
      ? [
          `Odloženo: ${deferred.length}, nejbližší kontrola ${czDay(localTime(new Date(deferred.map((f) => f.revisit_at!).sort()[0]), TIME_ZONE).day)}`,
        ]
      : []),
    ...pendingFix.map(
      (w) => `Čekáme na opravu: ${link(w.url, waitingTitle(w))} · ${esc(w.repo)}. ${esc(waitingState(w))}`,
    ),
    ...grouped(steady).map(
      (items) =>
        `${esc(guidance(items[0].check_id).title)} beze změny: ${items.map((f) => esc(f.name)).join(", ")}. Znovu v pondělí.`,
    ),
  ]);

  const cards = (d.security?.zero_wire ?? []).filter((c) => Date.parse(c.first_seen) > from);
  const relevant = cards.filter((c) => c.verdict !== "netýká se");
  section("Nové zranitelnosti ve světě (Zero Wire)", [
    ...relevant.map(
      (c) =>
        `${link(c.url, c.title)} → <b>${esc(c.verdict === "?" ? "neposouzeno" : c.verdict)}</b>` +
        `${c.affected.length ? ` (${esc(c.affected.join(", "))})` : ""}. ${esc(c.why)} ${esc(c.action)}`,
    ),
    ...(cards.length > relevant.length ? [`Netýká se nás: ${cards.length - relevant.length}`] : []),
  ]);

  section(
    d.since ? `Co se změnilo od ${when(d.since)}` : "Co se změnilo za 24 hodin",
    netChanges(d.events).map(
      (e) => `<b>${esc(e.name)}</b> · ${esc(e.title ?? e.check_id)}: ${STATE_CS[e.from_state!]} → ${STATE_CS[e.to_state]}`,
    ),
  );
  const previouslyFailed = new Set<string>(),
    transient = new Set<string>();
  for (const e of d.events) {
    const key = `${e.project_id ?? e.name}\n${e.check_id}`;
    if (e.to_state === "fail") previouslyFailed.add(key);
    if (e.to_state === "ok" && previouslyFailed.has(key)) transient.add(e.name + " · " + (e.title ?? e.check_id));
  }
  section("Mezitím skončené výpadky", [...transient].map(esc));
  section("Nezjištěno", lines("unknown"));

  const visits = d.overview.projects.filter((p) => p.traffic?.summary);
  if (visits.length) {
    const cell = 'style="text-align:right;padding:.15em .8em .15em 0"';
    out.push(
      '<h3 style="margin:1.2em 0 .3em">Návštěvnost</h3><table style="border-collapse:collapse;font:inherit">' +
        `<tr><th style="text-align:left;padding-right:.8em">Web</th><th ${cell}>Poslední den</th><th ${cell}>7 dní</th><th ${cell}>Změna</th></tr>` +
        visits
          .map((p) => {
            const s = p.traffic!.summary!;
            const change = s.change_pct === null ? "" : `${s.change_pct > 0 ? "+" : ""}${s.change_pct} %`;
            const amount = num(s.last7) + (s.days_covered < 7 ? " (" + s.days_covered + " ze 7 dní)" : "");
            return `<tr><td style="padding-right:.8em">${esc(p.name)}</td><td ${cell}>${num(s.last_day)} (${czDay(s.day)})</td><td ${cell}>${amount}</td><td ${cell}>${change}</td></tr>`;
          })
          .join("") +
        "</table>",
    );
  }

  section(
    "Vývoj kliknutí ve vyhledávání Google",
    (d.search ?? []).map((r) => `<b>${esc(r.name)}</b> · ${esc(r.message)}`),
  );
  const parts = [
    fail.length && plural(fail.length, "problém", "problémy", "problémů"),
    warn.length && `${warn.length} varování`,
    released.length && "vyšla oprava",
    (hub.length || lines("unknown").length) && "hlídání má mezery",
    (review.length || toReview.length || overdue.length) && "čeká na posouzení",
    prepared.length && "opravy k dokončení",
    deployed.length && "čeká na ověření",
    watch.length && "ke sledování",
    transient.size && "proběhl výpadek",
  ].filter(Boolean);
  const verdict = parts.length ? parts.join(", ") : "kontroly bez hlášených problémů";
  if (compact) {
    // Samostatná podoba jen z počtů. Nikdy nezkracujeme plný text, který obsahuje názvy webů.
    const counts = [
      ["Hlídané weby", websites.length], ["K řešení", fail.length], ["Varování", warn.length],
      ["Chybějící údaje a potíže s měřením", hub.length + d.checks.filter(c => c.state === "unknown").length],
      ["Úkoly k posouzení", toReview.length + overdue.length], ["Weby čekající na rozpis hlášení", review.length],
      ["Vyšla oprava, na kterou čekáme", released.length], ["Opravy k dokončení", prepared.length], ["Čeká na ověření", deployed.length],
      ["Ke sledování", watch.length], ["Odloženo", deferred.length], ["Čekáme na opravu", pendingFix.length], ["Nové karty Zero Wire k prověření", relevant.length],
      ["Změny stavů", netChanges(d.events).length], ["Mezitím skončené výpadky", transient.size],
    ] as const;
    const rows = counts.filter(([, count], i) => i===0 || count>0)
      .map(([text,count]) => `<li>${text} · <b>${count}</b></li>`).join("");
    return {
      subject: `ops-hub ${czDay(localTime(now, TIME_ZONE).day)} · ${verdict}`,
      html: `<p><b>${esc(verdict)}</b></p><ul>${rows}</ul>` + (home ? `<p>${link(home,"Otevřít ops-hub")}</p>` : ""),
    };
  }
  return {
    subject: `ops-hub ${czDay(localTime(now, TIME_ZONE).day)}: ${verdict}`,
    html:
      `<div style="font:14px/1.5 system-ui,sans-serif"><p>Hlídaných webů: ${websites.length}. Stav: <b>${esc(verdict)}</b>.</p>` +
      out.join("") +
      (home ? `<p>${link(home, "Otevřít ops-hub")}</p>` : "") +
      "</div>",
  };
}

interface Progress {
  last_at: string | null;
  last_event_id: number | null;
}
interface Envelope {
  day: string;
  audience: string;
  at: string;
  cursor: number;
  subject: string;
  html: string;
  key: string;
}

const title = (table: "c" | "e") =>
  `CASE WHEN ${table}.check_id LIKE 'hub-job-%' THEN coalesce(
    (SELECT 'Úloha „'||j.name||'“' FROM watched_jobs j WHERE j.id=substr(${table}.check_id,1,20)),'Zrušená úloha') END AS title`;

async function prepareDigest(env: Env, now: Date, state: Progress) {
  const since = state.last_at ?? new Date(now.getTime() - DAY_MS).toISOString();
  // D1.batch udělá snímek událostí i jejich posledního id ve stejné transakci.
  const [checks, events, search, cursor] = await env.DB.batch([
    env.DB.prepare(
      `SELECT p.name, c.source, c.check_id, c.state, c.message, c.link, c.changed_at, ${title("c")} FROM enabled_checks c
       JOIN projects p ON p.id = c.project_id AND p.active = 1
       WHERE c.state <> 'ok' ORDER BY p.level DESC, p.id, c.check_id`,
    ),
    env.DB.prepare(
      `SELECT p.id project_id,p.name, e.check_id, e.from_state, e.to_state, ${title("e")} FROM check_events e
       JOIN projects p ON p.id = e.project_id AND p.active = 1
       WHERE ${state.last_event_id === null ? "e.at > ?" : "e.id > ?"} ORDER BY e.id`,
    ).bind(state.last_event_id ?? since),
    env.DB.prepare(`SELECT p.name,c.message FROM projects p JOIN enabled_checks c ON c.project_id=p.id
     WHERE c.check_id='gsc.search' AND c.state='ok' AND p.active=1 AND p.gsc_property IS NOT NULL`),
    env.DB.prepare("SELECT COALESCE(max(id),0) cursor FROM check_events"),
  ]);
  const { subject, html } = buildDigest(
    {
      checks: checks.results as unknown as CheckLine[],
      events: events.results as unknown as EventLine[],
      since: state.last_at ?? undefined,
      overview: await overview(env.DB, now),
      search: env.GSC_ENABLED === "1" ? (search.results as { name: string; message: string }[]) : [],
      findings: await activeFindings(env.DB),
      monitoring: await monitoring(env, now),
      // Souhrn musí odejít i bez bezpečnosti; že chybí, v něm bude napsané.
      security: env.REGISTRY_REPO ? await fetchSummary(env).catch(() => null) : undefined,
    },
    now,
    env.HUB_URL,
    env.DIGEST_COMPACT === "1",
  );
  return {
    subject,
    html,
    cursor: Math.max((cursor.results[0] as { cursor: number }).cursor, state.last_event_id ?? 0),
  };
}

/** Dokud služba přijetí nepotvrdí, opakujeme tentýž obsah pod týmž klíčem. Cloudflare klíč nezná, může přijít dvakrát.
 * Ukládáme jen otisk adresátů. Po změně adresáta nikdy nepošleme starou zprávu. */
export async function sendDigest(env: Env, now: Date): Promise<string | null> {
  const db = env.DB;
  const day = localTime(now, TIME_ZONE).day,
    iso = now.toISOString();
  const lease = crypto.randomUUID();
  const state = await db.prepare("SELECT last_at,last_event_id FROM digest_state").first<Progress>();
  if (!state) throw new Error("Chybí stav ranního souhrnu");
  if (state.last_at && localTime(new Date(state.last_at), TIME_ZONE).day >= day) return null;
  const lock = await db
    .prepare(
      `UPDATE digest_state SET lease=?, lease_until=?
    WHERE last_at IS ? AND (lease IS NULL OR lease_until<=?)`,
    )
    .bind(lease, new Date(now.getTime() + 120000).toISOString(), state.last_at, iso)
    .run();
  if (!lock.meta.changes) return null;
  try {
    // Zvolením kratší varianty vyřadíme i případnou neodeslanou podrobnou kopii.
    const audience = await sha256Hex(JSON.stringify([
      env.ALERT_EMAIL_FROM, env.ALERT_EMAIL_TO, ...(env.DIGEST_COMPACT === "1" ? ["compact"] : []),
    ]));
    // Předchozí pokus mohl uvolnit zámek mezi úvodním čtením a jeho získáním.
    const current = await db
      .prepare("SELECT pending FROM digest_state WHERE lease=?")
      .bind(lease)
      .first<{ pending: string | null }>();
    if (!current) throw new Error("Přípravu souhrnu převzal jiný běh");
    let payload: Envelope | null = current.pending ? JSON.parse(current.pending) : null;
    if (!payload || payload.day !== day || payload.audience !== audience) {
      const digest = await prepareDigest(env, now, state);
      payload = { ...digest, day, at: iso, audience, key: "digest/" + crypto.randomUUID() };
      const written = await db
        .prepare("UPDATE digest_state SET pending=? WHERE lease=?")
        .bind(JSON.stringify(payload), lease)
        .run();
      if (!written.meta.changes) throw new Error("Přípravu souhrnu převzal jiný běh");
    }
    await sendEmail(env, payload.subject, payload.html, payload.key);
    const saved = await db
      .prepare(
        `UPDATE digest_state SET last_at=?,last_event_id=?,pending=NULL,
       lease=NULL,lease_until=NULL WHERE lease=?`,
      )
      .bind(payload.at, payload.cursor, lease)
      .run();
    if (!saved.meta.changes) throw new Error("Doručení souhrnu nebylo možné potvrdit");
    return payload.subject;
  } catch (e) {
    await db.prepare("UPDATE digest_state SET lease=NULL,lease_until=NULL WHERE lease=?").bind(lease).run();
    throw e;
  }
}
