import { it, expect } from "vitest";
import { makeDb } from "./d1-shim";
import { applyReport, validateReport } from "../src/report";
import { activeFindings } from "../src/findings";
import { overview } from "../src/api";
import { parseSites, syncRegistry } from "../src/registry";
import { pendingNotifications, buildEmail } from "../src/alerts";
import { buildDigest } from "../src/digest";

const now = new Date("2026-12-30T06:00:00Z");
const base = { schema: "ops-hub/report@1" as const, project: "a", source: "mereni" };
const message =
  "Složka SOUKROMA. API chyba 502. Klíč token=zadrzet. Bearer skryt. adresa https://example.org/stav?podpis=skryt nebo nikdo@example.org.";
const end = /skryt|zadrzet|nikdo|podpis=/;
it("při příjmu hlášení webu zakryje běžné údaje i ve starší chybě odeslané jako zpráva", () => {
  const parsed = validateReport({
    ...base,
    checks: [{ id: "novinky", state: "warn", message, unit: "f@a.org", area: "token=skryt" }],
  });
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(JSON.stringify(parsed.report)).not.toMatch(end);
  expect(parsed.report.checks[0].unit).not.toContain("f@a.org");
  expect(parsed.report.checks[0].message).toContain("API chyba 502");
  expect(parsed.report.checks[0].message).toContain("[e-mail]");
});
it("souhrn a okamžité upozornění odkazují na detail v hubu a nepřeposílají volný text ze starých zpráv a kontroly zdraví", async () => {
  const db = makeDb();
  await syncRegistry(db, parseSites("weby:\n  - {id: a, name: demo.example.org}"), now);
  await applyReport(
    db,
    { ...base, checks: [{ id: "data", state: "fail", message, link: "https://example.org/stav?podpis=skryt" }] },
    now,
  );
  await applyReport(
    db,
    {
      ...base,
      source: "hub-web",
      checks: [
        { id: "web.health", state: "fail", message, link: "https://example.org/stav" },
        { id: "web.uptime", state: "fail", message: "HTTP 502", link: "https://example.org/" },
      ],
    },
    now,
  );
  const findings = await activeFindings(db),
    hub = "https://monitor.example.org";
  expect(findings).toHaveLength(3);
  const messages = await pendingNotifications(db, now);
  expect(messages).toHaveLength(3);
  const email = buildEmail(messages, hub);
  const checks = (
    await db.prepare("SELECT c.*, p.name FROM checks_current c JOIN projects p ON p.id=c.project_id").all()
  ).results;
  const data = { overview: await overview(db, now), events: [], checks };
  const digest = buildDigest({ ...data, findings }, now, hub);
  for (const { html } of [email, digest]) {
    expect(html).toContain("HTTP 502");
    for (const f of findings) expect(html).toContain(`href="${hub}/#nalezy/${f.id}"`);
  }
  for (const { html } of [
    email,
    digest,
    buildDigest(data, now, hub),
    buildEmail(messages, "https://upozorneni:skryt@monitor.example.org/"),
  ]) {
    expect(html).not.toMatch(end);
    expect(html).not.toContain("SOUKROMA");
    expect(html).toContain("data");
  }
});
