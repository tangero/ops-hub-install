import { it, expect, vi, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { runAmbersight, disableAccounts } from "../src/accounts";
import { parseSites, syncRegistry } from "../src/registry";
import { overview } from "../src/api";
import { activeFindings } from "../src/findings";
import { pendingNotifications } from "../src/alerts";
const start = new Date("2026-12-10T10:00:00Z");
const at = (n: number) => new Date(start.getTime() + 60000 * n);
const settings = () => ({
  DB: makeDb(),
  AMBERSIGHT_ACCOUNT: "acct",
  AMBERSIGHT_URL: "https://amb.example.org/",
  AMBERSIGHT_TOKEN: "testtoken",
});
afterEach(() => vi.unstubAllGlobals());
it("měří jen vybraný účet a i při výpadku, jiném webu a změně účtu oddělí historii", async () => {
  const e = settings(),
    db = e.DB;
  let stamp = 0,
    broken = false;
  let rows = [{ id: "a", severity: "critical", script: "ignored", message: "private" }];
  const request = vi.fn((input: string, init: RequestInit) => {
    const u = new URL(input);
    expect(u.origin).toBe("https://amb.example.org");
    expect(u.searchParams.get("account")).toBe(e.AMBERSIGHT_ACCOUNT);
    expect(init.redirect).toBe("manual");
    expect(init.headers).toEqual({ authorization: "Bearer testtoken" });
    expect(init.method ?? "GET").toBe("GET");
    if (u.pathname === "/api/overview")
      return Response.json({
        setupDone: true,
        account: { id: e.AMBERSIGHT_ACCOUNT },
        scanHealth: { failures: broken ? 1 : 0 },
        lastScanAt: at(stamp).toISOString(),
        findings: rows,
      });
    expect(u.pathname + u.search.slice(0, 12)).toBe("/api/findings?status=open");
    return Response.json(rows);
  });
  vi.stubGlobal("fetch", request);
  await runAmbersight(e, at(0));
  const first = await activeFindings(db);
  expect(first).toHaveLength(1);
  expect(JSON.stringify(first)).not.toMatch(/ignored|private|testtoken/);
  const sites = parseSites("weby:\n  - name: example.org");
  await syncRegistry(db, sites, at(1), true);
  const report = await overview(db, at(1));
  expect(report.projects.map((p) => p.scope).sort()).toEqual(["account", "web"]);
  expect(await pendingNotifications(db, at(1))).toHaveLength(1);
  rows = Array.from({ length: 200 }, (_, i) => ({ id: String(i), severity: "info", script: "", message: "" }));
  await expect(runAmbersight(e, at(10))).rejects.toThrow("neúplný");
  expect((await activeFindings(db))[0].gap_since).toBe(at(10).toISOString());
  rows = [];
  broken = true;
  await expect(runAmbersight(e, at(30))).rejects.toThrow("selhala");
  broken = false;
  await expect(runAmbersight(e, at(190))).rejects.toThrow("starší");
  expect(await pendingNotifications(db, at(191))).toHaveLength(1);
  stamp = 192;
  e.AMBERSIGHT_ACCOUNT = "other";
  await runAmbersight(e, at(192));
  expect(await activeFindings(db)).toHaveLength(0);
  e.AMBERSIGHT_ACCOUNT = "acct";
  stamp = 193;
  await runAmbersight(e, at(193));
  expect(await db.prepare("SELECT closed_at FROM findings").first()).toEqual({ closed_at: at(193).toISOString() });
  await disableAccounts({ DB: db });
  expect((await overview(db)).projects).toHaveLength(1);
  expect(() => parseSites("weby:\n  - {name: example.org, id: 'account:abcd'}")).toThrow("neplatné id");
});
it("nepředává klíč při špatné adrese, neukládá zprávy z cizího API", async () => {
  const e = settings();
  const request = vi.fn(() => new Response("secrets", { status: 403 }));
  vi.stubGlobal("fetch", request);
  await expect(runAmbersight({ ...e, AMBERSIGHT_URL: "http://example.org" }, start)).rejects.toThrow("HTTPS");
  expect(request).not.toHaveBeenCalled();
  await expect(runAmbersight(e, start)).rejects.toThrow("403");
  expect(JSON.stringify(await e.DB.prepare("SELECT * FROM sources").all())).not.toContain("secrets");
});
