import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { makeDb } from "./d1-shim";
import { channelStates } from "../src/alerts";
import { handleFetch } from "../src/index";
import type { Env } from "../src/types";

const env = (more: Partial<Env> = {}) => ({ DB: makeDb(), READ_TOKEN: "r".repeat(40), ...more }) as Env;
const states = (more: Partial<Env>) =>
  Object.fromEntries(channelStates(env(more)).map((c) => [c.id, c.missing.length ? c.missing : c.invalid.length ? { invalid: c.invalid } : c.state]));
const EMAIL = {} as SendEmail;

it("rozliší vypnutý, neúplný a zapnutý kanál", () => {
  expect(states({ EMAIL })).toEqual({ email: "off", telegram: "off", discord: "off", slack: "off" });
  expect(states({ RESEND_API_KEY: "k", TELEGRAM_CHAT_ID: "1", DISCORD_WEBHOOK: "https://discord.com/api/webhooks/1/a", SLACK_WEBHOOK: "https://firma.slack.com/archives/C1" })).toEqual({
    email: ["ALERT_EMAIL_FROM", "ALERT_EMAIL_TO"],
    telegram: ["TELEGRAM_BOT_TOKEN"],
    discord: "on",
    slack: { invalid: ["SLACK_WEBHOOK"] },
  });
  const addresses = { ALERT_EMAIL_FROM: "a@example.org", ALERT_EMAIL_TO: "b@example.org" };
  expect(states(addresses).email).toEqual(["vazba EMAIL"]);
  expect(states({ ...addresses, EMAIL }).email).toBe("on");
});
it("šablona tlačítka má vazbu pro e-maily a stránka Resend nenabízí", () => {
  const template = readFileSync(existsSync("instalace") ? "instalace/wrangler.jsonc" : "wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "");
  expect(JSON.parse(template).send_email).toEqual([{ name: "EMAIL" }]);
  expect(readFileSync("public/index.html", "utf8")).not.toMatch(/resend/i);
});
it("stránka dostane názvy nastavení, ne jejich hodnoty, a jen po přihlášení", async () => {
  const secret = "https://hooks.slack.com/services/a/b/tajne";
  const e = env({ SLACK_WEBHOOK: secret, ALERT_EMAIL_TO: "tajny@example.org" });
  const get = (headers: HeadersInit) =>
    handleFetch(new Request("https://hub.example.org/v1/monitoring", { headers }), e, null);
  expect((await get({})).status).toBe(401);
  const text = await (await get({ authorization: "Bearer " + "r".repeat(40) })).text();
  expect(JSON.parse(text).channels).toHaveLength(4);
  expect(text).not.toContain("tajn");
});
