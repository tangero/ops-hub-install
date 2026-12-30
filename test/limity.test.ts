// Odhad jen pro kontrolu dostupnosti. Miniflare měří lokální dotazy a zápisy,
// nikoli dobu CPU skutečného účtu Cloudflare. Žádné skutečné požadavky.
import { afterEach, expect, it, vi } from "vitest";
import { runtime } from "./runtime";
import { handleScheduled } from "../src/index";

function meter(db: D1Database) {
  const count = { read: 0, written: 0, queries: 0, calls: 0 };
  const measure = (result: D1Result) => {
    count.read += result.meta.rows_read;
    count.written += result.meta.rows_written;
    count.queries++;
    return result;
  };
  const wrap = (s: D1PreparedStatement) => ({
    sql: s,
    bind: (...params: unknown[]) => wrap(s.bind(...params)),
    all: async () => {
      count.calls++;
      return measure(await s.all());
    },
    run: async () => {
      count.calls++;
      return measure(await s.run());
    },
    first: async (key?: string) => {
      count.calls++;
      // D1.first() zahodí metadata, proto zde čteme první řádek přes all().
      const row = measure(await s.all()).results[0] as Record<string, unknown> | undefined;
      return key ? (row?.[key] ?? null) : (row ?? null);
    },
  });
  const DB = {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: async (items: ReturnType<typeof wrap>[]) => {
      count.calls++;
      return (await db.batch(items.map((m) => m.sql))).map(measure);
    },
  } as unknown as D1Database;
  return { DB, count };
}

afterEach(() => vi.unstubAllGlobals());

it.each([1, 3, 10, 20])(
  "dostupnost · %i webů v místní D1",
  async (n) => {
    await runtime(
      "src/index.ts",
      {},
      async () => {
        throw new Error("Nepovolená síť");
      },
      async (_, db) => {
        const start = Date.parse("2026-10-12T00:00:00Z");
        const weby = Array.from({ length: n }, (_, i) => ({ id: "s" + i, name: "s" + i + ".example.org" }));
        const sites = JSON.stringify({ weby });
        let external = 0,
          broken = false;
        vi.stubGlobal("fetch", async (address: string) => {
          if (!/^https:\/\/s\d+\.example\.org\/(?:stav)?$/.test(address)) throw new Error("Cizí adresa");
          external++;
          return broken ? new Response(null, { status: 503 }) : Response.json({ status: "ok" });
        });
        const pass = async (tick: number, yml = sites) => {
          external = 0;
          const { DB, count } = meter(db);
          expect(await handleScheduled({ DB }, new Date(start + tick * 900000), yml)).toBe(true);
          expect(count.read).toBeGreaterThan(0);
          expect(count.written).toBeGreaterThan(0);
          return { ...count, external };
        };
        const cold = await pass(0);
        const stable = await pass(1);
        expect(stable.external).toBe(n);
        const total = { ...cold };
        const days = process.env.OPS_LIMITY === "den";
        if (days)
          for (let tick = 1; tick < 96; tick++) {
            const part = tick === 1 ? stable : await pass(tick);
            for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += part[k];
          }
        const health = JSON.stringify({ weby: weby.map((p) => ({ ...p, health_url: "https://" + p.name + "/stav" })) });
        const both = await pass(96, health);
        expect(both.external).toBe(2 * n);
        broken = true;
        const outage = await pass(97, health);
        expect(outage.external).toBe(4 * n);
        expect((await db.prepare("SELECT count(*) n FROM checks_current WHERE state='fail'").first()).n).toBe(n * 2);
        console.log(JSON.stringify({ n, cold, stable, both, outage, ...(days ? { day: total } : {}) }));
      },
    );
  },
  120000,
);
