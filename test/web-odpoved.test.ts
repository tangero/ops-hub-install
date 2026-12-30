import { it, expect, vi, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { parseInventory, parseSites, syncRegistry } from "../src/registry";
import { healthCheck, uptimeCheck, runWebConnector } from "../src/web";

afterEach(() => vi.unstubAllGlobals());
const start = "https://example.org/cil";
const at = (min: number) => new Date(Date.parse("2026-12-30T06:00:00Z") + min * 60000);
const response = (status: number, body: unknown) => ({ status, ms: 14, text: JSON.stringify(body) });
const site = async (health = false) => {
  const db = makeDb();
  await syncRegistry(
    db,
    parseSites(
      JSON.stringify({
        weby: [
          { id: "a", name: "example.org", url: start, ...(health ? { health_url: "https://example.org/stav" } : {}) },
        ],
      }),
    ),
    at(0),
  );
  return db;
};

it.each([301, 302, 304, 307, 308])(
  "HTTP %s samo o sobě nepotvrdí návštěvu sledované stránky ani kontrolu zdraví",
  (status) => {
    const r = response(status, { status: "ok" });
    expect(uptimeCheck(start, r).state).toBe("unknown");
    expect(healthCheck(start, r).state).toBe("unknown");
  },
);
it("platný alias a lomítko načte, nepřevezme odpověď přihlášení nebo jiného webu jako zotavení", async () => {
  const db = await site();
  let redirect = "";
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requested.push(url);
    if (init.redirect !== "manual")
      return new Response(redirect ? "přihlášení" : null, { status: redirect ? 200 : 502 });
    if (url !== start) return new Response("cílová stránka");
    if (!redirect) return new Response(null, { status: 502 });
    return new Response(null, { status: 301, headers: { Location: redirect } });
  });
  const state = async (min: number) => {
    requested.length = 0;
    await runWebConnector(db, at(min));
    return db.prepare("SELECT state,message FROM checks_current WHERE check_id='web.uptime'").first();
  };
  const open = () => db.prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NULL").first();
  expect(await state(0)).toMatchObject({ state: "fail" });
  expect(requested).toEqual([start, start]);
  let min = 0;
  for (const url of [
    "/login?secret=neschovavat",
    "https://jinde.example.org/cil",
    "http://example.org/cil",
    "https://www.example.org:456/cil",
    "https://www.example.org/cilx",
    "https://uzivatel:www@example.org/cil",
    "/cil",
  ]) {
    redirect = url;
    expect(await state((min += 15))).toMatchObject({ state: "unknown", message: expect.stringMatching(/HTTP 301/) });
    expect(requested).toEqual([start]);
    expect(await open()).toEqual({ n: 1 });
  }
  redirect = "https://www.example.org/cil/";
  expect(await state((min += 15))).toMatchObject({ state: "ok" });
  expect(requested).toEqual([start, redirect]);
  expect(await open()).toEqual({ n: 0 });
  expect(JSON.stringify((await db.prepare("SELECT * FROM check_events").all()).results)).not.toContain("neschovavat");
});
it("při střídání www a domény skončí bez opakování a odečte stav cílové kontroly", async () => {
  const db = await site(true);
  let calls = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls++;
    const u = new URL(url);
    if (init.redirect !== "manual") return Response.json({ status: "ok" });
    if (u.hostname === "www.example.org" && u.pathname === "/stav")
      return Response.json({ status: "fail", alerts: ["Úloha se zpozdila"] });
    u.hostname = u.hostname.startsWith("www.") ? "example.org" : "www.example.org";
    return new Response(null, { status: 302, headers: { Location: u.href } });
  });
  await runWebConnector(db, at(0));
  expect(calls).toBe(4);
  expect((await db.prepare("SELECT check_id,state FROM checks_current ORDER BY check_id").all()).results).toEqual([
    { check_id: "web.health", state: "fail" },
    { check_id: "web.uptime", state: "unknown" },
  ]);
});

