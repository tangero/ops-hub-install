import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDb } from "./d1-shim";
import { summary } from "./summary-fixture";
import { handleScheduled } from "../src/index";
import { overview } from "../src/api";
import { parseSites, securityInventory } from "../src/registry";
import { applyReport } from "../src/report";
import type { Env } from "../src/types";

const T0 = new Date("2026-12-27T07:15:00Z"); // 8:15 v Praze, po hodině souhrnu
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

describe("weby.yml", () => {
  it("stačí doména; ostatní pole se převezmou", () => {
    const p = parseSites("weby:\n  - name: a.cz\n  - { name: Můj obchod, id: obchod, url: 'https://b.cz/', ga4_property: 123, sources: [{ id: zaloha, interval_min: 60 }] }\n");
    expect(p[0]).toMatchObject({ id: "a", url: "https://a.cz/", level: 0, sources: [] });
    expect(p[1]).toMatchObject({ id: "obchod", name: "Můj obchod", url: "https://b.cz/", ga4_property: "123", sources: [{ id: "zaloha", interval_min: 60 }] });
  });
  it("posílá doloženou roli při sestavení jen jednou za repozitář a jen při shodě webů",()=>{
    const item = {soubor:"ui/pnpm-lock.yaml",ghsa:"GHSA-1234-5678-9876",knihovna:"@demo/tool",verze:"3.2.1",
      dukaz:"src/compile.ts:16",plati_do:"2028-02-29",revize:"c".repeat(40)};
    const a = {name:"a.cz",repo:"web",sestaveni:[item]}, b = {...a,name:"b.cz"};
    expect(securityInventory(parseSites(JSON.stringify({weby:[a,b]})))).toEqual({tier1:[{
      name:a.name,repo:"web",triage:{sestaveni:[item]},
    }]});
    expect(()=>parseSites(JSON.stringify({weby:[a,{...b,sestaveni:undefined}]}))).toThrow("liší mezi weby");
    expect(()=>parseSites(JSON.stringify({weby:[{...a,repo:undefined}]}))).toThrow("vyžaduje repo");
    for(const bad of [{plati_do:"2027-02-29"},{dukaz:"../src:4"},{soubor:"x/../package-lock.json"},
      {knihovna:"x@2"},{verze:"*"},{ghsa:"CVE"},{revize:"c".repeat(12)},{navic:"x"},{dukaz:undefined}])
      expect(()=>parseSites(JSON.stringify({weby:[{...a,sestaveni:[{...item,...bad}]}]}))).toThrow("sestaveni");
  });
  it.each([
    ["weby:\n", "chybí seznam"],
    ["- name: a.cz\n", "chybí seznam"],
    ["weby:\n  - a.cz\n", "1. položka"],
    ["weby:\n  - { name: a.cz, healt_url: 'https://a.cz' }\n", "neznámé pole healt_url"],
    ["weby:\n  - { name: a.cz, health_url: 'http://a.cz' }\n", "health_url musí být celá adresa"],
    ["weby:\n  - { name: a.cz, id: 7 }\n", "id musí být text"],
    ["weby:\n  - name: Můj obchod\n", "doplň url"],
    ["weby:\n  - name: https://a.cz\n", "doplň url"],
    ["weby:\n  - name: a.cz\n  - name: a.com\n", "vlastní id"],
    ["weby:\n  - { name: a.cz, ga4_property: G-ABC }\n", "ne G-"],
    ["weby:\n  - { name: a.cz, repo: ja/web }\n", "bez vlastníka"],
    ["weby:\n  - { name: a.cz, repo: '..' }\n", "bez vlastníka"],
    ["weby:\n  - { name: a.cz, repo: '.' }\n", "bez vlastníka"],
    ["weby:\n  - { name: a.cz, sources: x }\n", "sources musí být seznam"],
  ])("chybu řekne česky: %j", (text, message) => expect(() => parseSites(text)).toThrow(message));
  // Čtení ze skutečné cesty: v čisté verzi leží ukázka v kořeni, tady ve složce instalace.
  it("ukázkový soubor je platný", () => {
    const root = join(import.meta.dirname, "..");
    const read = (f: string) => { try { return readFileSync(join(root, f), "utf8"); } catch { return null; } };
    expect(parseSites((read("weby.example.yml") ?? read("instalace/weby.example.yml"))!).map((p) => p.id)).toEqual(["example", "obchod"]);
  });
});

