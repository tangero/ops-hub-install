import { author, b64urlEncode, sameOriginWrite, sha256Hex } from "./auth";
import { json, readJson } from "./http";
import { safeError } from "./redact";
import { applyReport } from "./report";
import { checkSilence } from "./silence";
import type { Env } from "./types";

/**
 * Pravidelné úlohy (SPEC §6). Úloha na konci zavolá tajnou adresu a tím jen potvrdí, že doběhla.
 * Je to zdroj jako každý jiný: ohlášení zapisuje applyReport, vynechaný běh pozná checkSilence.
 */
export const PING = "/v1/ping/";
/** Cron hubu běží po 15 minutách, častější úlohu by neposoudil včas. */
const MIN_INTERVAL = 15;
const MAX_INTERVAL = 366 * 1440;
const MAX_PER_SITE = 20;
/** Častější ohlášení nic nového neřekne, do D1 se proto nezapíše. */
export const PING_WRITE_MS = 5 * 60_000;

const UNITS = [
  { size: 1440, every: ["každý den", "každé", "každých"], more: ["1 den", "dny", "dní"] },
  { size: 60, every: ["každou hodinu", "každé", "každých"], more: ["1 hodinu", "hodiny", "hodin"] },
  { size: 1, every: ["každou minutu", "každé", "každých"], more: ["1 minutu", "minuty", "minut"] },
];
function unitOf(minutes: number) {
  const unit = UNITS.find((u) => minutes % u.size === 0)!;
  const n = minutes / unit.size;
  return { unit, n, form: n === 1 ? 0 : n < 5 ? 1 : 2 };
}
export function every(minutes: number) {
  const { unit, n, form } = unitOf(minutes);
  return form ? `${unit.every[form]} ${n} ${unit.more[form]}` : unit.every[0];
}
function duration(minutes: number) {
  const { unit, n, form } = unitOf(minutes);
  return form ? `${n} ${unit.more[form]}` : unit.more[0];
}

/** Zpráva kontroly. Ukládá se jen při změně stavu, čas od posledního ohlášení by v ní proto zastaral. */
export function jobMessage(name: string, minutes: number, state: "ok" | "unknown" | "fail", seen: boolean) {
  const job = `Úloha „${name}“`;
  if (state === "ok") return `${job} se hlásí včas.`;
  if (state === "unknown")
    return `${job} se zatím neozvala, hub čeká na první ohlášení. Když už úloha volá svou adresu, nemusíš dělat nic.`;
  return seen
    ? `${job} se neozvala déle než ${duration(2 * minutes)}, má se hlásit ${every(minutes)}.`
    : `${job} se ještě neozvala, má se hlásit ${every(minutes)}. Ověř, že na konci opravdu volá svou adresu.`;
}

// Náhled odkazu v chatu nebo otevření v prohlížeči není doběhnutá úloha.
const PREVIEW = /bot\b|crawl|spider|slack|preview|externalhit|whatsapp|viber|embedly|iframely/i;
function opened(req: Request) {
  const h = (name: string) => req.headers.get(name) ?? "";
  return (
    PREVIEW.test(h("user-agent")) ||
    h("sec-fetch-mode") === "navigate" ||
    /prefetch|preview/i.test(h("sec-purpose") + h("purpose") + h("x-purpose")) ||
    /text\/html/i.test(h("accept"))
  );
}

/** Jediná cesta bez přihlášení. Tělo ani parametry nečte a nic z požadavku nevrací ani nezapisuje do logu. */
export async function ping(req: Request, env: Env, now = new Date()): Promise<Response> {
  void req.body?.cancel().catch(() => {});
  if (req.method !== "GET" && req.method !== "POST") return json({ error: "Jen GET nebo POST." }, 405, { allow: "GET, POST" });
  // Před hledáním adresy, odpověď tak neprozradí, jestli platí.
  if (req.method === "GET" && opened(req))
    return json({ error: "Nic jsem nezapsal. Otevření v prohlížeči ani náhled odkazu neznamená, že úloha doběhla. Zavolej adresu metodou POST." }, 400);
  const unknown = () => json({ error: "Tahle adresa neplatí. Novou vytvoříš v hubu v Pravidelných úlohách." }, 404);
  const paused = () => json({ ok: true, note: "Web je pozastavený, ohlášení se nezapsalo." });
  const token = /^\/v1\/ping\/([\w-]{43})$/.exec(new URL(req.url).pathname)?.[1];
  if (!token) return unknown();
  try {
    const hash = await sha256Hex(token);
    const job = await env.DB.prepare(
      `SELECT j.id,j.project_id,j.interval_min,p.active,s.last_seen_at FROM watched_jobs j
       JOIN projects p ON p.id=j.project_id AND p.scope='web'
       LEFT JOIN sources s ON s.project_id=j.project_id AND s.source=j.id WHERE j.token_sha256=?`,
    )
      .bind(hash)
      .first<{ id: string; project_id: string; interval_min: number; active: number; last_seen_at: string | null }>();
    if (!job) return unknown();
    if (!job.active) return paused();
    const age = job.last_seen_at ? +now - Date.parse(job.last_seen_at) : Infinity;
    if (age >= 0 && age < PING_WRITE_MS) return json({ ok: true });
    // Pozdní ohlášení mezi dvěma běhy cronu by jinak překročenou lhůtu zakrylo.
    if (job.last_seen_at && age > 2 * job.interval_min * 60_000) await checkSilence(env.DB, now, job.id);
    const { rejected } = await applyReport(
      env.DB,
      { schema: "ops-hub/report@1", project: job.project_id, source: job.id, checks: [] },
      now,
      job.interval_min,
      { jobHash: hash },
    );
    return rejected === 401 ? unknown() : rejected ? paused() : json({ ok: true });
  } catch (e) {
    console.error("Ohlášení úlohy: " + safeError(e, env));
    return json({ error: "Hub teď ohlášení nepřijal. Zkus to znovu." }, 503);
  }
}

