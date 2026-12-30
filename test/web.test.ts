import { describe, it, expect, afterEach, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { healthCheck, uptimeCheck, runWebConnector } from "../src/web";
import { parseInventory, syncRegistry } from "../src/registry";

afterEach(() => vi.unstubAllGlobals());
const res = (status: number, body: unknown) => ({ status, ms: 5, text: typeof body === "string" ? body : JSON.stringify(body) });

describe("vyhodnocení", () => {
  it("dostupnost: 200 ok, 404 a chyba sítě fail", () => {
    expect(uptimeCheck("https://a/", res(200, "")).state).toBe("ok");
    expect(uptimeCheck("https://a/", res(404, "")).state).toBe("fail");
    expect(uptimeCheck("https://a/", { error: "DNS" })).toMatchObject({ state: "fail", message: "nedostupný: DNS" });
  });
  it("zdraví: různé tvary odpovědi", () => {
    expect(healthCheck("https://a/", res(200, { status: "degraded", alerts: ["22 ručně"] }))).toMatchObject({ state: "warn", message: "22 ručně" });
    expect(healthCheck("https://a/", res(200, { status: "healthy", issues: [] })).state).toBe("ok");
    expect(healthCheck("https://a/", res(200, { status: "ok", version: "1" })).state).toBe("ok");
    expect(healthCheck("https://a/", res(503, { status: "unhealthy", issues: ["D1"] }))).toMatchObject({ state: "fail", message: "D1" });
  });
  it("zdraví: cizí tvar je unknown, ne ok", () => {
    expect(healthCheck("https://a/", res(200, "<html>")).state).toBe("unknown");
    expect(healthCheck("https://a/", res(200, { status: "constructor" })).state).toBe("unknown");
    expect(healthCheck("https://a/", res(200, "null")).state).toBe("unknown");
  });
});

describe("runWebConnector", () => {
  const inv = "tier1:\n  - name: a.cz\n    ops: { id: a, health_url: 'https://a.cz/health' }\n  - name: Bez adresy\n";
  it("zapíše kontroly, otevře alert a po návratu ho zavře; projekt bez adresy vynechá", async () => {
    const db = makeDb();
    await syncRegistry(db, parseInventory(inv), new Date("2026-12-25T08:00:00Z"));
    let up = false;
    const f = vi.fn(async (u: string) => {
      if (u.endsWith("/health")) return new Response('{"status":"ok"}');
      if (!up) throw new Error("spojení selhalo");
      return new Response("ok");
    });
    vi.stubGlobal("fetch", f);
    expect(await runWebConnector(db, new Date("2026-12-25T08:15:00Z"))).toBe("1 webů");
    expect(f).toHaveBeenCalledTimes(3); // web dvakrát (opakování), zdraví jednou
    const open = "SELECT check_id FROM alerts WHERE closed_at IS NULL";
    expect((await db.prepare(open).all()).results).toEqual([{ check_id: "web.uptime" }]);
    expect(await db.prepare("SELECT interval_min FROM sources WHERE project_id='a'").first()).toEqual({ interval_min: 15 });
    up = true;
    await runWebConnector(db, new Date("2026-12-25T08:30:00Z"));
    expect((await db.prepare(open).all()).results).toEqual([]);
  });
  it("registr odmítne health_url bez https", () => {
    expect(() => parseInventory("tier1:\n  - name: a.cz\n    ops: { id: a, health_url: 'http://a.cz' }\n")).toThrow("https");
  });
});
