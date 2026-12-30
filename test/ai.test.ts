import { describe, it, expect, afterEach, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { chartRows, parseCounts, runAiConnector, summarizeAi, zoneFor } from "../src/ai";
import { inRanges, matchBot, parseCidr, parseIp } from "../src/ai-bots";
import { addDays } from "../src/traffic";
import { overview, projectDetail } from "../src/api";
import { handleScheduled } from "../src/index";
import { parseInventory, syncRegistry } from "../src/registry";
import { github } from "./summary-fixture";

afterEach(() => vi.unstubAllGlobals());
const NOW = new Date("2026-12-29T08:00:00Z"), END = "2026-12-28";
const INV = `tier1:
  - name: a.cz
    ops: { id: a, url: "https://www.a.cz/" }
  - name: kurzy.a.cz
    ops: { id: kurzy }
  - name: jinde.cz
    ops: { id: jinde }
`;
const GPT = "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)", USER = "Mozilla/5.0; compatible; ChatGPT-User/1.0";
const row = (count: number, userAgent: string, edgeResponseStatus: number, date = END) => ({
  count, confidence: { count: { sampleSize: count } }, dimensions: { date, userAgent, edgeResponseStatus },
});

type Vars = Record<string, { clientRequestHTTPHost_in: string[] }> & { zone: string };
/** Cloudflare: zóny, počty, adresy a cesty; `answer` smí odpověď přepsat. */
function cloudflare(answer: (v: Vars, q: string) => Response | undefined = () => undefined) {
  const f = vi.fn(async (u: string, i?: RequestInit) => {
    if (u.includes("/zones?")) return Response.json({ success: true, result: [{ id: "z1", name: "a.cz", plan: {} }], result_info: { total_pages: 1 } });
    if (u.endsWith("/graphql")) {
      const { query, variables } = JSON.parse(i!.body as string);
      const special = answer(variables, query);
      if (special) return special;
      const zone = "total" in variables ? {
        total: [{ count: 5000 }],
        all: [row(100, GPT, 200), row(40, GPT, 200, addDays(END, -7)), row(7, GPT, 403), row(50, USER, 200), row(9, GPT, 404), row(3, "GPTBot", 200, "2020-01-01")],
        probes: [row(20, USER, 200)],
      } : "ips" in variables ? { ips: [
        { count: 75, dimensions: { userAgent: GPT, clientIp: "132.196.86.5" } }, { count: 65, dimensions: { userAgent: GPT, clientIp: "9.9.9.9" } },
      ], scans: [{ count: 40, dimensions: { userAgent: GPT, clientIp: "9.9.9.9" } }] } : { paths: [{ count: 90, dimensions: { clientRequestPath: "/.env" } }, { count: 80, dimensions: { clientRequestPath: "/wp-login.php" } }, { count: 12, dimensions: { clientRequestPath: "/clanek" } }] };
      return Response.json({ data: { viewer: { zones: [zone] } }, errors: null });
    }
    if (u.includes("gptbot.json")) return Response.json({ prefixes: [{ ipv4Prefix: "132.196.86.0/24" }] });
    return new Response("výpadek", { status: 503 });
  });
  vi.stubGlobal("fetch", f);
  return f;
}
const setup = async () => {
  const db = makeDb();
  await syncRegistry(db, parseInventory(INV), NOW);
  return db;
};

describe("adresy a jména", () => {
  it("IPv4, IPv6 i zkrácené tvary; nesmysl neprojde", () => {
    const has = (ip: string, cidr: string) => inRanges(parseIp(ip)!, [parseCidr(cidr)!]);
    expect(has("132.196.86.255", "132.196.86.0/24")).toBe(true);
    expect(has("132.196.87.0", "132.196.86.0/24")).toBe(false);
    expect(has("::ffff:132.196.86.1", "132.196.86.0/24")).toBe(true);
    expect(has("2001:db8::1", "2001:db8::/32")).toBe(true);
    expect(has("2001:db9::1", "2001:db8::/32")).toBe(false);
    expect(has("18.97.43.80", "18.97.43.80/32")).toBe(true);
    for (const bad of ["", "1.2.3", "1.2.3.999", "x::y", "1::2::3", "1:2:3"]) expect(parseIp(bad)).toBeNull();
    for (const bad of ["1.2.3.4/33", "1.2.3.4/", "1.2.3.4/8/8", ""]) expect(parseCidr(bad)).toBeNull();
  });
  it("robot podle části User-Agent, agent na dotaz se neplete s vyhledávačem", () => {
    expect([GPT, USER, "x Claude-SearchBot/1", "claude-user", "Mozilla/5.0 Chrome/150"].map((u) => matchBot(u)?.name))
      .toEqual(["GPTBot", "ChatGPT-User", "Claude-SearchBot", "Claude-User", undefined]);
  });
  it("doména se hledá podle nejdelší shody, ne podle konce textu", () => {
    const zones = [{ id: "1", name: "a.cz" }, { id: "2", name: "kurzy.a.cz" }];
    expect([zoneFor("www.a.cz", zones)?.id, zoneFor("kurzy.a.cz", zones)?.id, zoneFor("aa.cz", zones)]).toEqual(["1", "2", null]);
  });
});

describe("runAiConnector", () => {
  it("spočítá čtení podle účelu, odečte skenery a chyby, odmítnuté vede zvlášť", async () => {
    const db = await setup();
    cloudflare();
    // Předchozí týden zůstává z dřívějšího běhu, dotaz už sahá jen 7 dní zpátky.
    await runAiConnector(db, "t", new Date(NOW.getTime() - 7 * 86400_000));
    const f = cloudflare();
    expect(await runAiConnector(db, "t\n", NOW)).toBe("2 webů, bez měření v dostupných zónách: jinde");
    const p = (await overview(db, NOW)).projects.find((x) => x.id === "a")!;
    expect(p.ai).toMatchObject({ day: END, last7: 130, prev7: 40, change_pct: 225, blocked7: 7 });
    expect(p.ai!.purposes.map((x) => [x.purpose, x.last7, x.share])).toEqual([["user", 30, 23], ["search", 0, 0], ["training", 100, 77]]);
    expect(p.ai!.purposes[0]).not.toHaveProperty("days");
    expect(p.state).toBe("ok");
    const d = (await projectDetail(db, "a", NOW))!;
    expect(d.ai!.purposes[2].days).toHaveLength(14);
    expect(d.checks[0].details).toEqual([
      { title: "Na dotaz člověka za 7 dní", lines: ["ChatGPT-User: 30, původ nelze ověřit"] },
      { title: "Trénování modelů za 7 dní", lines: ["GPTBot: 100, odmítnuto 7, shoda adres 75/100 (75 %)"] },
      { title: "Stránky, na které se lidé ptají, za 7 dní", lines: ["/clanek: 12"] },
      { title: "AI Crawl Control · před odečtením skenerů", lines: ["GPTBot · 2xx 100 · 3xx 0 · celkem 116", "ChatGPT-User · 2xx 50 · 3xx 0 · celkem 50"] },
    ]);
    // Adresy návštěvníků se nikam neukládají.
    for (const t of ["checks_current", "metric_daily"]) expect(JSON.stringify((await db.prepare(`SELECT * FROM ${t}`).all()).results)).not.toContain("9.9.9.9");
    const hosts = f.mock.calls.filter(([u]) => u.endsWith("/graphql")).map(([, i]) => (JSON.parse(i!.body as string).variables as Vars).total?.clientRequestHTTPHost_in).filter(Boolean);
    expect(hosts).toEqual([["www.a.cz", "a.cz"], ["kurzy.a.cz", "www.kurzy.a.cz"]]);
  });
  it("žádný dotaz nesahá dál než 7 dní, jinak Cloudflare zhrubí vzorek a malý web má nulu", async () => {
    const f = cloudflare();
    await runAiConnector(await setup(), "t", NOW);
    const bodies = f.mock.calls.filter(([u]) => u.endsWith("/graphql")).map(([, i]) => i!.body as string).join();
    expect(new Set(bodies.match(/"date_geq":"[^"]+"/g))).toEqual(new Set([`"date_geq":"${addDays(END, -6)}"`]));
  });
  it("jména do filtru jdou s původní velikostí písmen, Cloudflare ji rozlišuje", async () => {
    const f = cloudflare();
    await runAiConnector(await setup(), "t", NOW);
    const bodies = f.mock.calls.filter(([u]) => u.endsWith("/graphql")).map(([, i]) => i!.body as string).join();
    for (const name of ["%GPTBot%", "%ChatGPT-User%", "%ClaudeBot%", "%meta-externalagent%", "%Googlebot%", "%bingbot%", "%Baidu%", "%Epochal-Search%", "%Applebot%", "%Google-CloudVertexBot%", "%FacebookBot%"]) expect(bodies).toContain(name);
  });
  it("web bez kontroly nevrací stará čísla", async () => {
    const db = await setup();
    cloudflare();
    await runAiConnector(db, "t", NOW);
    await db.prepare("DELETE FROM checks_current WHERE check_id = 'ai.roboti'").run();
    expect([(await overview(db, NOW)).projects.find((p) => p.id === "a")!.ai, (await projectDetail(db, "a", NOW))!.ai]).toEqual([null, null]);
  });
  it("token jde jen na api.cloudflare.com", async () => {
    const f = cloudflare();
    await runAiConnector(await setup(), "tajny", NOW);
    for (const [u, i] of f.mock.calls) if (JSON.stringify(i?.headers ?? {}).includes("tajny")) expect(u).toMatch(/^https:\/\/api\.cloudflare\.com\//);
  });
  it("tarif bez adres a cest: počty platí dál", async () => {
    cloudflare((v) => (!("ips" in v || "paths" in v) ? undefined : Response.json({ data: null, errors: [{ message: "does not have access to the field" }] })));
    const db = await setup();
    await runAiConnector(db, "t", NOW);
    const d = (await projectDetail(db, "a", NOW))!;
    expect(d.checks[0].state).toBe("ok");
    expect(d.checks[0].details[1].lines).toEqual(["GPTBot: 100, odmítnuto 7, původ nelze ověřit"]);
  });
  it("chyba jednoho webu je unknown, chyba všech shodí úlohu; web mimo proxy se neměří ani nehlásí ticho", async () => {
    const db = await setup();
    const bad = Response.json({ data: null, errors: [{ message: "quota" }] });
    cloudflare((v) => (v.total?.clientRequestHTTPHost_in[0] === "kurzy.a.cz" ? bad.clone() : undefined));
    expect(await runAiConnector(db, "t", NOW)).toBe("1 webů, nepřečteno: kurzy, bez měření v dostupných zónách: jinde");
    expect((await projectDetail(db, "kurzy", NOW))!.checks[0]).toMatchObject({ state: "unknown", message: "Statistiky Cloudflare nejdou přečíst: quota" });
    cloudflare(() => bad.clone());
    await expect(runAiConnector(db, "t", NOW)).rejects.toThrow("Cloudflare: quota");
    cloudflare((v) => (v.total?.clientRequestHTTPHost_in[0] === "kurzy.a.cz" ? Response.json({ data: { viewer: { zones: [{ total: [], all: [], probes: [] }] } } }) : undefined));
    expect(await runAiConnector(db, "t", NOW)).toBe("1 webů, bez měření v dostupných zónách: kurzy, jinde");
    expect((await projectDetail(db, "kurzy", NOW))!.sources).toEqual([]);
  });
  it("neplatný token nebo token bez domén je chyba úlohy a nic nesmaže", async () => {
    const db = await setup();
    cloudflare();
    await runAiConnector(db, "t", NOW);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: false, errors: [{ message: "Invalid API Token" }] }, { status: 403 })));
    await expect(runAiConnector(db, "t", NOW)).rejects.toThrow("HTTP 403 Invalid API Token");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, result: [] })));
    await expect(runAiConnector(db, "t", NOW)).rejects.toThrow("Zone → Zone → Read");
    expect((await overview(db, NOW)).projects.find((p) => p.id === "a")!.ai!.last7).toBe(130);
  });
  it("bez tokenu se úloha v cronu ani nezapíše", async () => {
    const db = makeDb(), jobs = async () => (await overview(db, NOW)).hub_jobs.map((j) => j.job);
    vi.stubGlobal("fetch", vi.fn(async (u: string) => (u.includes("api.github.com") ? github(u, INV, NOW) : new Response("ok"))));
    const env = { DB: db, REGISTRY_REPO: "o/r", REGISTRY_PATH: "inventory.yml" };
    await handleScheduled(env, NOW);
    expect(await jobs()).not.toContain("ai");
    await handleScheduled({ ...env, CF_ANALYTICS_TOKEN: "t" }, NOW);
    expect(await jobs()).toContain("ai");
  });
  it("bez dat je souhrn prázdný", () => expect(summarizeAi([])).toBeNull());
});

