import { nameRules, pageRules, parseStoredSites, type RegistryProject } from "./registry";
import { safeError } from "./redact";
import type { Env } from "./types";

/** Seznam webů, který správce mění na stránce hubu. Kopie z tlačítka jiný nemá, ostatní huby jím doplňují soubor
 * (weby.yml nebo inventory.yml). Web, který je v obou, se řídí souborem. */
interface Entry extends Record<string, unknown> {
  id?: string;
  name: string;
  url?: string;
}
type Result<T> = T | { error: string; status: number };

const read = (db: D1Database) =>
  db.prepare("SELECT body, revision FROM site_list WHERE id = 1").first<{ body: string; revision: number }>();
const entries = (body: string) => JSON.parse(body) as { weby: Entry[]; paused?: Entry[] };
const pausedWebs = (list: Entry[]) => parseStoredSites(JSON.stringify({ weby: list }));

/** Seznam pro stránku. Revize 0 znamená, že se zatím nic neuložilo. */
export async function siteList(db: D1Database, admin = false) {
  const row = await read(db);
  // Přes parseStoredSites, aby id odpovídala i u položek zapsaných bez něj.
  // Nastavení webu jen pro správce, který ho může změnit.
  const rules = ({ expected_text, slow_ms, cost_repo, vercel_project, health_url }: RegistryProject) => ({
    ...(admin && expected_text ? { expected_text } : {}),
    ...(admin && slow_ms ? { slow_seconds: slow_ms / 1000 } : {}),
    ...(admin && cost_repo ? { cost_repo } : {}),
    ...(admin && vercel_project ? { vercel_project } : {}),
    ...(admin && health_url ? { health_url } : {}),
  });
  const items = row ? parseStoredSites(row.body).map((p) => ({ id: p.id, name: p.name, url: p.url, ...rules(p) })) : [];
  const paused = row && admin ? pausedWebs(entries(row.body).paused ?? []).map(({ id, name }) => ({ id, name })) : [];
  return { revision: row?.revision ?? 0, items, ...(paused.length ? { paused } : {}) };
}

/** Weby přidané na stránce, které v souboru nejsou. Shodu podle id nebo adresy ze seznamu rovnou vyřadí:
 * jinak by správce odebráním zapomenuté položky odvolal klíč webu, který už patří souboru. */
export async function addedSites(db: D1Database, file: RegistryProject[], now: Date): Promise<RegistryProject[]> {
  const row = await read(db);
  if (!row) return [];
  const ids = new Set(file.map((p) => p.id)),
    urls = new Set(file.map((p) => address(p.url)).filter(Boolean));
  const own = (p: RegistryProject) => !ids.has(p.id) && !urls.has(address(p.url));
  const { weby, paused = [] } = entries(row.body);
  const active = parseStoredSites(row.body),
    waiting = pausedWebs(paused);
  if (!active.every(own) || !waiting.every(own)) {
    const rest = paused.filter((_, i) => own(waiting[i]));
    const saved = await db
      .prepare("UPDATE site_list SET body=?, revision=revision+1, updated_at=? WHERE id=1 AND revision=?")
      .bind(JSON.stringify({ weby: weby.filter((_, i) => own(active[i])), ...(rest.length && { paused: rest }) }), now.toISOString(), row.revision)
      .run();
    if (!saved.meta.changes) throw new Error("Seznam webů se mezitím změnil, načtu ho v dalším běhu");
  }
  return active.filter(own);
}

/** Doplní uloženou adresu hubu. Proměnná HUB_URL má přednost, chyba čtení nesmí zastavit měření. */
export async function withAddress(env: Env): Promise<Env> {
  if (env.HUB_URL) return env;
  const row = await env.DB.prepare("SELECT url FROM hub_address WHERE id = 1")
    .first<{ url: string }>()
    .catch(() => null);
  return row ? { ...env, HUB_URL: row.url } : env;
}

/** Volej jen po ověření správce. Platí první adresa, jinou nastaví proměnná HUB_URL. */
export async function rememberAddress(env: Env, origin: string, now = new Date()) {
  if (env.HUB_URL || !origin.startsWith("https://")) return;
  await env.DB.prepare(
    "INSERT INTO hub_address (id, url, saved_at) SELECT 1, ?, ? WHERE NOT EXISTS (SELECT 1 FROM hub_address)",
  )
    .bind(origin, now.toISOString())
    .run()
    // Bez adresy jen chybí odkazy v upozorněních. Přehled se kvůli tomu nesmí přestat načítat.
    .catch((e) => console.error(safeError(e, env)));
}

