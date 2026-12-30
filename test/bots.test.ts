import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./d1-shim";
import { validateReport, applyReport } from "../src/report";
import { overview, projectDetail } from "../src/api";

const now = new Date("2026-12-28T06:07:00Z");
const m = (metric: string, value: unknown, day: unknown = "2026-12-27") => ({ metric, day, value });
const full = (unwanted: number, day?: string) => [m("bots.readers", 10, day), m("bots.useful", 5, day), m("bots.unwanted", unwanted, day), m("bots.enforce", 0, day)];
const body = (metrics: unknown) => ({
  schema: "ops-hub/report@1", project: "obchod", source: "hlidac-robotu",
  checks: [{ id: "roboti.hlidac", area: "roboti", state: "ok" }], metrics,
});

describe("metriky robotů v reportu", () => {
  it("odmítne neznámou metriku, špatný den i hodnotu", () => {
    for (const bad of [m("traffic.visits", 1), m("bots.unwanted", -1), m("bots.unwanted", "1"), m("bots.unwanted", NaN), m("bots.unwanted", 1, "27. 12."),
      m("bots.unwanted", 1, "2026-13-45"), m("bots.unwanted", 1, "2026-10-01"), m("bots.unwanted", 1, "2027-01-15"), null])
      expect(validateReport(body([bad]), now).ok, JSON.stringify(bad)).toBe(false);
    expect(validateReport(body({}), now).ok).toBe(false);
    expect(validateReport(body(Array.from({ length: 101 }, () => m("bots.unwanted", 1))), now).ok).toBe(false);
  });
  it("report bez metrik platí dál", () => {
    expect(validateReport(body(undefined), now).ok).toBe(true);
  });
});

describe("přehled robotů", () => {
  let db: D1Database;
  const send = async (metrics: unknown) => {
    const v = validateReport(body(metrics), now);
    if (!v.ok) throw new Error(v.errors.join());
    await applyReport(db, v.report, now);
  };
  beforeEach(async () => {
    db = makeDb();
    for (const id of ["obchod", "jiny"])
      await db.prepare("INSERT INTO projects (id, name, tier, updated_at) VALUES (?, ?, 'tier1', '2026-12-28')").bind(id, id).run();
  });

  it("web bez hlášení má null, jinak dny a režim podle posledního dne", async () => {
    await send([m("bots.readers", 1200), m("bots.useful", 900), m("bots.unwanted", 7900), m("bots.enforce", 0),
      m("bots.readers", 0, "2026-12-28"), m("bots.useful", 0, "2026-12-28"), m("bots.unwanted", 300, "2026-12-28"), m("bots.enforce", 1, "2026-12-28")]);
    const o = await overview(db, now);
    const by = Object.fromEntries(o.projects.map((p) => [p.id, p]));
    expect(by.jiny.bots).toBeNull();
    expect(by.obchod.bots).toEqual({
      mode: "enforce",
      days: [
        { day: "2026-12-27", readers: 1200, useful: 900, unwanted: 7900, blocked: 0, proposed: 0 },
        { day: "2026-12-28", readers: 0, useful: 0, unwanted: 300, blocked: 0, proposed: 0 },
      ],
    });
    expect(by.obchod.traffic).toBeNull();
    expect((await projectDetail(db, "obchod", now))!.bots).toEqual(by.obchod.bots);
  });
  it("opakované poslání den přepíše", async () => {
    await send(full(100));
    await send(full(250));
    const o = await overview(db, now);
    expect(o.projects.find((p) => p.id === "obchod")!.bots).toMatchObject({ mode: "monitor", days: [{ unwanted: 250 }] });
  });
  it("starší než 30 dní se neukáže", async () => {
    await send(full(100, "2026-11-28"));
    expect((await overview(db, now)).projects.find((p) => p.id === "obchod")!.bots).toBeNull();
    await send(full(100, "2026-11-29"));
    expect((await overview(db, now)).projects.find((p) => p.id === "obchod")!.bots!.days).toHaveLength(1);
  });
  it("neúplný den se neukáže, 40. den zpět se ještě přijme", async () => {
    await send([m("bots.unwanted", 7900)]);
    expect((await overview(db, now)).projects.find((p) => p.id === "obchod")!.bots).toBeNull();
    expect(validateReport(body([m("bots.unwanted", 1, "2026-11-18")]), now).ok).toBe(true);
    expect(validateReport(body([m("bots.unwanted", 1, "2026-11-17")]), now).ok).toBe(false);
  });
});
