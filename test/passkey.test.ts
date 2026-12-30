// Přihlášení přes passkey: skutečné podpisy, jen místo zařízení podepisuje test.
import { beforeEach, expect, it, vi, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { handleFetch } from "../src/index";
import type { Env } from "../src/types";

const base = "https://hub.example.org",
  CODE = "c".repeat(40);
let env: Env;
beforeEach(() => {
  env = { DB: makeDb(), CF_TOKEN: CODE };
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
async function setUp(d: Awaited<ReturnType<typeof device>>) {
  const r = await call("/v1/passkey/register", { code: CODE, ...(await d.create(await challenge({ purpose: "create", code: CODE }))) });
  expect(r.status).toBe(200);
  return cookieOf(r);
}
const signIn = async (d: Awaited<ReturnType<typeof device>>, o = {}) =>
  call("/v1/passkey/login", await d.sign(await challenge({ purpose: "login" }), o));

it("první passkey vytvoří jen držitel klíče od Cloudflare", async () => {
  const state = async () => (await (await call("/v1/overview")).json()) as any;
  expect(await state()).toMatchObject({ key: false, passkey: { ready: false, setup: true } });
  for (const code of [undefined, "", "x", CODE + "x"]) expect((await call("/v1/passkey/challenge", { purpose: "create", code })).status).toBe(403);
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
  expect((await state()).passkey).toMatchObject({ setup: false, hint: expect.stringContaining("CF_TOKEN") });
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
  expect((await call("/v1/passkey/login", await d.sign(await challenge({ purpose: "create", code: CODE })))).status).toBe(403);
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
  // Přihlášený klíčem přidá zařízení, ale trvalé přihlášení tím nezíská.
  env.WRITE_TOKEN = "w".repeat(40);
  const key = { authorization: "Bearer " + env.WRITE_TOKEN };
  const c = await device();
  const byKey = await call("/v1/passkey/register", await c.create(await challenge({ purpose: "create" }, key)), key);
  expect([byKey.status, byKey.headers.get("set-cookie")]).toEqual([200, null]);
  expect((await call("/v1/passkey/remove", { id: c.id }, key)).status).toBe(200);
  // Další zařízení přidá přihlášený bez klíče a zůstane přihlášený.
  const added = await call("/v1/passkey/register", await b.create(await challenge({ purpose: "create" }, { cookie: first })), { cookie: first });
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
