// Popis verzí, zjištění nové verze a jednorázové upozornění.
import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { handleFetch, handleScheduled } from "../src/index";
import { newer, parseReleases } from "../src/release-format";
import { checkRelease, OWN, releaseState, VERSION } from "../src/releases";
import type { Env } from "../src/types";

const next = { verze: "2099.1.2", nazev: "Nová <b>verze</b>", novinky: ["Umí víc."], opravy: [], udelej: ["Nic."] };
const now = new Date("2026-12-31T10:00:00Z");
let env: Env, send: ReturnType<typeof vi.fn>, remote: unknown, status: number;
beforeEach(() => {
  send = vi.fn(async () => ({ messageId: "1" }));
  remote = [next, ...OWN];
  status = 200;
  env = { DB: makeDb(), READ_TOKEN: "r".repeat(40), EMAIL: { send } as unknown as SendEmail, ALERT_EMAIL_FROM: "a@example.org", ALERT_EMAIL_TO: "b@example.org" };
  vi.stubGlobal("fetch", vi.fn(async (_: string) => new Response(JSON.stringify(remote), { status })));
});
afterEach(() => vi.unstubAllGlobals());

it("pořadí verzí se řídí datem, ne abecedou", () => {
  expect(newer("2026.12.31", "2026.12.30")).toBe(true);
  expect(newer("2027.1.2", "2026.12.31")).toBe(true);
  expect(newer("2026.12.9", "2026.12.10")).toBe(false);
  expect(newer("2026.12.30.2", "2026.12.30")).toBe(true);
  expect(newer("2026.12.30", "2026.12.30")).toBe(false);
});
it("popis bez obsahu, ve špatném pořadí nebo příliš dlouhý neprojde", () => {
  for (const bad of [
    [], {}, [{ ...next, novinky: [] }], [{ ...next, nazev: "" }], [{ ...next, verze: "1.2.3" }], [OWN[0], next], [next, next],
    [{ ...next, novinky: ["x".repeat(201)] }], [{ ...next, udelej: undefined }],
  ])
    expect(() => parseReleases(bad), JSON.stringify(bad).slice(0, 80)).toThrow("Popis verzí");
});
it("na novou verzi upozorní každý kanál jednou a po chybě to zkusí znovu", async () => {
  send.mockRejectedValueOnce(new Error("x"));
  await expect(checkRelease(env, now)).rejects.toThrow("nepodařilo odeslat");
  expect(await checkRelease(env, now)).toBe("nová verze 2099.1.2");
  await checkRelease(env, now);
  expect(send).toHaveBeenCalledTimes(2);
  const mail = send.mock.calls[1][0];
  expect(mail.html).toContain("Umí víc.");
  expect(mail.html).toContain("&lt;b&gt;");
  expect((await releaseState(env, true)).waiting).toEqual([next]);
  // Po aktualizaci nabídka zmizí hned, ne až po další kontrole.
  expect((await releaseState(env, true, "2099.1.2")).waiting).toEqual([]);
});
it("nedostupný popis není porucha hubu ani mezera v hlídání", async () => {
  status = 503;
  expect(await handleScheduled(env, now, null)).toBe(true);
  expect(await env.DB.prepare("SELECT last_ok FROM hub_jobs WHERE job='release'").first()).toEqual({ last_ok: 1 });
});
it("poslední verze nic neposílá a nečitelný popis nezmění uložený", async () => {
  await checkRelease(env, now);
  for (const [value, code] of [["{", 200], [[{ verze: "x" }], 200], [[next], 500]] as const) {
    remote = value;
    status = code;
    expect(await checkRelease(env, now)).toContain("další pokus za hodinu");
  }
  expect((await releaseState(env, true)).waiting).toHaveLength(1);
  status = 200;
  remote = OWN;
  send.mockClear();
  expect(await checkRelease(env, now)).toBe("poslední verze " + VERSION);
  expect((await releaseState(env, true)).waiting).toEqual([]);
  expect(send).not.toHaveBeenCalled();
});
it("ptá se každou hodinu, vlastníkův hub vůbec", async () => {
  const asked = () => vi.mocked(fetch).mock.calls.filter(([u]) => String(u).endsWith("verze.json")).length;
  await handleScheduled(env, now, null);
  await handleScheduled(env, new Date(+now + 2_700_000), null);
  expect(asked()).toBe(1);
  await handleScheduled(env, new Date(+now + 3_599_000), null);
  expect(asked()).toBe(2);
  await handleScheduled({ ...env, DB: makeDb() }, now);
  expect(asked()).toBe(2);
  const release = async (sites: null | "weby:\n  - name: a.cz\n" | undefined, e = env) =>
    ((await (await handleFetch(new Request("https://hub.example.org/v1/monitoring", { headers: { authorization: "Bearer " + env.READ_TOKEN } }), e, sites)).json()) as any).release;
  expect(await release(null, { ...env, COPY_REPO: "nekdo/ops-hub" })).toMatchObject({ install: "button", repo: "nekdo/ops-hub", waiting: [next] });
  expect(await release(null, { ...env, COPY_REPO: "nekdo/x?y", COPY_UPDATES: "0" })).toMatchObject({ repo: null, prepared: null });
  const copy = { ...env, COPY_REPO: "nekdo/ops-hub" };
  expect(await release(null, copy)).toMatchObject({ prepared: null });
  expect(await release(null, { ...copy, COPY_UPDATES: "0" })).toMatchObject({ prepared: false });
  expect(await release(null, { ...copy, COPY_UPDATES: "1" })).toMatchObject({ prepared: true });
  expect(await release("weby:\n  - name: a.cz\n")).toMatchObject({ install: "terminal" });
  expect(await release(undefined)).toBeNull();
});
it("správce si novou verzi ověří hned, bez zprávy do kanálů", async () => {
  const key = "w".repeat(40);
  const post = (e: Env, sites: null | undefined, token = key) =>
    handleFetch(
      new Request("https://hub.example.org/v1/release", {
        method: "POST",
        headers: { authorization: "Bearer " + token, origin: "https://hub.example.org", "x-ops-hub": "1", "content-type": "application/json" },
        body: "{}",
      }),
      { ...e, WRITE_TOKEN: key },
      sites,
    );
  expect((await post(env, null, env.READ_TOKEN)).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
  const r = await post(env, null);
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ release: { waiting: [next] } });
  expect(send).not.toHaveBeenCalled();
  expect((await post(env, null)).status).toBe(429);
  // Denní kontrola zprávu pošle dál, ruční ověření ji nespotřebuje.
  await checkRelease(env, now);
  expect(send).toHaveBeenCalledTimes(1);
  status = 503;
  expect((await post({ ...env, DB: makeDb() }, null)).status).toBe(502);
  vi.mocked(fetch).mockClear();
  expect((await post({ ...env, DB: makeDb() }, undefined)).status).not.toBe(200);
  expect(fetch).not.toHaveBeenCalled();
});
it("stránka vkládá stejné workflow, jaké je v souboru", () => {
  const source = /const WORKFLOW = `([\s\S]*?[^\\])`;/.exec(readFileSync("public/releases.js", "utf8"))![1];
  expect(source.replace(/\\([$`\\])/g, "$1")).toBe(readFileSync((existsSync("instalace") ? "instalace/" : "") + "aktualizace-kopie.yml", "utf8"));
});
