// Poslední nasazení před výpadkem: odkud ho hub vezme, co řekne, když ho nezná, a že nezdrží upozornění.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { explainOutages } from "../src/cf/deploys";
import { one, present } from "../src/findings";
import { brief } from "../src/guidance";
import { handleScheduled } from "../src/index";
import { sendNotifications } from "../src/alerts";
import type { Env } from "../src/types";

const A = "a".repeat(32),
  now = new Date("2026-12-10T10:00:00.000Z"),
  hours = (h: number) => new Date(+now + h * 3600_000).toISOString(),
  VERSION = "1a2b3c4d-0000-4000-8000-000000000000",
  TOKEN = "123456:abcdefghijklmnopqrstuvwxyz";
type Reply = unknown | (() => Response | Promise<Response>);
let env: Env, data: Record<string, Reply>, calls: string[], mails: string[], chats: string[];
const zone = (name: string) => ({ id: "1".repeat(32), name, account: { id: A } });
const deployment = (at: string, version = VERSION, extra = {}) => ({ id: "dep", created_on: at, versions: [{ version_id: version, percentage: 100 }], ...extra });
const denied = () => new Response("", { status: 403 });

beforeEach(() => {
  mails = [];
  chats = [];
  calls = [];
  env = {
    DB: makeDb(),
    CF_TOKEN: "klic",
    ALERT_EMAIL_FROM: "a@example.org",
    ALERT_EMAIL_TO: "b@example.org",
    EMAIL: { send: async (m: { html: string }) => (mails.push(m.html), { messageId: "1" }) } as unknown as SendEmail,
  };
  data = {
    "/zones": [zone("muj.cz")],
    "/accounts": [{ id: A }],
    "/workers/domains": [{ hostname: "obchod.muj.cz", service: "obchod" }],
    "/pages/projects": [],
    "/workers/scripts/obchod/deployments": { deployments: [deployment(hours(-2))] },
  };
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const u = new URL(input);
    if (u.hostname === "api.telegram.org") {
      chats.push(JSON.parse(String(init?.body)).text);
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
    if (u.hostname !== "api.cloudflare.com") return new Response("chyba", { status: 500 });
    const path = u.pathname.replace("/client/v4", "").replace("/accounts/" + A, "");
    calls.push(path);
    const value = data[path];
    if (typeof value === "function") return value();
    if (value === undefined) return new Response("", { status: 404 });
    return Response.json({ success: true, result: value, result_info: { page: 1, total_pages: 1 } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function outage(url = "https://obchod.muj.cz/", id = "obchod", at = now, check = "web.uptime") {
  await env.DB.prepare("INSERT OR IGNORE INTO projects(id,name,tier,url,active,updated_at) VALUES(?1,?1,'tier1',?2,1,?3)").bind(id, url, at.toISOString()).run();
  await env.DB.prepare(
    `INSERT INTO checks_current(project_id,check_id,source,area,state,message,observed_at,changed_at,written_at)
     VALUES(?1,?2,'hub-web','web','fail','HTTP 500',?3,?3,?3)`,
  ).bind(id, check, at.toISOString()).run();
}
const saved = async () =>
  (await env.DB.prepare("SELECT deploy FROM alerts ORDER BY id").all<{ deploy: string | null }>()).results.map((r) => r.deploy && JSON.parse(r.deploy));
const mail = async (spent = 1) => {
  await explainOutages(env, now, spent);
  await sendNotifications(env, now);
  return mails.at(-1)!;
};

it("nasazení Workeru je v e-mailu, chatu, detailu i zadání pro asistenta, bez cizího textu", async () => {
  Object.assign(env, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "1" });
  data["/workers/scripts/obchod/deployments"] = {
    deployments: [
      // Nasazení po začátku výpadku je nejspíš oprava, ne stopa.
      deployment(hours(1), "99999999-0000-4000-8000-000000000000"),
      deployment(hours(-2), VERSION, { author_email: "jana@muj.cz", annotations: { "workers/message": "Zlá zpráva" } }),
      deployment(hours(-5), "88888888-0000-4000-8000-000000000000"),
    ],
  };
  await outage();
  const html = await mail();
  const sentence = "Před výpadkem proběhlo nasazení Workeru obchod, verze 1a2b3c4d, 10. 12. 2026 9:00 pražského času. Časová souvislost sama o sobě nedokazuje příčinu.";
  expect(html).toContain(sentence);
  expect(chats[0]).toContain("Dostupnost webu · " + sentence);
  const f = (await one(env.DB, 1))!;
  expect(present(f).deploy).toBe(sentence);
  expect(present(f)).not.toHaveProperty("outage");
  expect(brief(f)).toContain("Před výpadkem proběhlo nasazení Workeru obchod, verze 1a2b3c4d, 2026-12-10T08:00:00.000Z");
  for (const text of [html, chats[0], brief(f), JSON.stringify(present(f)), JSON.stringify(await saved())])
    expect(text).not.toMatch(/jana|Zlá zpráva|způsobil/);
});
it("u Pages bere jen dokončené produkční nasazení a čas jeho konce", async () => {
  data["/workers/domains"] = [];
  data["/pages/projects"] = [{ name: "muj-web", subdomain: "muj-web.pages.dev", domains: ["muj-web.pages.dev", "www.muj.cz"] }];
  const stage = (status: string, ended_on: string) => ({ latest_stage: { name: "deploy", status, ended_on } });
  data["/pages/projects/muj-web/deployments"] = [
    { id: "c-bezi", created_on: hours(-0.1), ...stage("success", hours(0.1)) },
    { id: "b-chyba", created_on: hours(-1), ...stage("failure", hours(-1)) },
    // Cloudflare tady časové pásmo vynechává.
    { id: "f64788e9-fccd", created_on: hours(-3), ...stage("success", hours(-2).slice(0, -1)) },
  ];
  await outage("https://muj.cz/", "muj");
  expect(await mail()).toContain("nasazení projektu Pages muj-web, verze f64788e9, 10. 12. 2026 9:00");
});
it("přesná adresa v Pages má přednost před Workerem, který jen přesměrovává www", async () => {
  data["/workers/domains"] = [{ hostname: "www.muj.cz", service: "presmerovani" }];
  data["/pages/projects"] = [{ name: "muj-web", subdomain: "muj-web.pages.dev", domains: ["muj.cz"] }];
  data["/pages/projects/muj-web/deployments"] = [{ id: "f64788e9", created_on: hours(-2), latest_stage: { name: "deploy", status: "success", ended_on: hours(-2) } }];
  await outage("https://muj.cz/", "muj");
  await mail();
  expect(await saved()).toMatchObject([{ state: "found", kind: "Pages", name: "muj-web" }]);
});
it("když se Pages nepřečtou, shodu až na www nehádá", async () => {
  data["/workers/domains"] = [{ hostname: "www.muj.cz", service: "presmerovani" }];
  data["/pages/projects"] = denied;
  await outage("https://muj.cz/", "muj");
  await mail();
  expect(await saved()).toEqual([{ state: "unknown", why: "permission" }]);
});
it("u kontroly zdraví na jiné adrese hledá nasazení té adresy", async () => {
  data["/workers/domains"] = [{ hostname: "obchod.muj.cz", service: "obchod" }, { hostname: "api.muj.cz", service: "api" }];
  data["/workers/scripts/api/deployments"] = { deployments: [deployment(hours(-3))] };
  await outage();
  await env.DB.prepare("UPDATE projects SET health_url='https://api.muj.cz/zdravi'").run();
  await outage(undefined, undefined, now, "web.health");
  await mail();
  expect(await saved()).toMatchObject([{ name: "obchod" }, { name: "api" }]);
});
it("při postupném nasazení uvede nově zavedenou verzi", async () => {
  const old = { version_id: "88888888-0000-4000-8000-000000000000" };
  data["/workers/scripts/obchod/deployments"] = {
    deployments: [
      { created_on: hours(-2), versions: [{ ...old, percentage: 90 }, { version_id: VERSION, percentage: 10 }] },
      { created_on: hours(-9), versions: [{ ...old, percentage: 100 }] },
    ],
  };
  await outage();
  expect(await mail()).toContain("verze 1a2b3c4d");
});
it("detail výpadku se drží upozornění, inventář slouží jen ostatním potížím", async () => {
  await env.DB.prepare("INSERT INTO projects(id,name,tier,url,active,updated_at) VALUES('obchod','obchod','tier1','https://obchod.muj.cz/',1,?)").bind(hours(0)).run();
  await env.DB.prepare("INSERT INTO deployments(project_id,provider,version,deployed_at) VALUES('obchod','Workers · obchod-cron','f0f0f0f0-1',?)").bind(hours(-1)).run();
  data["/workers/domains"] = [];
  await outage();
  await mail();
  expect(present((await one(env.DB, 1))!).deploy).toContain("adresu webu nenašel");
  await outage(undefined, undefined, now, "cf.usage");
  const other = present((await one(env.DB, 2))!).deploy;
  expect(other).toContain("Před začátkem potíží proběhlo nasazení Workeru obchod-cron, označení f0f0f0f0, ");
  expect(other).not.toContain("verze");
});
it("s hlídáním domén nechá požadavky i na jeho nejdelší běh", async () => {
  env.DOMAINS_ENABLED = "1";
  await outage();
  await explainOutages(env, now, 33);
  expect(calls).toEqual([]);
  await explainOutages(env, now, 32);
  expect(await saved()).toMatchObject([{ state: "found" }]);
});
it("starší než den neuvede a řekne, že žádné nenašel", async () => {
  data["/workers/scripts/obchod/deployments"] = { deployments: [deployment(hours(-24.1))] };
  await outage();
  expect(await mail()).toContain("Za 24 hodin před výpadkem hub nenašel žádné nasazení Workeru obchod.");
});
it("web na workers.dev pozná jen ve vlastním účtu", async () => {
  data["/workers/subdomain"] = { subdomain: "muj" };
  await outage("https://obchod.muj.workers.dev/");
  await outage("https://obchod.cizi.workers.dev/", "cizi");
  await mail();
  expect(await saved()).toMatchObject([{ state: "found", name: "obchod" }, { state: "unknown", why: "address" }]);
});
it("Worker přiřazený v CF_CONFIG použije, jen když je u webu jediný", async () => {
  data["/workers/domains"] = [];
  const worker = (name: string) => ({ name, project: "obchod" });
  env.CF_CONFIG = JSON.stringify({ account: A, workers: [worker("obchod")] });
  await outage();
  await mail();
  expect(await saved()).toMatchObject([{ state: "found", name: "obchod" }]);
  env.CF_CONFIG = JSON.stringify({ account: A, workers: [worker("obchod"), worker("obchod-cron")] });
  await env.DB.prepare("UPDATE alerts SET deploy=NULL").run();
  await mail();
  expect(await saved()).toMatchObject([{ state: "unknown", why: "address" }]);
});
it.each([
  ["jiný hosting", () => void (data["/workers/domains"] = []), "adresu webu nenašel u Workerů ani projektů Pages"],
  ["chybějící oprávnění", () => void (data["/workers/domains"] = denied), "chybí oprávnění číst Workery nebo Pages"],
  ["chyba Cloudflare", () => void (data["/zones"] = () => new Response("", { status: 500 })), "se z Cloudflare nepodařilo načíst"],
  ["nečitelná odpověď", () => void (data["/workers/scripts/obchod/deployments"] = { deployments: "x" }), "se z Cloudflare nepodařilo načíst"],
  ["hub bez klíče", () => void delete env.CF_TOKEN, "nemá klíč k účtu Cloudflare"],
])("%s: výpadek ohlásí stejně a řekne, proč nasazení nezná", async (_, prepare, text) => {
  prepare();
  await outage();
  const html = await mail();
  expect(html).toContain("🔴 obchod · Dostupnost webu · HTTP 500");
  expect(html).toContain(text);
  expect(present((await one(env.DB, 1))!).deploy).toContain(text);
});
it("mlčící Cloudflare zdrží upozornění nejvýš 4 sekundy a druhé čtení už nezačne", async () => {
  vi.useFakeTimers({ now });
  data["/zones"] = () => new Promise<Response>(() => {});
  await outage();
  const sent = mail();
  await vi.advanceTimersByTimeAsync(4000);
  expect(await sent).toContain("se z Cloudflare nepodařilo načíst");
  calls = [];
  await explainOutages(env, new Date(+now + 900_000), 1);
  expect(calls).toEqual([]);
});
it("při nedostatku požadavků nechá místo upozornění a nasazení doplní příště", async () => {
  await outage();
  expect(await mail(42)).toContain("Poslední nasazení hub ještě neověřil, doplní ho do detailu nálezu.");
  expect(calls).toEqual([]);
  await explainOutages(env, new Date(+now + 900_000), 1);
  expect(present((await one(env.DB, 1))!).deploy).toContain("Před výpadkem proběhlo nasazení Workeru obchod");
});
it("vedle velkého konektoru počká na volný běh a doplní i výpadek, který mezitím skončil", async () => {
  const job = (at: Date) => env.DB.prepare("INSERT OR REPLACE INTO hub_jobs(job,last_run_at,last_ok) VALUES('security',?,0)").bind(at.toISOString()).run();
  await outage();
  await job(now);
  await explainOutages(env, now, 1);
  expect(await saved()).toEqual([null]);
  const next = new Date(+now + 900_000);
  await job(next);
  await explainOutages(env, next, 1);
  expect(await saved()).toEqual([null]);
  expect(calls).toEqual([]);
  await env.DB.prepare("UPDATE checks_current SET state='ok',changed_at=?1,written_at=?1").bind(next.toISOString()).run();
  await explainOutages(env, new Date(+now + 1800_000), 1);
  expect(await saved()).toMatchObject([{ state: "found" }]);
  expect(present((await one(env.DB, 1))!).deploy).toContain("Před výpadkem proběhlo nasazení Workeru obchod");
});
it("bez výpadku ani u výpadku staršího než hodina se Cloudflare neptá", async () => {
  await explainOutages(env, now, 1);
  await outage(undefined, undefined, new Date(+now - 3600_000));
  await explainOutages(env, now, 1);
  // Varování na spotřebu ani jiné poplachy mimo dostupnost webu nasazení nehledají.
  await outage("https://a.muj.cz/", "a", now, "cf.usage");
  await explainOutages(env, now, 1);
  expect(calls).toEqual([]);
});
it("dva poplachy jednoho webu stojí jedno čtení a zpráva o návratu nasazení neopakuje", async () => {
  await outage();
  await outage(undefined, undefined, now, "web.health");
  await mail();
  expect(calls).toEqual(["/zones", "/workers/domains", "/workers/scripts/obchod/deployments"]);
  expect(await saved()).toMatchObject([{ state: "found" }, { state: "found" }]);
  const later = new Date(+now + 900_000).toISOString();
  await env.DB.prepare("UPDATE checks_current SET state='ok',changed_at=?1,written_at=?1").bind(later).run();
  await sendNotifications(env, new Date(later));
  expect(mails.at(-1)).toContain("je zase v pořádku");
  expect(mails.at(-1)).not.toContain("nasazení");
});
it("celý běh plánovače nasazení uvede hned v první zprávě", async () => {
  await handleScheduled(env, now, "weby:\n  - name: obchod.muj.cz\n    id: obchod\n");
  expect(mails.find((m) => m.includes("🔴"))).toContain("Před výpadkem proběhlo nasazení Workeru obchod");
});
