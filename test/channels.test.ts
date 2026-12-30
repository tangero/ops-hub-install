import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { applyReport } from "../src/report";
import { sendNotifications, notificationReport } from "../src/alerts";
import type { Env } from "../src/types";

const time = (n: number) => new Date(1796083200000 + n * 60000);
let env: Env, sent: string[], offline: Set<string>;
function report(state: "fail" | "unknown" | "ok", at = 0) {
  return applyReport(
    env.DB,
    {
      project: "demo",
      source: "ping",
      schema: "ops-hub/report@1",
      checks: [{ id: "provoz", state, message: "interní popis a @everyone" }],
    },
    time(at),
  );
}
beforeEach(() => {
  env = {
    DB: makeDb(),
    HUB_URL: "https://hub.example.org/",
    RESEND_API_KEY: "fake",
    ALERT_EMAIL_FROM: "x@example.org",
    ALERT_EMAIL_TO: "x@example.org",
    SLACK_WEBHOOK: "https://hooks.slack.com/services/TEST/TEST/PRIVATE",
    DISCORD_WEBHOOK: "https://discord.com/api/webhooks/1000/PRIVATE",
    TELEGRAM_BOT_TOKEN: "0000:PRIVATE",
    TELEGRAM_CHAT_ID: "-1234",
  };
  sent = [];
  offline = new Set();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (u: string, opts: RequestInit) => {
      const channel = u.includes("slack")
        ? "slack"
        : u.includes("discord")
          ? "discord"
          : u.includes("telegram")
            ? "telegram"
            : "email";
      if (channel !== "email") expect(opts.body).not.toContain("interní");
      if (channel === "email") expect(new Headers(opts.headers).get("Idempotency-Key")).toMatch(/^ops-hub\//);
      if (channel === "discord") expect(JSON.parse(String(opts.body)).allowed_mentions.parse).toEqual([]);
      if (offline.has(channel)) throw new Error("výpadek " + u);
      sent.push(channel + ((opts.body as string).includes("zase v pořádku") ? ":close" : ":open"));
      return channel === "slack"
        ? new Response("ok")
        : channel === "telegram"
          ? Response.json({ ok: true, result: { message_id: 8 } })
          : Response.json({ id: "75201" });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());
it("selhání jednoho kanálu neopakuje úspěšné zprávy, nepropíše tajnou adresu a další pokus uspěje", async () => {
  offline.add("slack");
  await report("fail");
  await expect(sendNotifications(env, time(1))).rejects.toThrow("slack");
  expect(sent.sort()).toEqual(["discord:open", "email:open", "telegram:open"]);
  expect(JSON.stringify(await env.DB.prepare("SELECT * FROM dispatch").all())).not.toContain("PRIVATE");
  offline.clear();
  expect(await sendNotifications(env, time(2))).toBe(1);
  expect(sent.at(-1)).toBe("slack:open");
  await report("unknown", 3);
  expect(await sendNotifications(env, time(4))).toBe(0);
  await report("ok", 5);
  offline.add("discord");
  await expect(sendNotifications(env, time(6))).rejects.toThrow("discord");
  offline.clear();
  expect(await sendNotifications(env, time(7))).toBe(1);
  expect(new Set(sent).size).toBe(8);
  expect(sent.length).toBe(8);
  expect(await sendNotifications(env, time(8))).toBe(0);
});
it("při souběhu má každý kanál jeden výsledek, neohlášený incident neposílá zotavení", async () => {
  await report("fail");
  offline.add("telegram");
  await Promise.allSettled([sendNotifications(env, time(1)), sendNotifications(env, time(1))]);
  expect(sent.length).toBe(3);
  offline.clear();
  await report("ok", 2);
  expect(await sendNotifications(env, time(3))).toBe(3);
  expect(sent.some((x) => x.startsWith("telegram"))).toBe(false);
});
it("blokuje jiného poskytovatele webhooku a nevyžaduje e-mail", async () => {
  env.SLACK_WEBHOOK = "https://example.org/hook";
  delete env.RESEND_API_KEY;
  await report("fail");
  await expect(sendNotifications(env, time(1))).rejects.toThrow("slack");
  expect(sent.sort()).toEqual(["discord:open", "telegram:open"]);
});

import { buildDigest } from "../src/digest";
import { overview } from "../src/api";
import { activeFindings } from "../src/findings";
import { parseSites, syncRegistry } from "../src/registry";
import { guidance } from "../src/guidance";
it("společná chyba dostane jeden návod, přechodný výpadek je vidět", async () => {
  await syncRegistry(
    env.DB,
    parseSites("weby:\n - {name: a.example.org, id: a}\n - {name: b.example.org, id: b}"),
    time(1),
  );
  for (const project of ["a", "b"])
    await applyReport(
      env.DB,
      { project, source: "hub-web", schema: "ops-hub/report@1", checks: [{ id: "web.uptime", state: "fail" }] },
      time(1),
    );
  const result = buildDigest(
    {
      overview: await overview(env.DB, time(2)),
      findings: await activeFindings(env.DB),
      checks: [],
      events: [
        { name: "web", check_id: "load", from_state: "ok", to_state: "fail" },
        { name: "web", check_id: "load", from_state: "fail", to_state: "ok" },
      ],
    },
    time(2),
  );
  expect(result.html).toContain("a.example.org");
  expect(result.html).toContain("b.example.org");
  expect(result.html.split(guidance("web.uptime").action)).toHaveLength(2);
  expect(result.html).toContain("Mezitím skončené výpadky");
});

it("při chybě druhé části zůstanou ve frontě jen nepotvrzené položky", async () => {
  const isolated = { DB: env.DB, SLACK_WEBHOOK: env.SLACK_WEBHOOK };
  const checks = Array.from({ length: 36 }, (_, i) => ({
    id: "test" + String(i).padStart(3, "0") + "." + "x".repeat(62),
    state: "fail" as const,
  }));
  await applyReport(env.DB, { project: "demo", source: "ping", schema: "ops-hub/report@1", checks }, time(0));
  let calls = 0;
  const accepted: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, o: RequestInit) => {
    const text = JSON.parse(String(o.body)).text;
    if (++calls === 2) return new Response("", { status: 429 });
    accepted.push(text);
    return new Response("ok");
  });
  await expect(sendNotifications(isolated, time(1))).rejects.toThrow("slack");
  const delivered = () =>
    env.DB.prepare("SELECT count(*) n FROM deliveries WHERE channel='slack'").first<{ n: number }>();
  const n = (await delivered())!.n;
  expect(n).toBeGreaterThan(0);
  expect(n).toBeLessThan(checks.length);
  expect(accepted.join(" ").match(/test\d{3}\./g)).toHaveLength(n);
  expect(await sendNotifications(isolated, time(16))).toBe(checks.length - n);
  expect((await delivered())!.n).toBe(checks.length);
  expect(await sendNotifications(isolated, time(17))).toBe(0);
  for (const check of checks) expect(accepted.filter((a) => a.includes(check.id))).toHaveLength(1);
  expect(accepted.every((s) => s.length <= 2000)).toBe(true);
}, 15000);
it("potvrzení příjemce je nutné i při HTTP 200 a Discord musí čekat na uložení", async () => {
  await report("fail");
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requested.push(url);
    return Response.json({ ok: false });
  });
  await expect(sendNotifications(env, time(1))).rejects.toThrow("email, slack, discord, telegram");
  expect(requested.some((u) => u.includes("discord.com/") && new URL(u).searchParams.get("wait") === "true")).toBe(
    true,
  );
  expect(await env.DB.prepare("SELECT count(*) n FROM deliveries").first()).toEqual({ n: 0 });
  await report("ok", 2);
  expect(await sendNotifications(env, time(3))).toBe(0);
});

