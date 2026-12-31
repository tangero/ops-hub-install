import { afterEach, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { handleScheduled } from "../src/index";
import { fetchSummary } from "../src/security";
import { summary } from "./summary-fixture";

const at = (min: number) => new Date(Date.parse("2026-12-15T04:00:00Z") + 60_000 * min);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("ze samostatné větve čte jen souhrn, při chybě nesáhne po starých datech na hlavní větvi", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: at(0) });
  const base = "https://api.github.com/repos/o/w/contents/";
  const env = { DB: makeDb(), REGISTRY_REPO: "o/w", REGISTRY_PATH: "inventory.yml", SECURITY_STATE_REF: "stav/prvni" };
  const requests: string[] = [];
  let ok = true;
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(url);
    if (url === base + "inventory.yml") return new Response("tier1:\n  - name: a.example.org\n    ops: {id: web-a, level: 1}\n");
    if (url.startsWith(base + "state/summary.json")) return Response.json(summary(), { status: ok ? 200 : 404 });
    return new Response("ok");
  });
  await handleScheduled(env, at(0));
  const ref = base + "state/summary.json?ref=stav%2Fprvni";
  expect(requests.filter(u => u.startsWith(base))).toEqual([base + "inventory.yml", ref]);
  requests.length = 0;
  ok = false;
  await expect(fetchSummary(env)).rejects.toThrow("404");
  for (const bad of ["", "a&ref=b", "../x", "/x", "x//y"]) {
    await expect(fetchSummary({ ...env, SECURITY_STATE_REF: bad })).rejects.toThrow("větev");
  }
  expect(requests).toEqual([ref]);
  ok = true;
  await fetchSummary({ ...env, SECURITY_STATE_REF: undefined });
  expect(requests.at(-1)).toBe(base + "state/summary.json");
});

it("provozní dohled rozliší dílčí poruchu, dvě chybějící hlášení s rezervou a návrat", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: at(0) });
  const target = "https://pulse.example.org/status";
  const env = { DB: makeDb(), HEARTBEAT_URL: target, HEARTBEAT_MODE: "provoz" };
  let last: number | undefined, down = false;
  const events: string[] = [];
  const receiver = (minute: number, ping?: string) => {
    if (ping === target) last = minute;
    const failed = ping === target + "/fail" || (last !== undefined && minute - last >= 15 + 20);
    if (down !== failed) events.push((failed ? "výpadek " : "návrat ") + minute);
    down = failed;
  };
  const signals: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.startsWith(target)) {
      expect(init?.body).toBeUndefined();
      expect(init?.headers).toBeUndefined();
      expect(init?.redirect).toBe("manual");
      signals.push(url);
      receiver((Date.now() - at(0).getTime()) / 60_000, url);
    }
    return Response.json({ status: "ok" });
  });
  // Registr selže, zbytek běhu pokračuje.
  expect(await handleScheduled(env, at(0), "weby: []")).toBe(false);
  expect(await env.DB.prepare("SELECT last_ok FROM hub_jobs WHERE job='registry'").first()).toEqual({ last_ok: 0 });
  expect(await env.DB.prepare("SELECT last_message FROM hub_jobs WHERE job='heartbeat'").first())
    .toMatchObject({ last_message: expect.stringContaining("dílčího") });
  expect(signals).toEqual([target]);
  for (const m of [15, 30, 34]) receiver(m);
  expect(events).toEqual([]);
  receiver(35);
  receiver(40);
  expect(events).toEqual(["výpadek 35"]);
  vi.setSystemTime(at(45));
  await handleScheduled(env, at(45), "weby: []");
  expect(events).toEqual(["výpadek 35", "návrat 45"]);

  const prepare = env.DB.prepare.bind(env.DB);
  const broken = vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
    if (sql.includes("AS silent_state")) throw new Error("výpadek kontroly ticha");
    return prepare(sql);
  });
  vi.setSystemTime(at(60));
  await handleScheduled(env, at(60), "weby: []");
  broken.mockRestore();
  expect(signals.at(-1)).toBe(target + "/fail");
  expect(events.at(-1)).toBe("výpadek 60");
});
