import { it, expect } from "vitest";
import { runtime, Reply } from "./runtime";
import { pendingNotifications } from "../src/alerts";
import { applyReport } from "../src/report";

const time = (min: number) => new Date(Date.parse("2026-12-29T08:00:00Z") + min * 60000);
const at = (n: number) => time(n).toISOString();
it("přechod z 0005 obnoví jen nedoložené zotavení a zachová historii, klíče a úspěšná doručení", async () => {
  const read = "a".repeat(36);
  await runtime(
    "src/index.ts",
    { READ_TOKEN: read },
    async () => new Reply(null, { status: 500 }),
    async (mf, db) => {
      expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
      const query = async (q: string) => (await db.prepare(q).all()).results;
      expect(await query("SELECT value FROM metric_daily")).toEqual([{ value: 7 }]);
      expect(await query("SELECT metric,value,origin FROM metric_archive")).toEqual([
        { metric: "ai.reads.user", value: 900, origin: "ai:v1:https://example.org/" },
      ]);
      expect(await query("SELECT * FROM checks_current WHERE check_id='ai.roboti'")).toEqual([]);
      expect(await query("SELECT token_sha256 FROM push_tokens")).toEqual([{ token_sha256: "d".repeat(64) }]);
      expect(await query("SELECT check_id FROM alerts WHERE closed_at IS NULL ORDER BY check_id")).toEqual(
        ["degraded", "missing", "open", "sent"].map((check_id) => ({ check_id })),
      );
      const findings = await query("SELECT check_id,gap_since FROM findings WHERE closed_at IS NULL ORDER BY check_id");
      expect(findings).toEqual([
        { check_id: "degraded", gap_since: null },
        { check_id: "missing", gap_since: at(2) },
        { check_id: "open", gap_since: null },
        { check_id: "sent", gap_since: at(2) },
      ]);
      const active = await mf.dispatchFetch("https://hub.example.org/v1/findings", {
        headers: { authorization: "Bearer " + read },
      });
      expect(active.status).toBe(200);
      expect((await active.json()).groups).toHaveLength(4);
      const pending = await pendingNotifications(db, time(10));
      expect(pending.filter((n) => n.kind === "close")).toHaveLength(1);
      expect(pending.find((n) => n.kind === "close")?.text).toContain("recovered");
      expect(pending.find((n) => n.kind === "open")?.text).toContain("sent");
      await applyReport(
        db,
        {
          schema: "ops-hub/report@1",
          project: "example",
          source: "probe",
          checks: [
            { id: "missing", state: "fail" },
            { id: "sent", state: "ok" },
            { id: "degraded", state: "ok" },
          ],
        },
        time(12),
      );
      expect((await pendingNotifications(db, time(13))).filter((n) => n.kind === "close")).toHaveLength(3);
      expect(await query("SELECT check_id FROM alerts WHERE closed_at IS NULL ORDER BY check_id")).toEqual([
        { check_id: "missing" },
        { check_id: "open" },
      ]);
      expect(await query("SELECT count(*) n FROM alerts WHERE check_id='missing'")).toEqual([{ n: 1 }]);
    },
    false,
    async (db) => {
      const put = (sql: string, ...values: unknown[]) =>
        db
          .prepare(sql)
          .bind(...values)
          .run();
      await put(
        "INSERT INTO projects(id,name,url,updated_at) VALUES ('example','example.org','https://example.org/',?)",
        at(0),
      );
      await put(
        "INSERT INTO push_tokens(project_id,token_sha256,created_at) VALUES ('example',?,?)",
        "d".repeat(64),
        at(0),
      );
      await put("INSERT INTO metric_daily VALUES('example','traffic.visits','2026-12-28',7)");
      await put("INSERT INTO metric_daily VALUES('example','ai.reads.user','2026-12-28',900)");
      await put(
        "INSERT INTO checks_current(project_id,check_id,source,state,observed_at,changed_at,written_at) VALUES('example','ai.roboti','hub-ai','ok',?,?,?)",
        at(0),
        at(0),
        at(0),
      );
      for (const [check, state] of Object.entries({
        open: "fail",
        missing: "unknown",
        sent: "unknown",
        degraded: "warn",
        after: "unknown",
        recovered: "ok",
        done: "ok",
      })) {
        await put(
          "INSERT INTO alerts(project_id,check_id,opened_at,closed_at,last_notified_at) VALUES ('example',?,?,?,?)",
          check,
          at(0),
          state === "fail" ? null : at(2),
          at(["sent", "done"].includes(check) ? 3 : 1),
        );
        await put(
          "INSERT INTO checks_current(project_id,check_id,source,state,observed_at,changed_at,written_at) VALUES('example',?,'probe',?,?,?,?)",
          check,
          state,
          at(5),
          at(2),
          at(5),
        );
        if (state !== "fail")
          await put(
            "INSERT INTO check_events(project_id,check_id,from_state,to_state,at) VALUES('example',?,'fail',?,?)",
            check,
            state,
            at(2),
          );
        if (check === "after") {
          await put(
            "INSERT INTO check_events(project_id,check_id,from_state,to_state,at) VALUES('example',?,'unknown','ok',?)",
            check,
            at(3),
          );
          await put(
            "INSERT INTO check_events(project_id,check_id,from_state,to_state,at) VALUES('example',?,'ok','unknown',?)",
            check,
            at(4),
          );
        }
      }
    },
  );
}, 30000);