it("omezená dávka neodstraní čekající výpadky a nehlásí jejich zotavení bez předchozí zprávy", async () => {
  const isolated = { DB: env.DB, DISCORD_WEBHOOK: env.DISCORD_WEBHOOK };
  const checks = Array.from({ length: 90 }, (_, i) => ({
    id: "queue" + String(i).padStart(3, "0") + "." + "z".repeat(68),
    state: "fail" as const,
  }));
  await applyReport(env.DB, { project: "demo", source: "ping", schema: "ops-hub/report@1", checks }, time(0));
  const messages: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, o: RequestInit) => {
    messages.push(JSON.parse(String(o.body)).content);
    return Response.json({ id: String(messages.length) });
  });
  const result = await notificationReport(isolated, time(1));
  expect(messages).toHaveLength(4);
  const inFirst = messages.join(" ").match(/queue\d{3}\./g)!.length;
  expect(inFirst).toBeLessThan(90);
  expect(result).toContain("čeká " + (90 - inFirst));
  const last = checks.at(-1)!;
  await applyReport(
    env.DB,
    { project: "demo", source: "ping", schema: "ops-hub/report@1", checks: [{ ...last, state: "ok" }] },
    time(2),
  );
  expect(await sendNotifications(isolated, time(16))).toBe(89 - inFirst);
  expect(messages.join(" ")).not.toContain(last.id);
  expect(messages.join(" ").match(/queue\d{3}\./g)).toHaveLength(89);
  expect(await sendNotifications(isolated, time(31))).toBe(0);
}, 15000);
it("při ztrátě potvrzení Resend zopakuje shodné doručení se stejným klíčem", async () => {
  const keys: string[] = [];
  const { DB, RESEND_API_KEY, ALERT_EMAIL_FROM, ALERT_EMAIL_TO } = env;
  const isolated = { DB, RESEND_API_KEY, ALERT_EMAIL_FROM, ALERT_EMAIL_TO };
  vi.stubGlobal("fetch", async (_url: string, o: RequestInit) => {
    keys.push(new Headers(o.headers).get("idempotency-key")!);
    return keys.length === 1 ? new Response(null, { status: 200 }) : Response.json({ id: "mail" });
  });
  await report("fail", 0);
  await expect(sendNotifications(isolated, time(1))).rejects.toThrow("email");
  expect(await sendNotifications(isolated, time(16))).toBe(1);
  expect(keys[1]).toBe(keys[0]);
  await report("ok", 17);
  expect(await sendNotifications(isolated, time(18))).toBe(1);
  expect(keys[2]).not.toBe(keys[0]);
});
