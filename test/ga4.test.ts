import { describe, it, expect, afterEach, beforeAll, vi } from "vitest";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { makeDb } from "./d1-shim";
import { github } from "./summary-fixture";
import { parseGa4, parseGa4Sources, runGa4Connector } from "../src/ga4";
import { addDays, evaluate, lastCompleteDay, summarize, type DayValue } from "../src/traffic";
import { googleToken } from "../src/google";
import { overview, projectDetail } from "../src/api";
import { handleScheduled } from "../src/index";
import { checkSilence } from "../src/silence";
import { parseInventory, syncRegistry } from "../src/registry";

afterEach(() => vi.unstubAllGlobals());

let sa = "";
let publicKey = "";
beforeAll(() => {
  const k = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" },
  });
  publicKey = k.publicKey;
  sa = JSON.stringify({ client_email: "ctenar@example.iam.gserviceaccount.com", private_key: k.privateKey });
});

const NOW = new Date("2026-12-25T14:00:00Z"); // 15:00 v Praze, 24. 12. je úplný
const series = (values: number[], end = "2026-12-24"): DayValue[] =>
  values.map((value, i) => ({ day: addDays(end, i - values.length + 1), value }));
const response = (values: number[], end = "2026-12-24") => ({
  metadata: { timeZone: "Europe/Prague" },
  rows: series(values, end).filter((d) => d.value > 0).map((d) => ({
    dimensionValues: [{ value: d.day.replaceAll("-", "") }],
    metricValues: [{ value: String(d.value) }, { value: String(Math.floor(d.value / 2)) }],
  })),
});

describe("vyhodnocení", () => {
  it("včerejšek bere až od poledne v pásmu property", () => {
    expect(lastCompleteDay(new Date("2026-12-25T10:59:00Z"), "Europe/Prague", 12)).toBe("2026-12-23");
    expect(lastCompleteDay(new Date("2026-12-25T11:00:00Z"), "Europe/Prague", 12)).toBe("2026-12-24");
    expect(lastCompleteDay(new Date("2026-12-24T23:30:00Z"), "Europe/Prague", 12)).toBe("2026-12-23");
  });
  it("vynechaný den je nula, neúplný včerejšek a dny před měřením chybí", () => {
    const r = response([5, 0, 7, 3]);
    expect(parseGa4(r, NOW).visits.map((d) => d.value)).toEqual([5, 0, 7, 3]);
    expect(parseGa4(r, new Date("2026-12-25T06:00:00Z")).visits.map((d) => d.value)).toEqual([5, 0, 7]);
    // Měření přestalo chodit: chybějící konec řady jsou nuly, ne konec řady.
    expect(parseGa4(response([5, 5], "2026-12-22"), NOW).visits.map((d) => d.value)).toEqual([5, 5, 0, 0]);
    expect(parseGa4({}, NOW).visits).toEqual([]);
  });
  it("změnu počítá až ze 14 dnů", () => {
    expect(summarize(series(Array(13).fill(10)))).toMatchObject({ last7: 70, prev7: null, change_pct: null });
    expect(summarize(series([...Array(7).fill(10), ...Array(7).fill(12)]))).toMatchObject({ last7: 84, prev7: 70, change_pct: 20 });
    expect(summarize(series(Array(14).fill(0)))).toMatchObject({ change_pct: null });
  });
  it("warn při propadu o polovinu a při nule, ne na malém webu", () => {
    const state = (v: number[]) => evaluate("GA", series(v), []).state;
    expect(state([...Array(7).fill(20), ...Array(7).fill(10)])).toBe("warn");
    expect(state([...Array(7).fill(20), ...Array(7).fill(11)])).toBe("ok");
    expect(state([...Array(7).fill(15), ...Array(6).fill(8), 5])).toBe("ok"); // 105 → 53 je -49,5 %
    expect(state([...Array(13).fill(20), 0])).toBe("warn");
    expect(state([...Array(7).fill(4), ...Array(7).fill(0)])).toBe("ok");
    expect(state([])).toBe("unknown");
  });
});

