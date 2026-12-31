import { parse } from "tldts";
import { publishChecks, remoteJson, RemoteHttpError } from "./accounts";
import { timestamp } from "./time";
import type { ReportCheck } from "./types";

export const bootstrap = "https://data.iana.org/rdap/dns.json";
type Service = [string[], string[]];
const day = 86400_000;
const week = 7 * 1440;
const base = { id: "domain.expires", area: "Domény" };
const unknown = (message: string): ReportCheck => ({ ...base, state: "unknown", message });

export function registrable(address: string): string | null {
  const url = new URL(address);
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const name = parse(url.hostname, { allowPrivateDomains: true });
  // Např. u *.pages.dev je držitelem registrace poskytovatel hostingu.
  return name.isIcann && !name.isPrivate && !name.isIp && name.domain ? name.domain : null;
}

function registry(services: Service[], domain: string): URL | null {
  // Podle RFC 9224 se volí nejdelší odpovídající přípona, dotaz se neposílá žádnému prostředníkovi.
  let best = 0,
    endpoint: URL | null = null;
  for (const [suffixes, urls] of services) {
    for (const suffix of suffixes) {
      if (suffix.length <= best || !(domain === suffix || domain.endsWith("." + suffix))) continue;
      best = suffix.length;
      endpoint = null;
      for (const value of urls) {
        if (!URL.canParse(value)) continue;
        const u = new URL(value);
        if (
          u.protocol === "https:" &&
          !u.username &&
          !u.password &&
          !u.port &&
          !u.search &&
          !u.hash &&
          /^[a-z0-9.-]+\.[a-z]{2,}$/.test(u.hostname) &&
          !u.hostname.endsWith(".local")
        ) {
          u.pathname = u.pathname.replace(/\/?$/, "/") + "domain/" + domain;
          endpoint = u;
          break;
        }
      }
    }
  }
  return endpoint;
}

export function expiration(data: unknown, domain: string, now: Date): ReportCheck {
  const row = data as {
    objectClassName: string;
    ldhName: string;
    events: { eventAction: string; eventDate: string }[];
  };
  const reason = unknown("Registr nedoložil jednoznačné datum konce registrace. Ověř ho u registrátora.");
  if (row?.objectClassName !== "domain" || typeof row.ldhName !== "string" || row.ldhName.toLowerCase() !== domain)
    return reason;
  if (row.events === undefined) return { ...reason, waiting: true };
  if (!Array.isArray(row.events) || row.events.some((e) => typeof e?.eventAction !== "string")) return reason;
  const dates = row.events.filter((e) => e.eventAction === "expiration").map((e) => e.eventDate);
  if (!dates.length) return { ...reason, waiting: true };
  const date = dates.length === 1 ? timestamp(dates[0]) : null;
  if (!date) return reason;
  const when = Date.parse(date);
  const days = Math.floor((when - now.getTime()) / day);
  return {
    ...base,
    state: days <= 14 ? "fail" : days <= 30 ? "warn" : "ok",
    value: days,
    unit: "dní",
    message: `Registrace ${domain} má podle RDAP datum konce ${new Date(when).toISOString().slice(0, 10)} UTC. ${days < 0 ? "Datum již uplynulo. Ověř stav u registrátora." : days <= 30 ? "Zkontroluj prodloužení a platbu." : "Zbývá přes měsíc."}`,
  };
}

interface Site {
  id: string;
  url: string;
  last_seen_at: string | null;
  interval_min: number | null;
  failures: number | null;
}
const minute = 60_000;
const maxPerHost = 4;
// Registr .cz odmítl i druhý dotaz hned po prvním, po pěti sekundách už odpověděl (změřeno 30. 12. 2026).
const hostLimit: Record<string, number> = { "rdap.nic.cz": 1 };
/** Začátek zprávy o omezení dotazů. Podle něj ho pozná hlídání ticha a rada na stránce. */
export const REFUSED = "Registr dočasně odmítl čtení";
const maxPerRun = 8;
const ianaHost = new URL(bootstrap).hostname;

