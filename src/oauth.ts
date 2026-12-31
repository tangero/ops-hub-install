// OAuth 2.1 pro MCP: jen veřejní klienti, kód s PKCE a obnovovací token na jedno použití.
// Vydává jen přístup ke čtení přes /v1/mcp. Každé připojení potvrzuje správce hubu.
import { author, b64urlDecode, b64urlEncode, canAdminister, sameOriginWrite, sha256Hex, timingSafeEqual, validWriteToken } from "./auth";
import { json, readJson, readText } from "./http";
import { passkeyState } from "./passkey";
import type { Env } from "./types";

export const MCP_PATH = "/v1/mcp";
const CODE_MS = 2 * 60_000,
  ACCESS_MS = 3600_000,
  REFRESH_MS = 30 * 86_400_000,
  GRANT_MS = 90 * 86_400_000,
  // Ztracená odpověď nebo dvě souběžné obnovy nesmějí agenta odpojit, dostane znovu tytéž tokeny. Pozdější opakování znamená únik.
  RETRY_MS = 30_000;
const ACCESS_PREFIX = "opshub_at_",
  REFRESH_PREFIX = "opshub_rt_";

/** Názvy oprávnění jsou součástí rozhraní, po vydání je neměň. */
export const SCOPES = {
  "hub:status": "Stav webů, otevřená upozornění a počty hlášení",
  "hub:findings": "Co řešit: seznam nálezů, názvy zranitelných knihoven a postup opravy",
  "hub:metrics": "Denní čísla, třeba návštěvnost",
  "hub:definitions": "Popis technologií a kontrol z repozitářů",
  "hub:costs": "Měsíční náklady na služby",
  "hub:search": "Texty dotazů a adresy z vyhledávání, které píšou cizí lidé",
} as const;
export type Scope = keyof typeof SCOPES;
const BASIC: Scope[] = ["hub:status", "hub:findings"];
const isScope = (s: string): s is Scope => Object.hasOwn(SCOPES, s);

const random = (bytes: number) => b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
const utf8 = (s: string) => new TextEncoder().encode(s);
class Refused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const oauthEnabled = (env: Env) => env.MCP_OAUTH !== "0" && canAdminister(env);

export function challengeHeader(req: Request, scopes: readonly string[] = BASIC, error?: string) {
  const origin = new URL(req.url).origin;
  return (
    `Bearer realm="ops-hub", ${error ? `error="${error}", ` : ""}` +
    `resource_metadata="${origin}/.well-known/oauth-protected-resource${MCP_PATH}", scope="${scopes.join(" ")}"`
  );
}

