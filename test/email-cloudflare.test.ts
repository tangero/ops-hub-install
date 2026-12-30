// Odesílání přes vazbu Cloudflare Email Service a zkušební zpráva.
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { applyReport } from "../src/report";
import { canEmail, sendEmail, sendNotifications } from "../src/alerts";
import { handleFetch } from "../src/index";
import type { Env } from "../src/types";

const HUB = "https://hub.example.org";
const TOKEN = "w".repeat(40);
let env: Env;
let send: ReturnType<typeof vi.fn>;
beforeEach(() => {
  send = vi.fn(async () => ({ messageId: "<1@example.org>" }));
  env = {
    DB: makeDb(),
    HUB_URL: HUB + "/",
    WRITE_TOKEN: TOKEN,
    EMAIL: { send } as unknown as SendEmail,
    ALERT_EMAIL_FROM: "hub@ops-hub.example.org",
    ALERT_EMAIL_TO: "a@example.org, b@example.org",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ id: "resend" })),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const test = (headers: Record<string, string> = {}) =>
  handleFetch(
    new Request(HUB + "/v1/notify-test", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + TOKEN,
        Origin: HUB,
        "x-ops-hub": "1",
        "content-type": "application/json",
        ...headers,
      },
      body: "{}",
    }),
    env,
  );

it("upozornění odejde přes vazbu jednou a po chybě se zopakuje", async () => {
  await applyReport(
    env.DB,
    { project: "demo", source: "ping", schema: "ops-hub/report@1", checks: [{ id: "provoz", state: "fail" }] },
    new Date("2026-12-30T10:00:00Z"),
  );
  send.mockRejectedValueOnce(Object.assign(new Error("a@example.org"), { code: "E_DELIVERY_FAILED" }));
  await expect(sendNotifications(env, new Date("2026-12-30T10:01:00Z"))).rejects.toThrow("email");
  expect(await sendNotifications(env, new Date("2026-12-30T10:16:00Z"))).toBe(1);
  expect(await sendNotifications(env, new Date("2026-12-30T10:31:00Z"))).toBe(0);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0]).toMatchObject({
    from: "hub@ops-hub.example.org",
    to: ["a@example.org", "b@example.org"],
    subject: "ops-hub: 1 nový problém",
  });
  expect(fetch).not.toHaveBeenCalled();
});
it("Resend má přednost, samotná vazba bez adres nestačí", async () => {
  env.RESEND_API_KEY = "k";
  await sendEmail(env, "x", "y");
  expect(send).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
  delete env.RESEND_API_KEY;
  delete env.ALERT_EMAIL_TO;
  expect(canEmail(env)).toBe(false);
});
it("chyba nese jen kód, chybějící potvrzení a mlčící služba nejsou úspěch", async () => {
  send.mockRejectedValueOnce(Object.assign(new Error("a@example.org"), { code: "E_RECIPIENT_NOT_ALLOWED" }));
  await expect(sendEmail(env, "x", "y")).rejects.toThrow(/^Cloudflare Email E_RECIPIENT_NOT_ALLOWED$/);
  send.mockRejectedValueOnce(new Error("a@example.org"));
  await expect(sendEmail(env, "x", "y")).rejects.toThrow(/^Cloudflare Email E_UNKNOWN$/);
  send.mockResolvedValueOnce({});
  await expect(sendEmail(env, "x", "y")).rejects.toThrow("nepotvrdil");
  vi.useFakeTimers();
  send.mockReturnValueOnce(new Promise(() => {}));
  const slow = expect(sendEmail(env, "x", "y")).rejects.toThrow("E_TIMEOUT");
  await vi.advanceTimersByTimeAsync(12_000);
  await slow;
});
it("zkušební zprávu spustí jen správce, nejvýš jednou za 20 sekund, a tajná adresa neunikne", async () => {
  expect((await test({ Authorization: "Bearer spatny" })).status).toBe(403);
  expect((await test({ Origin: "https://cizi.example" })).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
  env.SLACK_WEBHOOK = "https://hooks.slack.com/services/TEST/TEST/PRIVATE";
  vi.mocked(fetch).mockRejectedValueOnce(new Error("výpadek " + env.SLACK_WEBHOOK));
  const first = await test();
  const body = await first.text();
  expect(JSON.parse(body).results).toEqual([
    { channel: "email", ok: true },
    { channel: "slack", ok: false, error: "Odeslání selhalo" },
  ]);
  expect(body).not.toContain("PRIVATE");
  expect((await test()).status).toBe(429);
  expect(send).toHaveBeenCalledTimes(1);
  expect((await env.DB.prepare("SELECT COUNT(*) n FROM deliveries").first<{ n: number }>())?.n).toBe(0);
});
