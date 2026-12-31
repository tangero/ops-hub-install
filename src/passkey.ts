// Přihlášení přes passkey (WebAuthn) v kopii z tlačítka Deploy to Cloudflare.
// První instalaci a úplnou obnovu potvrzuje vlastník samostatnou krátkodobou hodnotou.
import { canRead, b64urlDecode, b64urlEncode, sameOriginWrite, session, SESSION_COOKIE, sha256Hex, timingSafeEqual } from "./auth";
import { json, readJson } from "./http";
import type { Env } from "./types";

const CHALLENGE_MS = 5 * 60_000,
  SESSION_DAYS = 30,
  MAX_PASSKEYS = 20;
const utf8 = (s: string) => new TextEncoder().encode(s);
type Purpose = "login" | "create" | "confirm";
type Body = Record<string, unknown>;

const sha256 = async (data: BufferSource) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const text = (body: Body, key: string, max = 4096) => {
  const v = body[key];
  if (typeof v !== "string" || !v || v.length > max) throw new Error("Neplatný požadavek.");
  return v;
};
const random = (bytes: number) => b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));

type Grant = { purpose: "setup" | "recovery" | "device"; fingerprint: string; scope: string };
const CODE_MS = 30 * 60_000;

function configuredCode(env: Env, recovery: boolean, now: number) {
  const name = recovery ? "RECOVERY_CODE" : "SETUP_CODE";
  const code = env[name]?.trim();
  const version = env.CF_VERSION_METADATA;
  if (!code || !/^[!-~]{32,128}$/.test(code) || !version?.id) return null;
  // Žádné jiné oprávnění nesmí být současně instalační nebo obnovovací hodnotou.
  if (Object.entries(env).some(([k,v]) => k !== name && typeof v === "string" && v.trim() === code))
    return null;
  const start = Date.parse(version.timestamp);
  return start <= now ? { code, expires: start + CODE_MS, version: version.id } : null;
}

function validCode(env: Env, recovery: boolean, now: number) {
  const configured = configuredCode(env, recovery, now);
  return configured && now < configured.expires ? configured : null;
}

/** Upevní původní lhůtu i u kódu, který vlastník dosud nepoužil. Další vydání ji nesmí prodloužit. */
export async function rememberCodes(env: Env, now: number) {
  for (const recovery of [false, true]) {
    const candidate = configuredCode(env, recovery, now);
    if (!candidate) continue;
    await env.DB.prepare(
      "INSERT INTO passkey_codes(fingerprint,purpose,host,expires_at) VALUES(?,?,'',?) ON CONFLICT DO NOTHING",
    ).bind(await sha256Hex(candidate.code), recovery ? "recovery" : "setup", candidate.expires).run();
  }
}

async function enrollment(req: Request, env: Env, body: Body, now: number, issue: boolean): Promise<Grant | null> {
  const host = new URL(req.url).hostname;
  if (body.code === undefined && body.recovery !== true) {
    const hash = await session(req, env, true);
    return hash ? { purpose: "device", fingerprint: hash, scope: "device:" + hash } : null;
  }
  const recovery = body.recovery === true;
  const expected = validCode(env, recovery, now);
  if (!expected || typeof body.code !== "string" || body.code.length > 512) return null;
  const fingerprint = await sha256Hex(expected.code);
  if (!timingSafeEqual(fingerprint, await sha256Hex(body.code.trim()))) return null;
  const exists = !!await env.DB.prepare("SELECT 1 FROM passkeys LIMIT 1").first();
  if (recovery !== exists) return null;
  const purpose = recovery ? "recovery" : "setup";
  // Až po prokázání správné hodnoty. Nové nasazení ani další výzva neposunou lhůtu.
  if (issue) await env.DB.prepare(
    `INSERT INTO passkey_codes(fingerprint,purpose,host,expires_at) VALUES(?,?,?,?)
     ON CONFLICT(fingerprint) DO UPDATE SET host=excluded.host
     WHERE host='' AND purpose=excluded.purpose AND used_at IS NULL AND expires_at>?`,
  ).bind(fingerprint, purpose, host, expected.expires, now).run();
  const available = await env.DB.prepare(
    "SELECT 1 FROM passkey_codes WHERE fingerprint=? AND purpose=? AND host=? AND used_at IS NULL AND expires_at>?",
  ).bind(fingerprint, purpose, host, now).first();
  return available ? { purpose, fingerprint, scope: [purpose, expected.version, fingerprint].join(":") } : null;
}

