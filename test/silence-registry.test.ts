import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./d1-shim";
import { checkSilence } from "../src/silence";
import { parseInventory, syncRegistry } from "../src/registry";

const t0 = new Date("2026-12-15T06:00:00Z");
const plus = (min: number) => new Date(t0.getTime() + min * 60_000);

const INV = `
tier1:
  - name: web-a.com
    repo: web-a
    ops:
      id: web-a
      level: 2
      admin_url: https://web-a.com/admin/
      sources:
        - { id: api-cron, interval_min: 15 }
      gsc_property: sc-domain:web-a.com
      ga4_property: "123456789"
  - name: web-b.cz
    repo: web-b
railway_projects:
  - name: bez-ops
  - name: web-c.cz
    ops: { level: 0 }
retired:
  - name: stary-web.cz
    ops: { level: 1 }
`;

describe("parseInventory", () => {
  it("bere tier1 a jinde jen položky s ops, retired ignoruje", () => {
    const p = parseInventory(INV);
    expect(p.map((x) => x.id)).toEqual(["web-a", "web-b", "web-c"]);
    expect(p[0]).toMatchObject({ level: 2, sources: [{ id: "api-cron", interval_min: 15 }], ga4_property: "123456789" });
    expect(p[1]).toMatchObject({ level: 0, url: "https://web-b.cz/", sources: [] });
  });
  it("odmítne duplicitní id a zdroj bez intervalu", () => {
    expect(() => parseInventory("tier1:\n  - name: a.cz\n  - name: a.cz\n")).toThrow(/duplicitní/);
    expect(() => parseInventory("tier1:\n  - name: a.cz\n    ops: { sources: [{ id: x }] }\n")).toThrow(/interval_min/);
  });
});

describe("checkSilence", () => {
  let db: D1Database;
  beforeEach(async () => {
    db = makeDb();
    await syncRegistry(db, parseInventory(INV), t0);
  });
  const silent = () =>
    db.prepare("SELECT state FROM checks_current WHERE check_id = 'api-cron:silent'").first<{ state: string }>();

  it("zdroj bez reportu je unknown, po tichu fail s alertem, po reportu ok", async () => {
    await checkSilence(db, t0);
    expect((await silent())?.state).toBe("unknown");
    await db.prepare("UPDATE sources SET last_seen_at = ?").bind(t0.toISOString()).run();
    expect(await checkSilence(db, plus(20))).toBe(1);
    expect((await silent())?.state).toBe("ok");
    expect(await checkSilence(db, plus(25))).toBe(0); // beze změny se nezapisuje
    await checkSilence(db, plus(31));
    expect((await silent())?.state).toBe("fail");
    expect((await db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE closed_at IS NULL").first<{ n: number }>())?.n).toBe(1);
  });

  it("deaktivovaný projekt ticho nehlásí a zdroje mu zůstanou", async () => {
    await db.prepare("UPDATE sources SET last_seen_at = ?").bind(t0.toISOString()).run();
    await syncRegistry(db, parseInventory("tier1:\n  - name: web-b.cz\n"), t0);
    expect(await checkSilence(db, plus(100))).toBe(0);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM sources").first<{ n: number }>())?.n).toBe(1);
  });
});
