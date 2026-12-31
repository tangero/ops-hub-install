import { expect, it } from "vitest";
import { makeDb } from "./d1-shim";
import { applyReport, validateReport } from "../src/report";
import { displayLink, safeError } from "../src/redact";
import { parseSites, syncRegistry } from "../src/registry";
import { healthCheck } from "../src/web-probe";
import { overview, projectDetail } from "../src/api";
import { buildEmail, pendingNotifications } from "../src/alerts";
import { buildDigest } from "../src/digest";

const now = new Date("2026-12-30T06:00:00Z");
const base = { schema: "ops-hub/report@1" as const, project: "a", source: "mereni" };
const origin = "https://a.example.org/";
const link = origin + "tajna-cesta?podpis=skryta-hodnota#jmeno";
const examples = [
  "0".repeat(9) + ":" + "x".repeat(35),
  "sid=testovaci-relace",
  ["sk", "live", "inertni".repeat(2)].join("_"),
  ["AK", "IA", "Z".repeat(16)].join(""),
  ["sk", "test", "inertni".repeat(9)].join("_"),
  "vcp_" + "z".repeat(47),
  "vcp_" + "z".repeat(12),
  "nezname@example.org",
  link,
  "token=cizi-hodnota",
  '"access_token":"ukazkova hodnota"',
  "Cookie: male=kratke; sid=dalsi",
  "Set-Cookie: nazev=vyhradne-test; path=/",
  'heslo="zadrzet i bez koncove uvozovky',
];
const secret = /0000000|xxxxxx|testovaci-relace|inertni|ZZZZZZ|zzzzzz|nezname@|tajna-cesta|podpis=|skryta-hodnota|cizi-hodnota|ukazkova|kratke|dalsi|vyhradne-test|zadrzet/;

it("příjem i měření zdraví omezí tentýž údaj před zápisem, v historii i při odesílání", async () => {
  const db = makeDb();
  await syncRegistry(db, parseSites("weby:\n  - {id: a, name: a.example.org, url: 'https://a.example.org/'}"), now);
  const checks = examples.map((value, i) => ({
    id: "check." + i, state: "fail", area: value, message: "API chyba 503 " + value, unit: value, link, navic: value,
  }));
  const v = validateReport({ ...base, checks });
  expect(v.ok).toBe(true);
  if (!v.ok) return;
  for (const check of v.report.checks) {
    expect(check.link).toBe(origin);
    expect(check.message).toContain("API chyba 503");
    expect(check).not.toHaveProperty("navic");
    expect(JSON.stringify(check)).not.toMatch(secret);
  }
  await applyReport(db, v.report, now);
  for (const [i, value] of examples.entries()) {
    const sample = healthCheck(origin + "stav?podpis=skryta-hodnota", {
      status: 503, text: JSON.stringify({ issues: ["D1", value], internal: value }), ms: 3, tooLarge: false,
    });
    expect(sample.message).toContain("D1");
    expect(sample.link).toBe(origin + "stav");
    expect(JSON.stringify(sample)).not.toMatch(secret);
    await applyReport(db, { ...base, source: "hub-web", checks: [sample] }, new Date(+now+i*1000), 15, { rewriteOnMessage: true });
  }
  for (const table of ["checks_current", "check_events", "findings", "finding_events", "alerts", "sources"]) {
    const { results } = await db.prepare("SELECT * FROM " + table).all();
    expect(results.length).toBeGreaterThan(0);
    expect(JSON.stringify(results)).not.toMatch(secret);
  }
  expect(JSON.stringify(await projectDetail(db, "a", now))).not.toMatch(secret);
  const outgoing = buildEmail(await pendingNotifications(db, now), "https://monitor.example.org/");
  expect(JSON.stringify(outgoing)).not.toMatch(secret);
  const current = (await db.prepare("SELECT c.*, p.name FROM checks_current c JOIN projects p ON p.id=c.project_id").all()).results;
  const digest = buildDigest({ overview: await overview(db, now), events: [], checks: current }, now);
  expect(JSON.stringify(digest)).not.toMatch(secret);
});

it("zachová obyčejnou zprávu, krátký časový údaj a vynechá poškozený odkaz", () => {
  const regular = "D1 čeká 22 minut, počet 13, 12:45:00. HTTP 504. Klíčové slovo.";
  expect(safeError(regular)).toEqual(regular);
  expect(safeError("ukázka " + examples[2], undefined, 12)).not.toContain("sk_");
  expect(displayLink("https://a.example.org/100%", true)).toBeUndefined();
  expect(displayLink("https://name@a.example.org/")).toBeUndefined();
  expect(displayLink(origin + "sid%3Dkrátké", true)).toBe(origin);
});
