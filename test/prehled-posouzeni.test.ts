import { it, expect } from "vitest";
import { makeDb } from "./d1-shim";
import { overview, projectDetail } from "../src/api";
import { parseSites, syncRegistry } from "../src/registry";
import { applyReport } from "../src/report";

it("zelená technická kontrola nezakryje otevřenou zranitelnost, odklad platí jen na vybraném webu", async () => {
  const db = makeDb();
  const now = new Date("2026-12-30T06:00:00Z");
  await syncRegistry(
    db,
    parseSites("weby:\n  - {id: a, name: a.example.org, repo: a}\n  - {id: b, name: b.example.org, repo: b}"),
    now,
  );
  for (const project of ["a", "b"]) {
    await applyReport(
      db,
      {
        project,
        source: "hub-security",
        schema: "ops-hub/report@1",
        checks: [
          { id: "security.alerts", area: "bezpečnost", state: "ok", message: "nic naléhavého" },
          { id: "security.triage", area: "bezpečnost", state: "ok", value: 5 },
        ],
      },
      now,
      1440,
    );
  }
  const check = async (id: string, review: number, active: number) => {
    const count = { to_review: review, open_advisories: active };
    expect((await overview(db, now)).projects.find((p) => p.id === id)).toMatchObject({ state: "ok", ...count });
    expect(await projectDetail(db, id, now)).toMatchObject(count);
  };
  await check("a", 5, 0);
  await db
    .prepare("INSERT INTO security_scans(project_id,repo,generated_at,complete) SELECT id,repo,?,1 FROM projects")
    .bind(now.toISOString())
    .run();
  for (const ident of ["first", "second"])
    await db
      .prepare(
        `INSERT INTO findings(project_id,fingerprint,group_key,source,check_id,title,kind,severity,evidence,first_seen,opened_at,last_seen,updated_at,phase)
 SELECT id,?,'one','hub-security','security.alerts','one','advisory','review','{"package":"one"}',updated_at,updated_at,updated_at,updated_at,'review' FROM projects`,
      )
      .bind(ident)
      .run();
  await check("a", 1, 2);
  // Nová kontrola nemá index. U stávajících položek dál platí naše posouzení.
  await db.prepare("UPDATE security_scans SET complete=0 WHERE project_id='a'").run();
  await check("a", 1, 2);
  await db.prepare("DELETE FROM checks_current WHERE project_id='a' AND check_id='security.triage'").run();
  await check("a", 1, 2);
  await db.prepare("UPDATE findings SET impact='affected' WHERE project_id='a'").run();
  await check("a", 0, 2);
  await db.prepare("UPDATE findings SET phase='deployed' WHERE project_id='a'").run();
  await check("a", 0, 2);
  await db.prepare("UPDATE findings SET revisit_at='2027-01-15T00:00:00.000Z' WHERE project_id='b'").run();
  await check("a", 0, 2);
  await check("b", 0, 0);
  await db.prepare("INSERT INTO paused_sources VALUES('hub-security')").run();
  expect((await overview(db, now)).projects[0]).toMatchObject({ state: "unknown", open_advisories: 0, to_review: 0 });
});
