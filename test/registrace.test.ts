import { afterEach, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { parseSites, syncRegistry } from "../src/registry";
import { activeFindings } from "../src/findings";
import { bootstrap, runDomains } from "../src/domains";
import { handleScheduled } from "../src/index";
import { checkSilence } from "../src/silence";
import { runtime, Reply } from "./runtime";
import { monitoring } from "../src/health";

afterEach(() => vi.unstubAllGlobals());
const at = (min: number) => new Date(Date.parse("2026-12-30T06:00:00Z") + min * 60_000);
const day = 1440;
const listed = () =>
  Response.json({
    services: [
      [["cz", "sk"], ["https://a.example.org/rdap/"]],
      [["com"], ["https://b.example.org/rdap/"]],
      [["de"], ["https://c.example.org/"]],
    ],
  });
const response = (ldhName: string, days = 180) =>
  Response.json({
    objectClassName: "domain",
    ldhName,
    events: [{ eventAction: "expiration", eventDate: at(days * day).toISOString() }],
  });
const sites = (domains: string[]) =>
  "weby:\n" + domains.map((domain, i) => "  - name: " + domain + "\n    id: web-" + i + "\n").join("");
async function example(
  domains: string[],
  provider: (name: string, request: number) => Response = (name) => response(name),
) {
  const db = makeDb();
  await syncRegistry(db, parseSites(sites(domains)), at(0));
  const read: string[] = [];
  const request = vi.fn().mockImplementation((input: string) => {
    if (input === bootstrap) return listed();
    if (!input.includes(".example.org/")) return new Response("OK");
    const domain = input.split("/").at(-1)!;
    read.push(domain);
    return provider(domain, read.length);
  });
  vi.stubGlobal("fetch", request);
  return { db, read, request };
}

it("rozdělí dotazy podle hostitele registru, sdílí registraci a při čekání nesimuluje poruchu", async () => {
  const names = Array.from({ length: 11 }, (_, i) => "web" + i + (i < 6 ? ".cz" : ".sk"));
  const domains = [...names, "www.web0.cz", "one.com", "two.com", "three.com"];
  const { db, read, request } = await example(domains);
  const env = { DB: db, DOMAINS_ENABLED: "1" };
  await handleScheduled(env, at(0), sites(domains));
  expect(read.filter((d) => !d.endsWith(".com"))).toHaveLength(4);
  expect(read.filter((d) => d.endsWith(".com"))).toHaveLength(3);
  expect((await monitoring(env, at(0))).items.find((x) => x.id === "domains")).toMatchObject({
    state: "partial",
    message: expect.stringMatching(/frontě/),
    first_result: "partial",
  });
  expect(await activeFindings(db)).toHaveLength(0);
  await handleScheduled(env, at(15), sites(domains));
  expect(read).toHaveLength(11);
  await handleScheduled(env, at(30), sites(domains));
  expect(read).toHaveLength(14);
  expect(new Set(read).size).toBe(14);
  expect((await monitoring(env, at(30))).items.find((x) => x.id === "domains")).toMatchObject({
    state: "ok",
    measured: 15,
    missing: [],
  });
  request.mockClear();
  expect(await runDomains(db, at(45), false)).toBeNull();
  expect(request).not.toHaveBeenCalled();
  await runDomains(db, at(7 * day), false);
  expect(read.length).toBe(21);
});

it("společná hranice osmi dotazů platí i při souběhu ruční kontroly a cronu", async () => {
  const domains = Array.from({ length: 4 }, (_, i) => [
    "web" + i + ".cz",
    "web" + i + ".com",
    "web" + i + ".de",
  ]).flat();
  const { db, read, request } = await example(domains);
  await Promise.all([runDomains(db, at(0)), runDomains(db, at(0), false)]);
  expect(read).toHaveLength(8);
  expect(request).toHaveBeenCalledTimes(9);
  await runDomains(db, at(1), true);
  expect(read).toHaveLength(8);
  await runDomains(db, at(15), false);
  expect(read).toHaveLength(12);
});

it.each([
  [429, "7200"],
  [503, at(120).toUTCString()],
] as const)(
  "při HTTP %i zastaví ostatní dotazy na tentýž registr a dodrží čas dalšího pokusu i ručně",
  async (status, retry) => {
    const { db, read } = await example(["prvni.cz", "druhy.sk", "treti.com"], (name, i) =>
      name.endsWith(".com") || i > 2
        ? response(name)
        : new Response("nezobrazovat", { status, headers: { "retry-after": retry } }),
    );
    await runDomains(db, at(0), false);
    expect(read.filter((n) => !n.endsWith(".com"))).toHaveLength(1);
    expect(read).toContain("treti.com");
    expect(await db.prepare("SELECT count(*) n FROM sources WHERE last_error IS NOT NULL").first()).toEqual({ n: 1 });
    expect(JSON.stringify(await monitoring({ DB: db, DOMAINS_ENABLED: "1" }, at(0)))).not.toContain("nezobrazovat");
    for (const m of [15, 30, 60, 90]) await runDomains(db, at(m), m === 30);
    expect(read.filter((n) => !n.endsWith(".com"))).toHaveLength(1);
    await runDomains(db, at(120), false);
    expect(read.filter((n) => !n.endsWith(".com"))).toHaveLength(3);
    expect(await db.prepare("SELECT count(*) n FROM sources WHERE last_error IS NULL").first()).toEqual({ n: 3 });
  },
);
it("blížící se konec ověří každý den a mezerou v měření neuzavře nález", async () => {
  const { db, read } = await example(["www.web.cz", "blog.web.cz"], (name, i) =>
    i === 4 ? new Response(null, { status: 502 }) : response(name, i < 4 ? 31 : 390),
  );
  await runDomains(db, at(0), false);
  await runDomains(db, at(day), false);
  expect((await activeFindings(db)).map((f) => f.severity)).toEqual(["warn", "warn"]);
  await runDomains(db, at(17 * day), false);
  expect((await activeFindings(db)).map((f) => f.severity)).toEqual(["fail", "fail"]);
  await runDomains(db, at(18 * day), false);
  expect((await activeFindings(db)).every((f) => !!f.gap_since)).toBe(true);
  await runDomains(db, at(18 * day + 45), false);
  expect(read).toHaveLength(4);
  await runDomains(db, at(18 * day + 60), false);
  expect(await activeFindings(db)).toHaveLength(0);
  await runDomains(db, at(19 * day), false);
  expect(read).toHaveLength(5);
  expect(
    await db.prepare("SELECT count(*) n FROM check_events WHERE to_state='ok' AND from_state='unknown'").first(),
  ).toEqual({ n: 2 });
});
it("pokusy po chybě od sebe vzdaluje, chybějící veřejnou registraci dál nezkouší každou hodinu", async () => {
  const { db, read } = await example(["first.cz", "second.cz", "example.pages.dev", "example.net"], (d) =>
    d === "first.cz" ? new Response(null, { status: 502 }) : response(d),
  );
  for (const [m, n] of [
    [0, 2],
    [15, 2],
    [60, 3],
    [120, 3],
    [419, 3],
    [420, 4],
    [421, 4],
    [day + 419, 4],
    [day + 420, 5],
  ]) {
    await runDomains(db, at(m), false);
    expect(read).toHaveLength(n);
  }
  expect((await db.prepare("SELECT project_id,failures FROM sources WHERE failures>0").all()).results).toEqual([
    { project_id: "web-0", failures: 4 },
  ]);
});
it("při nedostupnosti IANA zachová upozornění a brzdí i přístup k seznamu", async () => {
  const { db, request } = await example(["first.cz"], (d) => response(d, 12));
  await runDomains(db, at(0), false);
  request.mockClear();
  request.mockImplementationOnce(() => new Response(null, { status: 429, headers: { "Retry-After": "10800" } }));
  await expect(runDomains(db, at(day), false)).rejects.toThrow("IANA");
  await runDomains(db, at(day + 60));
  expect(request).toHaveBeenCalledTimes(1);
  expect(await activeFindings(db)).toHaveLength(1);
  await runDomains(db, at(day + 180), false);
  expect(request).toHaveBeenCalledTimes(3);
  expect((await activeFindings(db))[0].gap_since).toBeNull();
});

it("web u poskytovatele hostingu bez vlastní registrace nevytvoří po dvou týdnech falešný poplach", async () => {
  const { db, request } = await example(["priklad.pages.dev"]);
  for (const m of [0, 7 * day, 14 * day]) {
    await runDomains(db, at(m), false);
    await checkSilence(db, at(m));
  }
  expect(request).not.toHaveBeenCalled();
  expect(await activeFindings(db)).toHaveLength(0);
  expect((await monitoring({ DB: db, DOMAINS_ENABLED: "1" }, at(14 * day))).sources).toMatchObject([
    { state: "partial", last_ok_at: null, failures: 0, missing: expect.stringMatching(/samostatnou/) },
  ]);
});

it("v runtime Workers čte RDAP po dávkách i při opožděném spuštění cronu, bez přenosu klíče a kontaktů", async () => {
  const names = Array.from({ length: 6 }, (_, i) => "w" + i + ".cz");
  const read: string[] = [];
  const unknown: string[] = [];
  await runtime(
    "src/index.ts",
    { DOMAINS_ENABLED: "1", REGISTRY_PATH: "inventory.yml", REGISTRY_REPO: "owner/watch" },
    async (req) => {
      const u = new URL(req.url);
      if (u.hostname === "api.github.com")
        return new Reply("tier1:\n" + names.map((d) => "  - name: " + d + "\n").join(""));
      if (req.method !== "GET" || req.headers.has("authorization")) unknown.push("oprávnění");
      if (names.includes(u.hostname)) return new Reply("OK");
      if (u.href === bootstrap) return Reply.json({ services: [[["cz"], ["https://a.example.org/rdap/"]]] });
      const domain = u.pathname.split("/").at(-1)!;
      if (u.hostname === "a.example.org" && names.includes(domain)) {
        read.push(domain);
        return Reply.json({
          objectClassName: "domain",
          ldhName: domain,
          entities: ["cizi@example.org"],
          events: [{ eventAction: "expiration", eventDate: new Date(Date.now() + 180 * 86400_000).toISOString() }],
        });
      }
      unknown.push("cizí adresa");
      return new Reply(null, { status: 404 });
    },
    async (mf, db) => {
      const worker = await mf.getWorker();
      const tick = async () => expect((await worker.scheduled({ cron: "*/15 * * * *" })).outcome).toBe("ok");
      await tick();
      expect(read).toHaveLength(4);
      await tick();
      expect(read).toHaveLength(4);
      await db.prepare("UPDATE rdap_windows SET not_before='2000-01-01T00:00:00.000Z'").run();
      await tick();
      expect(read.sort()).toEqual(names);
      const env = { DB: db, DOMAINS_ENABLED: "1" };
      const result = await monitoring(env);
      expect(result.items.find((x) => x.id === "domains")).toMatchObject({
        state: "ok",
        first_result: "partial",
        measured: 6,
      });
      expect(JSON.stringify(result)).not.toContain("cizi@example.org");
      expect(unknown).toEqual([]);
    },
  );
}, 20000);

it("doména s platnou odpovědí bez data expirace nezpůsobí poplach, vadná odpověď zůstane chybou", async () => {
  const { db } = await example(["first.cz", "second.cz"], name =>
    Response.json({ objectClassName: "domain", ldhName: name === "first.cz" ? name : "jina.cz", events: [] }));
  for (const n of [0, 7 * day]) {
    await runDomains(db, at(n), false);
    await checkSilence(db, at(n));
  }
  expect((await db.prepare("SELECT project_id,failures,last_ok_at FROM sources ORDER BY project_id").all()).results).toEqual([
    { project_id: "web-0", failures: 0, last_ok_at: null },
    { project_id: "web-1", failures: 2, last_ok_at: null },
  ]);
  expect((await db.prepare("SELECT project_id FROM alerts WHERE closed_at IS NULL").all()).results).toEqual([{ project_id: "web-1" }]);
});

it.each(["IANA", "RDAP"])("dlouhé čekání určené %s nezpůsobí ticho ani předčasný pokus", async (who) => {
  const wait = () => new Response(null, { status: 429, headers: { "Retry-After": "86400" } });
  const { db, request, read } = await example(["first.cz"], (name, i) => who === "RDAP" && i === 1 ? wait() : response(name));
  if (who === "IANA") {
    request.mockImplementationOnce(wait);
    await expect(runDomains(db, at(0), false)).rejects.toThrow("IANA");
  } else await runDomains(db, at(0), false);
  for (const n of [135, day - 1]) {
    await runDomains(db, at(n), n === 135);
    await checkSilence(db, at(n));
    expect(await db.prepare("SELECT count(*) n FROM alerts").first()).toEqual({ n: 0 });
  }
  expect(await db.prepare("SELECT interval_min,last_seen_at,failures FROM sources").first())
    .toEqual({ interval_min: day, last_seen_at: at(0).toISOString(), failures: 1 });
  expect(read).toHaveLength(who === "RDAP" ? 1 : 0);
  await runDomains(db, at(day), false);
  expect(read).toHaveLength(who === "RDAP" ? 2 : 1);
  expect(await db.prepare("SELECT interval_min,failures FROM sources").first()).toEqual({ interval_min: 7 * day, failures: 0 });
});

it("odklad registru prodlouží čekání i dalším webům téhož registru bez přepsání času jejich měření", async () => {
  const { db, read } = await example(["first.cz", "second.sk", "third.com"], (name, i) =>
    i <= 3 ? new Response(null, { status: 502 })
    : i === 4 ? new Response(null, { status: 503, headers: { "Retry-After": at(day + 60).toUTCString() } })
    : response(name));
  await runDomains(db, at(0), false);
  await runDomains(db, at(60), false);
  expect(read).toEqual(["first.cz", "second.sk", "third.com", "first.cz", "third.com"]);
  await checkSilence(db, at(195));
  expect(await db.prepare("SELECT state FROM checks_current WHERE project_id='web-1' AND check_id='hub-domains:silent'").first())
    .toEqual({ state: "unknown" });
  expect(await db.prepare("SELECT interval_min,last_seen_at FROM sources WHERE project_id='web-1'").first())
    .toEqual({ interval_min: day + 60, last_seen_at: at(0).toISOString() });
  await runDomains(db, at(day + 60), false);
  expect(read.filter(d => d === "second.sk")).toHaveLength(2);
});

it("posune interval nahoru na celé minuty a zachová delší odstup při opakovaném neúspěchu", async () => {
  const { db, read } = await example(["first.cz"], () =>
    new Response(null, { status: 429, headers: { "Retry-After": "3601" } }));
  await runDomains(db, at(0), false);
  await runDomains(db, at(60), false);
  expect(read).toHaveLength(1);
  expect(await db.prepare("SELECT interval_min FROM sources").first()).toEqual({ interval_min: 61 });
  await runDomains(db, at(61), false);
  expect(read).toHaveLength(2);
  expect(await db.prepare("SELECT interval_min FROM sources").first()).toEqual({ interval_min: 360 });
});
