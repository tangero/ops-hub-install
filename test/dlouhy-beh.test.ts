// Časově zhuštěná zkouška plánovače. Nenahrazuje 14 dní používání lidmi.
import { afterEach, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { handleScheduled } from "../src/index";
import { changes } from "../src/findings";
import { localTime } from "../src/traffic";
import type { Env } from "../src/types";

afterEach(() => vi.unstubAllGlobals());

it.each(["2026-03-22", "2026-10-18"])(
  "14 dní po 15 minutách přes změnu času od %s",
  async (start) => {
    const db = makeDb();
    const env: Env = {
      DB: db,
      ALERT_EMAIL_FROM: "ops@example.org",
      ALERT_EMAIL_TO: "test@example.org",
      RESEND_API_KEY: "pokus",
      SLACK_WEBHOOK: "https://hooks.slack.com/services/TEST/TEST/TEST",
      HEARTBEAT_URL: "https://pulse.example.org/status",
    };
    const names = ["a", "b", "c"];
    const sites = JSON.stringify({
      weby: names.map((id) => ({ id, name: id + ".example.org", health_url: "https://" + id + ".example.org/health" })),
    });
    const deliveries: { tick: number; body: string; channel: string }[] = [];
    const digests: { date: string; hour: number; content: string }[] = [];
    const heartbeat: number[] = [];
    const duplicates = new Set();
    const invalid: string[] = [];
    let checks = 0,
      attempted = 0,
      tick = 0,
      now = new Date();
    const incident = 2 * 96 + 49;
    const repeated = 9 * 96 + 45;
    // Incident na dvou webech. Třetí nemá potíže.
    vi.stubGlobal("fetch", async (raw: string, init?: RequestInit) => {
      const u = new URL(raw);
      if (u.hostname === "pulse.example.org") {
        if (u.pathname.endsWith("/fail")) heartbeat.push(tick);
        attempted++;
        return new Response("ok");
      }
      if (u.hostname === "api.resend.com") {
        const key = new Headers(init!.headers).get("idempotency-key")!;
        if (!key || duplicates.has(key)) invalid.push("Opakovaný klíč doručení");
        duplicates.add(key);
        const data = JSON.parse(String(init?.body));
        if (key.startsWith("digest/")) {
          const local = localTime(now, "Europe/Prague");
          digests.push({ date: local.day, hour: local.hour, content: data.html });
        } else deliveries.push({ channel: "email", tick, body: data.html });
        return Response.json({ id: "message" });
      }
      if (u.hostname === "hooks.slack.com") {
        if (tick === incident) return new Response(null, { status: 503 });
        deliveries.push({ tick, channel: "slack", body: JSON.parse(String(init?.body)).text });
        return new Response("ok");
      }
      if (names.some((n) => u.hostname === n + ".example.org")) {
        checks++;
        if (u.pathname === "/") return new Response("ok");
        const a = u.hostname.startsWith("a.");
        const b = u.hostname.startsWith("b.");
        const offset = tick - incident;
        if ((a || b) && offset === 1) return new Response("není JSON");
        if (((a || b) && offset === 0) || (a && (offset === 2 || tick === repeated)))
          return Response.json({ status: "fail", issues: ["Pouze v testovacím e-mailu"] });
        return Response.json({ status: "ok" });
      }
      // Popis verzí smí číst jen jednou denně. Nedostupný GitHub tu zároveň nesmí ohlásit poruchu hubu.
      if (u.pathname.endsWith("/verze.json")) return new Response("[]", { status: 404 });
      invalid.push(u.hostname);
      return new Response(null, { status: 404 });
    });
    const errors: number[] = [];
    const first = Date.parse(start + "T00:00:00Z");
    const span = 14 * 96;
    const cursors: number[] = [];
    for (tick = 0; tick < span; tick++) {
      now = new Date(first + tick * 15 * 60000);
      if (!(await handleScheduled(env, now, sites))) errors.push(tick);
      if (tick === incident - 1 || tick === repeated - 1) cursors.push((await changes(db, null)).cursor);
    }
    expect(invalid).toEqual([]);
    expect(digests).toHaveLength(14);
    expect(new Set(digests.map((x) => x.date)).size).toBe(14);
    expect(digests.every((x) => x.hour === 8)).toBe(true);
    expect(digests.filter((d) => d.content.includes("Mezitím skončené výpadky"))).toHaveLength(2);
    expect(errors).toEqual([incident]);
    expect(attempted).toBe(span);
    expect(heartbeat).toEqual([incident]);
    expect(checks).toBe(span * 6);
    for (const name of ["email", "slack"]) {
      const messages = deliveries.filter((d) => d.channel === name);
      expect(messages.map((m) => m.tick)).toEqual([
        name === "email" ? incident : incident + 1,
        incident + 2,
        incident + 3,
        repeated,
        repeated + 1,
      ]);
      expect(messages[0].body).toContain("a · Zdraví aplikace");
      expect(messages[0].body).toContain("b · Zdraví aplikace");
      expect(messages[1].body).toContain("b · Zdraví aplikace");
      expect(messages[2].body).toContain("a · Zdraví aplikace");
      if (name === "slack") expect(messages.map((x) => x.body).join("")).not.toContain("testovacím");
    }
    const incidents = (await db.prepare("SELECT project_id,closed_at FROM alerts ORDER BY opened_at,project_id").all())
      .results;
    expect(incidents.map((x) => x.project_id)).toEqual(["a", "b", "a"]);
    expect(incidents.every((x) => x.closed_at)).toBe(true);
    expect(await db.prepare("SELECT count(*) n FROM deliveries WHERE recovery_sent IS NOT NULL").first()).toEqual({
      n: 6,
    });
    const fresh = (await changes(db, cursors[0])).events;
    expect(fresh.filter((x) => x.event === "verified")).toHaveLength(3);
    expect(fresh.filter((x) => x.event === "gap")).toHaveLength(2);
    expect((await changes(db, cursors[1])).events.map((x) => x.event)).toEqual(["returned", "verified"]);
  },
  60000,
);