// Chování verze do migrace 0005. K potvrzenému stavu přidá odlišnou druhou
// dávku i v době, kdy nová databáze už přechod sama uložila.
it("při střídání verzí Workeru je každý přechod jednou a zotavení až po ok", async () => {
  await runtime(
    "src/index.ts",
    {},
    async () => new Reply(null, { status: 500 }),
    async (_mf, db) => {
      await db.prepare("INSERT INTO projects(id,name,updated_at) VALUES('example','example',?)").bind(at(0)).run();
      let delayed: D1PreparedStatement[] = [];
      const states = ["fail", "unknown", "fail", "ok", "fail", "warn", "ok"] as const;
      for (const [i, state] of states.entries()) {
        const source = "watch";
        const prev = i ? states[i - 1] : null;
        await applyReport(
          db,
          { project: "example", schema: "ops-hub/report@1", source, checks: [{ id: "mail", state }] },
          time(i),
          15,
        );
        const old = [
          db
            .prepare(
              "INSERT INTO check_events(project_id,check_id,from_state,to_state,at) VALUES('example','mail',?,?,?)",
            )
            .bind(prev, state, at(i)),
        ];
        if (state === "fail")
          old.push(
            db
              .prepare(
                `INSERT INTO alerts(project_id,check_id,opened_at) VALUES('example','mail',?)
       ON CONFLICT(project_id,check_id) WHERE closed_at IS NULL DO NOTHING`,
              )
              .bind(at(i)),
          );
        else if (prev === "fail")
          old.push(
            db
              .prepare(
                "UPDATE alerts SET closed_at=? WHERE project_id='example' AND check_id='mail' AND closed_at IS NULL",
              )
              .bind(at(i)),
          );
        if (i === 4) delayed = old;
        await db.batch(old);
        expect((await db.prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NULL").first())?.n).toBe(
          state === "ok" ? 0 : 1,
        );
      }
      await db.batch(delayed);
      expect(
        (await db.prepare("SELECT to_state FROM check_events ORDER BY id").all()).results.map((x) => x.to_state),
      ).toEqual([...states]);
      expect((await db.prepare("SELECT closed_at FROM alerts ORDER BY id").all()).results).toEqual([
        { closed_at: at(3) },
        { closed_at: at(6) },
      ]);
    },
  );
}, 20000);

it("doplnění výskytů u rozpracované opravy vezme jen současné otevření a hlídá souběh v D1", async () => {
  await runtime(
    "src/index.ts",
    {},
    async () => new Reply(null, { status: 500 }),
    async (_mf, db) => {
      const rows = await db
        .prepare("SELECT fingerprint, revision,evidence->'$.tracked' tracked FROM findings ORDER BY id")
        .all();
      expect(rows.results).toEqual([
        { fingerprint: "a", revision: 2, tracked: "[1,2,7]" },
        { fingerprint: "b", revision: 3, tracked: "[2,5,7]" },
      ]);
      const insert = (at: string, prev: string | null) =>
        db
          .prepare(
            "INSERT INTO security_scans(project_id,repo,generated_at,complete,previous_at) VALUES ('site','project',?,1,?) ON CONFLICT(project_id) DO UPDATE SET generated_at=excluded.generated_at,previous_at=excluded.previous_at",
          )
          .bind(at, prev);
      await db.batch([insert(at(4), null)]);
      await expect(db.batch([db.prepare("UPDATE findings SET title='přepsáno'"), insert(at(5), null)])).rejects.toThrow(
        "security_scan_changed",
      );
      expect(await db.prepare("SELECT count(*) n FROM findings WHERE title='Knihovna'").first()).toEqual({ n: 2 });
      await db.batch([insert(at(6), at(4))]);
      expect(
        await db.prepare("SELECT generated_at,previous_at FROM security_scans WHERE project_id='site'").first(),
      ).toEqual({ generated_at: at(6), previous_at: at(4) });
      expect(await db.prepare("SELECT count(*) n FROM finding_events").first()).toEqual({ n: 5 });
    },
    false,
    async (db) => {
      const opens = (k: string) =>
        db
          .prepare(
            `INSERT INTO findings(project_id,fingerprint,group_key,source,check_id,title,kind,severity,evidence,first_seen,opened_at,last_seen,updated_at)
      VALUES('site',?,?,'hub-security','security.alerts','Knihovna','advisory','review','{"numbers":[1,7]}',?,?,?,?)`,
          )
          .bind(k, k, at(1), at(1), at(1), at(1));
      await db.batch([
        opens("a"),
        opens("b"),
        db
          .prepare(
            `UPDATE findings SET evidence='{"numbers":[2,7]}',event=CASE WHEN fingerprint='b' THEN 'returned' ELSE 'changed' END,revision=revision+1,updated_at=?`,
          )
          .bind(at(2)),
        db
          .prepare(
            `UPDATE findings SET evidence='{"numbers":[2,5]}',event='changed',revision=revision+1,updated_at=? WHERE fingerprint='b'`,
          )
          .bind(at(3)),
      ]);
    },
    "0020_",
  );
}, 20000);

it("přechod z 0024 zachová odklad i revizi dokladu a zastaví jen překonaná naléhavá upozornění", async () => {
  const sha = "a".repeat(40);
  const context = [[], ["lock"], ["2.0"], [3, 5], "posoudit", "high"];
  await runtime(
    "src/index.ts",
    {},
    async () => new Reply(null, { status: 500 }),
    async (_mf, db) => {
      expect(await db.prepare("SELECT context, citation_sha, revisit_at FROM findings WHERE id=2").first()).toEqual({
        context: JSON.stringify(context), citation_sha: sha, revisit_at: at(2000),
      });
      expect((await db.prepare("SELECT check_id,closed_at FROM alerts ORDER BY id").all()).results).toEqual([
        { check_id: "finding:1", closed_at: at(2) },
        { check_id: "finding:2", closed_at: null },
      ]);
      expect(await db.prepare("SELECT count(*) n FROM deliveries").first()).toEqual({ n: 1 });
      expect(await db.prepare("SELECT count(*) n FROM findings WHERE closed_at IS NULL").first()).toEqual({ n: 2 });
      expect(await pendingNotifications(db, time(1500))).toEqual([]);
      expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    },
    false,
    async (db) => {
      const insert = (key: string) => db.prepare(
        `INSERT INTO findings(project_id,fingerprint,group_key,source,check_id,title,kind,severity,evidence,context,
         first_seen,opened_at,last_seen,updated_at,citation,revisit_at)
         VALUES('web',?,?,'hub-security','security.alerts','Knihovna','advisory','fail',?,?,?,?,?,?,'src/test.ts:1',?)`,
      ).bind(key, key, JSON.stringify({ revision: sha }), JSON.stringify([...context, sha]), at(1), at(1), at(1), at(1), at(2000));
      await db.batch([
        insert("a"), insert("b"),
        db.prepare("UPDATE findings SET severity='review',revision=revision+1,updated_at=? WHERE id=1").bind(at(2)),
        db.prepare("INSERT INTO deliveries(alert_id,channel,last_sent) VALUES(1,'email',?)").bind(at(1)),
        db.prepare("UPDATE alerts SET muted_until=? WHERE id=2").bind(at(2000)),
      ]);
      expect(await db.prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NULL").first()).toEqual({ n: 2 });
    },
    "0024_",
  );
}, 20000);

it("přechod z 0025 započte rozpracovanou chybu pouze jednou až do dalšího intervalu", async () => {
  await runtime(
    "src/index.ts",
    {},
    async () => new Reply(null, { status: 500 }),
    async (_mf, db) => {
      const row = () => db.prepare("SELECT failures,failure_counted_at,last_seen_at FROM sources WHERE source='hub-ga4'").first();
      expect(await row()).toEqual({ failures: 1, failure_counted_at: at(1), last_seen_at: at(1) });
      const read = (n: number) => applyReport(db, {
        project: "web", source: "hub-ga4", schema: "ops-hub/report@1", checks: [{ id: "data", state: "unknown" }],
      }, time(n), 360);
      await read(16);
      expect(await row()).toEqual({ failures: 1, failure_counted_at: at(1), last_seen_at: at(16) });
      await read(361);
      expect(await row()).toEqual({ failures: 2, failure_counted_at: at(361), last_seen_at: at(361) });
    },
    false,
    async (db) => {
      await db.prepare(`INSERT INTO sources(project_id,source,interval_min,last_error,failures,last_seen_at,last_sample_at)
        VALUES('web','hub-ga4',360,'chyba',1,?,?)`).bind(at(1),at(1)).run();
    },
    "0025_",
  );
}, 20000);