it("odliší graf Cloudflare od měření AI, přesměrování, skenerů a běžných vyhledávačů", () => {
  const all=[row(128,"Epochal-Search",200),row(10,"Epochal-Search",302),row(7,"Epochal-Search",403),
    row(40,"Googlebot",200),row(23,"bingbot",301),row(5,"Applebot",206),row(3,"Baidu",500),
    row(8,"GoogleBot",200),row(200,"GPTBot",200,"2020-01-01"),row(300,"GPTBot",200,"2027-01-01")];
  const probes=[row(3,"Epochal-Search",200)];
  expect(chartRows(all,END)).toEqual([
    {name:"Epochal-Search",ai:true,all:145,ok:128,redirects:10},
    {name:"Googlebot",ai:false,all:40,ok:40,redirects:0},
    {name:"BingBot",ai:false,all:23,ok:0,redirects:23},
    {name:"Applebot",ai:true,all:5,ok:5,redirects:0},
    {name:"Baidu",ai:false,all:3,ok:0,redirects:0}]);
  const clean=parseCounts(all,probes,END);
  expect(clean.reads.search.at(-1)?.value).toBe(130);
  expect(clean.blocked.at(-1)?.value).toBe(7);
  expect(clean.bots.map(b=>b.bot.name)).toEqual(["Epochal-Search","Applebot"]);
});