/** Staré přihlášení funguje i po odstranění jednorázového kódu. */
export async function passkeyState(req: Request, env: Env) {
  const host = new URL(req.url).hostname;
  const row = await env.DB.prepare("SELECT count(*) n,coalesce(max(host=?),0) ready FROM passkeys")
    .bind(host).first<{ n: number; ready: number }>();
  const recovery = !!row?.n;
  const now = Date.now();
  const candidate = validCode(env, recovery, now);
  const setup = !!candidate && !await env.DB.prepare(
    "SELECT 1 FROM passkey_codes WHERE fingerprint=? AND ((host<>'' AND host<>?) OR purpose<>? OR used_at IS NOT NULL OR expires_at<=?)",
  ).bind(await sha256Hex(candidate.code), host, recovery ? "recovery" : "setup", now).first();
  return {
    ready: !!row?.ready,
    setup,
    recovery,
    hint: row?.ready || setup ? null : "V Cloudflare otevři Worker hubu a přidej nový jednorázový kód do " +
      (recovery ? "RECOVERY_CODE." : "SETUP_CODE."),
  };
}

async function secret(env: Env, create: boolean) {
  if (create)
    await env.DB.prepare("INSERT INTO passkey_secret(id,secret) VALUES(1,?) ON CONFLICT(id) DO NOTHING").bind(random(32)).run();
  return (await env.DB.prepare("SELECT secret FROM passkey_secret WHERE id=1").first<{ secret: string }>())?.secret ?? null;
}

async function sign(key: string, payload: string) {
  const k = await crypto.subtle.importKey("raw", utf8(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64urlEncode(new Uint8Array(await crypto.subtle.sign("HMAC", k, utf8(payload))));
}

async function newChallenge(key: string, purpose: Purpose, now: number, origin: string, scope = "") {
  const payload = `${purpose}.${now + CHALLENGE_MS}.${random(16)}`;
  return b64urlEncode(utf8(`${payload}.${await sign(key, JSON.stringify([payload, origin, scope]))}`));
}

/** Ověří, že prohlížeč podepsal naši platnou výzvu na naší adrese a uživatel se zařízení prokázal. */
async function verifyClient(req: Request, env: Env, purpose: Purpose, clientData: Uint8Array, authData: Uint8Array, now: number, scope = "") {
  const url = new URL(req.url);
  const client = JSON.parse(new TextDecoder().decode(clientData)) as Body;
  if (client.type !== (purpose === "create" ? "webauthn.create" : "webauthn.get") || client.origin !== url.origin || client.crossOrigin === true)
    return null;
  const challenge = text(client, "challenge", 512);
  const [kind, until, nonce, mac, extra] = new TextDecoder().decode(b64urlDecode(challenge)).split(".");
  const key = await secret(env, false);
  if (!key || !mac || extra !== undefined || kind !== purpose || !(Number(until) > now)) return null;
  if (!timingSafeEqual(mac, await sign(key, JSON.stringify([`${kind}.${until}.${nonce}`, url.origin, scope])))) return null;
  // 32 bajtů otisku domény, bajt příznaků, 4 bajty počítadla. Počítadlo synchronizované passkeys nepoužívají.
  if (authData.length < 37) return null;
  const host = await sha256(utf8(url.hostname));
  if (!host.every((b, i) => b === authData[i])) return null;
  const present = 1,
    verified = 4;
  if ((authData[32] & present) === 0 || (authData[32] & verified) === 0) return null;
  return { challenge: await sha256Hex(challenge), until: Number(until), issuer: key };
}

/** Podpis ES256 posílá prohlížeč v DER, WebCrypto čeká dvě čísla po 32 bajtech. */
function rawSignature(der: Uint8Array) {
  const out = new Uint8Array(64);
  if (der[0] !== 0x30 || der[1] !== der.length - 2) throw new Error("Neplatný podpis.");
  let at = 2;
  for (const end of [32, 64]) {
    if (der[at] !== 2) throw new Error("Neplatný podpis.");
    const length = der[at + 1];
    let value = der.subarray(at + 2, at + 2 + length);
    if (value.length !== length) throw new Error("Neplatný podpis.");
    while (value.length > 32 && value[0] === 0) value = value.subarray(1);
    if (!value.length || value.length > 32) throw new Error("Neplatný podpis.");
    out.set(value, end - value.length);
    at += 2 + length;
  }
  if (at !== der.length) throw new Error("Neplatný podpis.");
  return out;
}

const importKey = (alg: number, spki: Uint8Array<ArrayBuffer>) =>
  crypto.subtle.importKey(
    "spki",
    spki,
    alg === -7 ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );

const cookie = (value: string, age: number) =>
  `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Strict`;
function withCookie(body: unknown, value: string) {
  const r = json(body);
  r.headers.set("set-cookie", value);
  return r;
}

/** Potvrzení soukromým klíčem nového zařízení musí přijít ještě před výměnou přístupů. */
async function verifySignature(alg: number, publicKey: string, assertion: Body, authData: Uint8Array<ArrayBuffer>, clientData: Uint8Array<ArrayBuffer>) {
  const key = await importKey(alg, b64urlDecode(publicKey));
  const signature = b64urlDecode(text(assertion, "signature"));
  const signed = new Uint8Array(authData.length + 32);
  signed.set(authData);
  signed.set(await sha256(clientData), authData.length);
  return alg === -7
    ? crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, rawSignature(signature), signed)
    : crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signed);
}

