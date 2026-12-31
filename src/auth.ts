import { readJson } from "./http";
import type { Env } from "./types";

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function bearer(req: Request): string | null {
  const h = req.headers.get("Authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : null;
}

/** Při zápisu se znovu ověří stejný otisk ve stejné transakci jako data. */
export async function pushIdentity(db: D1Database, token: string) {
  const hash = await sha256Hex(token);
  const row = await db
    .prepare("SELECT project_id FROM push_tokens WHERE token_sha256 = ?")
    .bind(hash)
    .first<{ project_id: string }>();
  return row ? { projectId: row.project_id, hash } : null;
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Čtení dat: buď platný JWT Cloudflare Access (prohlížeč vlastníka),
 * nebo READ_TOKEN (skripty). Klíč MCP platí jen na jeho oddělené cestě. Bez konfigurace je čtení zavřené.
 */
export async function canRead(req: Request, env: Env): Promise<boolean> {
  const tok = bearer(req);
  if (!tok && (await session(req, env))) return true;
  if (tok && validWriteToken(tok, env)) return true;
  if (tok && env.READ_TOKEN && env.READ_TOKEN !== env.MCP_TOKEN &&
      ![env.SETUP_CODE, env.RECOVERY_CODE, env.CF_TOKEN].some(v => v?.trim() === env.READ_TOKEN) &&
      timingSafeEqual(tok, env.READ_TOKEN)) return true;
  const jwt = req.headers.get("Cf-Access-Jwt-Assertion");
  if (jwt && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
    if (env.ACCESS_OWNER_ONLY === "1") return !!await accessOwner(req, env);
    return verifyAccessJwt(jwt, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
  }
  return false;
}

type SigningKey = JsonWebKey & { kid: string };
let jwksCache: { team: string; at: number; refreshed: number; keys: SigningKey[] } | null = null;

/** Při rotaci vyžádáme sadu hned. Opakovaně neznámé značky smí vyvolat
 * jen jednu předčasnou aktualizaci za minutu v rámci instance Workeru. */
async function accessKey(team: string, kid: string) {
  const now = Date.now();
  const cached = jwksCache?.team === team && now - jwksCache.at < 3600_000 ? jwksCache : null;
  if (cached) {
    const known = cached.keys.find((k) => k.kid === kid);
    if (known || now - cached.refreshed < 60_000) return known;
    cached.refreshed = now;
  }
  const r = await fetch(`https://${team}/cdn-cgi/access/certs`, {
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) {
    await r.body?.cancel();
    return;
  }
  const parsed = await readJson(r, 128 * 1024);
  if ("error" in parsed) return;
  const keys = (parsed.body as { keys?: SigningKey[] } | null)?.keys;
  if (
    !Array.isArray(keys) ||
    !keys.length ||
    keys.length > 64 ||
    keys.some((k) => !k || typeof k.kid !== "string" || !k.kid) ||
    new Set(keys.map((k) => k.kid)).size !== keys.length
  )
    return;
  jwksCache = { team, at: now, keys, refreshed: cached ? now : 0 };
  return keys.find((k) => k.kid === kid);
}

export const b64urlEncode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export function b64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 === 2 ? "==" : s.length % 4 === 3 ? "=" : "";
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function verifyAccessJwt(jwt: string, teamDomain: string, aud: string): Promise<boolean> {
  const parts = jwt.split(".");
  if (
    parts.length !== 3 ||
    jwt.length > 32768 ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/i.test(teamDomain)
  )
    return false;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    if (
      header.alg !== "RS256" ||
      typeof header.kid !== "string" ||
      !header.kid ||
      header.kid.length > 256 ||
      payload.type !== "app"
    )
      return false;
    const now = Math.floor(Date.now() / 1000);
    if (
      !Number.isSafeInteger(payload.exp) ||
      payload.exp <= now ||
      (payload.nbf !== undefined && !(Number.isSafeInteger(payload.nbf) && payload.nbf <= now))
    )
      return false;
    const auds: string[] = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud)) return false;
    if (payload.iss !== `https://${teamDomain}`) return false;

    const jwk = await accessKey(teamDomain, header.kid);
    if (!jwk || jwk.kty !== "RSA" || (jwk.use && jwk.use !== "sig") || (jwk.alg && jwk.alg !== "RS256")) return false;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
      "verify",
    ]);
    return await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      b64urlDecode(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
  } catch {
    return false;
  }
}

