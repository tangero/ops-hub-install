import { expect, it } from "vitest";
import { makeDb } from "./d1-shim";
import { checkSilence } from "../src/silence";
import { parseInventory, parseSites, syncRegistry } from "../src/registry";
import { applyReport, validateReport } from "../src/report";
import { projectDetail } from "../src/api";
import { pendingNotifications } from "../src/alerts";
import type { CheckState } from "../src/types";

const at = (min: number) => new Date(Date.parse("2026-12-30T06:00:00Z")+min*60_000);
const source = "zdroj";
const inv = (extra = ", required_checks: {cast.b: 15}") => `tier1:
  - name: a.example.org
    ops: {id: web, sources: [{id: zdroj, interval_min: 60${extra}}]}
`;
const make = async () => {
  const db = makeDb();
  const register = (minute: number, extra?: string) => syncRegistry(db, parseInventory(inv(extra)), at(minute));
  await register(0);
  const send = async (min: number, id = "cast.a", state: CheckState = "ok", sample?: number) =>
    applyReport(db, {
      schema: "ops-hub/report@1", project: "web", source,
      checks: [{ id, state, observed_at: sample === undefined ? undefined : at(sample).toISOString() }],
    }, at(min));
  const tick = (min: number) => checkSilence(db, at(min));
  const missing = () => db.prepare("SELECT check_id FROM checks_current WHERE state='fail' AND check_id LIKE 'hub:missing:%'").first();
  const get = (id: string) => db.prepare("SELECT state,message,observed_at FROM checks_current WHERE check_id=?").bind(id).first();
  return { db, register, send, tick, missing, get };
};

it("nová kontrola má dva intervaly, běžný přepis inventáře lhůtu neprodlouží", async () => {
  const { db, register, send, tick, missing } = await make();
  await send(2);
  await register(29);
  await tick(30);
  expect(await missing()).toBeNull();
  await tick(31);
  expect(await missing()).toEqual({check_id:"hub:missing:cast.b"});
  expect(await pendingNotifications(db, at(31))).toMatchObject([{ kind:"open", summary:expect.stringContaining("Chybí měření cast.b") }]);
  await db.prepare("UPDATE alerts SET last_notified_at=?").bind(at(31).toISOString()).run();
  await send(43);
  await tick(44);
  await tick(45);
  expect(await pendingNotifications(db, at(31+1441))).toEqual([]);
  expect(await db.prepare("SELECT count(*) n FROM alerts").first()).toEqual({n:1});
  await send(46, "cast.b", "unknown");
  await tick(47);
  expect(await missing()).toBeTruthy();
  await send(49, "cast.b");
  await tick(50);
  expect(await missing()).toBeNull();
  expect(await pendingNotifications(db, at(50))).toMatchObject([{kind:"close"}]);
  expect(await db.prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NOT NULL").first()).toEqual({n:1});
});

it("započte vlastní nezměněný vzorek i bez přepisu řádku, jiná kontrola ho neoživí", async () => {
  const { db, send, tick, missing, get } = await make();
  await send(0, "cast.b");
  await send(25, "cast.b");
  await send(35);
  await tick(55);
  expect(await get("cast.b")).toMatchObject({state:"ok",observed_at:at(0).toISOString()});
  expect(await missing()).toBeNull();
  await tick(56);
  expect(await missing()).toBeTruthy();
  expect(await get("cast.b")).toMatchObject({state:"unknown",message:"Chybí měření"});
  expect(JSON.stringify(await projectDetail(db,"web",at(56)))).toContain("Chybí měření");
  await send(57, "cast.b", "ok", 25);
  await send(58);
  await tick(59);
  expect(await missing()).toBeTruthy();
  await send(60, "cast.b", "warn", 60);
  await tick(61);
  expect(await missing()).toBeNull();
  expect(await get("cast.b")).toMatchObject({state:"warn"});
});

it("na odebrání povinnosti ani pauzu nereaguje zprávou o zotavení, po návratu počítá novou lhůtu", async () => {
  const { db, send, tick, missing, register } = await make();
  await send(20);
  await tick(32);
  await db.prepare("UPDATE alerts SET last_notified_at=?").bind(at(33).toISOString()).run();
  await register(40, "");
  expect(await missing()).toBeNull();
  expect(await pendingNotifications(db, at(41))).toEqual([]);
  await register(50);
  await syncRegistry(db, [], at(60));
  await tick(95);
  expect(await missing()).toBeNull();
  await register(100);
  await send(110);
  await tick(115);
  expect(await missing()).toBeNull();
  await db.prepare("INSERT INTO paused_sources VALUES (?)").bind(source).run();
  await tick(131);
  expect(await missing()).toBeNull();
  await db.prepare("DELETE FROM paused_sources").run();
  await tick(135);
  expect(await missing()).toBeTruthy();
  await syncRegistry(db, parseInventory("tier1: [{name: a.example.org, ops: {id: web}}]"), at(140));
  expect(await missing()).toBeNull();
  expect(await pendingNotifications(db,at(150))).toEqual([]);
});

it("vypadl-li celý zdroj, upozorní jen na ticho, při dílčím návratu ukáže chybějící část", async () => {
  const { db, send, tick, missing } = await make();
  await tick(125);
  expect(await missing()).toBeNull();
  expect(await db.prepare("SELECT check_id FROM alerts").all()).toMatchObject({results:[{check_id:"zdroj:silent"}]});
  await send(126);
  await tick(127);
  expect(await missing()).toBeTruthy();
});

it("nevyžaduje žádný odvozený vzorek a odmítne chybu konfigurace nebo kolizi s hubem", async () => {
  const { db, register, tick, send } = await make();
  await register(1, "");
  await send(2, "cast.b");
  await send(88);
  await tick(102);
  expect(await db.prepare("SELECT count(*) n FROM alerts").first()).toEqual({n:0});
  expect(parseSites("weby: [{name: a.example.org, sources: [{id: zdroj, interval_min: 60, required_checks: {z: 4}}]}]")[0].sources[0].required_checks).toEqual({z:4});
  for (const bad of ["[]", "false", "{cast.b: 0}", "{web.uptime: 4}", "{'c:silent': 5}", "{x: 1.5}"])
    expect(()=>parseInventory(inv(", required_checks: " + bad))).toThrow(/required_checks/);
  expect(()=>parseInventory(inv(", required_check: {}"))).toThrow(/pole zdroje/);
  expect(validateReport({schema:"ops-hub/report@1", project:"web", source, checks:[{id:"hub:missing:cast.b",state:"ok"}]}).ok).toBe(false);
});