const rejected = () => json({ error: "Kód není platný. Ověř jeho účel, platnost a správnou adresu hubu." }, 403);

async function register(req: Request, env: Env, body: Body, now: number) {
  const grant = await enrollment(req, env, body, now, false);
  if (!grant) return rejected();
  const id = text(body, "id", 1400),
    alg = body.alg,
    authData = b64urlDecode(text(body, "authData")),
    publicKey = text(body, "publicKey");
  if (alg !== -7 && alg !== -257) return json({ error: "Zařízení nabídlo nepodporovaný typ klíče." }, 400);
  const proof = await verifyClient(req, env, "create", b64urlDecode(text(body, "clientData")), authData, now, grant.scope);
  if (!proof || authData.length < 56 || !(authData[32] & 0x40))
    return json({ error: "Passkey se nepodařilo ověřit. Obnov stránku a zkus to znovu." }, 400);
  const length = (authData[53] << 8) | authData[54];
  if (!length || 55 + length > authData.length || b64urlEncode(authData.subarray(55, 55 + length)) !== id)
    return json({ error: "Neplatná passkey." }, 400);
  const confirmation = body.confirm as Body;
  if (confirmation?.id !== id) return rejected();
  const data = b64urlDecode(text(confirmation, "authData"));
  const client = b64urlDecode(text(confirmation, "clientData"));
  if (!(await verifyClient(req, env, "confirm", client, data, now, proof.challenge)) ||
      !(await verifySignature(alg, publicKey, confirmation, data, client))) return rejected();

  const host = new URL(req.url).hostname, stamp = new Date(now).toISOString();
  const name = typeof body.name === "string" && /^(iPhone|iPad|Android|Windows|Mac|Linux|Zařízení)$/.test(body.name)
    ? body.name : "Passkey";
  const code = grant.purpose !== "device";
  const replace = grant.purpose === "recovery";
  const condition = code
    ? `EXISTS(SELECT 1 FROM passkey_codes WHERE fingerprint=? AND host=? AND expires_at>? AND purpose=? AND used_at IS NULL)
       AND ${replace ? "" : "NOT "}EXISTS(SELECT 1 FROM passkeys)`
    : `EXISTS(SELECT 1 FROM sessions s JOIN passkeys p ON p.id=s.passkey_id
       WHERE s.token_sha256=? AND p.host=? AND s.expires_at>?) AND (SELECT count(*) FROM passkeys)<${MAX_PASSKEYS}`;
  // expires_at je NOT NULL. Změna oprávnění během ověření, dvojí výzva nebo
  // opakování kódu tedy zruší celou transakci včetně případného odvolání zařízení.
  const statements = [
    env.DB.prepare(`INSERT INTO passkey_used(challenge,expires_at)
      VALUES(?,CASE WHEN ${condition} AND NOT EXISTS(SELECT 1 FROM passkeys WHERE id=?)
        AND EXISTS(SELECT 1 FROM passkey_secret WHERE id=1 AND secret=?) THEN ? END)`)
      .bind(proof.challenge, grant.fingerprint, host, now, ...(code ? [grant.purpose] : []), id, proof.issuer, proof.until),
    env.DB.prepare("DELETE FROM passkey_used WHERE expires_at<=?").bind(now),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at<=?").bind(now),
  ];
  if (code) statements.push(env.DB.prepare("UPDATE passkey_codes SET used_at=? WHERE fingerprint=?").bind(now, grant.fingerprint));
  if (replace) statements.push(
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM passkeys"),
    // Kdo se dostal k ztracenému zařízení, mohl připojit i vlastního agenta.
    env.DB.prepare("DELETE FROM mcp_tokens"),
    env.DB.prepare("DELETE FROM mcp_grants"),
    env.DB.prepare("UPDATE passkey_secret SET secret=? WHERE id=1").bind(random(32)),
    env.DB.prepare("UPDATE passkey_codes SET used_at=? WHERE used_at IS NULL").bind(now),
  );
  statements.push(
    env.DB.prepare("INSERT INTO passkeys(id,public_key,alg,host,name,created_at) VALUES(?,?,?,?,?,?)")
      .bind(id, publicKey, alg, host, name, stamp),
    env.DB.prepare("INSERT INTO admin_events(at,action) VALUES(?,?)").bind(stamp, grant.purpose),
  );
  const token = code ? random(32) : "";
  if (code) statements.push(env.DB.prepare("INSERT INTO sessions(token_sha256,passkey_id,expires_at) VALUES(?,?,?)")
    .bind(await sha256Hex(token), id, now + SESSION_DAYS * 86_400_000));
  try {
    await env.DB.batch(statements);
  } catch (e) {
    if (!/constraint|unique/i.test(String(e))) throw e;
    return json({ error: "Oprávnění nebo zařízení se mezitím změnilo. Ověř přihlášení." }, 409);
  }
  return code ? withCookie({ ok: true }, cookie(token, SESSION_DAYS * 86_400)) : json({ ok: true });
}