function isService(item: unknown): item is Service {
  return (
    Array.isArray(item) &&
    item.length === 2 &&
    item.every((part) => Array.isArray(part) && part.every((v) => typeof v === "string"))
  );
}

// Omezíme souběh ruční kontroly a cronu už před jediným požadavkem na IANA.
async function reserveBatch(db: D1Database, now: Date) {
  const wait = new Date(now.getTime() + 5 * minute).toISOString();
  const result = await db
    .prepare(
      `INSERT INTO rdap_windows(registry,not_before) VALUES(?,?)
     ON CONFLICT(registry) DO UPDATE SET not_before=excluded.not_before WHERE rdap_windows.not_before<=?`,
    )
    .bind(ianaHost, wait, now.toISOString())
    .run();
  return result.meta.changes > 0;
}

async function pause(db: D1Database, host: string, now: Date, error: unknown) {
  const header = error instanceof RemoteHttpError ? error.retryAfter?.trim() : "";
  const time =
    header && /^\d{1,10}$/.test(header)
      ? now.getTime() + 1000 * Number(header)
      : header && header.endsWith(" GMT")
        ? Date.parse(header)
        : NaN;
  const wait = Number.isFinite(time) && time > now.getTime() ? time : now.getTime() + 60 * minute;
  const window = await db
    .prepare(
      `INSERT INTO rdap_windows(registry,not_before) VALUES(?,?)
     ON CONFLICT(registry) DO UPDATE SET not_before=max(rdap_windows.not_before,excluded.not_before)
     RETURNING not_before`,
    )
    .bind(host, new Date(wait).toISOString())
    .first<{ not_before: string }>();
  return window!.not_before;
}

// Pauza platí pro celý registr. I přeskočené weby čekají do téhož termínu.
// Neměníme čas měření, výsledek ani počty chyb. Při dalším čtení se interval spočítá znovu.
async function deferSites(db: D1Database, sites: Site[], until: string) {
  await db
    .prepare(
      `UPDATE sources SET interval_min=CAST((round((julianday(?)-julianday(last_seen_at))*86400000)+59999)/60000 AS INTEGER)
       WHERE source='hub-domains'
         AND strftime('%Y-%m-%dT%H:%M:%fZ',last_seen_at,'+'||interval_min||' minutes') < ?
         AND project_id IN (
           SELECT id FROM projects WHERE active=1 AND (id,url) IN (SELECT value->>0,value->>1 FROM json_each(?))
         )`,
    )
    .bind(until, until, JSON.stringify(sites.map((s) => [s.id, s.url])))
    .run();
}

function interval(site: Site, status: ReportCheck, temporary: boolean) {
  if (temporary) return [60, 360, 1440][Math.min(2, site.failures ?? 0)];
  // Týdenní krok těsně před datem varování zkrátíme. Obnovení pak zjistíme během dne.
  if (status.state !== "unknown" && typeof status.value === "number")
    return Math.min(7, Math.max(1, status.value - 30)) * 1440;
  return week;
}

async function record(db: D1Database, sites: Site[], status: ReportCheck, now: Date, temporary = false) {
  const gap = status.state === "unknown" ? status.message : "";
  for (const site of sites) {
    await publishChecks(db, site.id, "domains", [status], now, interval(site, status, temporary), {
      scope: { column: "url", key: site.url },
      missing: gap,
      error: status.waiting ? "" : gap,
    });
  }
}

