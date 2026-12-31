import { parseStoredSites } from "./registry";
import { safeError } from "./redact";
import type { Env } from "./types";

/** Seznam webů, který správce mění na stránce hubu. Používá ho jen instalace bez weby.yml (src/button.ts). */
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
  const items = row ? parseStoredSites(row.body).map(({ id, name, url }) => ({ id, name, url })) : [];
  const paused = row && admin ? pausedWebs(entries(row.body).paused ?? []).map(({ id, name }) => ({ id, name })) : [];
  return { revision: row?.revision ?? 0, items, ...(paused.length ? { paused } : {}) };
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

const address = (url: string | null | undefined) =>
  url ? new URL(url).host.replace(/^www\./, "") + new URL(url).pathname.replace(/\/+$/, "") : "";

/** Přidá nebo odebere jeden web. Revize brání přepsání změny z jiné otevřené karty. */
export async function changeSites(db: D1Database, body: unknown, now: Date): Promise<Result<{ id: string }>> {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (!Number.isSafeInteger(b.revision)) return { error: "Chybí číslo revize seznamu.", status: 400 };
  if ([b.add, b.remove, b.resume].filter(v => v !== undefined).length !== 1)
    return { error: "Zadej jednu změnu seznamu webů.", status: 400 };
  if (b.retire !== undefined && (b.remove === undefined || b.retire !== true))
    return { error: "Trvalé vyřazení vyžaduje samostatné potvrzení odebraného webu.", status: 400 };
  const conflict = { error: "Seznam webů se mezitím změnil. Obnov stránku a zkus to znovu.", status: 409 };
  const row = await read(db);
  if ((row?.revision ?? 0) !== b.revision) return conflict;
  // Hub převedený z weby.yml: první přidaný web by nahradil celý dosavadní seznam.
  if (!row && (await db.prepare("SELECT 1 FROM projects WHERE active = 1 AND scope = 'web' LIMIT 1").first()))
    return { error: "Hub už hlídá weby z jiného seznamu. Nejdřív ho převeď do D1.", status: 409 };
  const { weby: list, paused = [] } = row ? entries(row.body) : { weby: [] };
  const known = row ? parseStoredSites(row.body) : [];
  const pending = pausedWebs(paused);
  let waiting = paused;
  let id: string, next: Entry[];
  if (b.add !== undefined) {
    const made = siteFromInput(b.add);
    if ("error" in made) return made;
    const { site } = made;
    id = site.id!;
    if (known.some((p) => p.id === id || address(p.url) === address(site.url)))
      return { error: `Web ${site.name} už v seznamu je.`, status: 409 };
    if (pending.some(p => p.id === id || address(p.url) === address(site.url)))
      return { error: "Web už máš pozastavený. Ve správě webů zvol Obnovit hlídání.", status: 409 };
    if (await db.prepare("SELECT 1 FROM retired_projects WHERE project_id=?").bind(id).first()) {
      // Tatáž adresa může po vyřazení patřit jinému projektu. Historii drží původní ID.
      id = site.id = id.slice(0, 60) + "-r" + crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    }
    next = [...list, site];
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
  return saved.meta.changes ? { id } : conflict;
}