describe("hub bez GitHubu a security-watch", () => {
  let env: Env, urls: string[], mails: { subject: string; html: string }[];
  beforeEach(() => {
    env = { DB: makeDb(), RESEND_API_KEY: "k", ALERT_EMAIL_FROM: "h@e.cz", ALERT_EMAIL_TO: "a@e.cz" };
    urls = []; mails = [];
    vi.stubGlobal("fetch", vi.fn(async (u: string, i?: RequestInit) => {
      urls.push(u);
      if (u.includes("resend")) { mails.push(JSON.parse(i!.body as string)); return Response.json({id:"mail"}); }
      return new Response("ok");
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("první běh projde celý, souhrn nehlásí chybějící bezpečnost", async () => {
    expect(await handleScheduled(env, T0, "weby:\n  - name: a.cz\n")).toBe(true);
    expect(urls.filter((u) => !u.endsWith("/verze.json"))).toEqual(["https://a.cz/", "https://api.resend.com/emails"]);
    expect(mails[0].subject).toBe("ops-hub 27. 12.: kontroly bez hlášených problémů");
    expect(mails[0].html).not.toContain("security-watch");
    const o = await overview(env.DB, T0);
    expect(o.projects).toMatchObject([{ id: "a", state: "ok" }]);
    expect(o.hub_jobs.map((j) => j.job)).not.toContain("security");
  });
  it("změněný soubor platí hned v dalším běhu, stejný se nepřepisuje", async () => {
    const one = "weby:\n  - name: a.cz\n", written = async () =>
      (await env.DB.prepare("SELECT last_run_at FROM hub_jobs WHERE job = 'registry'").first<{ last_run_at: string }>())!.last_run_at;
    await handleScheduled(env, T0, one);
    await handleScheduled(env, at(15), one);
    expect(await written()).toBe(T0.toISOString());
    await handleScheduled(env, at(30), "weby:\n  - name: b.cz\n");
    expect((await overview(env.DB, at(30))).projects.map((p) => p.id)).toEqual(["b"]);
  });
  it("po odebrané kontrole zdraví a zdroji nezůstane alert, ostatní kontroly ano", async () => {
    const full = "weby:\n  - { name: a.cz, health_url: 'https://a.cz/health', sources: [{ id: zaloha, interval_min: 15 }] }\n";
    await handleScheduled(env, T0, full); // „ok“ není JSON, zdraví je unknown
    await env.DB.prepare("UPDATE sources SET last_seen_at = ? WHERE source = 'zaloha'").bind(at(-60).toISOString()).run();
    await handleScheduled(env, at(15), full);
    const open = async () => (await env.DB.prepare("SELECT check_id FROM alerts WHERE closed_at IS NULL").all<{ check_id: string }>()).results.map((r) => r.check_id);
    expect(await open()).toEqual(["zaloha:silent"]);
    await handleScheduled(env, at(30), "weby:\n  - name: a.cz\n");
    expect(await open()).toEqual([]);
    const left = (await env.DB.prepare("SELECT check_id FROM checks_current ORDER BY check_id").all<{ check_id: string }>()).results.map((r) => r.check_id);
    expect(left).toEqual(["hub-web:silent", "web.uptime"]);
  });
  it("odebraný web se přestane připomínat a po vrácení se ohlásí znovu", async () => {
    vi.stubGlobal("fetch", vi.fn(async (u: string) => new Response("ok", { status: u.includes("b.cz") ? 500 : 200 })));
    const both = "weby:\n  - name: a.cz\n  - name: b.cz\n", open = async () =>
      (await env.DB.prepare("SELECT project_id FROM alerts WHERE closed_at IS NULL").all<{ project_id: string }>()).results.map((r) => r.project_id);
    await handleScheduled(env, T0, both);
    expect(await open()).toEqual(["b"]);
    await handleScheduled(env, at(15), "weby:\n  - name: a.cz\n");
    expect(await open()).toEqual([]);
    await handleScheduled(env, at(30), both);
    expect(await open()).toEqual(["b"]);
  });
  it("změna jiného webu nesmaže hlášení zdroje, který v souboru není", async () => {
    await handleScheduled(env, T0, "weby:\n  - name: a.cz\n");
    await applyReport(env.DB, { schema: "ops-hub/report@1", project: "a", source: "manual", checks: [{ id: "zaloha.hotova", state: "fail" }] }, T0);
    await handleScheduled(env, at(15), "weby:\n  - name: a.cz\n  - name: b.cz\n");
    expect((await overview(env.DB, at(15))).projects.find((p) => p.id === "a")).toMatchObject({ state: "fail", open_alerts: 1 });
  });
  it("s připojeným hlídáním zranitelností bere weby ze souboru a výsledek z GitHubu", async () => {
    env.REGISTRY_REPO = "ja/ops-hub-bezpecnost";
    const repos = { web: { scanned: true, hned: 0, tyden: 1, open: 3, items: [{ package: "vite", id: "CVE-1", verdict: "do týdne" }] } };
    vi.stubGlobal("fetch", vi.fn(async (u: string) => {
      urls.push(u);
      if (u.includes("api.resend.com")) return Response.json({id:"mail"});
      return u.includes("api.github.com") ? Response.json(summary({ generated_at: T0.toISOString(), repos })) : new Response("ok");
    }));
    expect(await handleScheduled(env, T0, "weby:\n  - { name: a.cz, repo: web }\n  - name: b.cz\n")).toBe(true);
    expect(urls.filter((u) => u.includes("github"))).toEqual(expect.arrayContaining(["https://api.github.com/repos/ja/ops-hub-bezpecnost/contents/state/summary.json"]));
    expect(urls.some((u) => u.includes("inventory.yml"))).toBe(false);
    const o = await overview(env.DB, T0);
    expect(o.projects.map((p) => [p.id, p.state])).toEqual([["a", "warn"], ["b", "ok"]]);
    // Po odebrání repo nesmí zůstat ani kontrola, ani zdroj, který by za dva dny hlásil ticho.
    await handleScheduled(env, at(15), "weby:\n  - name: a.cz\n  - name: b.cz\n");
    expect((await env.DB.prepare("SELECT 1 FROM sources WHERE source = 'hub-security'").all()).results).toEqual([]);
    expect((await overview(env.DB, at(15))).projects[0].state).toBe("ok");
  });
  describe("seznam webů v D1", () => {
    const save = (weby: unknown[]) =>
      env.DB.prepare(
        "INSERT INTO site_list(id,body,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,revision=revision+1",
      ).bind(JSON.stringify({ weby }), T0.toISOString()).run();
    const ids = async (min: number) => (await overview(env.DB, at(min))).projects.map((p) => p.id);
    const job = () => env.DB.prepare("SELECT last_run_at,last_ok,last_message FROM hub_jobs WHERE job='registry'")
      .first<{ last_run_at: string; last_ok: number; last_message: string }>();

    it("bez uloženého seznamu běh projde, uložené weby platí hned v dalším", async () => {
      expect(await handleScheduled(env, T0, null)).toBe(true);
      expect(await job()).toMatchObject({ last_ok: 1, last_message: "zatím žádný web" });
      await save([{ name: "a.cz" }]);
      expect(await handleScheduled(env, at(15), null)).toBe(true);
      expect(urls).toContain("https://a.cz/");
      expect(await ids(15)).toEqual(["a"]);
      await handleScheduled(env, at(30), null);
      expect((await job())!.last_run_at).toBe(at(15).toISOString());
      await save([{ name: "b.cz" }]);
      await handleScheduled(env, at(45), null);
      expect(await ids(45)).toEqual(["b"]);
      await save([]);
      expect(await handleScheduled(env, at(60), null)).toBe(true);
      expect(await ids(60)).toEqual([]);
    });
    it("dá stejné weby jako soubor se stejným obsahem", async () => {
      const weby = [{ name: "a.cz", repo: "web" }, { name: "Obchod", id: "obchod", url: "https://b.cz/", sources: [{ id: "zaloha", interval_min: 60 }] }];
      const rows = async () => (await env.DB.prepare("SELECT * FROM projects ORDER BY id").all()).results;
      await handleScheduled(env, T0, JSON.stringify({ weby }));
      const file = await rows();
      env.DB = makeDb();
      await save(weby);
      await handleScheduled(env, T0, null);
      expect(await rows()).toEqual(file);
    });
    it("chybějící ani chybný seznam nevyřadí hlídané weby", async () => {
      await handleScheduled(env, T0, "weby:\n  - name: a.cz\n");
      expect(await handleScheduled(env, at(15), null)).toBe(false);
      expect((await job())!.last_message).toContain("Seznam webů v D1 chybí");
      await save([{ name: "a.cz", healt_url: "https://a.cz" }]);
      expect(await handleScheduled(env, at(30), null)).toBe(false);
      expect((await job())!.last_message).toContain("Seznam webů: a.cz: neznámé pole healt_url");
      expect(await ids(30)).toEqual(["a"]);
    });
    it("nečitelný seznam nezastaví měření dosavadních webů", async () => {
      await save([{ name: "a.cz" }]);
      await handleScheduled(env, T0, null);
      await env.DB.prepare("DROP TABLE site_list").run();
      urls.length = 0;
      expect(await handleScheduled(env, at(15), null)).toBe(false);
      expect(await job()).toMatchObject({ last_ok: 0 });
      expect(urls).toContain("https://a.cz/");
    });
    it("uloží se jen platný tvar", async () => {
      for (const body of ["x", "{}", '{"weby":1}'])
        await expect(env.DB.prepare("INSERT INTO site_list(id,body,updated_at) VALUES(1,?,'')").bind(body).run()).rejects.toThrow();
    });
  });
  it.skipIf(process.platform==="win32")("vzor přenese uvozovky a více řádků a klíč předá odděleně", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-hub-"));
    const token="a".repeat(43);
    try {
      // Nevypsat klíč ani při neúspěchu. Číslo 202 vrací curl podle HTTP odpovědi.
      writeFileSync(join(dir, "curl"), `#!/bin/sh
[ -z "$OPS_HUB_TOKEN" ] || exit 1
case "$*" in *"${token}"*) exit 2 ;; esac
IFS= read -r auth
[ "$auth" = "Authorization: Bearer ${token}" ] || exit 3
cat <&3 > "$ZPRAVA"
printf 202
`, {mode:0o755});
      const report=join(dir, "zprava.json");
      const out = execFileSync("bash", [join(import.meta.dirname, "..", "scripts", "send-report.sh")], {
        encoding:"utf8",env:{
          PATH: `${dir}:${process.env.PATH}`, ZPRAVA:report,
          OPS_HUB_URL:"https://h",OPS_HUB_TOKEN:token,OPS_HUB_PROJECT:"a",OPS_HUB_SOURCE:"zaloha",
          OPS_HUB_STATE:"fail", OPS_HUB_MESSAGE:'Nelze otevřít "C:\\zaloha.sql"\n\tdruhý řádek',
        }
      });
      expect(out).toBe("");
      expect(JSON.parse(readFileSync(report,"utf8")).sent_at).toMatch(/\.\d{3}Z$/);
      expect(JSON.parse(readFileSync(report,"utf8")).checks[0]).toEqual({
        id:"zaloha.hotova",state:"fail",message:'Nelze otevřít "C:\\zaloha.sql"  druhý řádek'
      });
    } finally { rmSync(dir,{recursive:true}); }
  });

});