export async function runDomains(db: D1Database, now: Date, force = true) {
  const sites = (
    await db
      .prepare(
        `SELECT p.id,p.url,s.last_seen_at,s.interval_min,s.failures FROM projects p
     LEFT JOIN sources s ON s.project_id=p.id AND s.source='hub-domains'
     WHERE p.active=1 AND p.scope='web' AND p.url IS NOT NULL
     ORDER BY s.last_seen_at,p.id`,
      )
      .all<Site>()
  ).results;
  if (!sites.length) return force ? "Bez webů k ověření." : null;
  const grouped = new Map<string | null, Site[]>();
  const due = new Set<string | null>();
  for (const site of sites) {
    const domain = registrable(site.url);
    const group = grouped.get(domain) ?? [];
    group.push(site);
    grouped.set(domain, group);
    if (
      force ||
      !site.last_seen_at ||
      now.getTime() - Date.parse(site.last_seen_at) >= (site.interval_min ?? week) * minute
    )
      due.add(domain);
  }
  if (!due.size) return null;
  let ok = 0,
    measured = 0,
    pending = 0;
  if (due.delete(null)) {
    const hosted = grouped.get(null)!;
    await record(
      db,
      hosted,
      { ...unknown("Web nemá samostatnou veřejnou registraci, kterou by šlo ověřit."), waiting: true },
      now,
    );
    measured += hosted.length;
  }
  if (due.size) {
    if (!(await reserveBatch(db, now))) return null;
    let index: Service[];
    try {
      const list = (await remoteJson(bootstrap, {}, 600000)) as { services: unknown };
      if (!Array.isArray(list?.services) || !list.services.length || !list.services.every(isService)) throw new Error();
      index = list.services;
    } catch (e) {
      const until = await pause(db, ianaHost, now, e);
      for (const name of due)
        await record(db, grouped.get(name)!, unknown("Seznam registrů IANA se nepodařilo načíst."), now, true);
      await deferSites(db, sites.filter((s) => registrable(s.url) !== null), until);
      throw new Error("Seznam registrů IANA není dostupný.");
    }
    const blocked = new Set(
      (
        await db
          .prepare("SELECT registry FROM rdap_windows WHERE not_before>?")
          .bind(now.toISOString())
          .all<{ registry: string }>()
      ).results.map((r) => r.registry),
    );
    const perHost = new Map<string, number>();
    let total = 0;
    for (const domain of due) {
      if (domain === null) continue;
      const group = grouped.get(domain)!;
      const endpoint = registry(index, domain);
      let status: ReportCheck;
      let temporary = false;
      let paused: string | undefined;
      if (!endpoint) {
        const listed = index.some(([suffixes]) => suffixes.some((s) => domain === s || domain.endsWith("." + s)));
        status = listed
          ? unknown("Pro doménu chybí bezpečné rozhraní v seznamu registrů IANA.")
          : { ...unknown("Pro tuto doménu IANA neuvádí žádný registr RDAP."), waiting: true };
      } else {
        const host = endpoint.hostname,
          count = perHost.get(host) ?? 0;
        if (total >= maxPerRun || count >= (hostLimit[host] ?? maxPerHost) || blocked.has(host)) {
          // Čekání ve frontě není nové měření. Dřívější výsledek má stále původní čas.
          pending += group.length;
          continue;
        }
        total++;
        perHost.set(host, count + 1);
        try {
          const data = await remoteJson(
            endpoint,
            { headers: { Accept: "application/rdap+json, application/json" } },
            300000,
          );
          status = expiration(data, domain, now);
        } catch (e) {
          temporary = true;
          status = unknown("Odpověď registru RDAP chybí nebo není čitelná.");
          if (e instanceof RemoteHttpError && (e.status === 429 || e.status === 503 || e.retryAfter)) {
            paused = await pause(db, host, now, e);
            blocked.add(host);
            status = unknown(`${REFUSED} (HTTP ${e.status}). Další pokus hub odloží.`);
          }
        }
      }
      measured += group.length;
      if (status.state !== "unknown") ok += group.length;
      await record(db, group, status, now, temporary);
      if (paused && endpoint) {
        const affected = [...grouped].flatMap(([name, sites]) =>
          name && registry(index, name)?.hostname === endpoint.hostname ? sites : [],
        );
        await deferSites(db, affected, paused);
      }
    }
  }
  if (!measured) return null;
  return {
    message:
      `Datum registrace se podařilo ověřit u ${ok} z ${measured} ${measured === 1 ? "webu" : "webů"}.` +
      (pending
        ? ` Ve frontě ${pending >= 2 && pending <= 4 ? "čekají" : "čeká"} ${pending} ${pending === 1 ? "web" : pending <= 4 ? "weby" : "webů"}. Hub ji kontroluje každých 15 minut.`
        : ""),
    partial: pending > 0,
  };
}
