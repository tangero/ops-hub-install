// Zkouška osmi poruch (docs/PLAN-PRODUKT.md, Důvod zůstat). Skutečný plánovač a zprávy, web je napodobený.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { certificate } from "../src/cf/inventory";
import { handleScheduled } from "../src/index";
import { hasContent } from "../src/web-probe";
import { applyReport } from "../src/report";
import type { Env } from "../src/types";

afterEach(() => vi.unstubAllGlobals());
const start = Date.parse("2026-12-01T00:00:00Z");
const page = "<!doctype html><title>Obchod</title><h1>Vítejte v obchodě</h1>";
const ok = () => new Response(page, { headers: { "content-type": "text/html" } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FAULTS: Record<string, () => Response | Promise<Response>> = {
  "HTTP 500": () => new Response("chyba", { status: 500 }),
  "nedostupný server": () => Promise.reject(new Error("connect")),
  "prázdná stránka s kódem 200": () => new Response(""),
  "prázdné HTML s kódem 200": () => new Response("\uFEFF<!doctype html><html><head><title>Obchod</title><style>a{}</style></head><body><!-- nic --><div> </div></body></html>"),
  "chybějící text": () => new Response("<!doctype html><title>Obchod</title><h1>Database error</h1>"),
  "zpomalení": async () => (await wait(3000), ok()),
};
const sites = "weby:\n  - name: obchod.example.org\n    id: obchod\n    sources: [{ id: zaloha, interval_min: 60 }]\n";
/** Porucha začne minutu po kontrole, tedy v nejhorší chvíli. Vrací jen poplachy, ranní souhrn ne. */
async function run(fault: (() => Response | Promise<Response>) | null, calmTicks: number, ticks: number, backup = (_: number) => true) {
  const mails: { minute: number; html: string }[] = [];
  let minute = 0,
    broken = false;
  const env: Env = {
    DB: makeDb(),
    ALERT_EMAIL_FROM: "a@example.org",
    ALERT_EMAIL_TO: "b@example.org",
    EMAIL: { send: async (m: { html: string }) => (mails.push({ minute, html: m.html }), { messageId: "1" }) } as unknown as SendEmail,
  };
  vi.stubGlobal("fetch", async (u: string) =>
    new URL(u).hostname !== "obchod.example.org" ? new Response(null, { status: 404 }) : broken && fault ? fault() : ok(),
  );
  for (let i = -calmTicks; i <= ticks; i++) {
    broken = i > 0;
    minute = i * 15 - 1;
    const now = new Date(start + (i + calmTicks) * 900_000);
    await handleScheduled(env, now, sites);
    if (backup(i))
      await applyReport(env.DB, { schema: "ops-hub/report@1", project: "obchod", source: "zaloha", checks: [{ id: "zaloha.hotova", state: "ok" }] }, now, 60);
  }
  return mails.filter((m) => m.html.includes("🔴"));
}

it.each([
  ["HTTP 500", "HTTP 500"],
  ["nedostupný server", "spojení se nezdařilo"],
  ["prázdná stránka s kódem 200", "stránka je prázdná"],
  ["prázdné HTML s kódem 200", "stránka je prázdná"],
])("%s: přijde do 15 minut, jednou a s radou", async (name, reason) => {
  const mails = await run(FAULTS[name], 4, 3);
  expect(mails).toHaveLength(1);
  expect(mails[0].minute).toBe(14);
  expect(mails[0].html).toContain("obchod · Dostupnost webu");
  expect(mails[0].html).toContain(reason);
  expect(mails[0].html).toContain("Co udělat:</strong> Otevři stránku");
});
it("vynechaný cron: přijde do 15 minut od dvojnásobku intervalu a s radou", async () => {
  const mails = await run(null, 4, 12, (i) => i <= 0);
  expect(mails).toHaveLength(1);
  expect(mails[0].minute).toBeLessThanOrEqual(120 + 15);
  expect(mails[0].html).toContain("Zdroj přestal dodávat výsledky (zaloha)");
  expect(mails[0].html).toContain("Ověř plánovač");
});
it.each(["<div id=root></div><script src=/a.js></script>", "<html><head><script type=module src=/a.js></script></head><body></body></html>", "<img src=a.png>", "ok", "<p>Ahoj"])(
  "stránka %s prázdná není",
  (html) => expect(hasContent(html)).toBe(true),
);
it("týden klidu bez planého poplachu", async () => {
  expect(await run(null, 672, 0)).toEqual([]);
}, 60_000);

// Co hub ještě neumí. Až to doplní, tyto testy spadnou a přesunou se nahoru.
describe("známé mezery", () => {
  it.each(["chybějící text", "zpomalení"])("%s hub nepozná", async (name) => {
    expect(await run(FAULTS[name], 4, 2)).toEqual([]);
  }, 30_000);
  it("končící certifikát je jen varování, a to zprávu neposílá", () => {
    const pack = { status: "active", hosts: ["obchod.example.org"], certificates: [{ status: "active", expires_on: new Date(start + 5 * 86400_000).toISOString() }] };
    expect(certificate([pack], { id: "z", host: "obchod.example.org", project: "obchod" } as Parameters<typeof certificate>[1], new Date(start)).state).toBe("warn");
  });
  it("chyba po nasazení přijde jako výpadek, poslední nasazení ale neuvede", async () => {
    const [mail] = await run(FAULTS["HTTP 500"], 4, 1);
    expect(mail.html).not.toMatch(/[Pp]oslední nasazení/);
  });
});
