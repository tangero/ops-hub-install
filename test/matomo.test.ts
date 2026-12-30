import { describe, it, expect, afterEach, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { github } from "./summary-fixture";
import { parseMatomo, parseMatomoDays, runMatomoConnector } from "../src/matomo";
import { addDays } from "../src/traffic";
import { overview, projectDetail } from "../src/api";
import { handleScheduled } from "../src/index";
import { parseInventory, syncRegistry } from "../src/registry";

afterEach(() => vi.unstubAllGlobals());
const NOW = new Date("2026-12-25T06:00:00Z");
const INV = "tier1:\n  - name: a.cz\n    ops: { id: a, matomo_site_id: 7 }\n";
/** Matomo vrací i dnešek a dny před založením webu jako nuly. */
const days = () => Object.fromEntries(Array.from({ length: 90 }, (_, i) => [addDays("2026-12-25", i - 89), i < 60 ? 0 : i === 89 ? 1 : 30]));

describe("matomo", () => {
  it("bez dneška a bez nul před začátkem měření; chybu s HTTP 200 nevydává za nulu", () => {
    const v = parseMatomo(days(), NOW).visits;
    expect([v[0].day, v.at(-1), v.length]).toEqual(["2026-11-26", { day: "2026-12-24", value: 30 }, 29]);
    for (const bad of [{ result: "error", message: "x" }, [], null, "<html>"]) expect(() => parseMatomo(bad, NOW)).toThrow("nečekaná");
  });
  it("token jde jen v těle POST na server z konfigurace, bez přesměrování; přehled uvede zdroj", async () => {
    const db = makeDb();
    await syncRegistry(db, parseInventory(INV), NOW);
    const f = vi.fn(async (_u: string, _i: RequestInit) => Response.json(days()));
    vi.stubGlobal("fetch", f);
    expect(await runMatomoConnector(db, "https://m.cz/", "tajny\n", NOW)).toBe("1 webů");
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://m.cz/index.php");
    expect(init).toMatchObject({ method: "POST", redirect: "manual" });
    expect(Object.fromEntries(new URLSearchParams(init.body as string))).toMatchObject({ idSite: "7", token_auth: "tajny", date: "last90" });
    const p = (await overview(db, NOW)).projects[0];
    expect(p.traffic).toMatchObject({ provider: "Matomo", summary: { day: "2026-12-24", last7: 210, change_pct: 0 } });
    expect(p.state).toBe("ok");
    expect(p).not.toHaveProperty("matomo_site_id");
  });
  it("chybějící den nezamění za nulu a token přes HTTP neodešle",async()=>{
    const sparse=days();
    delete sparse["2026-12-23"];
    expect(()=>parseMatomo(sparse,NOW)).toThrow();
    expect(()=>parseMatomo({...days(),"2026-12-24":-3},NOW)).toThrow();
    expect(()=>parseMatomoDays({"2026-12-24":[{referrer_type:2,nb_visits:"špatně"}]})).toThrow();
    const db=makeDb();
    await syncRegistry(db,parseInventory(INV),NOW);
    const send=vi.fn(async()=>Response.json(days()));
    vi.stubGlobal("fetch",send);
    for(const url of ["http://m.cz","https://m.cz/?test=1","https://uzivatel@m.cz/"]){
      await expect(runMatomoConnector(db,url,"test",NOW)).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
  });
  it("zdroje podle typu; Matomo bez AI asistentů nevadí", async () => {
    const db = makeDb();
    await syncRegistry(db, parseInventory(INV), NOW);
    vi.stubGlobal("fetch", vi.fn(async (_u: string, i: RequestInit) => {
      const q = Object.fromEntries(new URLSearchParams(i.body as string));
      if (q.method === "VisitsSummary.getVisits") return Response.json(days());
      if (q.method === "Referrers.getReferrerType") return Response.json(Object.fromEntries(Object.keys(days()).map((d) => [d, [
        { label: "Vyhledávače", nb_visits: 18, referrer_type: 2 }, { label: "Weby", nb_visits: 6, referrer_type: 3 },
        { label: "Přímo", nb_visits: 4, referrer_type: 1 }, { label: "Kampaně", nb_visits: 2, referrer_type: 6 }]])));
      expect(q.date).toBe("2026-11-27,2026-12-24");
      if (q.method === "Referrers.getSearchEngines") return Response.json([{ label: "Seznam", nb_visits: 300 }]);
      return Response.json(q.method === "Referrers.getAIAssistants" ? { result: "error", message: "neexistuje" } : []);
    }));
    await runMatomoConnector(db, "https://m.cz", "t", NOW);
    const s = (await overview(db, NOW)).projects[0].traffic!.sources!;
    expect(s.map((x) => [x.group, x.share])).toEqual([["search", 60], ["referral", 20], ["social", 0], ["ai", 0], ["other", 20]]);
    expect((await projectDetail(db, "a", NOW))!.checks.find((c) => c.check_id === "traffic.visits")!.details)
      .toEqual([{ title: "Vyhledávače za 28 dní", lines: ["Seznam: 300"] }]);
    expect(() => parseMatomoDays({ result: "error" })).toThrow("nečekaná");
  });
  it("přechod z GA4 na Matomo nechá jen nový zdroj", async () => {
    const db = makeDb();
    vi.stubGlobal("fetch", vi.fn(async (u: string) =>
      u.includes("api.github.com") ? github(u, INV, NOW) : u.includes("m.cz") ? Response.json(days()) : new Response("ok")));
    await db.prepare("INSERT INTO sources (project_id, source, interval_min, last_seen_at) VALUES ('a', 'hub-ga4', 360, '2026-12-24T00:00:00Z')").run();
    const env = { DB: db, REGISTRY_REPO: "r/r", REGISTRY_PATH: "i", MATOMO_URL: "https://m.cz", MATOMO_TOKEN: "t", GOOGLE_SA_JSON: "{}" };
    expect(await handleScheduled(env, NOW)).toBe(true);
    expect((await db.prepare("SELECT source FROM sources ORDER BY source").all()).results).toEqual([{ source: "hub-matomo" }, { source: "hub-web" }]);
    expect((await db.prepare("SELECT 1 FROM alerts").all()).results).toEqual([]);
  });
  it("registr odmítne dva zdroje návštěvnosti", () => {
    expect(() => parseInventory("tier1:\n  - name: a.cz\n    ops: { id: a, matomo_site_id: 7, ga4_property: 1 }\n")).toThrow("jednoho zdroje");
  });
});