async function login(req: Request, env: Env, body: Body, now: number) {
  const failed = () => json({ error: "Přihlášení se nepodařilo ověřit. Zkus to znovu." }, 403);
  const row = await env.DB.prepare("SELECT id,public_key,alg FROM passkeys WHERE id=? AND host=?")
    .bind(text(body, "id", 1400), new URL(req.url).hostname)
    .first<{ id: string; public_key: string; alg: number }>();
  if (!row) return json({ error: "Tuhle passkey hub nezná. Možná byla odebraná." }, 403);
  const clientData = b64urlDecode(text(body, "clientData")),
    authData = b64urlDecode(text(body, "authData")),
    proof = await verifyClient(req, env, "login", clientData, authData, now);
  if (!proof || !(await verifySignature(row.alg, row.public_key, body, authData, clientData))) return failed();
  // Zapisuje se až po ověřeném podpisu. Druhé použití stejné výzvy neprojde.
  const token = random(32);
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO passkey_used(challenge,expires_at)
        SELECT ?,CASE WHEN EXISTS(SELECT 1 FROM passkeys WHERE id=? AND host=? AND public_key=?)
          AND EXISTS(SELECT 1 FROM passkey_secret WHERE id=1 AND secret=?) THEN ? END`)
        .bind(proof.challenge, row.id, new URL(req.url).hostname, row.public_key, proof.issuer, proof.until),
      env.DB.prepare("UPDATE passkeys SET last_used_at=? WHERE id=?").bind(new Date(now).toISOString(), row.id),
      env.DB.prepare("DELETE FROM sessions WHERE expires_at<=?").bind(now),
      env.DB.prepare("DELETE FROM passkey_used WHERE expires_at<=?").bind(now),
      env.DB.prepare("INSERT INTO sessions(token_sha256,passkey_id,expires_at) VALUES(?,?,?)")
        .bind(await sha256Hex(token), row.id, now + SESSION_DAYS * 86_400_000),
    ]);
  } catch (e) {
    if (!/constraint|unique/i.test(String(e))) throw e;
    return failed();
  }
  return withCookie({ ok: true }, cookie(token, SESSION_DAYS * 86_400));
}

export async function handlePasskey(req: Request, env: Env, now = Date.now()): Promise<Response> {
  const url = new URL(req.url),
    action = url.pathname.slice("/v1/passkey".length);
  if (action === "" && req.method === "GET") {
    if (!(await canRead(req, env))) return json({ error: "nepřihlášen" }, 401);
    // Čtenář se dozví jen to, že zařízení nespravuje, a stránka mu nechá pole pro klíč.
    const current = await session(req, env);
    if (!current) return json({ session: false, items: null });
    const { results } = await env.DB.prepare("SELECT id,name,created_at,last_used_at FROM passkeys WHERE host=? ORDER BY created_at")
      .bind(url.hostname)
      .all<{ id: string }>();
    return json({ session: !!current, items: results.map((p) => ({ ...p, current: p.id === current })) });
  }
  if (req.method !== "POST") return json({ error: "Jen POST." }, 405);
  if (!sameOriginWrite(req, env)) return json({ error: "Přihlášení funguje jen na adrese hubu." }, 403);
  const parsed = await readJson(req, 16 * 1024);
  if ("error" in parsed) return parsed.error;
  if (!parsed.body || typeof parsed.body !== "object") return json({ error: "Neplatný požadavek." }, 400);
  const body = parsed.body as Body;
  try {
    if (action === "/challenge") {
      if (body.purpose !== "login" && body.purpose !== "create") return json({ error: "Neznámý účel." }, 400);
      const create = body.purpose === "create";
      const grant = create ? await enrollment(req, env, body, now, true) : null;
      if (create && !grant) return rejected();
      // Návrat D1 zneplatnil všechny dřívější výzvy. Ponechané zařízení
      // dostane čerstvou výzvu. U prázdné instalace login nic nezapisuje.
      let key = await secret(env, create);
      if (!create && !key && await env.DB.prepare("SELECT 1 FROM passkeys WHERE host=? LIMIT 1").bind(url.hostname).first())
        key = await secret(env, true);
      if (!key) return json({ error: "Hub ještě nemá žádnou passkey." }, 409);
      const known = create
        ? (await env.DB.prepare("SELECT id FROM passkeys WHERE host=?").bind(url.hostname).all<{ id: string }>()).results.map((p) => p.id)
        : [];
      const challenge = await newChallenge(key, create ? "create" : "login", now, url.origin, grant?.scope);
      const confirm = create ? await newChallenge(key, "confirm", now, url.origin, await sha256Hex(challenge)) : undefined;
      return json({ challenge, confirm, host: url.hostname, known });
    }
    if (action === "/register") return await register(req, env, body, now);
    if (action === "/login") return await login(req, env, body, now);
    if (action === "/logout") {
      const token = await session(req, env, true);
      if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_sha256=?").bind(token).run();
      return withCookie({ ok: true }, cookie("", 0));
    }
    if (action === "/logout-all") {
      const current = await session(req, env, true);
      if (!current) return json({ error: "Přihlas se přes passkey." }, 403);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM sessions WHERE EXISTS(SELECT 1 FROM sessions WHERE token_sha256=?)").bind(current),
        env.DB.prepare("INSERT INTO admin_events(at,action) SELECT ?,'logout-all' WHERE changes()>0").bind(new Date(now).toISOString()),
      ]);
      return withCookie({ ok: true }, cookie("", 0));
    }
    if (action === "/remove") {
      const current = await session(req, env, true);
      if (!current) return json({ error: "Přihlas se přes passkey." }, 403);
      const id = text(body, "id", 1400);
      const [removed] = await env.DB.batch([
        env.DB.prepare(`DELETE FROM passkeys WHERE id=? AND host=? AND (SELECT count(*) FROM passkeys WHERE host=?)>1
          AND EXISTS(SELECT 1 FROM sessions WHERE token_sha256=? AND expires_at>?)`)
          .bind(id, url.hostname, url.hostname, current, now),
        env.DB.prepare("INSERT INTO admin_events(at,action) SELECT ?,'device-removed' WHERE changes()>0").bind(new Date(now).toISOString()),
        env.DB.prepare("DELETE FROM sessions WHERE passkey_id NOT IN (SELECT id FROM passkeys)"),
      ]);
      return removed.meta.changes
        ? json({ ok: true })
        : json({ error: "Poslední passkey odebrat nejde. Nejdřív přidej jinou." }, 409);
    }
  } catch {
    // Poškozený vstup není chyba hubu a podrobnosti by pomohly jen útočníkovi.
    return json({ error: "Neplatný požadavek." }, 400);
  }
  return json({ error: "neznámá cesta" }, 404);
}
