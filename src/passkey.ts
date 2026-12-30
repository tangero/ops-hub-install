// Přihlášení přes passkey (WebAuthn) v kopii z tlačítka Deploy to Cloudflare.
// První passkey smí vytvořit jen ten, kdo zná klíč uložený u Workeru (CF_TOKEN). Adresu hubu může otevřít kdokoli
// a bez toho by si hub přivlastnil první návštěvník.
import { author, canRead, b64urlDecode, b64urlEncode, sameOriginWrite, session, SESSION_COOKIE, sha256Hex, timingSafeEqual } from "./auth";
import { json, readJson } from "./http";
import type { Env } from "./types";

const CHALLENGE_MS = 5 * 60_000,
  SESSION_DAYS = 30,
  MAX_PASSKEYS = 20;
const utf8 = (s: string) => new TextEncoder().encode(s);
type Purpose = "login" | "create";
type Body = Record<string, unknown>;

const sha256 = async (data: BufferSource) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const text = (body: Body, key: string, max = 4096) => {
  const v = body[key];
  if (typeof v !== "string" || !v || v.length > max) throw new Error("Neplatný požadavek.");
  return v;
};
const random = (bytes: number) => b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));

const ownerKeys = (env: Env) =>
  [env.CF_TOKEN, env.WRITE_TOKEN].filter((k): k is string => !!k && k.length >= 32 && k !== env.READ_TOKEN && k !== env.MCP_TOKEN);

/** Porovnávají se otisky, délka zadané hodnoty tak nic neprozradí. */
async function isOwner(req: Request, env: Env, code: unknown) {
  if (typeof code === "string" && code && code.length <= 512) {
    const given = await sha256Hex(code.trim());
    for (const key of ownerKeys(env)) if (timingSafeEqual(given, await sha256Hex(key.trim()))) return true;
    return false;
  }
  return !!(await author(req, env));
}

/** Co má přihlašovací stránka nabídnout. */
export async function passkeyState(req: Request, env: Env) {
  const row = await env.DB.prepare("SELECT 1 FROM passkeys WHERE host=? LIMIT 1").bind(new URL(req.url).hostname).first();
  const setup = ownerKeys(env).length > 0;
  return {
    ready: !!row,
    setup,
    hint: setup
      ? null
      : "Hub nemá klíč, kterým by ověřil, že ti patří. V Cloudflare otevři Worker hubu, Settings, Variables and Secrets a přidej secret CF_TOKEN.",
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

async function newChallenge(key: string, purpose: Purpose, now: number) {
  const payload = `${purpose}.${now + CHALLENGE_MS}.${random(16)}`;
  return b64urlEncode(utf8(`${payload}.${await sign(key, payload)}`));
}

/** Ověří, že prohlížeč podepsal naši platnou výzvu na naší adrese a uživatel se zařízení prokázal. */
async function verifyClient(req: Request, env: Env, purpose: Purpose, clientData: Uint8Array, authData: Uint8Array, now: number) {
  const url = new URL(req.url);
  const client = JSON.parse(new TextDecoder().decode(clientData)) as Body;
  if (client.type !== (purpose === "login" ? "webauthn.get" : "webauthn.create") || client.origin !== url.origin || client.crossOrigin === true)
    return null;
  const challenge = text(client, "challenge", 512);
  const [kind, until, nonce, mac, extra] = new TextDecoder().decode(b64urlDecode(challenge)).split(".");
  const key = await secret(env, false);
  if (!key || !mac || extra !== undefined || kind !== purpose || !(Number(until) > now)) return null;
  if (!timingSafeEqual(mac, await sign(key, `${kind}.${until}.${nonce}`))) return null;
  // 32 bajtů otisku domény, bajt příznaků, 4 bajty počítadla. Počítadlo synchronizované passkeys nepoužívají.
  if (authData.length < 37) return null;
  const host = await sha256(utf8(url.hostname));
  if (!host.every((b, i) => b === authData[i])) return null;
  const present = 1,
    verified = 4;
  if ((authData[32] & present) === 0 || (authData[32] & verified) === 0) return null;
  return { challenge: await sha256Hex(challenge), until: Number(until) };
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

async function startSession(env: Env, passkey: string, now: number) {
  const token = random(32);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at<=?").bind(now),
    env.DB.prepare("DELETE FROM passkey_used WHERE expires_at<=?").bind(now),
    env.DB.prepare("INSERT INTO sessions(token_sha256,passkey_id,expires_at) VALUES(?,?,?)").bind(
      await sha256Hex(token),
      passkey,
      now + SESSION_DAYS * 86_400_000,
    ),
  ]);
  return cookie(token, SESSION_DAYS * 86_400);
}
const cookie = (value: string, age: number) =>
  `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Strict`;
function withCookie(body: unknown, value: string) {
  const r = json(body);
  r.headers.set("set-cookie", value);
  return r;
}

async function register(req: Request, env: Env, body: Body, now: number) {
  if (!(await isOwner(req, env, body.code))) return json({ error: "Klíč nesouhlasí." }, 403);
  const id = text(body, "id", 1400),
    alg = body.alg,
    authData = b64urlDecode(text(body, "authData")),
    publicKey = text(body, "publicKey");
  if (alg !== -7 && alg !== -257) return json({ error: "Zařízení nabídlo nepodporovaný typ klíče." }, 400);
  if (!(await verifyClient(req, env, "create", b64urlDecode(text(body, "clientData")), authData, now)))
    return json({ error: "Passkey se nepodařilo ověřit. Obnov stránku a zkus to znovu." }, 400);
  // Za hlavičkou je 16 bajtů typu zařízení, délka a samotné označení passkey.
  const length = (authData[53] << 8) | authData[54];
  if (b64urlEncode(authData.subarray(55, 55 + length)) !== id) return json({ error: "Neplatná passkey." }, 400);
  // Veřejný klíč posílá prohlížeč už rozbalený. Kdo ho sem smí poslat, prokázal, že mu hub patří.
  await importKey(alg, b64urlDecode(publicKey));
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : "Passkey";
  const saved = await env.DB.prepare(
    `INSERT INTO passkeys(id,public_key,alg,host,name,created_at)
     SELECT ?,?,?,?,?,? WHERE (SELECT count(*) FROM passkeys)<${MAX_PASSKEYS} ON CONFLICT(id) DO NOTHING`,
  )
    .bind(id, publicKey, alg, new URL(req.url).hostname, name, new Date(now).toISOString())
    .run();
  if (!saved.meta.changes) return json({ error: "Passkey už je uložená, nebo jich je příliš mnoho." }, 409);
  // Kdo přidává další zařízení, už přihlášený je. Přihlášení klíčem se nesmí potichu změnit na třicetidenní.
  return body.code === undefined ? json({ ok: true }) : withCookie({ ok: true }, await startSession(env, id, now));
}

async function login(req: Request, env: Env, body: Body, now: number) {
  const failed = () => json({ error: "Přihlášení se nepodařilo ověřit. Zkus to znovu." }, 403);
  const row = await env.DB.prepare("SELECT id,public_key,alg FROM passkeys WHERE id=? AND host=?")
    .bind(text(body, "id", 1400), new URL(req.url).hostname)
    .first<{ id: string; public_key: string; alg: number }>();
  if (!row) return json({ error: "Tuhle passkey hub nezná. Možná byla odebraná." }, 403);
  const clientData = b64urlDecode(text(body, "clientData")),
    authData = b64urlDecode(text(body, "authData")),
    signature = b64urlDecode(text(body, "signature"));
  const proof = await verifyClient(req, env, "login", clientData, authData, now);
  if (!proof) return failed();
  const signed = new Uint8Array(authData.length + 32);
  signed.set(authData);
  signed.set(await sha256(clientData), authData.length);
  const key = await importKey(row.alg, b64urlDecode(row.public_key));
  const valid =
    row.alg === -7
      ? await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, rawSignature(signature), signed)
      : await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signed);
  if (!valid) return failed();
  // Zapisuje se až po ověřeném podpisu. Druhé použití stejné výzvy neprojde.
  const used = await env.DB.prepare("INSERT INTO passkey_used(challenge,expires_at) VALUES(?,?) ON CONFLICT(challenge) DO NOTHING")
    .bind(proof.challenge, proof.until)
    .run();
  if (!used.meta.changes) return failed();
  await env.DB.prepare("UPDATE passkeys SET last_used_at=? WHERE id=?").bind(new Date(now).toISOString(), row.id).run();
  return withCookie({ ok: true }, await startSession(env, row.id, now));
}