describe("přihlášení", () => {
  it("pošle JWT s platným podpisem a rozsahem jen pro čtení", async () => {
    const f = vi.fn(async (_u: string, _i: RequestInit) => new Response('{"access_token":"t"}'));
    vi.stubGlobal("fetch", f);
    expect(await googleToken(sa, "rozsah", NOW)).toBe("t");
    const jwt = new URLSearchParams(f.mock.calls[0][1].body as string).get("assertion")!;
    const [h, c, s] = jwt.split(".");
    expect(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, s, "base64url")).toBe(true);
    const iat = NOW.getTime() / 1000;
    expect(JSON.parse(Buffer.from(c, "base64url").toString())).toEqual({
      iss: "ctenar@example.iam.gserviceaccount.com", scope: "rozsah", aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3600,
    });
  });
  it("chyba klíče neobsahuje jeho obsah", async () => {
    await expect(googleToken("tajny-klic", "x", NOW)).rejects.toThrow(/^GOOGLE_SA_JSON není platný klíč servisního účtu$/);
  });
});

describe("runGa4Connector", () => {
  const inv = (b = ", ga4_property: 222") =>
    `tier1:\n  - name: a.cz\n    ops: { id: a, ga4_property: "111" }\n  - name: b.cz\n    ops: { id: b${b} }\n  - name: c.cz\n`;
  const google = (reports: Record<string, () => Response>) =>
    vi.stubGlobal("fetch", vi.fn(async (u: string) => {
      if (u.includes("oauth2")) return new Response('{"access_token":"t"}');
      return reports[/properties\/(\d+)/.exec(u)![1]]();
    }));
  const good = () => Response.json(response(Array(20).fill(10)));
  const denied = () => Response.json({ error: { message: "bez práva" } }, { status: 403 });

  it("uloží řadu, chybu jednoho webu ukáže jen u něj a přehled rozliší neměřený web", async () => {
    const db = makeDb();
    await syncRegistry(db, parseInventory(inv()), NOW);
    google({ 111: good, 222: denied });
    expect(await runGa4Connector(db, sa, NOW)).toBe("1 webů, nepřečteno: b");
    const o = await overview(db, NOW);
    const by = Object.fromEntries(o.projects.map((p) => [p.id, p]));
    expect(by.a.traffic).toMatchObject({ summary: { day: "2026-12-24", last_day: 10, last7: 70, prev7: 70, change_pct: 0 } });
    expect(by.a.traffic!.days).toHaveLength(20);
    expect(by.b).toMatchObject({ state: "unknown", open_alerts: 0, traffic: { summary: null } });
    expect(by.c.traffic).toBeNull();
    expect(by.a).not.toHaveProperty("ga4_property");
  });
  const pair = (a: string, b: string, n: number) => ({ dimensionValues: [{ value: a }, { value: b }], metricValues: [{ value: String(n) }] });
  const channels = (perDay: (i: number) => Record<string, number>, top: [string, string, number][] = []) => ({
    reports: [
      { rows: series(Array(20).fill(0)).flatMap((d, i) => Object.entries(perDay(i)).map(([c, n]) => pair(d.day.replaceAll("-", ""), c, n))) },
      { rows: top.map(([c, s, n]) => pair(c, s, n)) },
    ],
  });
  const withSources = (values: number[], sources: () => Response) => vi.stubGlobal("fetch", vi.fn(async (u: string) =>
    u.includes("oauth2") ? new Response('{"access_token":"t"}') : u.includes(":batchRunReports") ? sources() : Response.json(response(values))));

  it("zdroje: skupiny, podíl v přehledu, konkrétní weby v detailu", async () => {
    const db = makeDb();
    await syncRegistry(db, parseInventory(inv("")), NOW);
    withSources(Array(20).fill(10), () => Response.json(channels(() => ({ "Organic Search": 5, "Paid Search": 1, Referral: 2, "AI Assistant": 1, Unassigned: 1 }),
      [["Organic Search", "google", 90], ["Organic Search", "seznam", 20], ["Referral", "root.cz", 40], ["Direct", "(direct)", 9]])));
    await runGa4Connector(db, sa, NOW);
    const s = (await overview(db, NOW)).projects.find((p) => p.id === "a")!.traffic!.sources!;
    expect(s.map((x) => [x.group, x.last7, x.share, x.change_pct])).toEqual(
      [["search", 42, 60, 0], ["referral", 14, 20, 0], ["social", 0, 0, null], ["ai", 7, 10, 0], ["other", 7, 10, 0]]);
    const d = (await projectDetail(db, "a", NOW))!;
    expect(d.traffic_sources![0].days).toHaveLength(20);
    expect(d.checks.find((c) => c.check_id === "traffic.visits")!.details).toEqual([
      { title: "Vyhledávače za 28 dní", lines: ["google: 90", "seznam: 20"] }, { title: "Externí odkazy za 28 dní", lines: ["root.cz: 40"] }]);
  });
  it("propad z vyhledávačů varuje, i když celek drží; celkový propad uvede viníka", async () => {
    const run = async (values: number[], perDay: (i: number) => Record<string, number>) => {
      const db = makeDb();
      await syncRegistry(db, parseInventory(inv("")), NOW);
      withSources(values, () => Response.json(channels(perDay)));
      await runGa4Connector(db, sa, NOW);
      return db.prepare("SELECT state, message FROM checks_current WHERE check_id = 'traffic.visits'").first<{ state: string; message: string }>();
    };
    expect(await run(Array(20).fill(30), (i) => (i >= 13 ? { "Organic Search": 5, Direct: 25 } : { "Organic Search": 20, Direct: 10 })))
      .toMatchObject({ state: "warn", message: expect.stringMatching(/^Velký propad z vyhledávačů: 140 → 35\. /) });
    expect(await run([...Array(13).fill(30), ...Array(7).fill(12)], (i) => (i >= 13 ? { Referral: 2, Direct: 10 } : { Referral: 20, Direct: 10 })))
      .toMatchObject({ state: "warn", message: expect.stringMatching(/^Velký propad\. Největší úbytek: externí odkazy 140 → 14\. /) });
  });
  it("konkrétní zdroje končí posledním úplným dnem, dopoledne tedy předvčerejškem", async () => {
    for (const [now, startDate, endDate] of [["2026-12-25T06:00:00Z", "2026-11-26", "2026-12-23"], ["2026-12-25T14:00:00Z", "2026-11-27", "2026-12-24"]]) {
      const db = makeDb();
      await syncRegistry(db, parseInventory(inv("")), NOW);
      const f = vi.fn(async (u: string, _i: RequestInit) => (u.includes("oauth2") ? new Response('{"access_token":"t"}') : Response.json(channels(() => ({})))));
      vi.stubGlobal("fetch", f);
      await runGa4Connector(db, sa, new Date(now));
      const batch = f.mock.calls.find(([u]) => u.includes(":batchRunReports"))!;
      expect(JSON.parse(batch[1].body as string).requests[1].dateRanges).toEqual([{ startDate, endDate }]);
    }
  });
  it("chyba zdrojů neshodí návštěvnost a nevydává se za nulu", async () => {
    const db = makeDb();
    await syncRegistry(db, parseInventory(inv("")), NOW);
    withSources(Array(20).fill(10), denied);
    expect(await runGa4Connector(db, sa, NOW)).toBe("1 webů");
    const p = (await overview(db, NOW)).projects.find((x) => x.id === "a")!;
    expect(p).toMatchObject({ state: "ok", traffic: { summary: { last7: 70 }, sources: null } });
    expect((await projectDetail(db, "a", NOW))!.checks[0].message).toContain("Zdroje návštěv nejdou přečíst: HTTP 403 bez práva");
    expect(() => parseGa4Sources({})).toThrow("nečekaná");
  });
  it("když vypadne rozpis zdrojů, starší rozpis neuzavře pokles z vyhledávačů a nezůstane vedle nového součtu", async () => {
    const db = makeDb();
    await syncRegistry(db, parseInventory(inv("")), NOW);
    const later=(n:number)=>new Date(+NOW+n*60_000);
    withSources(Array(20).fill(30), () => Response.json(channels(i => i<13 ? {"Organic Search":20, Direct:10} : {"Organic Search":4,Direct:26})));
    await runGa4Connector(db,sa,NOW);
    const site = async () => (await overview(db,NOW)).projects.find(p=>p.id==="a")!;
    expect((await site()).state).toBe("warn");
    expect((await site()).traffic?.sources?.find(s=>s.group==="search")?.last7).toBe(28);
    withSources(Array(20).fill(40), denied);
    for(const n of [1,2]){
      await runGa4Connector(db,sa,later(n));
      const p=await site();
      expect(p.traffic?.summary?.last7).toBe(280);
      expect(p.traffic?.sources).toBeNull();
      const detail=await projectDetail(db,"a",NOW);
      expect(detail!.traffic_sources).toBeNull();
      expect(detail!.checks.find(c=>c.check_id==="traffic.visits")).toMatchObject({state:"unknown",message:expect.stringMatching(/Zdroje návštěv/)});
      expect(await db.prepare("SELECT closed_at,gap_since FROM findings WHERE check_id='traffic.visits'").first()).toEqual({closed_at:null,gap_since:later(1).toISOString()});
    }
    withSources(Array(20).fill(40), ()=>Response.json(channels(()=>({"Organic Search":20,Direct:20}))));
    await runGa4Connector(db,sa,later(3));
    expect((await site()).state).toBe("ok");
    expect((await site()).traffic?.sources?.find(s=>s.group==="search")?.last7).toBe(140);
    expect(await db.prepare("SELECT closed_at FROM findings WHERE check_id='traffic.visits'").first()).toEqual({closed_at:later(3).toISOString()});
    expect(await db.prepare("SELECT count(*) n FROM finding_events WHERE event='verified'").first()).toEqual({n:1});
  });
  it("při změně služby během načítání se stará data nevrátí",async()=>{
    const db=makeDb();
    await syncRegistry(db,parseInventory(inv("")),NOW);
    vi.stubGlobal("fetch",async(u:string)=>{
      if(u.includes("oauth2"))return Response.json({access_token:"test"});
      if(u.includes(":batchRunReports")){
        await syncRegistry(db,parseInventory(inv("").replace('"111"','"222"')),NOW);
        return Response.json(channels(()=>({Direct:10})));
      }
      return good();
    });
    await runGa4Connector(db,sa,NOW);
    for(const table of ["metric_daily","sources","checks_current"])
      expect(await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).toEqual({n:0});
  });
  it("opravený den přepíše, nezměněné dny nezapisuje", async () => {
    const db = makeDb();
    await syncRegistry(db, parseInventory(inv("")), NOW);
    google({ 111: good });
    await runGa4Connector(db, sa, NOW);
    const total = async () => (await db.prepare("SELECT total_changes() AS n").first<{ n: number }>())!.n;
    const count = async () => { const b = await total(); await runGa4Connector(db, sa, NOW); return (await total()) - b; };
    expect(await count()).toBe(1); // jen čas příjmu v sources
    google({ 111: () => Response.json(response([...Array(19).fill(10), 13])) });
    // Opravené číslo se musí projevit ve vysvětlení hned i před dalším během za šest hodin.
    expect(await count()).toBe(4); // sources + sessions + engaged jednoho dne + kontrola
    expect((await projectDetail(db,"a",NOW))!.checks.find(c=>c.check_id==="traffic.visits")).toMatchObject({
      value:73,message:expect.stringContaining("7 dní 73"),
    });
    expect(await count()).toBe(1); // opakování beze změny nezapisuje znovu

    expect(await db.prepare("SELECT value FROM metric_daily WHERE metric = 'traffic.visits' AND day = '2026-12-24'").first()).toEqual({ value: 13 });
  });
  it("prázdná odpověď stejné služby nezahodí data ani nepotvrdí zotavení",async()=>{
    const db=makeDb();
    await syncRegistry(db,parseInventory(inv("")),NOW);
    withSources([...Array(13).fill(30), ...Array(7).fill(5)],()=>Response.json(channels(i=>({Direct:i>=13?5:30}))));
    await runGa4Connector(db,sa,NOW);
    const later=new Date(NOW.getTime()+3600000);
    google({111:()=>Response.json(response([]))});
    await runGa4Connector(db,sa,later);
    const p=(await projectDetail(db,"a",later))!;
    expect(p.checks.find(c=>c.check_id==="traffic.visits")).toMatchObject({state:"unknown"});
    expect(await db.prepare("SELECT COUNT(*) AS n FROM metric_daily WHERE metric='traffic.visits'").first()).toEqual({n:20});
    expect(await db.prepare("SELECT closed_at FROM findings WHERE check_id='traffic.visits'").first()).toEqual({closed_at:null});
    expect(await db.prepare("SELECT last_ok_at FROM sources WHERE source='hub-ga4'").first()).toEqual({last_ok_at:NOW.toISOString()});
  });
  it("bez zdrojů u dne s provozem nevyvolá falešný propad z vyhledávačů",async()=>{
    const db=makeDb();
    await syncRegistry(db,parseInventory(inv("")),NOW);
    withSources(Array(20).fill(20),()=>Response.json(channels(i=>i<13?{"Organic Search":20}:{})));
    await runGa4Connector(db,sa,NOW);
    const p=(await overview(db,NOW)).projects.find(p=>p.id==="a")!;
    expect(p.state).toBe("ok");
    expect(p.traffic?.summary?.last7).toBe(140);
    expect(p.traffic?.sources).toBeNull();
    expect(await db.prepare("SELECT missing FROM sources").first()).toEqual({missing:"zdroje návštěv"});
  });
  it("založená služba bez jediného dne zůstává bez úplného měření a bez výpadku", async () => {
    const { checkSilence } = await import("../src/silence");
    const db = makeDb();
    await syncRegistry(db, parseInventory(inv("")), NOW);
    google({ 111: () => Response.json(response([])) });
    for (const n of [0, 360]) {
      const t = new Date(+NOW + n * 60_000);
      await runGa4Connector(db, sa, t);
      await checkSilence(db, t);
    }
    expect(await db.prepare("SELECT failures,last_error,last_ok_at,last_complete_at FROM sources WHERE source='hub-ga4'").first())
      .toEqual({ failures: 0, last_error: null, last_ok_at: null, last_complete_at: null });
    expect(await db.prepare("SELECT count(*) n FROM alerts").first()).toEqual({ n: 0 });
  });

  it("po chybě všech webů uloží informaci i pro každý zvlášť, bez citlivého textu",async()=>{
    const db=makeDb();
    await syncRegistry(db,parseInventory(inv()),NOW);
    google({111:good,222:good});
    await runGa4Connector(db,sa,NOW);
    const refused=()=>Response.json({error:{message:"Tady je text example@example.org a soukromá poznámka"}},{status:403});
    google({111:refused,222:refused});
    const later=new Date(NOW.getTime()+3600000);
    await expect(runGa4Connector(db,sa,later)).rejects.toThrow("HTTP 403");
    const rows=(await db.prepare("SELECT state,message FROM checks_current WHERE check_id='traffic.visits'").all()).results;
    expect(rows).toHaveLength(2);
    expect(rows.every(r=>r.state==="unknown")).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/soukromá|@example/);
  });
  it("odmítne nedokončené řady, neplatná čísla a nekalendářní dny",()=>{
    const data=response([5,6]);
    for(const partial of [{...data,rowCount:3},{...data,rows:[data.rows[0],data.rows[0]]},
      {...data,rows:[{...data.rows[0],metricValues:[{value:"-1"},{value:"text"}]}]},
      {...data,rows:[{...data.rows[0],dimensionValues:[{value:"20260231"}]}]}])
      expect(()=>parseGa4(partial,NOW)).toThrow();
    const res=channels(()=>({"Organic Search":10}));
    expect(()=>parseGa4Sources({reports:[{...res.reports[0],rowCount:50},res.reports[1]]})).toThrow();
  });
  it("skutečná místní půlnoc analytiky určuje i období pro názvy zdrojů",async()=>{
    const db=makeDb();
    await syncRegistry(db,parseInventory(inv("")),NOW);
    let last="";
    vi.stubGlobal("fetch",async (u:string,i:RequestInit)=>{
      if(u.includes("oauth2"))return Response.json({access_token:"test"});
      if(u.includes(":batchRunReports")){
        last=JSON.parse(String(i.body)).requests[1].dateRanges[0].endDate;
        return Response.json(channels(()=>({Direct:10})));
      }
      return Response.json({...response(Array(20).fill(10)),metadata:{timeZone:"America/Los_Angeles"}});
    });
    await runGa4Connector(db,sa,NOW);
    expect(last).toBe("2026-12-23");
  });
  it("po změně property nezůstane historie té původní", async () => {
    const db = makeDb();
    await syncRegistry(db, parseInventory(inv("")), NOW);
    google({ 111: good });
    await runGa4Connector(db, sa, NOW);
    const traffic = async (values: number[]) => {
      google({ 333: () => Response.json(response(values)), 444: () => Response.json(response(values)) });
      await runGa4Connector(db, sa, NOW);
      return (await overview(db, NOW)).projects.find((p) => p.id === "a")!.traffic!;
    };
    // Změna musí projít registrem, kratší odpověď stejné služby není změna property.
    await syncRegistry(db,parseInventory(inv("").replace('"111"','"333"')),NOW);
    expect((await db.prepare("SELECT count(*) n FROM metric_archive WHERE metric='traffic.visits'").first())?.n).toBe(20);
    expect(await traffic([3, 5])).toMatchObject({ summary: { last7: 8, days_covered: 2, prev7: null } });
    await syncRegistry(db,parseInventory(inv("").replace('"111"','"444"')),NOW);
    expect(await traffic([])).toEqual({ provider: "GA4", summary: null, days: [], sources: null });
  });
  it("výpadek 5xx zopakuje; když selže všechno, úloha skončí chybou", async () => {
    const db = makeDb();
    await syncRegistry(db, parseInventory(inv("")), NOW);
    let n = 0;
    google({ 111: () => (n++ ? good() : new Response("", { status: 503 })) });
    expect(await runGa4Connector(db, sa, NOW)).toBe("1 webů");
    google({ 111: denied });
    await expect(runGa4Connector(db, sa, NOW)).rejects.toThrow("Google Analytics: HTTP 403 bez práva");
  });
  it("web bez property přestane mít zdroj, takže nehlásí ticho", async () => {
    const db = makeDb();
    await syncRegistry(db, parseInventory(inv()), NOW);
    google({ 111: good, 222: good });
    await runGa4Connector(db, sa, NOW);
    await checkSilence(db, new Date(NOW.getTime() + 13 * 3600_000));
    await syncRegistry(db, parseInventory(inv("")), NOW);
    await runGa4Connector(db, sa, NOW);
    expect((await db.prepare("SELECT project_id FROM sources").all()).results).toEqual([{ project_id: "a" }]);
    expect((await db.prepare("SELECT DISTINCT project_id FROM checks_current").all()).results).toEqual([{ project_id: "a" }]);
    expect((await db.prepare("SELECT project_id FROM alerts WHERE closed_at IS NULL").all()).results).toEqual([{ project_id: "a" }]);
  });
  it("cron bez klíče konektor vynechá, s klíčem ho pustí jednou za 6 hodin", async () => {
    const env = { DB: makeDb(), REGISTRY_REPO: "r/r", REGISTRY_PATH: "i.yml" };
    let reports = 0;
    vi.stubGlobal("fetch", vi.fn(async (u: string) => {
      if (u.includes("api.github.com")) return github(u, inv(""), NOW);
      if (u.includes("oauth2")) return new Response('{"access_token":"t"}');
      if (u.includes(":batchRunReports")) return Response.json({ reports: [{}, {}] });
      if (u.includes("analyticsdata")) { reports++; return good(); }
      return new Response("ok");
    }));
    const at = (h: number) => new Date(NOW.getTime() + h * 3600_000);
    expect(await handleScheduled(env, at(0))).toBe(true);
    expect(reports).toBe(0);
    for (const h of [0.25, 0.5, 6.25]) expect(await handleScheduled({ ...env, GOOGLE_SA_JSON: sa }, at(h))).toBe(true);
    expect(reports).toBe(2);
  });
  it("registr odmítne měřicí ID místo čísla property", () => {
    expect(() => parseInventory('tier1:\n  - name: a.cz\n    ops: { id: a, ga4_property: "G-ABC123" }\n')).toThrow("číselné");
  });
});