export const SESSION_COOKIE = "__Host-ops_hub";
/** Přihlášení přes passkey. Vrátí označení passkey (nebo otisk přihlášení), odebraná passkey ho hned ukončí. */
export async function session(req: Request, env: Env, hash = false): Promise<string | null> {
  // Po přechodu na instalaci z terminálu se stejnou databází nesmí staré přihlášení dál platit.
  if (env.PASSKEYS !== true) return null;
  const token = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([\\w-]{43})(?:;|$)`).exec(req.headers.get("Cookie") ?? "")?.[1];
  if (!token) return null;
  const otisk = await sha256Hex(token);
  const row = await env.DB.prepare(
    "SELECT p.id FROM sessions s JOIN passkeys p ON p.id=s.passkey_id WHERE s.token_sha256=? AND s.expires_at>? AND p.host=?",
  )
    .bind(otisk, Date.now(), new URL(req.url).hostname)
    .first<{ id: string }>();
  return row ? (hash ? otisk : row.id) : null;
}

export function validWriteToken(token: string, env: Env) {
  const write = env.WRITE_TOKEN;
  return (
    !!write &&
    write.length >= 32 &&
    write !== env.READ_TOKEN &&
    write !== env.MCP_TOKEN &&
    write !== env.SETUP_CODE?.trim() &&
    write !== env.RECOVERY_CODE?.trim() &&
    write !== env.CF_TOKEN?.trim() &&
    timingSafeEqual(token, write)
  );
}

/** Proč neprošel klíč v kopii z tlačítka. Bez zadaného klíče stránka nabídne passkey. */
export function loginHint(req: Request, env: Env): string | null {
  const where = "V Cloudflare otevři Worker hubu, Settings, Variables and Secrets";
  const write = env.WRITE_TOKEN;
  if (!bearer(req)) return null;
  if (!write) return "Klíč nesouhlasí.";
  if (write.length < 32)
    return `Klíč WRITE_TOKEN je příliš krátký, hub ho proto nepřijímá. ${where} a nahraď ho náhodným klíčem o aspoň 32 znacích.`;
  // Klíč putuje v hlavičce požadavku, ta mezery ani diakritiku nepřenese.
  if (/[^\x21-\x7e]/.test(write))
    return `Klíč WRITE_TOKEN obsahuje mezeru nebo znak s diakritikou, přihlásit se s ním nejde. ${where} a nahraď ho klíčem bez nich.`;
  if ([env.READ_TOKEN, env.MCP_TOKEN, env.CF_TOKEN, env.SETUP_CODE, env.RECOVERY_CODE].some((v) => v?.trim() === write))
    return `Klíč WRITE_TOKEN je stejný jako jiný klíč nebo kód, hub ho proto nepřijímá. ${where} a nastav každému jiný.`;
  return "Klíč nesouhlasí. Zadej hodnotu WRITE_TOKEN, kterou máš uloženou u Workeru.";
}

/** Identita pro audit pochází z podepsaných údajů. Držitel čtecího klíče a služba zapisovat nesmějí. */
export async function author(req: Request, env: Env): Promise<string | null> {
  const tok = bearer(req);
  if (tok) return validWriteToken(tok, env) ? "vlastník (klíč)" : null;
  if (await session(req, env)) return "vlastník (passkey)";
  return accessOwner(req, env);
}

/** Má hub vůbec někoho, kdo smí potvrdit připojení agenta? */
export const canAdminister = (env: Env) =>
  env.PASSKEYS === true ||
  (!!env.WRITE_TOKEN && validWriteToken(env.WRITE_TOKEN, env)) ||
  !!(env.ACCESS_WRITERS?.trim() && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD);

async function accessOwner(req: Request, env: Env) {
  const jwt = req.headers.get("Cf-Access-Jwt-Assertion");
  if (
    !jwt ||
    !env.ACCESS_WRITERS ||
    !env.ACCESS_TEAM_DOMAIN ||
    !env.ACCESS_AUD ||
    !(await verifyAccessJwt(jwt, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD))
  )
    return null;
  const p = JSON.parse(new TextDecoder().decode(b64urlDecode(jwt.split(".")[1])));
  if (p.type !== "app" || p.common_name || typeof p.sub !== "string" || !p.sub || typeof p.email !== "string")
    return null;
  const writers = env.ACCESS_WRITERS.toLowerCase()
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  return writers.includes(p.email.toLowerCase()) ? p.email.toLowerCase() : null;
}

export function sameOriginWrite(req: Request, env: Env) {
  const origin = req.headers.get("Origin");
  const url = new URL(req.url);
  if (
    !origin ||
    origin !== url.origin ||
    req.headers.get("X-Ops-Hub") !== "1" ||
    req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
  )
    return false;
  try {
    return (
      (!env.HUB_URL || origin === new URL(env.HUB_URL).origin) &&
      (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    );
  } catch {
    return false;
  }
}
