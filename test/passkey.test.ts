// Přihlášení přes passkey: skutečné podpisy, jen místo zařízení podepisuje test.
import { beforeEach, expect, it, vi, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { rememberCodes, passkeyState } from "../src/passkey";
import { createHub, handleFetch, handleAccount, handleScheduled } from "../src/index";
import { inspection, checkpoint, reconciliation, selection } from "../scripts/obnova-pristupu.mjs";
import { sha256Hex } from "../src/auth";
import type { Env } from "../src/types";

const base = "https://hub.example.org",
  CODE = "c".repeat(40);
let env: Env;
beforeEach(() => {
  env = {
    DB: makeDb(), CF_TOKEN: "f".repeat(40), SETUP_CODE: CODE,
    CF_VERSION_METADATA: { id: "verze-1", timestamp: new Date().toISOString() },
  };
});
afterEach(() => vi.useRealTimers());

const b64 = (b: Uint8Array | ArrayBuffer) => Buffer.from(b as ArrayBuffer).toString("base64url");
const call = (path: string, body?: unknown, headers: Record<string, string> = {}, sites: null | "github" = null) =>
  handleFetch(
    new Request(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { origin: base, "x-ops-hub": "1", "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    sites === "github" ? undefined : sites,
  );
const cookieOf = (r: Response) => (r.headers.get("set-cookie") ?? "").split(";")[0];

function der(raw: Uint8Array) {
  const int = (v: Uint8Array) => {
    let i = 0;
    while (i < 31 && v[i] === 0) i++;
    const cut = v[i] & 0x80 ? [0, ...v.subarray(i)] : [...v.subarray(i)];
    return [2, cut.length, ...cut];
  };
  const body = [...int(raw.subarray(0, 32)), ...int(raw.subarray(32))];
  return new Uint8Array([0x30, body.length, ...body]);
}
async function device(alg: -7 | -257 = -7) {
  const algorithm =
    alg === -7
      ? { name: "ECDSA", namedCurve: "P-256" }
      : { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
  const keys = (await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = crypto.getRandomValues(new Uint8Array(20));
  const auth = async (host: string, flags: number, extra: number[] = []) =>
    new Uint8Array([
      ...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(host))),
      flags, 0, 0, 0, 0,
      ...extra,
    ]);
  type Change = { origin?: string; host?: string; flags?: number; type?: string };
  const client = (type: string, challenge: string, o: Change) =>
    new TextEncoder().encode(JSON.stringify({ type: o.type ?? type, challenge, origin: o.origin ?? base }));
  return {
    id: b64(id),
    async create(challenge: string, o: Change = {}) {
      return {
        id: b64(id),
        alg,
        publicKey: b64((await crypto.subtle.exportKey("spki", keys.publicKey)) as ArrayBuffer),
        clientData: b64(client("webauthn.create", challenge, o)),
        authData: b64(await auth(o.host ?? "hub.example.org", o.flags ?? 0x45, [...Array(16).fill(0), 0, id.length, ...id])),
        name: "Mac",
      };
    },
    async sign(challenge: string, o: Change = {}) {
      const clientData = client("webauthn.get", challenge, o),
        authData = await auth(o.host ?? "hub.example.org", o.flags ?? 5);
      const data = new Uint8Array([...authData, ...new Uint8Array(await crypto.subtle.digest("SHA-256", clientData))]);
      const raw = new Uint8Array(await crypto.subtle.sign(alg === -7 ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5", keys.privateKey, data));
      return { id: b64(id), clientData: b64(clientData), authData: b64(authData), signature: b64(alg === -7 ? der(raw) : raw) };
    },
  };
}
const challenge = async (body: unknown, headers = {}) => ((await (await call("/v1/passkey/challenge", body, headers)).json()) as any).challenge as string;
async function prepare(d: Awaited<ReturnType<typeof device>>, code?: string, recovery = false, headers = {}) {
  const request = await call("/v1/passkey/challenge", { purpose: "create", code, recovery }, headers);
  expect(request.status).toBe(200);
  const c = await request.json() as { challenge: string; confirm: string };
  return { code, recovery, ...(await d.create(c.challenge)), confirm: await d.sign(c.confirm) };
}
async function setUp(d: Awaited<ReturnType<typeof device>>) {
  const r = await call("/v1/passkey/register", await prepare(d, CODE));
  expect(r.status).toBe(200);
  return cookieOf(r);
}
const signIn = async (d: Awaited<ReturnType<typeof device>>, o = {}) =>
  call("/v1/passkey/login", await d.sign(await challenge({ purpose: "login" }), o));

it("první passkey vyžaduje samostatný instalační kód", async () => {
  const state = async () => (await (await call("/v1/overview")).json()) as any;
  expect(await state()).toMatchObject({ key: false, passkey: { ready: false, setup: true } });
  for (const code of [undefined, "", "x", CODE + "x", env.CF_TOKEN]) expect((await call("/v1/passkey/challenge", { purpose: "create", code })).status).toBe(403);
  const d = await device();
  const made = await d.create(await challenge({ purpose: "create", code: CODE }));
  expect((await call("/v1/passkey/register", made)).status).toBe(403);
  expect((await call("/v1/passkey/register", { ...made, code: "spatny" })).status).toBe(403);
  expect((await env.DB.prepare("SELECT 1 FROM passkeys").all()).results).toEqual([]);
  const cookie = await setUp(d);
  expect(cookie).toMatch(/^__Host-ops_hub=[\w-]{43}$/);
  expect((await call("/v1/overview", undefined, { cookie })).status).toBe(200);
  expect(await state()).toMatchObject({ passkey: { ready: true } });
  // Krátký klíč by šel uhodnout.
  env.CF_TOKEN = "kratky";
  expect((await call("/v1/passkey/challenge", { purpose: "create", code: "kratky" })).status).toBe(403);
  expect((await state()).passkey).toMatchObject({ setup: false, ready: true });
});
it.each([-7, -257] as const)("přihlášení s klíčem %i dovolí i zápis a v databázi není nic tajného", async (alg) => {
  const d = await device(alg);
  await setUp(d);
  for (let i = 0; i < 20; i++) expect((await signIn(d)).status).toBe(200);
  const r = await signIn(d);
  expect(r.headers.get("set-cookie")).toMatch(/Secure; HttpOnly; SameSite=Strict$/);
  const cookie = cookieOf(r);
  expect((await call("/v1/sites", { revision: 0, remove: "neni.cz" }, { cookie })).status).toBe(404);
  // Cizí stránka s cookie nic nezapíše.
  expect((await call("/v1/sites", { revision: 0, remove: "neni.cz" }, { cookie, origin: "https://jinde.example" })).status).toBe(403);
  expect((await env.DB.prepare("SELECT 1 FROM sessions WHERE token_sha256=?").bind(cookie.split("=")[1]).all()).results).toEqual([]);
});
it("odmítne cizí adresu, chybějící potvrzení, přehrání, starou výzvu i cizí podpis", async () => {
  const d = await device();
  await setUp(d);
  for (const o of [{ origin: "https://jinde.example" }, { host: "jinde.example" }, { flags: 1 }, { flags: 4 }, { type: "webauthn.create" }])
    expect((await signIn(d, o)).status, JSON.stringify(o)).toBe(403);
  const signed = await d.sign(await challenge({ purpose: "login" }));
  expect((await call("/v1/passkey/login", signed)).status).toBe(200);
  expect((await call("/v1/passkey/login", signed)).status).toBe(403);
  // Výzva pro vytvoření neplatí k přihlášení a upravená výzva vůbec.
  const cookie = cookieOf(await signIn(d));
  expect((await call("/v1/passkey/login", await d.sign(await challenge({ purpose: "create" }, { cookie })))).status).toBe(403);
  const [purpose, until, nonce, mac] = Buffer.from(await challenge({ purpose: "login" }), "base64url").toString().split(".");
  expect((await call("/v1/passkey/login", await d.sign(b64(Buffer.from([purpose, +until + 1, nonce, mac].join(".")))))).status).toBe(403);
  const stranger = { ...(await (await device()).sign(await challenge({ purpose: "login" }))), id: d.id };
  expect((await call("/v1/passkey/login", stranger)).status).toBe(403);
  expect((await call("/v1/passkey/login", { ...(await d.sign(await challenge({ purpose: "login" }))), signature: "AAAA" })).status).toBe(400);
  const late = await d.sign(await challenge({ purpose: "login" }));
  vi.useFakeTimers({ now: Date.now() + 6 * 60_000, toFake: ["Date"] });
  expect((await call("/v1/passkey/login", late)).status).toBe(403);
});
it("přihlášení vyprší, odhlášení a odebrání zařízení platí hned", async () => {
  const [a, b] = [await device(), await device()];
  const first = await setUp(a);
  // Správcovský klíč určený pro API není souhlas s přidáním ani odebráním zařízení.
  env.WRITE_TOKEN = "w".repeat(40);
  const key = { authorization: "Bearer " + env.WRITE_TOKEN };
  const c = await device();
  expect((await call("/v1/passkey/challenge", { purpose: "create" }, key)).status).toBe(403);
  expect((await call("/v1/passkey/remove", { id: c.id }, key)).status).toBe(403);
  // Další zařízení přidá přihlášený bez klíče a zůstane přihlášený.
  const added = await call("/v1/passkey/register", await prepare(b, undefined, false, { cookie: first }), { cookie: first });
  expect([added.status, added.headers.get("set-cookie")]).toEqual([200, null]);
  const second = cookieOf(await signIn(b));
  const status = async (cookie: string) => (await call("/v1/overview", undefined, { cookie })).status;
  const list = (await (await call("/v1/passkey", undefined, { cookie: second })).json()) as any;
  expect(list.items.map((p: any) => [p.id, p.current])).toEqual([[a.id, false], [b.id, true]]);
  expect((await call("/v1/passkey/remove", { id: a.id })).status).toBe(403);
  expect((await call("/v1/passkey/remove", { id: a.id }, { cookie: second })).status).toBe(200);
  expect([await status(first), await status(second)]).toEqual([401, 200]);
  expect((await signIn(a)).status).toBe(403);
  expect((await call("/v1/passkey/remove", { id: b.id }, { cookie: second })).status).toBe(409);
  const third = cookieOf(await signIn(b));
  expect((await call("/v1/passkey/logout", {}, { cookie: third })).headers.get("set-cookie")).toContain("Max-Age=0");
  expect([await status(third), await status(second)]).toEqual([401, 200]);
  vi.useFakeTimers({ now: Date.now() + 31 * 86_400_000, toFake: ["Date"] });
  expect(await status(second)).toBe(401);
});
it("po přechodu na jinou instalaci se stejnou databází přihlášení přestane platit", async () => {
  const cookie = await setUp(await device());
  expect((await call("/v1/findings", undefined, { cookie })).status).toBe(200);
  Object.assign(env, { PASSKEYS: "true" });
  expect((await call("/v1/findings", undefined, { cookie }, "github")).status).toBe(401);
  expect((await handleFetch(new Request(base + "/v1/findings", { headers: { cookie } }), env, "weby:\n  - name: a.cz\n")).status).toBe(401);
});
it("jiné instalace passkey nemají a nepřihlášený nic nezapíše", async () => {
  expect((await call("/v1/passkey/challenge", { purpose: "login" }, {}, "github")).status).toBe(405);
  expect(((await (await call("/v1/overview", undefined, {}, "github")).json()) as any).passkey).toBeUndefined();
  await call("/v1/passkey/challenge", { purpose: "login" });
  await call("/v1/passkey/login", { id: "x" });
  for (const table of ["passkeys", "passkey_secret", "passkey_used", "sessions"])
    expect((await env.DB.prepare("SELECT 1 FROM " + table).all()).results, table).toEqual([]);
  // Klíč pro čtení nesmí přidat zařízení se zápisem.
  env.READ_TOKEN = "r".repeat(40);
  expect((await call("/v1/passkey/challenge", { purpose: "create" }, { authorization: "Bearer " + env.READ_TOKEN })).status).toBe(403);
  expect(await (await call("/v1/passkey", undefined, { authorization: "Bearer " + env.READ_TOKEN })).json()).toEqual({ session: false, items: null });
  expect((await call("/v1/passkey")).status).toBe(401);
});

it("ze dvou platných výzev vyhraje jediná, neúspěšný pokus nepřepíše vlastnictví", async () => {
  const [a, b] = await Promise.all([device(), device()]);
  const both = await Promise.all([prepare(a, CODE), prepare(b, CODE)]);
  const results = await Promise.all(both.map(body => call("/v1/passkey/register", body)));
  expect(results.filter(r => r.ok)).toHaveLength(1);
  expect(results.find(r => !r.ok)?.status).toBeOneOf([403, 409]);
  expect(await env.DB.prepare("SELECT count(*) n FROM passkeys").first()).toEqual({n:1});
  expect(await env.DB.prepare("SELECT count(*) n FROM sessions").first()).toEqual({n:1});
  expect(await env.DB.prepare("SELECT count(*) n FROM passkey_codes WHERE used_at IS NOT NULL").first()).toEqual({n:1});
  expect((await call("/v1/passkey/register", both[0])).ok).toBe(false);
  expect(JSON.stringify(await env.DB.prepare("SELECT * FROM passkey_codes").all())).not.toContain(CODE);
  expect(JSON.stringify(await env.DB.prepare("SELECT * FROM admin_events").all())).not.toContain(CODE);
});

it("kód neprodlouží nové vydání, nepřijme roli jiného klíče a po čase přestane platit", async () => {
  const start = Date.now();
  vi.useFakeTimers({ now: start, toFake:["Date"] });
  for (const other of ["CF_TOKEN","WRITE_TOKEN","READ_TOKEN","MCP_TOKEN","RECOVERY_CODE","CF_BILLING_TOKEN"] as const) {
    env[other] = CODE;
    expect((await call("/v1/passkey/challenge",{purpose:"create",code:CODE})).status).toBe(403);
    delete env[other];
  }
  const d = await device();
  const original = await prepare(d, CODE);
  vi.setSystemTime(start + 6*60_000);
  expect((await call("/v1/passkey/register",original)).ok).toBe(false);
  const oldVersion = await prepare(d, CODE);
  env.CF_VERSION_METADATA = { id:"v2", timestamp:new Date().toISOString() };
  expect((await call("/v1/passkey/register",oldVersion)).ok).toBe(false);
  vi.setSystemTime(start + 31*60_000);
  expect((await call("/v1/passkey/challenge",{purpose:"create",code:CODE})).status).toBe(403);
  delete env.CF_VERSION_METADATA;
  env.SETUP_CODE = "r".repeat(40);
  expect((await call("/v1/passkey/challenge",{purpose:"create",code:env.SETUP_CODE})).status).toBe(403);
});

it("první cron uchová i lhůtu nevyužitého kódu a první registrace jej spojí s doménou", async () => {
  const now = Date.now();
  await rememberCodes(env, now);
  const state = () => passkeyState(new Request(base), env);
  expect((await state()).setup).toBe(true);
  await prepare(await device(), CODE);
  expect((await passkeyState(new Request("https://druhy.example.org"), env)).setup).toBe(false);
  env.SETUP_CODE = "z".repeat(40);
  env.CF_VERSION_METADATA = { id:"stara", timestamp:new Date(now - 31 * 60_000).toISOString() };
  await rememberCodes(env, now);
  env.CF_VERSION_METADATA = { id:"nova", timestamp:new Date(now).toISOString() };
  await rememberCodes(env, now);
  expect((await state()).setup).toBe(false);
  expect((await call("/v1/passkey/challenge",{purpose:"create",code:env.SETUP_CODE})).status).toBe(403);
  env.WRITE_TOKEN = env.SETUP_CODE;
  expect((await call("/v1/overview",undefined,{Authorization:"Bearer " + env.WRITE_TOKEN})).status).toBe(401);
});

it("obnova vyžaduje samostatný kód a platné nové zařízení, starý přístup zůstane do dokončení", async () => {
  const a = await device(), b = await device(), c = await device();
  const cookie = await setUp(a);
  const next = "r".repeat(40);
  env.RECOVERY_CODE = next;
  const wait = await prepare(c, undefined, false, { cookie });
  for (const input of [{code: CODE, recovery:true}, {code: next}, {code:env.CF_TOKEN, recovery:true}])
    expect((await call("/v1/passkey/challenge",{purpose:"create",...input})).status).toBe(403);
  const fresh = await prepare(b, next, true);
  const swapped = await prepare(c, next, true);
  expect((await call("/v1/passkey/register", {...fresh, confirm:swapped.confirm})).ok).toBe(false);
  expect((await call("/v1/passkey/register", {...fresh, publicKey:swapped.publicKey})).ok).toBe(false);
  expect((await call("/v1/overview",undefined,{cookie})).ok).toBe(true);
  expect((await signIn(a)).ok).toBe(true);
  await env.DB.prepare(
    "INSERT INTO mcp_grants(id,client_id,client_name,redirect_uri,resource,scopes,projects,created_at,expires_at) VALUES('g','c','Agent','https://a.example.com/',?,'hub:status','*',0,9e15)",
  ).bind(base + "/v1/mcp").run();
  const reset = await call("/v1/passkey/register", fresh);
  expect(reset.status).toBe(200);
  // Agenta mohl připojit ten, komu ztracené zařízení padlo do rukou.
  expect(await env.DB.prepare("SELECT count(*) n FROM mcp_grants").first()).toEqual({ n: 0 });
  expect((await call("/v1/overview",undefined,{cookie})).status).toBe(401);
  expect((await signIn(a)).ok).toBe(false);
  expect((await call("/v1/passkey/register", wait, {cookie})).ok).toBe(false);
  expect((await call("/v1/passkey/register", swapped)).ok).toBe(false);
  expect((await call("/v1/passkey/challenge",{purpose:"create",code:next,recovery:true})).status).toBe(403);
  const active = cookieOf(reset);
  delete env.SETUP_CODE;
  delete env.RECOVERY_CODE;
  delete env.CF_VERSION_METADATA;
  const sessionB = cookieOf(await signIn(b));
  expect((await call("/v1/overview",undefined,{cookie:active})).ok).toBe(true);
  expect((await call("/v1/passkey/logout-all", {}, {cookie:active})).ok).toBe(true);
  for (const before of [active,sessionB])
    expect((await call("/v1/overview",undefined,{cookie:before})).status).toBe(401);
  expect((await signIn(b)).ok).toBe(true);
  expect((await env.DB.prepare("SELECT action FROM admin_events ORDER BY id").all()).results)
    .toEqual([{action:"setup"},{action:"recovery"},{action:"logout-all"}]);
});

it("vrácení chyby během zápisu neodpojí staré zařízení a nespotřebuje kód", async () => {
  const old = await device(), next = await device();
  const cookie = await setUp(old);
  env.RECOVERY_CODE = "q".repeat(40);
  const valid = await prepare(next, env.RECOVERY_CODE, true);
  await env.DB.prepare("CREATE TRIGGER prerusit BEFORE INSERT ON passkeys BEGIN SELECT RAISE(ABORT,'zkouska'); END").run();
  expect((await call("/v1/passkey/register",valid)).ok).toBe(false);
  expect((await call("/v1/overview",undefined,{cookie})).ok).toBe(true);
  await env.DB.prepare("DROP TRIGGER prerusit").run();
  expect((await call("/v1/passkey/register",valid)).ok).toBe(true);
  expect((await signIn(next)).ok).toBe(true);
});

const snapshot = async (db:D1Database) => JSON.parse((await db.prepare(inspection).first<{snapshot:string}>())!.snapshot);
it("po obnovení zálohy relace ani odebraný web a zařízení nefungují, ponechané zařízení se znovu přihlásí",async () => {
  const a = await device(), b = await device();
  const first = await setUp(a);
  await call("/v1/passkey/register",await prepare(b,undefined,false,{cookie:first}),{cookie:first});
  const second = cookieOf(await signIn(b));
  const pending = await b.sign(await challenge({purpose:"login"}));
  const key = "x".repeat(48);
  const post = () => call("/v1/report",{schema:"ops-hub/report@1",project:"web",source:"prijem",
    checks:[{id:"vysledek",state:"ok"}]}, {authorization:"Bearer "+key});
  const at = new Date().toISOString();
  await env.DB.prepare("INSERT INTO projects(id,name,updated_at) VALUES('web','demo',?)").bind(at).run();
  await env.DB.prepare("INSERT INTO push_tokens VALUES('web',?,?,NULL)").bind(await sha256Hex(key),at).run();
  expect((await post()).status).toBe(202);
  const old = makeDb();
  for (const table of ["passkeys","passkey_codes","passkey_secret","sessions","passkey_used","projects","push_tokens"]) {
    for (const row of (await env.DB.prepare("SELECT * FROM "+table).all<Record<string,string|number|null>>()).results) {
      const values = Object.values(row);
      await old.prepare(`INSERT INTO ${table} VALUES(${values.map(()=>"?").join(",")})`).bind(...values).run();
    }
  }
  expect((await call("/v1/passkey/remove",{id:a.id},{cookie:second})).status).toBe(200);
  await env.DB.prepare("DELETE FROM push_tokens").run();
  const evidence = checkpoint(await snapshot(env.DB),"local");
  env.DB = old;
  const plan = selection(await snapshot(old),evidence);
  // Pád uvnitř příkazu musí vrátit i dřívější kroky včetně smazaných relací.
  const broken = reconciliation({...plan, codes:[["vadny","neplatny"]]});
  await expect(old.prepare(broken).run()).rejects.toThrow();
  expect(await old.prepare("SELECT count(*) n FROM sessions").first()).toEqual({n:2});
  await old.prepare(reconciliation(plan)).run();
  for (const cookie of [first,second]) expect((await call("/v1/overview",undefined,{cookie})).status).toBe(401);
  expect((await post()).status).toBe(401);
  expect((await call("/v1/passkey/login",pending)).status).toBe(403);
  expect((await signIn(a)).status).toBe(403);
  expect((await signIn(b)).status).toBe(200);
});

it("obnova ponechá weby ze souboru i vedle seznamu ze stránky",async () => {
  const at = new Date().toISOString();
  for (const id of ["soubor","stranka","vyrazeny"])
    await env.DB.prepare("INSERT INTO projects(id,name,url,updated_at) VALUES(?,?,?,?)").bind(id,id,`https://${id}.cz/`,at).run();
  const weby = (...ids:string[]) => JSON.stringify({weby:ids.map(id => ({id,name:id+".cz"}))});
  await env.DB.prepare("INSERT INTO site_list(id,body,updated_at) VALUES(1,?,?)").bind(weby("stranka"),at).run();
  const record = checkpoint(await snapshot(env.DB),"local");
  // V záloze byl v seznamu ještě web, který správce mezitím odebral.
  await env.DB.prepare("UPDATE site_list SET body=?").bind(weby("stranka","vyrazeny")).run();
  expect(selection(await snapshot(env.DB),record).active.sort()).toEqual(["soubor","stranka"]);
});

it("záloha z doby před prvním přihlášením neoživí již použitý kód ani po nasazení nové verze",async () => {
  const old = makeDb();
  await setUp(await device());
  const record = checkpoint(await snapshot(env.DB),"local");
  env.DB = old;
  await old.prepare(reconciliation(selection(await snapshot(old),record))).run();
  env.CF_VERSION_METADATA = {id:"nova",timestamp:new Date().toISOString()};
  expect((await call("/v1/passkey/challenge",{purpose:"create",code:CODE})).status).toBe(403);
  expect((await passkeyState(new Request(base),env)).setup).toBe(false);
  env.SETUP_CODE = "n".repeat(40);
  expect((await call("/v1/passkey/register",await prepare(await device(),env.SETUP_CODE))).status).toBe(200);
});

it("údržba zastaví čtení, zápisy, oba časovače i ruční akce bez přístupu k D1",async () => {
  const access = vi.fn(() => { throw new Error("údržba nemá přistupovat k D1"); });
  env.DB = new Proxy(env.DB,{get:access});
  env.MAINTENANCE = "1";
  for (const p of ["overview","report","passkey/challenge","mcp","sites","verify","test","findings/1","release"]) {
    const r = await call("/v1/"+p,p==="overview"?undefined:{});
    expect(r.status).toBe(503);
    expect(r.headers.get("cache-control")).toContain("no-store");
  }
  const waitUntil = vi.fn();
  const hub = createHub(null);
  hub.scheduled({cron:"*/15 * * * *"} as ScheduledController,env,{waitUntil} as any);
  expect(waitUntil).not.toHaveBeenCalled();
  expect(await handleScheduled(env)).toBe(false);
  expect(await handleAccount(env)).toBe(false);
  expect(access).not.toHaveBeenCalled();
});
