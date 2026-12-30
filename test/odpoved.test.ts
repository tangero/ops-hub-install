import { it, expect, vi, afterEach } from "vitest";
import { makeDb } from "./d1-shim";
import { handleScheduled } from "../src/index";
import { monitoring } from "../src/health";
import { readJson } from "../src/http";
import { parseSites, syncRegistry } from "../src/registry";
import { runWebConnector } from "../src/web";

afterEach(() => vi.unstubAllGlobals());
const sites = "weby:\n  - {name: demo.example.org, id: demo, health_url: 'https://demo.example.org/zdravi'}\n";
const time = (min: number) => new Date(Date.parse("2026-12-29T05:30:00Z") + min * 60000);

it("nepotvrdí zotavení ani z platného začátku příliš velké odpovědi a zastaví čtení", async () => {
  const db = makeDb();
  await syncRegistry(db, parseSites(sites), time(0));
  let stage = 0;
  const cancel = vi.fn();
  const encoder = new TextEncoder();
  const chunk = encoder.encode('{"status":"ok"}'.padEnd(65536));
  vi.stubGlobal("fetch", async (u: string) => {
    if (!u.endsWith("zdravi")) return new Response("ok");
    if (!stage) return Response.json({ status: "fail" });
    if (stage === 4) return Response.json({ status: "ok" });
    let reads = 0;
    return new Response(
      new ReadableStream({
        pull(c) {
          if (!reads++) c.enqueue(chunk);
          else c.enqueue(encoder.encode(" ".repeat(100)));
        },
        cancel,
      }),
      { status: stage === 3 ? 503 : 200, headers: stage === 2 ? { "Content-Length": "123456789" } : {} },
    );
  });
  const health = async () => {
    await runWebConnector(db, time(stage * 15));
    return db.prepare("SELECT state,message FROM checks_current WHERE check_id='web.health'").first();
  };
  expect(await health()).toMatchObject({ state: "fail" });
  for (stage = 1; stage <= 2; stage++) {
    expect(await health()).toMatchObject({ state: "unknown", message: expect.stringContaining("64 KiB") });
  }
  expect(await health()).toMatchObject({ state: "fail", message: "HTTP 503" });
  expect(cancel).toHaveBeenCalledTimes(4);
  expect(await db.prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NULL").first()).toEqual({ n: 1 });
  stage = 4;
  expect(await health()).toMatchObject({ state: "ok" });
  expect(await db.prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NULL").first()).toEqual({ n: 0 });
});

it("limit je v bajtech, čeština smí přijít po jednotlivých bajtech", async () => {
  const content = JSON.stringify({ name: "žluťoučký kůň" });
  const bytes = new TextEncoder().encode(content);
  const stream = () =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const b of bytes) c.enqueue(new Uint8Array([b]));
          c.close();
        },
      }),
    );
  expect(await readJson(stream(), bytes.length)).toMatchObject({ body: JSON.parse(content), content });
  expect(await readJson(stream(), bytes.length - 1)).toMatchObject({ error: { status: 413 } });
  expect(await readJson(new Response(new Uint8Array([0xe2, 0x82])), 200)).toMatchObject({ error: { status: 400 } });
});

it("samostatně ukáže poruchu dohledu a zadrží přesměrování přístupové adresy", async () => {
  const env = { DB: makeDb(), HEARTBEAT_URL: "https://pulse.example.org/jen-tady?token=nikam-neposlat" };
  let code = 302;
  const events: { url: string; redirect: string | undefined; timeout: boolean }[] = [];
  vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
    if (!u.startsWith("https://pulse.example.org")) return Response.json({ status: "ok" });
    events.push({ url: u, redirect: init.redirect, timeout: !!init.signal });
    return new Response("ok", { status: code, headers: { location: "https://jinde.example.org/" } });
  });
  expect(await handleScheduled(env, time(0), sites)).toBe(false);
  const status = async (n: number) => (await monitoring(env, time(n))).items.find((x) => x.id === "heartbeat");
  const failure = await status(1);
  expect(failure).toMatchObject({ state: "error", failures: 1, message: expect.stringContaining("302") });
  expect(JSON.stringify(failure)).not.toContain("nikam-neposlat");
  code = 200;
  expect(await handleScheduled(env, time(15), sites)).toBe(true);
  expect(await status(16)).toMatchObject({ state: "ok", failures: 0, first_result: "error" });
  expect(await handleScheduled(env, time(30), "weby: []")).toBe(false);
  expect(events).toHaveLength(3);
  expect(events[2]).toEqual({
    url: "https://pulse.example.org/jen-tady/fail?token=nikam-neposlat",
    redirect: "manual",
    timeout: true,
  });
});