it("doplní při přechodu na nové měření tři starší týdny a odliší nedostupná data od nuly",async()=>{
 const db=await setup();
 await db.prepare("INSERT INTO metric_archive VALUES('a','ai.reads.user',?,900,'ai:v1:example',?)").bind(addDays(END,-27),NOW.toISOString()).run();
 const requests:string[]=[];
 let incomplete=true;
 cloudflare(v=>{
   const t=v.total as unknown as {date_leq:string;date_geq:string;clientRequestHTTPHost_in:string[]};
   if(!t||t.clientRequestHTTPHost_in[0]!=="www.a.cz")return;
   requests.push(t.date_leq);
   if(t.date_leq!==END && incomplete)return Response.json({errors:[{message:"data missing"}]});
   return Response.json({data:{viewer:{zones:[{total:[{count:800}],all:[row(4,USER,200,t.date_leq)],probes:[]}]}}});
 });
 const run=async(i:number)=>{
   await runAiConnector(db,"x",new Date(+NOW+i*3600000));
   return (await overview(db,NOW)).projects.find(x=>x.id==="a")!.ai!;
 }
 expect((await run(0)).prev7).toBeNull();
 expect((await db.prepare("SELECT missing FROM sources WHERE project_id='a' AND source='hub-ai'").first())?.missing).toContain("starší týden");
 incomplete=false;
 for(let i=1;i<=4;i++)expect(await run(i)).toMatchObject({prev7:4,last7:4});
 expect(requests.filter(d=>d!==END)).toEqual([-7,-7,-14,-21].map(i=>addDays(END,i)));
 expect((await db.prepare("SELECT count(*) n,sum(value) v FROM metric_daily WHERE project_id='a' AND metric='ai.reads.user'").first())).toEqual({n:28,v:16});
 expect(await db.prepare("SELECT value FROM metric_archive").first()).toEqual({value:900});
});
it("vadné počty nesmí přepsat měření nulou",async()=>{
 const db=await setup();cloudflare();await runAiConnector(db,"x",NOW);
 cloudflare(v=>v.total ? Response.json({data:{viewer:{zones:[{total:[{count:5}],all:[row(-3,GPT,200)],probes:[]}]}}}):undefined);
 await expect(runAiConnector(db,"x",NOW)).rejects.toThrow("Nesrozumitelná");
 expect((await overview(db,NOW)).projects.find(x=>x.id==="a")!.ai?.last7).toBe(130);
});

