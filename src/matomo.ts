import { TOP_DAYS, type Group, type Named, type SourceData } from "./sources";
import { HISTORY_DAYS, addDays, fillDays, lastCompleteDay, postJson, runTraffic, type TrafficData } from "./traffic";

/**
 * Konektor `matomo` (SPEC §4): návštěvy u webů, které mají v registru `matomo_site_id`.
 * Adresa serveru je v konfiguraci (MATOMO_URL), ne v registru, aby se token nedal poslat jinam.
 */
export const MATOMO_SOURCE = "hub-matomo";
const TIME_ZONE = "Europe/Prague";

/** Odpověď VisitsSummary.getVisits: { "2026-12-24": 123, … }. Chyba může přijít i s HTTP 200. */
export function parseMatomo(body: unknown, now: Date): TrafficData {
  const days = body && typeof body === "object" ? Object.entries(body) : [];
  if (!days.length || !days.every(([d, v]) => /^\d{4}-\d\d-\d\d$/.test(d) && typeof v === "number")) {
    throw new Error("nečekaná odpověď, zkontroluj token a číslo webu");
  }
  const end = lastCompleteDay(now, TIME_ZONE, 0),
    first = addDays(end, -HISTORY_DAYS);
  const data = new Map(days as [string, number][]);
  if (
    days.some(
      ([d, v]) =>
        d < first ||
        d > addDays(end, 1) ||
        !Number.isFinite(Date.parse(d)) ||
        addDays(d, 0) !== d ||
        !Number.isSafeInteger(v) ||
        (v as number) < 0,
    )
  )
    throw new Error("neplatný den nebo počet návštěv Matoma");
  const visits = fillDays(data, end);
  if (!data.has(end) || visits.some((x) => !data.has(x.day))) throw new Error("v Matomu chybí celé dny");
  return { visits, end };
}

/** Typy zdrojů Matoma: 1 přímé, 2 vyhledávače, 3 weby, 6 kampaně, 7 sociální sítě, 8 AI asistenti (jen novější verze). */
const TYPES: Record<number, Group> = { 2: "search", 3: "referral", 7: "social", 8: "ai" };

interface Row {
  label?: unknown;
  nb_visits?: unknown;
  referrer_type?: unknown;
}
const isRows = (v: unknown): v is Row[] =>
  Array.isArray(v) &&
  v.every(
    (r) =>
      r &&
      typeof r === "object" &&
      (typeof r.nb_visits === "number" || (typeof r.nb_visits === "string" && /^\d+$/.test(r.nb_visits))) &&
      Number.isSafeInteger(Number(r.nb_visits)) &&
      Number(r.nb_visits) >= 0,
  );

export function parseMatomoDays(body: unknown): SourceData["byDay"] {
  const days = body && typeof body === "object" ? Object.entries(body) : [];
  if (
    !days.length ||
    !days.every(
      ([d, r]) =>
        /^\d{4}-\d\d-\d\d$/.test(d) &&
        Number.isFinite(Date.parse(d)) &&
        addDays(d, 0) === d &&
        isRows(r) &&
        r.every((x) => /^\d+$/.test(String(x.referrer_type))),
    )
  )
    throw new Error("nečekaná odpověď Matoma");
  return days.flatMap(([day, rows]) =>
    (rows as Row[]).map((r) => ({
      day,
      group: TYPES[Number(r.referrer_type)] ?? "other",
      visits: Number(r.nb_visits) || 0,
    })),
  );
}

export function parseMatomoTop(group: Group, body: unknown): Named[] {
  if (!isRows(body)) throw new Error("nečekaná odpověď Matoma");
  return body.map((r) => ({ group, name: String(r.label ?? "").slice(0, 100), visits: Number(r.nb_visits) || 0 }));
}

export async function runMatomoConnector(db: D1Database, baseUrl: string, token: string, now: Date): Promise<string> {
  const endpoint = new URL(baseUrl);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
    throw new Error("Adresa Matoma musí být HTTPS bez údajů uživatele a parametrů.");
  const base = endpoint.href.replace(/\/$/, "");
  return runTraffic(
    db,
    {
      name: "Matomo",
      source: MATOMO_SOURCE,
      column: "matomo_site_id",
      link: (id) => `${base}/index.php?module=CoreHome&action=index&idSite=${id}&period=day&date=yesterday`,
      connect: async () => {
        const call = (idSite: string, method: string, params: Record<string, string>) =>
          postJson(`${base}/index.php`, {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              module: "API",
              method,
              format: "JSON",
              idSite,
              token_auth: token.trim(),
              ...params,
            }).toString(),
          });
        const daily = { period: "day", date: `last${HISTORY_DAYS}` };
        const end = lastCompleteDay(now, TIME_ZONE, 0);
        const range = {
          period: "range",
          date: `${addDays(end, 1 - TOP_DAYS)},${end}`,
          filter_limit: "10",
          showColumns: "label,nb_visits",
        };
        return {
          visits: async (id) => parseMatomo(await call(id, "VisitsSummary.getVisits", daily), now),
          sources: async (id) => {
            const top = async (group: Group, method: string) => parseMatomoTop(group, await call(id, method, range));
            const [byDay, ...lists] = await Promise.all([
              call(id, "Referrers.getReferrerType", { ...daily, showColumns: "label,nb_visits,referrer_type" }).then(
                parseMatomoDays,
              ),
              top("search", "Referrers.getSearchEngines"),
              top("referral", "Referrers.getWebsites"),
              top("social", "Referrers.getSocials"),
              // Starší Matomo AI asistenty nezná a počítá je mezi weby.
              top("ai", "Referrers.getAIAssistants").catch(() => []),
            ]);
            return { byDay, top: lists.flat() };
          },
        };
      },
    },
    now,
  );
}