function metadata(req: Request): Response | null {
  const { origin, pathname } = new URL(req.url);
  if (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource" + MCP_PATH)
    return json({
      resource: origin + MCP_PATH,
      authorization_servers: [origin],
      scopes_supported: BASIC,
      bearer_methods_supported: ["header"],
      resource_name: "Ops hub",
    });
  if (pathname === "/.well-known/oauth-authorization-server")
    return json({
      issuer: origin,
      authorization_endpoint: origin + "/pripojit",
      token_endpoint: origin + MCP_PATH + "/token",
      registration_endpoint: origin + MCP_PATH + "/register",
      revocation_endpoint: origin + MCP_PATH + "/revoke",
      scopes_supported: Object.keys(SCOPES),
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  return null;
}

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
function redirectTarget(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 500 || !/^[!-~]+$/.test(value) || !URL.canParse(value)) return null;
  const u = new URL(value);
  if (u.username || u.password || value.includes("#")) return null;
  return u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.includes(u.hostname)) ? u : null;
}
/** Přesná shoda. Jen programu na vlastním počítači se port mění s každým spuštěním (RFC 8252). */
function sameRedirect(registered: string, requested: string) {
  if (registered === requested) return true;
  const a = redirectTarget(registered),
    b = redirectTarget(requested);
  return (
    !!a && !!b && a.protocol === "http:" && b.protocol === "http:" &&
    a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search
  );
}
/** Název si volí klient. Řídicí znaky a směr textu by mohly změnit význam souhlasu. */
const label = (v: unknown) =>
  typeof v === "string" ? v.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").trim().slice(0, 80) : "";

type Client = { id: string; name: string; redirects: string[]; host: string | null };

async function sign(env: Env, payload: string) {
  const read = () => env.DB.prepare("SELECT secret FROM mcp_secret WHERE id=1").first<{ secret: string }>();
  let row = await read();
  if (!row) {
    await env.DB.prepare("INSERT INTO mcp_secret(id,secret) VALUES(1,?) ON CONFLICT(id) DO NOTHING").bind(random(32)).run();
    row = await read();
  }
  const key = await crypto.subtle.importKey("raw", utf8(row!.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64urlEncode(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(payload))));
}

/** Registrace je podepsaná v samotném client_id. Zaplnit databázi cizími žádostmi tak nejde. */
async function register(req: Request, env: Env) {
  const parsed = await readJson(req, 8 * 1024);
  if ("error" in parsed) return parsed.error;
  const body = parsed.body as Record<string, unknown> | null;
  const redirects = body?.redirect_uris;
  if (!Array.isArray(redirects) || !redirects.length || redirects.length > 5 || !redirects.every(redirectTarget))
    return json({ error: "invalid_redirect_uri", error_description: "Povolené jsou adresy HTTPS a vlastní počítač." }, 400);
  const name = label(body!.client_name) || "Bez názvu";
  const payload = b64urlEncode(utf8(JSON.stringify([name, redirects])));
  if (payload.length > 2000) return json({ error: "invalid_client_metadata", error_description: "Údaje jsou příliš dlouhé." }, 400);
  return json(
    {
      client_id: `dcr.${payload}.${await sign(env, payload)}`,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: redirects,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201,
  );
}

/** Popis klienta se stahuje až na žádost přihlášeného správce, jinak by hub posílal požadavky komukoli. */
async function loadClient(env: Env, id: string, ownHost: string): Promise<Client> {
  const unknown = () => new Refused("invalid_client", "Aplikaci se nepodařilo ověřit. Zkus v ní připojení založit znovu.");
  const registered = /^dcr\.([\w-]{1,2000})\.([\w-]{43})$/.exec(id);
  if (registered) {
    if (!timingSafeEqual(registered[2], await sign(env, registered[1]))) throw unknown();
    const [name, redirects] = JSON.parse(new TextDecoder().decode(b64urlDecode(registered[1])));
    return { id, name, redirects, host: null };
  }
  if (id.length > 500 || !id.startsWith("https://") || !URL.canParse(id)) throw unknown();
  const u = new URL(id);
  if (
    u.href !== id || u.username || u.password || u.port || id.includes("#") || u.pathname === "/" ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z][a-z0-9-]+$/.test(u.hostname) ||
    /\.(?:local|localhost|internal|home|lan|test|invalid|onion|arpa)$/.test(u.hostname) ||
    u.hostname === ownHost
  )
    throw unknown();
  let doc: Record<string, unknown> | null;
  try {
    const r = await fetch(id, {
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: { Accept: "application/json", "User-Agent": "ops-hub" },
    });
    if (r.status !== 200) {
      await r.body?.cancel();
      throw unknown();
    }
    const parsed = await readJson(r, 16 * 1024);
    doc = "error" in parsed ? null : (parsed.body as Record<string, unknown> | null);
  } catch {
    throw unknown();
  }
  const redirects = doc?.redirect_uris;
  if (!doc || doc.client_id !== id || !Array.isArray(redirects) || !redirects.length || redirects.length > 50) throw unknown();
  return {
    id,
    name: label(doc.client_name) || u.hostname,
    redirects: redirects.filter((r): r is string => typeof r === "string"),
    host: u.hostname,
  };
}

const sameResource = (value: string | null, expected: string) =>
  value === null || (URL.canParse(value) && !value.includes("#") && new URL(value).href.replace(/\/$/, "") === expected);

/** Tytéž údaje se ověřují při zobrazení i při potvrzení. Stránce hub nevěří nic. */
async function authorization(env: Env, origin: string, query: unknown) {
  if (typeof query !== "string" || query.length > 8000) throw new Refused("invalid_request", "Neplatná žádost o připojení.");
  const params = new URLSearchParams(query);
  if (new Set(params.keys()).size !== [...params.keys()].length)
    throw new Refused("invalid_request", "Žádost o připojení obsahuje údaj dvakrát.");
  const redirect = params.get("redirect_uri") ?? "";
  const client = await loadClient(env, params.get("client_id") ?? "", new URL(origin).hostname);
  if (!redirectTarget(redirect) || !client.redirects.some((r) => sameRedirect(r, redirect)))
    throw new Refused("invalid_request", "Adresa pro návrat nepatří k aplikaci, která o připojení žádá.");
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("response_type") !== "code" || params.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(challenge))
    throw new Refused("invalid_request", "Aplikace nepoužívá zabezpečené připojení (PKCE), hub ji proto nepustí.");
  if (!sameResource(params.get("resource"), origin + MCP_PATH))
    throw new Refused("invalid_target", "Žádost patří jinému serveru.");
  const asked = (params.get("scope") ?? BASIC.join(" ")).split(" ").filter(isScope);
  return { client, redirect, challenge, state: params.get("state"), asked };
}

