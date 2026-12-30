import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./d1-shim";
import { validateReport, applyReport, REWRITE_AFTER_MS } from "../src/report";
import { pendingNotifications } from "../src/alerts";

const base = { schema: "ops-hub/report@1", project: "web-a", source: "api-cron" };
const t0 = new Date("2026-12-15T06:00:00Z");
const plus = (ms: number) => new Date(t0.getTime() + ms);

describe("validateReport", () => {
  it("přijme platný report", () => {
    const v = validateReport({ ...base, checks: [{ id: "api.health", state: "ok", value: 182, unit: "ms" }] });
    expect(v.ok).toBe(true);
  });
  it("odmítne špatné schema, stav, odkaz, duplicitu a vyhrazené id", () => {
    const v = validateReport({
      ...base, schema: "x",
      checks: [
        { id: "a", state: "red" },
        { id: "b", state: "ok", link: "javascript:alert(1)" },
        { id: "c", state: "ok" }, { id: "c", state: "ok" },
        { id: "api-cron:silent", state: "ok" },
      ],
    });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.errors.join("\n")).toMatch(/schema[\s\S]*state[\s\S]*link[\s\S]*vyhrazeno[\s\S]*duplicitní/);
  });
  it("odmítne víc než 100 kontrol", () => {
    const checks = Array.from({ length: 101 }, (_, i) => ({ id: `c${i}`, state: "ok" }));
    expect(validateReport({ ...base, checks }).ok).toBe(false);
  });
});

describe("applyReport", () => {
  let db: D1Database;
  beforeEach(() => { db = makeDb(); });
  const send = async (state: string, at: Date, message?: string) => {
    const v = validateReport({ ...base, checks: [{ id: "api.health", state, message }] });
    if (!v.ok) throw new Error(v.errors.join());
    return applyReport(db, v.report, at);
  };

  it("zapisuje jen při změně stavu nebo po 6 h", async () => {
    expect(await send("ok", t0)).toEqual({ written: 1, transitions: 1 });
    expect(await send("ok", plus(15 * 60_000))).toEqual({ written: 0, transitions: 0 });
    expect(await send("ok", plus(REWRITE_AFTER_MS))).toEqual({ written: 1, transitions: 0 });
    expect(await send("warn", plus(REWRITE_AFTER_MS + 1))).toEqual({ written: 1, transitions: 1 });
    const src = await db.prepare("SELECT last_seen_at FROM sources").first<{ last_seen_at: string }>();
    expect(src?.last_seen_at).toBe(plus(REWRITE_AFTER_MS + 1).toISOString());
  });

  it("fail otevře jeden alert, návrat do ok ho zavře", async () => {
    await send("ok", t0);
    await send("fail", plus(1000), "D1 neodpovídá");
    await send("fail", plus(1500), "D1 neodpovídá");
    const open = await db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE closed_at IS NULL").first<{ n: number }>();
    expect(open?.n).toBe(1);
    const n1 = await pendingNotifications(db, plus(2000));
    expect(n1.map((n) => n.kind)).toEqual(["open"]);
    expect(n1[0].text).toContain("D1 neodpovídá");
    await db.prepare("UPDATE alerts SET last_notified_at = ?").bind(plus(2000).toISOString()).run();
    await send("ok", plus(3000));
    const closed = await db.prepare("SELECT closed_at FROM alerts").first<{ closed_at: string }>();
    expect(closed?.closed_at).toBe(plus(3000).toISOString());
    expect((await pendingNotifications(db, plus(4000))).map((n) => n.kind)).toEqual(["close"]);
    const ev = await db.prepare("SELECT COUNT(*) AS n FROM check_events").first<{ n: number }>();
    expect(ev?.n).toBe(3); // null→ok, ok→fail, fail→ok
  });

  it("připomene trvající alert po 24 h a respektuje ztlumení", async () => {
    await send("fail", t0);
    await db.prepare("UPDATE alerts SET last_notified_at = ?").bind(t0.toISOString()).run();
    expect(await pendingNotifications(db, plus(3600_000))).toEqual([]);
    expect((await pendingNotifications(db, plus(25 * 3600_000))).map((n) => n.kind)).toEqual(["remind"]);
    await db.prepare("UPDATE alerts SET muted_until = ?").bind(plus(48 * 3600_000).toISOString()).run();
    expect(await pendingNotifications(db, plus(25 * 3600_000))).toEqual([]);
  });
});

import { buildEmail } from "../src/alerts";
describe("buildEmail", () => {
  it("shrne novinky do předmětu a escapuje text z projektů", () => {
    const e = buildEmail([
      { alertId: 1, kind: "open", text: "🔴 web · api: <script>x</script>" },
      { alertId: 2, kind: "close", text: "✅ web · db je zase v pořádku" },
    ], "https://hub.example/");
    expect(e.subject).toBe("ops-hub: 1 nový problém, 1 vyřešeno");
    expect(e.html).toContain("&lt;script&gt;");
    expect(e.html).not.toContain("<script>");
    expect(e.html).toContain('href="https://hub.example/"');
  });
});
