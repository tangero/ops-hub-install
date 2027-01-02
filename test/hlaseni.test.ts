import { it, expect, beforeEach } from "vitest";
import { makeDb } from "./d1-shim";
import { validateReport, applyReport } from "../src/report";
import { handleReport } from "../src/index";
import { sha256Hex } from "../src/auth";
import { parseSummary } from "../src/security";
import { parseIndex } from "../src/advisories";
import type { ReportCheck } from "../src/types";

const time = (min: number) => new Date(Date.parse("2026-03-05T05:30Z") + min * 60_000);
const stamp = (min: number) => time(min).toISOString();
const base = { schema: "ops-hub/report@1" as const, project: "site", source: "zaloha" };
const metrics = (value = 1, day = "2026-03-04", metric = "bots.useful") => ({ value, day, metric });
const valid = (body: object, now = time(0)) => validateReport({ ...base, checks: [], ...body }, now).ok;

it.each([
  [metrics(1, "2026-02-29")],
  [metrics(1, "2026-02-31")],
  [metrics(2, "2026-03-04", "bots.enforce")],
  [metrics(0.5)],
  [metrics(Number.MAX_SAFE_INTEGER + 1)],
  [metrics(2), metrics(3)],
])("odmítne neplatný den, počet nebo dvojí údaj %j", (...items) => {
  expect(valid({ metrics: items })).toBe(false);
});
it("platí přestupný den i odlišné metriky ve stejný den", () => {
  expect(
    valid(
      { metrics: [metrics(1, "2024-02-29"), metrics(2, "2024-02-29", "bots.readers")] },
      new Date("2024-03-01T04:00Z"),
    ),
  ).toBe(true);
  expect(valid({ metrics: [metrics(1, "2026-03-06", "bots.enforce")] })).toBe(true);
});
it("odkaz pro obsluhu musí být úplný a bez přihlašovacích údajů", () => {
  const linkOK = (link: string) => valid({ checks: [{ id: "api.status", state: "ok", link }] });
  expect(linkOK("https://site.example.org/prehled?dnes=1#vysledky")).toBe(true);
  for (const s of [
    "https://",
    "https:///",
    "https://host:neplatny",
    "https://u:p@site.example.org/",
    "https://x/\ny",
    "https://x/\\b",
  ])
    expect(linkOK(s), s).toBe(false);
});
it("hlídač musí uvést skutečný den i časové pásmo u obou časů", () => {
  for (const value of ["2026-02-31T12:00Z", "2026-03-03T12:00:00", "2026-03-03 12:00Z"]) {
    expect(() =>
      parseSummary(JSON.stringify({ schema: "security-watch/summary@1", generated_at: value, repos: {} })),
    ).toThrow("generated_at");
    expect(
      parseIndex(
        { entries: [], complete: true, fixed: [], started_at: value, revision: "e".repeat(40) },
        { open: 0, hned: 0, tyden: 0 },
        "2026-03-03T13:00Z",
      ),
    ).toBeNull();
  }
});

let db: D1Database;
const token = "x".repeat(43);
beforeEach(async () => {
  db = makeDb();
  await db
    .prepare("INSERT INTO projects(id,name,active,updated_at) VALUES ('site','site.example.org',1,?)")
    .bind(stamp(-10))
    .run();
  await db
    .prepare("INSERT INTO push_tokens(project_id,token_sha256,created_at) VALUES ('site',?,?)")
    .bind(await sha256Hex(token), stamp(-10))
    .run();
});
const submit = (v: object, timeMin: number) =>
  handleReport(
    new Request("https://hub.example.org/v1/report", {
      method: "POST",
      headers: { authorization: "Bearer " + token },
      body: JSON.stringify({ ...base, sent_at: stamp(timeMin), ...v }),
    }),
    { DB: db },
    time(timeMin),
  );
const state = () =>
  db
    .prepare("SELECT check_id,state FROM checks_current ORDER BY check_id")
    .all()
    .then((r) => r.results);