function answer(redirect: string, origin: string, values: Record<string, string | null>) {
  const u = new URL(redirect);
  for (const [k, v] of Object.entries({ ...values, iss: origin })) if (v !== null) u.searchParams.set(k, v);
  return u.href;
}

/** Výběr z proměnné hubu je strop i pro připojení, která už správce potvrdil. */
export function projectFilter(raw = "*") {
  const ids = raw.split(",").map((s) => s.trim());
  const selection = new Set(ids.every((id) => /^[a-z0-9][a-z0-9._:-]{0,79}$/.test(id)) ? ids : []);
  return (id: string) => raw.trim() === "*" || selection.has(id);
}

const live = `EXISTS (SELECT 1 FROM mcp_tokens t WHERE t.grant_id=g.id AND t.kind='refresh' AND t.used_at IS NULL AND t.expires_at>?)`;

/** Souhlas a správa připojených agentů. Jen správce na adrese hubu. */
export async function handleAgents(req: Request, env: Env, now = Date.now()): Promise<Response> {
  const url = new URL(req.url),
    action = url.pathname.slice("/v1/agents".length);
  if (!oauthEnabled(env)) return json({ error: "Připojení agentů je vypnuté." }, 404);
  const read = action === "" && req.method === "GET";
  if (!read && req.method !== "POST") return json({ error: "Jen POST." }, 405);
  if (!read && !sameOriginWrite(req, env)) return json({ error: "Agenty jde připojit jen na adrese hubu." }, 403);
  if (!(await author(req, env))) return json(
      {
        error: "Přihlas se jako správce hubu.",
        // Stejný tvar jako u přehledu, jinak by stránka místo přihlášení nabídla první nastavení.
        passkey: env.PASSKEYS === true && (await passkeyState(req, env)),
        key: !!env.WRITE_TOKEN && validWriteToken(env.WRITE_TOKEN, env),
      },
      401,
    );
  if (read) {
    const { results } = await env.DB.prepare(
      `SELECT id,client_id,client_name,redirect_uri,scopes,projects,created_at,expires_at,last_used_at
       FROM mcp_grants g WHERE expires_at>? AND ${live} ORDER BY created_at DESC`,
    )
      .bind(now, now)
      .all<{ client_id: string; redirect_uri: string; scopes: string; projects: string }>();
    return json({
      address: url.origin + MCP_PATH,
      access: !!(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD),
      key: !!env.MCP_TOKEN,
      items: results.map(({ client_id: _, redirect_uri, scopes, projects, ...g }) => ({
        ...g,
        host: new URL(redirect_uri).hostname,
        scopes: scopes.split(" ").map((s) => (isScope(s) ? SCOPES[s] : s)),
        projects: projects === "*" ? null : projects.split(","),
      })),
    });
  }
  const parsed = await readJson(req, 32 * 1024);
  if ("error" in parsed) return parsed.error;
  const body = (parsed.body ?? {}) as Record<string, unknown>;
  if (action === "/revoke") {
    if (typeof body.id !== "string") return json({ error: "Chybí připojení." }, 400);
    await revokeGrant(env, body.id, now, "agent-revoked");
    return json({ ok: true });
  }
  if (action !== "/request" && action !== "/approve") return json({ error: "neznámá cesta" }, 404);
  try {
    const request = await authorization(env, url.origin, body.query);
    const target = new URL(request.redirect);
    const allows = projectFilter(env.MCP_PROJECTS);
    const { results } = await env.DB.prepare("SELECT id,name FROM projects WHERE active=1 AND scope='web' ORDER BY name").all<{
      id: string;
      name: string;
    }>();
    const sites = results.filter((p) => allows(p.id));
    if (action === "/request")
      return json({
        name: request.client.name,
        client: request.client.host,
        host: target.hostname,
        local: target.protocol === "http:",
        days: GRANT_MS / 86_400_000,
        // Citlivá oprávnění správce zaškrtne sám, i když si o ně aplikace řekla.
        scopes: Object.entries(SCOPES).map(([id, title]) => ({
          id,
          title,
          required: id === "hub:status",
          checked: BASIC.includes(id as Scope) && (id === "hub:status" || request.asked.includes(id as Scope)),
          asked: request.asked.includes(id as Scope),
        })),
        sites,
      });
    if (body.deny === true)
      return json({ redirect: answer(request.redirect, url.origin, { error: "access_denied", state: request.state }) });
    const chosen = body.scopes,
      picked = body.projects;
    if (!Array.isArray(chosen) || !chosen.every((s) => typeof s === "string" && isScope(s)) || !chosen.includes("hub:status"))
      return json({ error: "Vyber, co smí agent číst." }, 400);
    if (
      picked !== "*" &&
      (!Array.isArray(picked) || !picked.length || !picked.every((id) => sites.some((p) => p.id === id)))
    )
      return json({ error: "Vyber aspoň jeden web." }, 400);
    const id = random(16),
      code = random(32);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO mcp_grants(id,client_id,client_name,redirect_uri,resource,scopes,projects,created_at,expires_at)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      ).bind(
        id, request.client.id, request.client.name, request.redirect, url.origin + MCP_PATH,
        (Object.keys(SCOPES) as Scope[]).filter((s) => chosen.includes(s)).join(" "),
        picked === "*" ? "*" : [...new Set(picked as string[])].join(","),
        now, now + GRANT_MS,
      ),
      env.DB.prepare("INSERT INTO mcp_tokens(token_sha256,grant_id,kind,challenge,expires_at) VALUES(?,?,'code',?,?)")
        .bind(await sha256Hex(code), id, request.challenge, now + CODE_MS),
      env.DB.prepare("INSERT INTO admin_events(at,action) VALUES(?,'agent-approved')").bind(new Date(now).toISOString()),
    ]);
    return json({ redirect: answer(request.redirect, url.origin, { code, state: request.state }) });
  } catch (e) {
    if (e instanceof Refused) return json({ error: e.message, code: e.code }, 400);
    throw e;
  }
}

