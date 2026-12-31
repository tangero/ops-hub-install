import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { it, expect, vi, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { cleanup } from "../src/retention";
import { parseSearch, searchKinds } from "../src/gsc";
import { parseSites, syncRegistry } from "../src/registry";
import { applyReport } from "../src/report";
import { sendDigest } from "../src/digest";
import type { Env } from "../src/types";

const now = new Date("2026-12-31T07:00:00Z");
const before = (n: number) => new Date(+now-86400000*n).toISOString();
const privateText = "soukromy-podklad";
const both = { GSC_ENABLED:"1", GOOGLE_SA_JSON:"{}", GSC_QUERIES:"1", GSC_PAGES:"1" };
const fixture = async () => {
  const DB = makeDb();
  await syncRegistry(DB, parseSites("weby:\n - { name: demo.example.org, id: web, gsc_property: 'sc-domain:example.org' }"),now);
  return DB;
};
afterEach(() => vi.unstubAllGlobals());

it("migrace zachová měření, zruší obě kopie, staré parametry, kotvy i kopii rozsahu", () => {
  const db = new DatabaseSync(":memory:");
  const dir = join(import.meta.dirname,"..","migrations");
  const upgrade = "0036_retention.sql";
  for (const f of readdirSync(dir).sort().filter(f => f < upgrade)) db.exec(readFileSync(join(dir,f),"utf8"));
  const at = now.toISOString();
  db.exec(`INSERT INTO projects(id,name,url,health_url,ai_scope,updated_at)
    VALUES('web','demo','https://demo.example.org','https://demo.example.org/a?x=${privateText}','https://demo.example.org/?${privateText}','${at}');
    INSERT INTO metric_daily VALUES('web','gsc.clicks','2026-12-28',123),('web','ai.total','2026-12-28',9);
    INSERT INTO top_items VALUES('web','query','2026-12-14',1,'${privateText}',1,5);
    UPDATE digest_state SET pending='{"html":"${privateText}"}';
    INSERT INTO checks_current(project_id,check_id,source,state,observed_at,changed_at,written_at,link,details)
    VALUES ('web','gsc.search','hub-gsc','ok','${at}','${at}','${at}',NULL,'[{"title":"Dotaz","lines":["${privateText}"]}]'),
      ('web','other','hub-other','ok','${at}','${at}','${at}','https://demo.example.org/ok#${privateText}?y=1',
       '[{"title":"A","link":"https://demo.example.org/d?${privateText}","lines":["OK"]},{"title":"B","lines":[]}]');`);
  db.exec(readFileSync(join(dir,upgrade),"utf8"));
  for (const table of ["top_items","projects","checks_current","metric_archive","check_events","digest_state","findings","finding_events"])
    expect(JSON.stringify(db.prepare("SELECT * FROM "+table).all())).not.toContain(privateText);
  expect(db.prepare("SELECT count(*) n FROM top_items").get()).toEqual({n:0});
  expect(db.prepare("SELECT value FROM metric_daily WHERE metric='gsc.clicks'").get()).toEqual({value:123});
  expect(db.prepare("SELECT link,details FROM checks_current WHERE source='hub-other'").get()).toEqual({
    link:"https://demo.example.org/ok",details:'[{"title":"A","lines":["OK"]},{"title":"B","lines":[]}]',
  });
  db.close();
});

it("uklidí vypnuté a prošlé texty bez přístupu ke službě, nevytvoří kopii v e-mailu ani historii", async () => {
  const DB = await fixture();
  const env: Env = {DB,...both,RESEND_API_KEY:"pokus",ALERT_EMAIL_FROM:"hub@example.org",ALERT_EMAIL_TO:"test@example.org"};
  const items = (kind:string,days:number) => DB.prepare("INSERT INTO top_items VALUES('web',?,?,1,?,1,5)")
    .bind(kind,before(days).slice(0,10),privateText);
  await DB.batch([items("query",27),items("query",28),items("page",83),items("page",84)]);
  await applyReport(DB,{schema:"ops-hub/report@1",project:"web",source:"hub-gsc",checks:[
    { id:"gsc.search",state:"warn",message:"Jen 5 kliknutí",details:[{title:"Text",lines:[privateText]}] },
  ]},now);
  const calls:string[] = [];
  vi.stubGlobal("fetch",async (_u:string,init:RequestInit) => {
    calls.push(String(init.body));
    return Response.json({},{status:503});
  });
  await expect(sendDigest(env,now)).rejects.toThrow("Resend");
  expect(calls).toHaveLength(1);
  expect(calls[0]).not.toContain(privateText);
  for (const table of ["checks_current","alerts","check_events","digest_state","findings","finding_events","sources"])
    expect(JSON.stringify((await DB.prepare("SELECT * FROM "+table).all()).results)).not.toContain(privateText);
  expect(searchKinds({DB})).toEqual([]);
  await cleanup(env,now);
  expect((await DB.prepare("SELECT week FROM top_items ORDER BY week").all()).results)
    .toEqual([83,27].map(n => ({week:before(n).slice(0,10)})));
  await cleanup({...env,GSC_QUERIES:"0"},now);
  expect((await DB.prepare("SELECT kind FROM top_items").all()).results).toEqual([{kind:"page"}]);
  await cleanup({...env,GOOGLE_SA_JSON:undefined},now);
  expect(await DB.prepare("SELECT 1 FROM top_items").first()).toBeNull();
  expect(calls).toHaveLength(1);
});

it("omezí text na vstupu a připustí parametry jen u přesného interního odkazu", async () => {
  const db = await fixture();
  const sample = (str:string) => ({rows:[{keys:[str],clicks:1,impressions:4,ctr:0.25,position:1}]});
  expect(parseSearch(sample("user@example.org token=hodnota"),"query")[0].key).toBe("[e-mail] [údaj]");
  expect(parseSearch(sample("https://someone@example.org/dotaz"),"page")[0].key).toBe("[adresa]");
  for (const k of ["url","health_url","admin_url","gsc_property"])
    for (const suffix of ["#osobni","?id=osobni"])
      expect(() => parseSites(`weby:\n - { name: demo.example.org, id: web, ${k}: 'https://demo.example.org/${suffix}' }`)).toThrow();
  for (const [source,link] of [
    ["hub-ga4","https://analytics.google.com/analytics/web/#/p123/reports/intelligenthome"],
    ["hub-matomo","https://demo.example.org/index.php?module=CoreHome&action=index&idSite=42&period=day&date=yesterday"],
  ]) {
    await applyReport(db,{project:"web",source,schema:"ops-hub/report@1",checks:[
      {id:source+".a",state:"ok",link},
      {id:source+".b",state:"ok",link:link+"#navic",details:[{ title:"B",lines:[],link:link+"#navic" }]},
    ]},now);
    expect(await db.prepare("SELECT link FROM checks_current WHERE check_id=?").bind(source+".a").first()).toEqual({link});
    expect(JSON.stringify((await db.prepare("SELECT * FROM checks_current").all()).results)).not.toContain("navic");
  }
});

it("časově omezí osobní podklady uzavřených rozhodnutí a zachová aktivní i nové revize", async () => {
  const DB = await fixture(), old = before(366);
  for (const [id,closed] of [["a",old],["b",null],["c",before(7)]]) {
    await DB.prepare(`INSERT INTO findings(project_id,fingerprint,group_key,source,check_id,title,kind,severity,first_seen,
      opened_at,last_seen,updated_at,closed_at,actor,rationale,note,citation,tests,evidence)
      VALUES('web',?,'group','source','a','A','check','warn',?,?,?,?,?,'kdo',?,?,?,?,?)`)
      .bind(id,old,old,old,old,closed,privateText,privateText,privateText,privateText,JSON.stringify({message:privateText})).run();
  }
  await DB.batch([399,400].map(n => DB.prepare("INSERT INTO metric_daily VALUES('web','gsc.clicks',?,1)").bind(before(n).slice(0,10))));
  await DB.batch(["2024-12","2024-11"].map(m => DB.prepare(
    "INSERT INTO costs(period,service,currency,amount,measured_at,basis) VALUES(?,'demo','USD',2,?,'skutečnost')").bind(m,old)));
  await cleanup({DB},now);
  expect((await DB.prepare("SELECT day FROM metric_daily").all()).results).toEqual([{day:before(399).slice(0,10)}]);
  expect((await DB.prepare("SELECT period FROM costs").all()).results).toEqual([{period:"2024-12"}]);
  const all = async (id:number) => JSON.stringify([await DB.prepare("SELECT * FROM findings WHERE id=?").bind(id).first(),
    (await DB.prepare("SELECT * FROM finding_events WHERE finding_id=?").bind(id).all()).results]);
  expect(await all(1)).not.toContain(privateText);
  for (const id of [2,3]) expect(await all(id)).toContain(privateText);
  await DB.prepare("UPDATE findings SET closed_at=NULL,revision=2,note='čerstvý',updated_at=? WHERE id=1").bind(before(0)).run();
  await cleanup({DB},now);
  expect(await all(1)).toContain("čerstvý");
  expect(await DB.prepare("SELECT through_revision FROM forgotten_findings WHERE finding_id=1").first()).toEqual({through_revision:1});
  await DB.prepare("UPDATE findings SET closed_at=?,revision=3 WHERE id=1").bind(before(0)).run();
  await cleanup({DB},new Date(+now+366*86400000));
  expect(await all(1)).not.toContain("čerstvý");
  expect(await DB.prepare("SELECT through_revision FROM forgotten_findings WHERE finding_id=1").first()).toEqual({through_revision:3});
});