const job = "zaloha.ulozeni:db";
const send = (n: number, checks: ReportCheck[]) => applyReport(db, { ...base, sent_at: stamp(n), checks }, time(n));
it("samostatný čerstvý výsledek ve zprávě nepřenese i staré zotavení vedle něj", async () => {
  await send(1, [{ id: job, state: "fail" }]);
  expect(await send(6, [{ id: job, state: "fail" }])).toEqual({ written: 0, transitions: 0 });
  await send(8, [{ id: "kopie", state: "ok" }]);
  await send(12, [
    { id: job, state: "ok", observed_at: stamp(4) },
    { id: "kopie", state: "fail", observed_at: stamp(12) },
  ]);
  expect(await state()).toEqual([
    { check_id: "kopie", state: "fail" },
    { check_id: job, state: "fail" },
  ]);
  expect(await db.prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NULL").first()).toEqual({ n: 2 });
  // Měření z 9. minuty je novější než poslední stav této kontroly v 6. minutě.
  await send(13, [
    { id: job, state: "ok", observed_at: stamp(9) },
    { id: "kopie", state: "fail", observed_at: stamp(13) },
  ]);
  expect(await state()).toEqual([
    { check_id: "kopie", state: "fail" },
    { check_id: job, state: "ok" },
  ]);
  expect(await db.prepare("SELECT closed_at FROM alerts WHERE check_id=?").bind(job).first()).toEqual({
    closed_at: stamp(13),
  });
});
it("cizí zdroj nesmí potvrdit zotavení a spor vrátí zpět i ostatní položky a metriky", async () => {
  expect((await submit({ checks: [{ id: job, state: "fail" }] }, 1)).status).toBe(202);
  const mismatch = await submit(
    {
      source: "dodatecny",
      checks: [
        { id: "kopie", state: "ok" },
        { id: job, state: "ok" },
      ],
      metrics: [metrics()],
    },
    2,
  );
  expect(mismatch.status).toBe(409);
  expect(await state()).toEqual([{ check_id: job, state: "fail" }]);
  expect(await db.prepare("SELECT count(*) n FROM metric_daily").first()).toEqual({ n: 0 });
  expect((await submit({ checks: [{ id: job, state: "ok" }] }, 3)).status).toBe(202);
  expect(await state()).toEqual([{ check_id: job, state: "ok" }]);
});
it.each(["výměna", "pauza", "vyřazení"])("změna po načtení hlavičky, před zápisem, %s", async (mode) => {
  const batch = db.batch.bind(db);
  let ran = false;
  db.batch = async (statements) => {
    if (!ran) {
      ran = true;
      if (mode === "výměna")
        await db
          .prepare("UPDATE push_tokens SET token_sha256=?")
          .bind(await sha256Hex("n".repeat(43)))
          .run();
      else if (mode === "pauza") await db.prepare("UPDATE projects SET active=0").run();
      else await db.prepare("INSERT INTO retired_projects(project_id,retired_at) VALUES('site',?)").bind(stamp(2)).run();
    }
    return batch(statements);
  };
  const result = await submit({ checks: [{ id: job, state: "ok" }], metrics: [metrics()] }, 2);
  expect(ran).toBe(true);
  expect(result.status).toBe(mode === "pauza" ? 404 : 401);
  expect(await state()).toEqual([]);
  expect(await db.prepare("SELECT count(*) n FROM metric_daily").first()).toEqual({ n: 0 });
  expect(await db.prepare("SELECT count(*) n FROM sources").first()).toEqual({ n: 0 });
});

it("vlastní jména webu jsou platná i vedle kontrol hubu a denních metrik", async () => {
  const ids = ["ai-kvalita", "web.build", "security-headers", "domain-check", "billing.stripe", "traffic.feed",
    "zaloha.hotova", "billing.vercel", "billing.cloudflare"];
  const checks = ids.map((id) => ({ id, state: "ok" }));
  expect((await submit({ checks, metrics: [metrics(7)] }, 1)).status).toBe(202);
  expect((await state()).map((c) => c.check_id)).toEqual([...ids].sort());
  expect(await db.prepare("SELECT value FROM metric_daily").first()).toEqual({ value: 7 });
  for (const id of ["web.uptime", "web.health", "security.alerts", "security.triage", "security.waiting", "traffic.visits",
    "gsc.search", "ai.roboti", "ambersight.summary", "billing.actions", "billing.railway", "hub.billing.cloudflare", "hub.billing.vercel", "domain.expires",
    "cf.cost", "cf.crons:test", "guard.policy", "hub.expiry:ai", "hub:test", "finding:12", "zaloha:silent"]) {
    expect(valid({ checks: [{ id, state: "ok" }] }), id).toBe(false);
  }
});

it("různé kontroly ze stejné sekundy přijme, opakování nezmění výsledek ani počty", async () => {
  const sent_at = stamp(1).replace(".000Z", "Z");
  const part = (id: string, value: number, arrival: number) =>
    submit({ sent_at, checks: [{ id, state: value === 1 ? "ok" : "fail" }], metrics: [metrics(value)] }, arrival);
  expect((await part("zaloha.db", 1, 1)).status).toBe(202);
  expect((await part("zaloha.soubory", 2, 2)).status).toBe(202);
  await part("zaloha.soubory", 1, 3);
  await part("zaloha.db", 2, 4);
  expect(await state()).toEqual([
    { check_id: "zaloha.db", state: "ok" },
    { check_id: "zaloha.soubory", state: "fail" },
  ]);
  expect(await db.prepare("SELECT value FROM metric_daily").first()).toEqual({ value: 1 });
  expect(await db.prepare("SELECT count(*) n FROM check_events").first()).toEqual({ n: 2 });
  expect(await db.prepare("SELECT check_id FROM alerts WHERE closed_at IS NULL").first()).toEqual({ check_id: "zaloha.soubory" });
});

it("čas společného vzorku chrání i kontrolu se stejným stavem z druhé části zprávy", async () => {
  await send(1, [{ id: job, state: "fail" }]);
  await send(6, [{ id: "kopie", state: "ok" }]);
  await send(6, [{ id: job, state: "fail" }]);
  await send(6, [{ id: job, state: "ok" }]);
  await send(9, [{ id: job, state: "ok", observed_at: stamp(5) }, { id: "kopie", state: "ok", observed_at: stamp(9) }]);
  expect(await state()).toContainEqual({ check_id: job, state: "fail" });
  await send(10, [{ id: job, state: "ok", observed_at: stamp(10) }]);
  expect(await state()).toContainEqual({ check_id: job, state: "ok" });
});

it("při stejném explicitním čase neztratí novou kontrolu a neuzná rozpornou kopii", async () => {
  const observed_at = stamp(1);
  await send(1, [{ id: job, observed_at, state: "fail" }]);
  await send(2, [{ id: job, observed_at, state: "ok" }, { id: "kopie", observed_at, state: "fail" }]);
  expect(await state()).toEqual([{ check_id: "kopie", state: "fail" }, { check_id: job, state: "fail" }]);
});