/** Doména nebo adresa zadaná člověkem → položka seznamu. */
export function siteFromInput(input: unknown): Result<{ site: Entry }> {
  const bad = (error: string) => ({ error, status: 400 });
  const text = typeof input === "string" ? input.trim() : "";
  if (!text || text.length > 300 || /[\s\\]/.test(text)) return bad("Napiš doménu webu, například example.com.");
  if (/^http:/i.test(text)) return bad("Hub měří jen weby s https://.");
  const full = /^https:\/\//i.test(text) ? text : "https://" + text;
  const url = URL.canParse(full) ? new URL(full) : null;
  if (!url || url.protocol !== "https:" || !/^[a-z0-9.-]+\.(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(url.hostname))
    return bad("Tohle není doména webu. Napiš ji třeba takto: example.com.");
  if (url.username || url.password || url.port || url.search || url.hash)
    return bad("Stačí doména, případně s cestou. Bez portu, přihlašovacích údajů, otazníku a křížku.");
  const path = url.pathname.replace(/\/+$/, "");
  // Každá adresa má vlastní id, i shop.web.cz a shop-web.cz. Jinak by nový web zdědil historii odebraného.
  const id =
    url.hostname +
    path
      .replace(/[^a-z0-9.\/-]/g, (c) => "_" + c.charCodeAt(0).toString(16).padStart(2, "0"))
      .replaceAll("/", ":");
  if (id.length > 80) return bad("Adresa je příliš dlouhá.");
  return { site: { id, name: url.hostname + path, url: url.origin + url.pathname } };
}

const DETAILS = ["cost_repo", "vercel_project", "health_url"] as const;
/** Podrobnosti webu z formuláře nebo nabídky. Prázdná hodnota údaj smaže, chybějící ho nechá být. */
function siteDetails(o: Record<string, unknown>): Result<{ set: Record<string, string>; clear: string[] }> {
  const set: Record<string, string> = {},
    clear: string[] = [];
  for (const key of DETAILS) {
    const value = o[key];
    if (value === undefined) continue;
    const text = typeof value === "string" ? value.trim() : value;
    if (text === null || text === "") {
      clear.push(key);
      continue;
    }
    if (typeof text !== "string") return { error: "Podrobnosti webu musí být text.", status: 400 };
    if (key === "health_url") {
      const made = siteFromInput(text);
      if ("error" in made) return { error: "Adresa kontroly zdraví: " + made.error, status: 400 };
      set.health_url = made.site.url!;
    } else if (nameRules[key].ok(text)) set[key] = text;
    else
      return {
        error: key === "cost_repo" ? "Repozitář zadej jako vlastník/jméno, například muj-ucet/muj-web." : "Projekt na Vercelu zadej jménem, například muj-web.",
        status: 400,
      };
  }
  return { set, clear };
}

export const address = (url: string | null | undefined) =>
  url ? new URL(url).host.replace(/^www\./, "") + new URL(url).pathname.replace(/\/+$/, "") : "";

/** Adresy, které správce už jednou zařadil. Vyřazený web se nesmí nabízet znovu. */
export async function knownAddresses(db: D1Database) {
  const row = await read(db);
  const of = (list: { url: string | null }[]) => new Set(list.map((p) => address(p.url)));
  const { results } = await db
    .prepare("SELECT r.project_id AS id, p.url FROM retired_projects r LEFT JOIN projects p ON p.id=r.project_id")
    .all<{ id: string; url: string | null }>();
  // Včetně webů ze souboru, ty v seznamu na stránce nejsou.
  const active = await db.prepare("SELECT url FROM projects WHERE active=1 AND scope='web'").all<{ url: string | null }>();
  return {
    watched: new Set([...of(row ? parseStoredSites(row.body) : []), ...of(active.results)]),
    paused: of(row ? pausedWebs(entries(row.body).paused ?? []) : []),
    // Bez uložené adresy ji nese samo id, viz siteFromInput.
    retired: new Set(
      results.map((r) => (r.url ? address(r.url) : r.id.replace(/-r[0-9a-f]{16}$/, "").replace(/^www\./, "").replaceAll(":", "/"))),
    ),
  };
}

/** Nejvíc adres v jednom přidání. */
export const MAX_ADD = 50;
/** Do kolika webů smí hub naplnit hromadné přidání. Cron měří všechny v jednom běhu a tarif Free dovolí 50 požadavků, přesměrovaný web stojí dva. */
export const MAX_BULK_TOTAL = 25;

/** Přidá weby, nebo jeden odebere, obnoví či mu změní očekávaný text a mez odezvy (`set`). Revize brání přepsání změny z jiné otevřené karty. */
export async function changeSites(db: D1Database, body: unknown, now: Date, hasFile = false): Promise<Result<{ id: string; ids?: string[]; skipped?: string[] }>> {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (!Number.isSafeInteger(b.revision)) return { error: "Chybí číslo revize seznamu.", status: 400 };
  if ([b.add, b.remove, b.resume, b.set].filter(v => v !== undefined).length !== 1)
    return { error: "Zadej jednu změnu seznamu webů.", status: 400 };
  if (b.retire !== undefined && (b.remove === undefined || b.retire !== true))
    return { error: "Trvalé vyřazení vyžaduje samostatné potvrzení odebraného webu.", status: 400 };
  const conflict = { error: "Seznam webů se mezitím změnil. Obnov stránku a zkus to znovu.", status: 409 };
  const row = await read(db);
  if ((row?.revision ?? 0) !== b.revision) return conflict;
  // Hub převedený z weby.yml: první přidaný web by nahradil celý dosavadní seznam.
  if (!row && !hasFile && (await db.prepare("SELECT 1 FROM projects WHERE active = 1 AND scope = 'web' LIMIT 1").first()))
    return { error: "Hub už hlídá weby z jiného seznamu. Nejdřív ho převeď do D1.", status: 409 };
  const { weby: list, paused = [] } = row ? entries(row.body) : { weby: [] };
  const known = row ? parseStoredSites(row.body) : [];
  const listed = new Set(known.map((p) => p.id));
  // Weby ze souboru stránka nemění, jen nedovolí přidat je podruhé.
  const fixed = hasFile
    ? (
        await db.prepare("SELECT id,url FROM projects WHERE active=1 AND scope='web'").all<{ id: string; url: string | null }>()
      ).results.filter((p) => !listed.has(p.id))
    : [];
  const pending = pausedWebs(paused);
  let waiting = paused;
  let id: string, next: Entry[], ids: string[] | undefined;
  const skipped: string[] = [];
  if (b.add !== undefined) {
    const many = Array.isArray(b.add);
    const inputs: unknown[] = Array.isArray(b.add) ? b.add : [b.add];
    if (!inputs.length || inputs.length > MAX_ADD)
      return { error: `Najednou jde přidat 1 až ${MAX_ADD} webů.`, status: 400 };
    const sites: Entry[] = [],
      wrong: string[] = [];
    for (const input of inputs) {
      // Nabídka z Vercelu posílá k adrese i projekt a repozitář.
      const item = input && typeof input === "object" ? (input as Record<string, unknown>) : { url: input };
      const site = siteFromInput(item.url),
        extra = siteDetails(item);
      const made = "error" in site ? site : "error" in extra ? extra : { site: { ...site.site, ...extra.set } };
      if (!("error" in made)) sites.push(made.site);
      else if (many) wrong.push(`${String(item.url).slice(0, 80)}: ${made.error}`);
      else return made;
    }
    // Neuloží se nic, aby správce opravil seznam a poslal ho celý znovu.
    if (wrong.length) return { error: "Nic jsem nepřidal, oprav tyhle adresy. " + wrong.slice(0, 5).join(" "), status: 400 };
    const taken = new Map<string, string>();
    for (const p of pending)
      for (const k of ["id:" + p.id, address(p.url)]) taken.set(k, "Web už máš pozastavený. Ve správě webů zvol Obnovit hlídání.");
    for (const p of [...known, ...fixed]) for (const k of ["id:" + p.id, address(p.url)]) if (k) taken.set(k, "");
    const fresh: Entry[] = [],
      added = new Set<string>();
    for (const site of sites) {
      const keys = ["id:" + site.id, address(site.url)];
      // Tatáž adresa dvakrát v jednom seznamu není web, který v hubu už byl.
      if (keys.some((k) => added.has(k))) continue;
      const clash = keys.find((k) => taken.has(k));
      if (clash === undefined) {
        fresh.push(site);
        for (const k of keys) added.add(k);
      } else if (many) skipped.push(site.name);
      else return { error: taken.get(clash) || `Web ${site.name} už hub hlídá.`, status: 409 };
    }
    if (!fresh.length) return { error: "Všechny tyhle weby už v hubu máš. Pozastavené obnovíš ve správě webů.", status: 409 };
    const total = list.length + fixed.length + fresh.length;
    if (many && fresh.length > 1 && total > MAX_BULK_TOTAL)
      return {
        error: `Nic jsem nepřidal. Hub by hlídal ${total} webů, hromadně jde přidávat jen do ${MAX_BULK_TOTAL}. Při větším počtu by tarif Cloudflare Free mohl hlásit falešné výpadky. Vyber méně webů, na placeném tarifu další přidej po jednom.`,
        status: 409,
      };
    const { results: retired } = await db
      .prepare("SELECT project_id AS id FROM retired_projects WHERE project_id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(fresh.map((s) => s.id)))
      .all<{ id: string }>();
    const { results: past } = await db
      .prepare("SELECT id,url,repo FROM projects WHERE active=0 AND id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(fresh.map((s) => s.id)))
      .all<{ id: string; url: string | null; repo: string | null }>();
    const slashless = (url?: string | null) => (url ?? "").replace(/\/+$/, "");
    for (const site of fresh)
      // Tatáž adresa může po vyřazení patřit jinému projektu. Historii drží původní ID. Totéž platí pro web, který
      // zmizel ze souboru s jinou adresou nebo repozitářem, databáze by jeho ID odmítla (paused_identity).
      if (retired.some((r) => r.id === site.id) || past.some((p) => p.id === site.id && (p.repo || slashless(p.url) !== slashless(site.url))))
        site.id = site.id!.slice(0, 60) + "-r" + crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    id = fresh[0].id!;
    if (many) ids = fresh.map((s) => s.id!);
    next = [...list, ...fresh];
  } else if (b.set !== undefined) {
    const index = known.findIndex((p) => p.id === b.set);
    if (index < 0) return { error: "Tento web v seznamu není.", status: 404 };
    const rules = pageRules({
      // Co změna neuvádí, zůstává.
      expected_text: b.expected_text === undefined ? list[index].expected_text : b.expected_text === "" ? null : b.expected_text,
      slow_seconds: b.slow_seconds === undefined ? list[index].slow_seconds : b.slow_seconds,
    });
    if ("error" in rules) return { error: rules.error, status: 400 };
    const extra = siteDetails(b);
    if ("error" in extra) return extra;
    const { expected_text: _, slow_seconds: __, ...rest } = list[index];
    id = known[index].id;
    // Adresa ani id se nemění, web proto zůstává tentýž a historie pokračuje.
    const site = {
      ...Object.fromEntries(Object.entries(rest).filter(([k]) => !extra.clear.includes(k))),
      ...extra.set,
      ...(rules.expected_text ? { expected_text: rules.expected_text } : {}),
      ...(rules.slow_ms ? { slow_seconds: rules.slow_ms / 1000 } : {}),
    };
    next = list.map((s, i) => (i === index ? site : s)) as Entry[];
  } else {
    const index = known.findIndex(p => p.id === b.remove);
    const rest = pending.findIndex(p => p.id === (b.resume ?? b.remove));
    if (index >= 0) {
      id = known[index].id;
      next = list.filter((_, i) => i !== index);
      // Starší klient odstranění výslovně nepotvrdil. Zachováme možnost návratu.
      if (b.retire !== true) waiting = [...paused, { ...list[index], id }];
    } else if (rest >= 0 && (b.resume !== undefined || b.retire === true)) {
      id = pending[rest].id;
      waiting = paused.filter((_, i) => i !== rest);
      next = b.retire === true ? list : [...list, paused[rest]];
    } else return { error: "Tento web v seznamu není.", status: 404 };
  }
  const text = JSON.stringify({ weby: next, ...(waiting.length ? { paused: waiting } : {}) });
  parseStoredSites(text);
  const at = now.toISOString();
  if (row && b.remove !== undefined) {
    // Tentýž zámek revize pro obě změny. D1 při chybě kterékoli z nich vrátí celou dávku.
    const [, saved] = await db.batch([
      b.retire === true
        ? db.prepare(`INSERT INTO retired_projects(project_id,retired_at)
            SELECT ?,? FROM site_list WHERE id=1 AND revision=? ON CONFLICT(project_id) DO NOTHING`)
            .bind(id, at, row.revision)
        : db.prepare(`UPDATE projects SET active=0, updated_at=max(updated_at,?)
            WHERE id=? AND scope='web' AND EXISTS(SELECT 1 FROM site_list WHERE id=1 AND revision=?)`)
            .bind(at, id, row.revision),
      db.prepare("UPDATE site_list SET body=?, revision=revision+1, updated_at=? WHERE id=1 AND revision=?")
        .bind(text, at, row.revision),
    ]);
    return saved.meta.changes ? { id } : conflict;
  }
  const saved = row
    ? await db
        .prepare("UPDATE site_list SET body = ?, revision = revision + 1, updated_at = ? WHERE id = 1 AND revision = ?")
        .bind(text, at, row.revision)
        .run()
    : await db
        .prepare("INSERT INTO site_list (id, body, updated_at) VALUES (1, ?, ?) ON CONFLICT (id) DO NOTHING")
        .bind(text, at)
        .run();
  return saved.meta.changes ? { id, ...(ids && { ids, skipped }) } : conflict;
}
