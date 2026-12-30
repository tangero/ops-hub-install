import { it, expect } from "vitest";
import { startDemo } from "../scripts/ukazka.mjs";

it("ukázka po ukončení zapomene stav a nabízí pouze místní zkušební funkce", async () => {
  for (const round of [1, 2]) {
    const demo = await startDemo();
    const base = demo.url;
    try {
      expect(new URL(base).hostname).toBe("127.0.0.1");
      const sample = (await (await fetch(base + "/v1/overview")).json()) as {
        projects: { id: string; traffic?: { days: unknown[] } }[];
      };
      expect(sample.projects).toHaveLength(3);
      const magazine = sample.projects.find((p) => p.id === "b");
      expect(magazine).toMatchObject({
        traffic: { provider: "GA4", summary: { last7: 350, prev7: 700, change_pct: -50 } },
        ai: { last7: 560, prev7: 560, blocked7: 28 },
      });
      expect(magazine?.traffic?.days).toHaveLength(30);
      const page = await fetch(base);
      expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
      expect(page.headers.get("cache-control")).toBe("no-store");
      const html = await page.text();
      expect(html).toContain("Místní ukázka");
      // Každý skript stránky musí ukázka opravdu vydat.
      for (const [, src] of html.matchAll(/<script[^>]* src="([^"]+)"/g)) {
        const script = await fetch(base + src);
        await script.body?.cancel();
        expect(script.status, src).toBe(200);
      }
      const post = async (path: string, origin = base) => {
        const r = await fetch(base + path, {
          method: "POST",
          headers: { origin, "content-type": "application/json", "x-ops-hub": "1" },
          body: "{}",
        });
        await r.body?.cancel();
        return r.status;
      };
      for (const path of ["/v1/report", "/v1/verify", "/v1/mcp", "/v1/ukazka/other"])
        expect(await post(path)).toBe(403);
      expect(await post("/v1/ukazka/ok", "https://example.org")).toBe(403);
      expect((await fetch(base + "/v1/ukazka/ok")).status).toBe(403);
      for (const path of ["/weby.yml", "/.dev.vars", "/wrangler.toml", "/test/ukazka.sql"])
        expect((await fetch(base + path)).status).toBe(404);
      const list = async () =>
        (
          (await (await fetch(base + "/v1/findings")).json()) as {
            groups: { id: number; check_id: string; gap_since: string | null; phase: string }[][];
          }
        ).groups
          .flat()
          .find((f) => f.check_id === "web.uptime");
      const initial = await list();
      expect(initial).toMatchObject({ gap_since: null, phase: "new" });
      expect(await post("/v1/ukazka/unknown")).toBe(200);
      expect(await list()).toMatchObject({ id: initial!.id, gap_since: expect.any(String) });
      expect(await post("/v1/ukazka/fail")).toBe(200);
      expect(await list()).toMatchObject({ id: initial!.id, gap_since: null, phase: "new" });
      expect(await post("/v1/ukazka/ok")).toBe(200);
      expect(await list()).toBeUndefined();
      if (round === 2) break;
      expect(await post("/v1/ukazka/fail")).toBe(200);
      expect(await list()).toMatchObject({ id: initial!.id, phase: "returned" });
    } finally {
      await demo.close();
    }
  }
}, 30000);