it("úspěšný stav s uvedenými potížemi nepotlačí problém ani nepředá vložený klíč", () => {
  for (const alerts of [["D1 neodpovídá"], [{ cause: "CRON" }], "chyba", {}])
    expect(healthCheck(start, response(200, { status: "ok", alerts })).state).not.toBe("ok");
  expect(healthCheck(start, response(200, { status: "warn", issues: [] })).state).toBe("warn");
  expect(healthCheck(start, response(200, { status: "OK", issues: [], alerts: [] })).state).toBe("ok");
  expect(healthCheck(start, response(200, { status: "up", alerts: [], issues: ["chyba"] })).state).toBe("warn");
  const message = healthCheck(
    start,
    response(200, {
      status: "down",
      issues: [
        "API: Bearer neposilej",
        "https://example.org/podpis?token=neposilej",
        "nikdo@example.org",
        "token=neposilej",
        "chyba\u001b[0m",
      ],
    }),
  );
  expect(message.state).toBe("fail");
  expect(message.message).not.toMatch(/neposilej|nikdo|example\.org|\x1b/);
});
it("registr odmítne neúplnou adresu i přihlašovací údaje a nepromění popisek v adresu", () => {
  for (const url of [
    "https://uzivatel:heslo@example.org/",
    "https://example.org/ schuze",
    "",
    "https:///example.org/",
    "https://example.org/#oddil",
  ]) {
    expect(() => parseInventory(JSON.stringify({ tier1: [{ name: "example.org", ops: { url } }] }))).toThrow();
    expect(() => parseSites(JSON.stringify({ weby: [{ name: "example.org", url }] }))).toThrow();
  }
  expect(() => parseInventory("tier1:\n  - name: 'uzivatel@demo.example.org'")).toThrow();
  expect(parseInventory("tier1:\n  - name: Bez adresy")[0].url).toBeNull();
});

it("z kořene ověří jazykovou stránku stejného hostitele, ani po opakování nehlásí ticho", async () => {
  const { checkSilence } = await import("../src/silence");
  const db = makeDb();
  await syncRegistry(db, parseSites("weby:\n - { name: example.org, id: web }"), at(0));
  const requests: string[] = [];
  let target = "/cs/";
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(url);
    return url === "https://example.org/"
      ? new Response(null, { status: 302, headers: { location: target } })
      : new Response("česká verze");
  });
  const read = async (min: number) => {
    await runWebConnector(db, at(min));
    await checkSilence(db, at(min));
    return db.prepare("SELECT state FROM checks_current WHERE check_id='web.uptime'").first();
  };
  for (const n of [0, 15]) expect(await read(n)).toEqual({ state: "ok" });
  expect(requests.filter((r) => r.endsWith("/cs/"))).toHaveLength(2);
  target = "/prihlaseni";
  for (const n of [30, 45]) expect(await read(n)).toEqual({ state: "unknown" });
  expect(requests.some((r) => r.endsWith(target))).toBe(false);
  expect(await db.prepare("SELECT failures FROM sources WHERE source='hub-web'").first()).toEqual({ failures: 0 });
  expect(await db.prepare("SELECT count(*) n FROM alerts").first()).toEqual({ n: 0 });
});

it("jazykový přechod nepřenáší parametry, nemění hostitele ani adresu kontroly zdraví", async () => {
  const { measureAddress } = await import("../src/web-probe");
  for (const [url, health, to] of [
    ["https://example.org/?test=1", false, "/en/?test=1"],
    ["https://example.org/", false, "https://www.example.org/en/"],
    ["https://example.org/", true, "/cs/"],
    ["https://example.org/", false, "/login"],
    ["https://example.org/", false, "/fr/login"],
  ] as const) {
    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: to } }));
    vi.stubGlobal("fetch", fetch);
    const result = await measureAddress(url, health);
    expect(result.check.state).toBe("unknown");
    expect(fetch).toHaveBeenCalledTimes(1);
  }
});
