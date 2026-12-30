import { it, expect, vi } from "vitest";
import { week, referenceQuery, compareDays, audit } from "../scripts/srovnat-roboty.mjs";
const days = week("2026-12-28");
const group = (count: number, status?: number) => ({
  count,
  dimensions: { date: days[0], edgeResponseStatus: status },
});
const data = {
  raw: [group(10, 200), group(3, 403), group(2, 500), group(4, 301)],
  user: [group(3)],
  userSkip: [],
  training: [group(7)],
  trainingSkip: [group(2)],
  search: [],
  searchSkip: [],
  blocked: [group(3)],
  blockedSkip: [group(1)],
};
const stored = days.flatMap((day) =>
  Object.entries({ "ai.reads.training": 5, "ai.reads.user": 3, "ai.reads.search": 0, "ai.blocked": 2 }).map(
    ([metric, value]) => ({ day, metric, value: day === days[0] ? value : 0, project_id: "secret" }),
  ),
);
it("čte stejnou zónu včetně varianty www a do srovnání netahá osobní údaje", () => {
  const ref = referenceQuery("abc", "www.example.org", days);
  expect(ref.query).not.toMatch(/clientIp|clientRequestPath|userAgent/);
  expect(ref.variables.raw.clientRequestHTTPHost_in).toEqual(["www.example.org", "example.org"]);
  expect(ref.variables.training.edgeResponseStatus_lt).toBe(300);
  expect(ref.variables.raw.clientRequestPath_neq).toBe("/robots.txt");
  expect(ref.variables.blocked.edgeResponseStatus_in).toEqual([401, 403, 429]);
  expect(compareDays(days, stored, data)).toMatchObject({
    raw: 19,
    other: 6,
    filtered: 3,
    served: 8,
    refused: 2,
    checked: 28,
    residual: 0,
    differences: [],
  });
  expect(() => week("2026-13-01")).toThrow();
  expect(() => compareDays(days, stored.slice(1), data)).toThrow();
  expect(() => compareDays(days, stored, { ...data, user: [group(2), group(2)] })).toThrow();
  expect(() => compareDays(days, stored, { ...data, blockedSkip: null })).toThrow();
  expect(compareDays(days, stored, { ...data, training: [group(8)] })).toMatchObject({
    residual: -1,
    differences: [{ day: "2026-12-22", cloudflare: 6, hub: 5 }],
  });
});
it("i při shodě celkového součtu rozpozná chybu jednotlivého dne a nepovažuje mezeru za nulu", async () => {
  const sql = vi.fn((q: string) =>
    q.includes("JOIN checks_current") ? [{ id: "secret", url: "https://site.example.org", state: "ok" }] : stored,
  );
  const fetch = vi.fn(async (path: string) =>
    path === "/graphql" ? { data: { viewer: { zones: [data] } } } : { result: [{ id: "id", name: "example.org" }] },
  );
  const result = await audit("test", days.at(-1), sql, fetch);
  expect(result.matched).toBe(true);
  expect(JSON.stringify(result)).not.toMatch(/secret|example\.org|test/);
  const scan = vi.fn(async (path: string) =>
    path === "/graphql"
      ? { data: { viewer: { zones: [{ ...data, training: [group(6)], user: [group(4)] }] } } }
      : { result: [{ id: "id", name: "example.org" }] },
  );
  const second = await audit("test", days.at(-1), sql, scan);
  expect(second.matched).toBe(false);
  expect(second.totals.hubServed).toBe(second.totals.served);
  const few = await audit("test", days.at(-1), (q: string) => (q.includes("JOIN checks_current") ? sql(q) : []), fetch);
  expect(few.matched).toBe(false);
  expect(few.sites[0].error).toBeDefined();
});