export async function handlePasskey(req: Request, env: Env, now = Date.now()): Promise<Response> {
  const url = new URL(req.url),
    action = url.pathname.slice("/v1/passkey".length);
  if (action === "" && req.method === "GET") {
    if (!(await canRead(req, env))) return json({ error: "nepřihlášen" }, 401);
    // Čtenář se dozví jen to, že zařízení nespravuje, a stránka mu nechá pole pro klíč.
    if (!(await author(req, env))) return json({ session: false, items: null });
    const current = await session(req, env);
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
      const create = body.purpose === "create";
      if (create && !(await isOwner(req, env, body.code)))
        return json({ error: "Klíč nesouhlasí. Vlož hodnotu, kterou máš u Workeru uloženou jako CF_TOKEN." }, 403);
      const key = await secret(env, create);
      if (!key) return json({ error: "Hub ještě nemá žádnou passkey." }, 409);
      const known = create
        ? (await env.DB.prepare("SELECT id FROM passkeys WHERE host=?").bind(url.hostname).all<{ id: string }>()).results.map((p) => p.id)
        : [];
      return json({ challenge: await newChallenge(key, create ? "create" : "login", now), host: url.hostname, known });
    }
    if (action === "/register") return await register(req, env, body, now);
    if (action === "/login") return await login(req, env, body, now);
    if (action === "/logout") {
      const token = await session(req, env, true);
      if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_sha256=?").bind(token).run();
      return withCookie({ ok: true }, cookie("", 0));
    }
    if (action === "/remove") {
      if (!(await author(req, env))) return json({ error: "Jen pro vlastníka." }, 403);
      const id = text(body, "id", 1400);
      const [removed] = await env.DB.batch([
        env.DB.prepare("DELETE FROM passkeys WHERE id=? AND host=? AND (SELECT count(*) FROM passkeys WHERE host=?)>1").bind(
          id,
          url.hostname,
          url.hostname,
        ),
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