async function list(db: D1Database, now: Date) {
  const { results } = await db
    .prepare(
      `SELECT j.id,j.project_id,p.name AS site,j.name,j.interval_min,j.token_sha256 IS NOT NULL AS valid,
         s.last_seen_at,coalesce(s.last_seen_at,s.registered_at,j.created_at) AS since
       FROM watched_jobs j JOIN projects p ON p.id=j.project_id AND p.active=1 AND p.scope='web'
       LEFT JOIN sources s ON s.project_id=j.project_id AND s.source=j.id ORDER BY p.name,p.id,j.name`,
    )
    .all<{ id: string; project_id: string; site: string; name: string; interval_min: number; valid: number; last_seen_at: string | null; since: string }>();
  return results.map(({ interval_min, valid, since, ...j }) => ({
    ...j,
    valid: !!valid,
    every: every(interval_min),
    state: +now - Date.parse(since) > 2 * interval_min * 60_000 ? "fail" : j.last_seen_at ? "ok" : "unknown",
  }));
}

const newToken = () => b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));

/** Jedna změna úloh. Adresa se vrací jen tady, uložit si ji musí správce. */
async function changeJobs(db: D1Database, body: unknown, now: Date) {
  const bad = (error: string, status = 400) => ({ error, status });
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const missing = bad("Tato úloha už neexistuje. Obnov stránku a zkus to znovu.", 404);
  if (["add", "rotate", "remove"].filter((k) => b[k] !== undefined).length !== 1) return bad("Zadej jednu změnu úloh.");
  if (b.remove !== undefined) {
    if (typeof b.remove !== "string") return missing;
    const row = await db.prepare("DELETE FROM watched_jobs WHERE id=? RETURNING id").bind(b.remove).first<{ id: string }>();
    return row ? { id: row.id } : missing;
  }
  const token = newToken(),
    hash = await sha256Hex(token);
  if (b.rotate !== undefined) {
    if (typeof b.rotate !== "string") return missing;
    const row = await db
      .prepare(
        `UPDATE watched_jobs SET token_sha256=? WHERE id=?
         AND EXISTS (SELECT 1 FROM projects p WHERE p.id=project_id AND p.active=1) RETURNING id`,
      )
      .bind(hash, b.rotate)
      .first<{ id: string }>();
    return row ? { id: row.id, token } : missing;
  }
  const name = typeof b.add === "string" ? b.add.trim() : "";
  if (!name || name.length > 60 || /[\p{Cc}\p{Cf}]/u.test(name))
    return bad("Napiš název úlohy, nejvýš 60 znaků na jednom řádku.");
  const minutes = b.interval_min;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < MIN_INTERVAL || minutes > MAX_INTERVAL)
    return bad("Interval musí být aspoň 15 minut a nejvýš 366 dní.");
  if (typeof b.project !== "string" || !(await db.prepare("SELECT 1 FROM projects WHERE id=? AND active=1 AND scope='web'").bind(b.project).first()))
    return bad("Tento web hub nehlídá. Obnov stránku a zkus to znovu.", 404);
  const { results: names } = await db
    .prepare("SELECT name FROM watched_jobs WHERE project_id=?")
    .bind(b.project)
    .all<{ name: string }>();
  const taken = bad("Úlohu s tímto názvem už u webu máš. Zvol jiný název.", 409);
  if (names.some((n) => n.name.toLocaleLowerCase("cs") === name.toLocaleLowerCase("cs"))) return taken;
  if (names.length >= MAX_PER_SITE) return bad(`U jednoho webu jde hlídat nejvýš ${MAX_PER_SITE} úloh.`, 409);
  const row = await db
    .prepare(
      `INSERT INTO watched_jobs(id,project_id,name,interval_min,token_sha256,created_at) VALUES(?,?,?,?,?,?)
       ON CONFLICT(project_id,name) DO NOTHING RETURNING id`,
    )
    .bind("hub-job-" + crypto.randomUUID().replaceAll("-", "").slice(0, 12), b.project, name, minutes, hash, now.toISOString())
    .first<{ id: string }>();
  return row ? { id: row.id, token } : taken;
}

/** Správa úloh ve všech druzích hubu. Seznam vidí jen správce, tajemství v něm není. */
export async function handleJobs(req: Request, env: Env, now = new Date()): Promise<Response> {
  const owner = () => json({ error: "Jen pro vlastníka." }, 403);
  // Za Cloudflare Access potřebuje adresa výjimku, stránka na ni upozorní.
  const access = !!(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD);
  if (req.method === "GET") return (await author(req, env)) ? json({ items: await list(env.DB, now), access }) : owner();
  if (req.method !== "POST") return json({ error: "Jen GET nebo POST." }, 405);
  if (!sameOriginWrite(req, env) || !(await author(req, env))) return owner();
  const parsed = await readJson(req, 4096);
  if ("error" in parsed) return parsed.error;
  const result = await changeJobs(env.DB, parsed.body, now);
  if ("error" in result) return json({ error: result.error }, result.status);
  return json({
    id: result.id,
    ...("token" in result ? { address: new URL(req.url).origin + PING + result.token } : {}),
    items: await list(env.DB, now),
    access,
  });
}