describe("Přesnost týdenní řady AI robotů", () => {
  const part = (count: number, sampleSize: number) => ({ count, confidence: { count: { sampleSize } } });
  const ai = (n: number, size: number, day: string, status = 200) =>
    ({ ...row(n, GPT, status, day), ...part(n, size) });
  const start = addDays(END, -6);
  const original = {
    total: [part(80000, 800)],
    all: [ai(200, 2, END), { ...row(50000, "Googlebot", 200), ...part(50000, 50000) }],
    probes: [],
    ips: [], scans: [], paths: [],
  };
  const split = {
    totalA: [part(40000, 40000)],
    allA: [ai(203, 203, start), ai(7, 7, start, 403)],
    probesA: [ai(4, 4, start)],
    totalB: [part(40000, 40000)],
    allB: [ai(173, 173, END), ai(2, 2, END, 429)],
    probesB: [ai(1, 1, END, 429)],
  };
  const reply = (zone: unknown) => Response.json({ data: { viewer: { zones: [zone] } } });
  function responses(week: unknown, shorter: unknown) {
    return cloudflare((v) => {
      if (v.total?.clientRequestHTTPHost_in[0] === "www.a.cz") return reply(week);
      if (v.totalA) return shorter instanceof Response ? shorter.clone() : reply(shorter);
    });
  }
  it("rozdělí hrubý týden po UTC bez překryvu, zachová filtr a odečte skenery z obou částí", async () => {
    const db = await setup();
    await db.prepare("UPDATE projects SET url='https://www.a.cz/sekce' WHERE id='a'").run();
    const f = responses(original, split);
    await runAiConnector(db, "t", NOW);
    const d = (await projectDetail(db, "a", NOW))!;
    expect(d.ai).toMatchObject({ day: END, last7: 372, blocked7: 8 });
    expect(d.checks[0]).toMatchObject({ state: "ok", value: 372 });
    expect(JSON.stringify(d.checks[0].details)).toContain("GPTBot: 372, odmítnuto 8");
    const bodies = f.mock.calls.filter(([u]) => u.endsWith("/graphql")).map(([, i]) => JSON.parse(i!.body as string));
    const week = bodies.find(({ variables: v }) => v.total?.clientRequestHTTPHost_in[0] === "www.a.cz");
    expect(week.query).toContain("sampleSize");
    const extra = bodies.filter(({ variables }) => variables.totalA);
    expect(extra).toHaveLength(1);
    expect(week.variables.total.AND).toBeDefined();
    for (const key of ["total", "all", "probes"]) {
      expect(extra[0].variables[key + "A"]).toEqual({ ...week.variables[key], date_leq: addDays(END, -4) });
      expect(extra[0].variables[key + "B"]).toEqual({ ...week.variables[key], date_geq: addDays(END, -3) });
    }
  });
  it.each([
    ["stále hrubý vzorek", { ...split, allB: [ai(430, 43, END)] }],
    ["neznámá kvalita druhé části", { ...split, allB: [{ ...row(100, GPT, 200), confidence: null }] }],
    ["oba výběry ztratily dříve pozorované roboty", { ...split, allA: [], allB: [], probesA: [], probesB: [] }],
    ["chybí celý výběr", { ...split, probesA: undefined }],
    ["nesprávný den", { ...split, allA: [ai(100, 100, END)] }],
    ["chybí provoz", { ...split, totalB: [], allB: [], probesB: [] }],
    ["limit požadavků", new Response("později", { status: 429 })],
  ])("ponechá měření včetně data, když přepočet selže (%s)", async (_, retry) => {
    const db = await setup();
    cloudflare();
    await runAiConnector(db, "t", NOW);
    const later = new Date(+NOW + 3600000);
    const before = (await projectDetail(db, "a", NOW))!.ai;
    const f = responses(original, retry);
    await runAiConnector(db, "t", later);
    const d = (await projectDetail(db, "a", later))!;
    expect(d.checks[0].state).toBe("unknown");
    expect(d.ai).toEqual(before);
    expect((await projectDetail(db, "kurzy", later))!.checks[0].state).toBe("ok");
    expect(f.mock.calls.filter(([, i]) => i?.body?.toString().includes('"totalA"'))).toHaveLength(1);
  });
  it("nepovažuje prázdný výběr robotů z řídkého vzorku za naměřenou nulu", async () => {
    const db = await setup();
    responses({ ...original, all: [] }, split);
    await runAiConnector(db, "t", NOW);
    expect((await projectDetail(db, "a", NOW))!.ai?.last7).toBe(372);
  });
  it("uloží ověřenou nulu, když žádný robot nepřišel a ostatní provoz je změřený", async () => {
    const db = await setup();
    const f = responses({ ...original, total: [part(350, 350)], all: [] }, split);
    await runAiConnector(db, "t", NOW);
    const d = (await projectDetail(db, "a", NOW))!;
    expect(d.ai?.last7).toBe(0);
    expect(d.checks[0].state).toBe("ok");
    expect(f.mock.calls.some(([, i]) => i?.body?.toString().includes('"totalA"'))).toBe(false);
  });
  it("nespouští další dotaz kvůli kulatým číslům ani řídkému vzorku jiného provozu", async () => {
    const db = await setup();
    const f = responses({ ...original, all: [ai(200, 200, END)] }, split);
    await runAiConnector(db, "t", NOW);
    expect((await projectDetail(db, "a", NOW))!.ai?.last7).toBe(200);
    expect(f.mock.calls.some(([, i]) => i?.body?.toString().includes('"totalA"'))).toBe(false);
  });
  it("odmítne i chybějící velikost vzorku v prvním dotazu", async () => {
    const db = await setup();
    responses({ ...original, all: [{ ...row(100, GPT, 200), confidence: null }] }, split);
    await runAiConnector(db, "t", NOW);
    const d = (await projectDetail(db, "a", NOW))!;
    expect(d.checks[0].state).toBe("unknown");
    expect(d.ai).toBeNull();
  });
  it("přijme i řídký odhad ze sta a více pozorování po zkrácení", async () => {
    const db = await setup();
    responses(original, { ...split, allB: [ai(1000, 100, END)] });
    await runAiConnector(db, "t", NOW);
    expect((await projectDetail(db, "a", NOW))!.ai?.last7).toBe(1199);
  });
  it("při doplnění staršího týdne zaplní mezery bez přepisu přesnějšího překryvu", async () => {
    const db = await setup();
    await db.prepare("INSERT INTO metric_archive VALUES('a','ai.reads.user',?,900,'ai:v1:example',?)")
      .bind(addDays(END, -27), NOW.toISOString()).run();
    await db.prepare("INSERT INTO metric_daily VALUES('a','ai.reads.user',?,?)").bind(addDays(END, -21), 17).run();
    cloudflare();
    await runAiConnector(db, "t", NOW);
    expect(await db.prepare("SELECT count(*) n,sum(value) v FROM metric_daily WHERE project_id='a' AND metric='ai.reads.user' AND day<?")
      .bind(start).first()).toEqual({ n: 7, v: 17 });
  });
});