async function revokeGrant(env: Env, id: string, now: number, action: string) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM mcp_tokens WHERE grant_id=?").bind(id),
    env.DB.prepare("DELETE FROM mcp_grants WHERE id=?").bind(id),
    env.DB.prepare("INSERT INTO admin_events(at,action) SELECT ?,? WHERE changes()>0").bind(new Date(now).toISOString(), action),
  ]);
}

async function form(req: Request) {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") return null;
  const parsed = await readText(req, 16 * 1024);
  if ("error" in parsed) return null;
  const params = new URLSearchParams(parsed.content);
  return new Set(params.keys()).size === [...params.keys()].length ? params : null;
}
const failed = (error: string, status = 400) => json({ error }, status, { pragma: "no-cache" });

async function token(req: Request, env: Env, now: number) {
  const p = await form(req);
  if (!p) return failed("invalid_request");
  const type = p.get("grant_type"),
    byCode = type === "authorization_code";
  if (!byCode && type !== "refresh_token") return failed("unsupported_grant_type");
  const presented = p.get(byCode ? "code" : "refresh_token"),
    clientId = p.get("client_id");
  if (!presented || !clientId) return failed("invalid_request");
  const resource = new URL(req.url).origin + MCP_PATH;
  if (!sameResource(p.get("resource"), resource)) return failed("invalid_target");
  const hash = await sha256Hex(presented);
  const row = await env.DB.prepare(
    `SELECT t.challenge,t.used_at,t.expires_at,g.id,g.client_id,g.redirect_uri,g.scopes,g.expires_at grant_until
     FROM mcp_tokens t JOIN mcp_grants g ON g.id=t.grant_id WHERE t.token_sha256=? AND t.kind=? AND g.resource=?`,
  )
    .bind(hash, byCode ? "code" : "refresh", resource)
    .first<{
      challenge: string | null; used_at: number | null; expires_at: number; id: string;
      client_id: string; redirect_uri: string; scopes: string; grant_until: number;
    }>();
  if (!row || row.client_id !== clientId || row.grant_until <= now) return failed("invalid_grant");
  if (byCode) {
    const verifier = p.get("code_verifier") ?? "";
    if (!/^[\w.~-]{43,128}$/.test(verifier) || p.get("redirect_uri") !== row.redirect_uri) return failed("invalid_grant");
    const digest = b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(verifier))));
    if (!timingSafeEqual(digest, row.challenge ?? "")) return failed("invalid_grant");
  }
  // Druhé použití znamená, že kód nebo token má i někdo jiný. Odpojíme celé připojení.
  const retry = byCode ? now : now - RETRY_MS;
  if (row.used_at !== null && row.used_at <= retry) {
    await revokeGrant(env, row.id, now, "agent-reuse");
    return failed("invalid_grant");
  }
  if (row.expires_at <= now) return failed("invalid_grant");
  // Nástupci obnovovacího tokenu jsou z něj odvození klíčem hubu. Opakování tak vrátí stejnou dvojici
  // a platná zůstane jediná větev, i když hub vydané tokeny sám nezná.
  const next = async (kind: string) => (byCode ? random(32) : await sign(env, `${kind}:${presented}`));
  const access = ACCESS_PREFIX + (await next("access")),
    refresh = REFRESH_PREFIX + (await next("refresh"));
  // Spotřebování i vydání je jedna transakce, dva souběžné požadavky jeden kód nevymění dvakrát.
  // Lhůty běží od prvního použití, opakování je neprodlouží.
  const insert = `INSERT INTO mcp_tokens(token_sha256,grant_id,kind,expires_at)
    SELECT ?,p.grant_id,?,min(p.used_at+?,?) FROM mcp_tokens p WHERE p.token_sha256=? AND changes()>0
    ON CONFLICT(token_sha256) DO NOTHING`;
  const accessHash = await sha256Hex(access);
  const [spent] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE mcp_tokens SET used_at=coalesce(used_at,?) WHERE token_sha256=? AND expires_at>? AND (used_at IS NULL OR used_at>?)`,
    ).bind(now, hash, now, retry),
    env.DB.prepare(insert).bind(accessHash, "access", ACCESS_MS, row.grant_until, hash),
    env.DB.prepare(insert).bind(await sha256Hex(refresh), "refresh", REFRESH_MS, row.grant_until, hash),
  ]);
  if (!spent.meta.changes) return failed("invalid_grant");
  const issued = await env.DB.prepare("SELECT expires_at FROM mcp_tokens WHERE token_sha256=?")
    .bind(accessHash)
    .first<{ expires_at: number }>();
  if (!issued) return failed("invalid_grant");
  return json(
    {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.floor((issued.expires_at - now) / 1000),
      refresh_token: refresh,
      scope: row.scopes,
    },
    200,
    { pragma: "no-cache" },
  );
}

/** Držitel tokenu může připojení ukončit. Neznámý token se neprozradí (RFC 7009). */
async function revoke(req: Request, env: Env, now: number) {
  const value = (await form(req))?.get("token");
  if (!value) return failed("invalid_request");
  const row = await env.DB.prepare("SELECT grant_id FROM mcp_tokens WHERE token_sha256=? AND kind<>'code'")
    .bind(await sha256Hex(value))
    .first<{ grant_id: string }>();
  if (row) await revokeGrant(env, row.grant_id, now, "agent-revoked");
  return json({});
}

/** Veřejná část: popis serveru, registrace, výměna a zrušení tokenu. Null znamená cizí cestu. */
export async function handleOauth(req: Request, env: Env, now = Date.now()): Promise<Response | null> {
  const { pathname } = new URL(req.url);
  const known = pathname.startsWith("/.well-known/oauth-") || pathname.startsWith(MCP_PATH + "/");
  if (!known) return null;
  if (!oauthEnabled(env)) return json({ error: "neznámá cesta" }, 404);
  const described = metadata(req);
  if (described) return req.method === "GET" || req.method === "HEAD" ? described : json({ error: "Jen GET." }, 405);
  const action = pathname.startsWith(MCP_PATH + "/") ? pathname.slice(MCP_PATH.length + 1) : "";
  if (!["token", "register", "revoke"].includes(action)) return json({ error: "neznámá cesta" }, 404);
  if (req.method !== "POST") return json({ error: "Jen POST." }, 405);
  return action === "token" ? token(req, env, now) : action === "register" ? register(req, env) : revoke(req, env, now);
}

export interface Agent {
  scopes: Set<string>;
  allows: (id: string) => boolean;
  /** Volej až po úspěšném čtení. Samotné připojení nebo zamítnutý dotaz čtením není. */
  markRead: () => Promise<void>;
}
/** Přístup se ověřuje při každém volání, odpojení proto platí hned. */
export async function agentAccess(req: Request, env: Env, value: string, now = Date.now()): Promise<Agent | null> {
  if (!oauthEnabled(env) || !value.startsWith(ACCESS_PREFIX) || value.length > 80) return null;
  const row = await env.DB.prepare(
    `SELECT g.id,g.scopes,g.projects,g.last_used_at FROM mcp_tokens t JOIN mcp_grants g ON g.id=t.grant_id
     WHERE t.token_sha256=? AND t.kind='access' AND t.expires_at>? AND g.expires_at>? AND g.resource=?`,
  )
    .bind(await sha256Hex(value), now, now, new URL(req.url).origin + MCP_PATH)
    .first<{ id: string; scopes: string; projects: string; last_used_at: number | null }>();
  if (!row) return null;
  return {
    scopes: new Set(row.scopes.split(" ")),
    allows: projectFilter(row.projects),
    markRead: async () => {
      // Čas posledního čtení stačí po hodinách, jinak by každý dotaz agenta zapisoval do D1.
      if ((row.last_used_at ?? 0) <= now - 3600_000)
        await env.DB.prepare("UPDATE mcp_grants SET last_used_at=? WHERE id=?").bind(now, row.id).run();
    },
  };
}
