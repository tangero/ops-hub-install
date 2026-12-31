import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { buildDigest } from "../src/digest";
import { overview } from "../src/api";
import { makeDb } from "./d1-shim";
import { activeFindings, changes, grouped, history, one, present, revisit, writeFinding } from "../src/findings";
import { applyReport, validateReport } from "../src/report";
import { pendingNotifications, sendNotifications } from "../src/alerts";
import { handleFetch } from "../src/index";
import { runSecurityConnector } from "../src/security";
import { parseSites, syncRegistry } from "../src/registry";
import type { Env, CheckState } from "../src/types";

const at = (n: number) => new Date(Date.parse("2026-12-01T10:00:00Z") + n * 60000);
const iso = (n: number) => at(n).toISOString();
let env: Env, db: D1Database;
const write = "w".repeat(40),
  read = "r".repeat(40),
  url = "https://hub.example.org";
const revision = "a".repeat(40),
  deployed = "e".repeat(40);
const example = {
  ghsa: "GHSA-1234-2345-6789",
  package: "demo",
  severity: "high",
  verdict: "hned",
  id: "CVE-2026-1000",
  installed: ["1.0.0"],
  numbers: [3, 7],
  files: ["package-lock.json"],
  fixed: [],
  reason: "veřejný web",
  summary: "Shrnutí",
};
function repo(entries: unknown[] = [example], extra = {}, n = 0) {
  return {
    scanned: true,
    hned: entries.length,
    tyden: 0,
    open: entries.length,
    items: [],
    index: { entries, complete: true, started_at: iso(n - 1), fixed: [], revision, ...extra },
  };
}
async function scan(a: unknown, n = 0, b: unknown = repo([], {}, n)) {
  const snapshot = { schema: "security-watch/summary@1", generated_at: iso(n), repos: { a, b } };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(snapshot)),
  );
  return runSecurityConnector(env, at(n));
}
function change(id: number, revision: number, data: object, t = 2, token = write, headers = {}) {
  const req = new Request(url + "/v1/findings/" + id, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      origin: url,
      "x-ops-hub": "1",
      ...headers,
    },
    body: JSON.stringify({ revision, ...data }),
  });
  return writeFinding(req, env, id, at(t));
}
const send = (state: CheckState, t: number) =>
  applyReport(
    db,
    {
      project: "a",
      source: "hub-web",
      schema: "ops-hub/report@1",
      checks: [{ id: "web.uptime", state, message: "měření " + state }],
    },
    at(t),
  );
beforeEach(async () => {
  db = makeDb();
  env = { DB: db, WRITE_TOKEN: write, READ_TOKEN: read, HUB_URL: url, REGISTRY_REPO: "owner/watch" };
  await syncRegistry(
    db,
    parseSites("weby:\n  - { id: a, name: a.example.org, repo: a }\n  - { id: b, name: b.example.org, repo: b }\n"),
    at(-2),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("Přechody měření", () => {
  it("fail → neznámo → fail znamená jeden incident bez zotavení i při souběhu", async () => {
    await Promise.all([send("fail", 0), send("fail", 0)]);
    expect(await pendingNotifications(db, at(1))).toHaveLength(1);
    await db.prepare("UPDATE alerts SET last_notified_at=?").bind(iso(1)).run();
    await send("unknown", 2);
    expect(await activeFindings(db)).toMatchObject([{ severity: "fail", last_seen: iso(0), gap_since: iso(2) }]);
    expect(await pendingNotifications(db, at(3))).toEqual([]);
    await send("fail", 4);
    expect(await db.prepare("SELECT count(*) n FROM alerts").first()).toEqual({ n: 1 });
    expect(await pendingNotifications(db, at(5))).toEqual([]);
    expect((await changes(db, 0)).events.map((x: any) => x.event)).toEqual(["new", "gap", "resumed"]);
  });
  it("zotavení až při ok, odeslání jednou, krátký výpadek zůstane v historii", async () => {
    Object.assign(env, { RESEND_API_KEY: "test", ALERT_EMAIL_FROM: "x@example.org", ALERT_EMAIL_TO: "x@example.org" });
    const fetch = vi.fn(async () => Response.json({ id: "mail" }));
    vi.stubGlobal("fetch", fetch);
    await send("fail", 0);
    expect(await sendNotifications(env, at(1))).toBe(1);
    await send("unknown", 2);
    expect(await sendNotifications(env, at(3))).toBe(0);
    await send("ok", 4);
    expect(await sendNotifications(env, at(5))).toBe(1);
    expect(await sendNotifications(env, at(6))).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await activeFindings(db)).toHaveLength(0);
    expect((await changes(db, 0)).events.at(-1)).toMatchObject({ event: "verified" });
    await send("warn", 7);
    await send("fail", 8);
    expect((await changes(db, 3)).events.map((x: any) => x.event)).toEqual(["returned", "worse"]);
    expect(await one(db, 1)).toMatchObject({ opened_at: iso(7), first_seen: iso(0) });
  });
  it("push nemůže napodobit kontrolu hubu", () => {
    for (const [id, source] of [
      ["security.alerts", "x"],
      ["ping", "hub-security"],
      ["hub:foo", "x"],
      ["web.uptime", "ping"],
    ])
      expect(
        validateReport({ schema: "ops-hub/report@1", project: "a", source, checks: [{ id, state: "ok" }] }).ok,
      ).toBe(false);
  });
});

describe("Samostatné nálezy", () => {
  it.each([
    { until: "2027-02-31T10:00:00Z" },
    { until: "2027-01-01" },
    { until: "2027-01-01T10:00" },
    { citation: "src/a.ts:52-3" },
    { citation: "src//a.ts:52" },
    { citation: ".:1" },
  ])("ani ruční vyloučení nelze odložit podle neplatného podkladu %j", async (bad) => {
    await scan(repo());
    const body = {
      action: "assess",
      impact: "unaffected",
      note: "Pouze zkušební režim.",
      citation: "src/a.ts:1-9",
      until: iso(90),
    };
    expect((await change(1, 1, { ...body, ...bad })).status).toBe(400);
    expect(await one(db, 1)).toMatchObject({ impact: "unknown", revision: 1, revisit_at: null });
    expect((await change(1, 1, body)).status).toBe(200);
  });

  it("skupina má dvě nezávislá posouzení, po termínu se obnoví jen odložené", async () => {
    await scan(repo(), 0, repo());
    const all = grouped(await activeFindings(db));
    expect(all).toHaveLength(1);
    expect(all[0]).toHaveLength(2);
    const a = all[0].find((f) => f.project_id === "a")!;
    expect(
      (await change(a.id, 1, { action: "assess", impact: "unaffected", note: "Není používáno", until: iso(90) }))
        .status,
    ).toBe(400);
    expect(
      (
        await change(a.id, 1, {
          action: "assess",
          impact: "unaffected",
          note: "Není používáno",
          citation: "src/a.ts:42",
          until: iso(90),
        })
      ).status,
    ).toBe(200);
    expect(await pendingNotifications(db, at(4))).toHaveLength(1);
    await scan(repo(), 0, repo());
    expect(await one(db, a.id)).toMatchObject({ impact: "unaffected", revision: 2 });
    await revisit(db, at(90));
    expect(await one(db, a.id)).toMatchObject({ impact: "unknown", revision: 3, event: "due" });
    expect(await pendingNotifications(db, at(91))).toHaveLength(2);
  });
  it("chybějící položka, neúplný index, jiná verze a ruční uzavření nepředstavují opravu", async () => {
    await scan(repo());
    await db.prepare("UPDATE alerts SET last_notified_at=?").bind(iso(1)).run();
    await scan({ ...repo([], {}, 3), open: 2 }, 3);
    expect(await one(db, 1)).toMatchObject({ gap_since: iso(3), closed_at: null });
    for (const repo of ["x/a", "owner/b", "owner/.."]) {
      expect(
        (
          await change(
            1,
            2,
            { action: "prepare", pr: "https://github.com/" + repo + "/pull/1", tests: "prošly", note: "jiný projekt" },
            4,
          )
        ).status,
      ).toBe(400);
    }
    expect(
      (
        await change(
          1,
          2,
          { action: "prepare", pr: "https://github.com/owner/a/pull/1", tests: "prošly", note: "změna zámku" },
          4,
        )
      ).status,
    ).toBe(200);
    expect((await change(1, 3, { action: "deploy", sha: deployed, note: "ověřeno v přehledu" }, 5)).status).toBe(200);
    for (const [n, extra] of [
      [6, { revision: deployed, fixed: [3, 7] }],
      [8, { fixed: [3, 7] }],
      [10, { revision: deployed, fixed: [3] }],
    ] as const) {
      await scan(repo([], extra, n), n);
      expect(await one(db, 1)).toMatchObject({ closed_at: null, phase: "deployed" });
      expect(await pendingNotifications(db, at(n))).toEqual([]);
    }
    await scan(repo([], { revision: deployed, fixed: [3, 7] }, 12), 12);
    expect(await one(db, 1)).toMatchObject({ closed_at: iso(12), phase: "verified" });
    expect(await pendingNotifications(db, at(13))).toMatchObject([{ kind: "close" }]);
    await scan(repo([example], {}, 15), 15);
    expect(await one(db, 1)).toMatchObject({
      phase: "returned",
      impact: "unknown",
      deployed_sha: null,
      opened_at: iso(15),
    });
    expect(await pendingNotifications(db, at(15))).toMatchObject([
      { kind: "close", summary: expect.stringContaining("později se vrátil") },
      { kind: "open" },
    ]);
    await expect(scan(repo([], {}, 9), 9)).rejects.toThrow("starší");
  });
  it("oprava musí pokrýt i původní číslo, které zmizelo z dalšího úplného výpisu", async () => {
    await scan(repo());
    await db.prepare("UPDATE alerts SET last_notified_at=?").bind(iso(1)).run();
    await scan(repo([{ ...example, numbers: [7, 9] }], {}, 2), 2);
    expect((await change(1, 2, { action: "deploy", sha: deployed, note: "ověřeno v přehledu" }, 3)).status).toBe(200);
    await scan(repo([], { revision: deployed, fixed: [7, 9] }, 5), 5);
    expect(present((await one(db, 1))!)).toMatchObject({
      closed_at: null,
      phase: "deployed",
      evidence: { numbers: [7, 9], tracked: [3, 7, 9] },
    });
    const state = () =>
      db
        .prepare("SELECT state,message FROM checks_current WHERE project_id='a' AND check_id='security.alerts'")
        .first();
    expect(await state()).toMatchObject({ state: "warn", message: expect.stringMatching(/ověření opravy/i) });
    expect(await pendingNotifications(db, at(6))).toEqual([]);
    await scan(repo([], { revision: deployed, fixed: [3, 7, 9] }, 7), 7);
    expect(await one(db, 1)).toMatchObject({ closed_at: iso(7), phase: "verified" });
    expect(await state()).toMatchObject({ state: "ok" });
    await scan(repo([{ ...example, numbers: [11] }], {}, 9), 9);
    const returned = await one(db, 1);
    expect(present(returned!)).toMatchObject({ phase: "returned", evidence: { numbers: [11], tracked: [11] } });
    expect(
      (await change(1, returned!.revision, { action: "deploy", sha: deployed, note: "ověřeno v přehledu" }, 10)).status,
    ).toBe(200);
    await scan(repo([], { revision: deployed, fixed: [11] }, 12), 12);
    expect(await one(db, 1)).toMatchObject({ closed_at: iso(12), phase: "verified" });
  });

  it.each([true, false])(
    "souběh přehledů zachová všechna čísla i závažnost nového výsledku, první zápis %s",
    async (first) => {
      await db.prepare("UPDATE projects SET active=0 WHERE id='b'").run();
      if (!first) await scan(repo());
      const batch = db.batch.bind(db);
      let injected = false;
      db.batch = async (statements) => {
        const reading = statements[0] as unknown as { sql: string; params: unknown[] };
        if (!injected && reading.sql.includes("INSERT INTO security_scans") && reading.params[0] === "a") {
          injected = true;
          await scan(repo([{ ...example, numbers: [2, 3, 7] }], {}, 2), 2);
        }
        return batch(statements);
      };
      await scan(repo([{ ...example, numbers: [4, 7], severity: "critical" }], {}, 4), 4);
      expect(injected).toBe(true);
      expect(present((await one(db, 1))!)).toMatchObject({
        closed_at: null,
        last_seen: iso(4),
        evidence: { severity: "critical", numbers: [4, 7], tracked: [2, 3, 4, 7] },
      });
      expect(await db.prepare("SELECT count(*) n FROM findings WHERE kind='advisory'").first()).toEqual({ n: 1 });
    },
  );

  it.each([{ fixed: ["1.3.2"] }, { severity: "critical" }, { installed: ["1.2.0"] }])(
    "změna %j probudí odložený nález",
    async (patch) => {
      await scan(repo());
      expect(
        (
          await change(1, 1, {
            action: "defer",
            condition: "vyjde oprava",
            note: "dodavatel ji chystá",
            until: iso(300),
          })
        ).status,
      ).toBe(200);
      await scan(repo([{ ...example, ...patch }], {}, 5), 5);
      expect(await one(db, 1)).toMatchObject({ revision: 3, phase: "review", revisit_at: null });
      expect(await pendingNotifications(db, at(6))).toHaveLength(1);
    },
  );
  it("nepřipustí budoucí přehled, duplicitní klíč ani zkrácený výčet", async () => {
    await scan(repo());
    await scan(repo([example, example], {}, 2), 2);
    expect(await one(db, 1)).toMatchObject({ gap_since: iso(2) });
    vi.stubGlobal("fetch", async () =>
      Response.json({ schema: "security-watch/summary@1", generated_at: iso(999), repos: {} }),
    );
    await expect(runSecurityConnector(env, at(4))).rejects.toThrow("budoucnosti");
  });
});
describe("Změny vlastníka", () => {
  it("zapisuje jen vlastník při správném původu, bez přepisu novější revize", async () => {
    await send("fail", 0);
    const body = { action: "note", note: "Zjišťuji příčinu.", actor: "někdo jiný", closed_at: iso(3) };
    for (const [token, h] of [
      [read, {}],
      [write, { origin: "https://jinde.example.org" }],
      [write, { "x-ops-hub": "0" }],
      [write, { "content-type": "text/plain" }],
    ] as const)
      expect((await change(1, 1, body, 2, token, h)).status).toBe(403);
    expect((await change(1, 1, { action: "close" })).status).toBe(400);
    const results = await Promise.all([change(1, 1, body), change(1, 1, body)]);
    expect(results.map((x) => x.status).sort()).toEqual([200, 409]);
    expect((await history(db, 1))[0]).toMatchObject({ actor: "vlastník (klíč)", note: body.note, revision: 2 });
    expect(await one(db, 1)).toMatchObject({ closed_at: null });
    env.WRITE_TOKEN = read;
    expect((await change(1, 2, body, 3, read)).status).toBe(403);
    const r = await handleFetch(
      new Request(url + "/v1/findings?since=0", { headers: { authorization: "Bearer " + read } }),
      env,
    );
    expect(await r.json()).toMatchObject({ writable: false, delta: { cursor: 2 } });
  });
});
describe("Soukromý posudek", () => {
  async function setup() {
    await scan(repo());
    const f = (await activeFindings(db))[0];
    const p = {
      schema: "ops-hub/posudek@1",
      finding: f.id,
      version: f.revision,
      repository: "a",
      commit: revision,
      ghsa: example.ghsa,
      package: example.package,
      condition: "Je tato funkce zapnuta?",
      support: 1,
      suggestion: "affected",
      citation: "src/a.ts:2",
      rule: "",
    };
    const submit = (patch = {}) => change(f.id, f.revision, { action: "propose", proposal: { ...p, ...patch } });
    return { f, p, submit };
  }
  it("otvírá citaci jen ve správném repozitáři a v přesném commitu, zadání ji nepřenáší", async () => {
    const { f, submit } = await setup();
    expect((await submit({ citation: "src/část A/test.ts:12-18" })).status).toBe(200);
    const detail = async (data = env) => {
      const result = await handleFetch(
        new Request(url + "/v1/findings/" + f.id, {
          headers: { authorization: "Bearer " + read },
        }),
        data,
      );
      expect(result.status).toBe(200);
      return result.json();
    };
    const path = `https://github.com/owner/a/blob/${revision}/src/%C4%8D%C3%A1st%20A/test.ts#L12-L18`;
    const pending = await detail();
    expect(pending.citationLink).toBe(path);
    expect(pending.brief).not.toContain("test.ts");
    expect(pending.brief).not.toContain("github.com/owner");
    expect((await detail({ ...env, GITHUB_OWNER: "../cizi" })).citationLink).toBeNull();
    expect((await detail({ ...env, REGISTRY_REPO: undefined })).citationLink).toBeNull();
    expect((await change(f.id, f.revision + 1, { action: "accept", note: "Řádky ověřeny" })).status).toBe(200);
    expect((await detail()).citationLink).toBe(path);
    await scan(repo([example], { revision: deployed }, 22), 22);
    expect((await detail()).citationLink).toBeNull();
  });
  it("nepřijme cizí kontext, zdrojový kód ani návrh uklidnění", async () => {
    const { submit } = await setup();
    for (const patch of [
      { finding: 99 },
      { repository: "b" },
      { commit: "e".repeat(40) },
      { version: 999 },
      { support: 0 },
      { ghsa: "GHSA-bbbb-bbbb-bbbb" },
      { citation: "../a.ts:4" },
      { suggestion: "unaffected", support: 2 },
      { code: "data" },
    ])
      expect((await submit(patch)).status).toBe(400);
  });
  it("uložení nedělá závěr, potvrzení vyžaduje člověka a opravu vždy ověřuje následná kontrola", async () => {
    const { f, submit } = await setup();
    expect((await submit()).status).toBe(200);
    const saved = await one(db, f.id);
    expect(saved).toMatchObject({ impact: "unknown", event: "proposed", severity: "fail", closed_at: null });
    expect((await history(db, f.id))[0].data.navrh).toMatchObject({ citation: "src/a.ts:2" });
    expect((await change(f.id, saved!.revision, { action: "accept" })).status).toBe(400);
    expect((await change(f.id, saved!.revision, { action: "accept", note: "Kontrola" }, 4, read)).status).toBe(403);
    expect((await change(f.id, saved!.revision, { action: "accept", note: "Kontrola" }, 2201)).status).toBe(400);
    expect((await change(f.id, saved!.revision, { action: "accept", note: "Kontrola" })).status).toBe(200);
    expect(await one(db, f.id)).toMatchObject({
      impact: "affected",
      event: "accepted",
      citation: "src/a.ts:2",
      closed_at: null,
      proposal: null,
    });
    expect(await pendingNotifications(db, at(5))).toHaveLength(1);
  });
  it("odmítnutí nesmaže historii a změna verze zneplatní starý posudek", async () => {
    const { f, p, submit } = await setup();
    expect((await submit({ support: 0, suggestion: "unknown", citation: "" })).status).toBe(200);
    expect((await change(f.id, f.revision + 1, { action: "accept", note: "Kontrola" })).status).toBe(400);
    expect((await change(f.id, f.revision + 1, { action: "reject", note: "Chybí doklad" })).status).toBe(200);
    expect(await one(db, f.id)).toMatchObject({ event: "rejected", impact: "unknown", proposal: null });
    expect(
      (await change(f.id, f.revision + 2, { action: "propose", proposal: { ...p, version: f.revision + 2 } })).status,
    ).toBe(200);
    await scan(repo([example], { revision: deployed }, 7), 7);
    expect(await one(db, f.id)).toMatchObject({ event: "reassess", proposal: null });
    expect((await change(f.id, f.revision + 3, { action: "accept", note: "Kontrola" })).status).toBe(409);
  });
});

it("změny bez seznamu nálezů vyžadují přístup a zvládnou obnovení kratší zálohy i dokonaný výpadek", async () => {
  const fetchDelta = (query = "", key = read) =>
    handleFetch(new Request(url + "/v1/changes" + query, { headers: { authorization: "Bearer " + key } }), env);
  await send("fail", 0);
  await send("ok", 2);
  expect((await fetchDelta("", "x".repeat(40))).status).toBe(401);
  expect((await fetchDelta("?since=xyz")).status).toBe(400);
  expect(await (await fetchDelta()).json()).toEqual({ cursor: 2, events: [], more: false });
  const reset = await (await fetchDelta("?since=54243")).json();
  expect(reset).toMatchObject({
    cursor: 2,
    reset: true,
    more: false,
    events: [
      { event: "new", id: 1 },
      { event: "verified", id: 2 },
    ],
  });
  expect(JSON.stringify(reset)).not.toMatch(/rationale|groups|proposal|evidence|měření fail/);
  expect(await (await fetchDelta("?since=2")).json()).toEqual({ cursor: 2, events: [], more: false });
});

it("seznam spojuje knihovny, vynechá soukromé podklady a zachová různá rozhodnutí pro jednotlivé weby", async () => {
  const second = { ...example, ghsa: "GHSA-1111-2222-3333", id: "CVE-2026-1001", numbers: [15], fixed: ["1.2.0"] };
  await scan(repo([example, second]), 0, repo([example]));
  const f = (await activeFindings(db)).find((f) => f.project_id === "a" && f.title.includes(example.ghsa))!;
  const outcome = await change(f.id, 1, {
    action: "assess",
    impact: "unaffected",
    citation: "internal/app.js:7",
    note: "Pouze interní výuka",
    until: iso(500),
  });
  expect(outcome.status).toBe(200);
  const api = (path: string, key = read) =>
    handleFetch(new Request(url + path, { headers: { authorization: "Bearer " + key } }), env);
  expect((await api("/v1/findings?view=tasks", "x".repeat(40))).status).toBe(401);
  const response = await api("/v1/findings?view=tasks&since=0");
  expect(response.status).toBe(200);
  const compact = await response.text();
  for (const s of ["Pouze interní výuka", "internal/app.js", "package-lock.json", "Shrnutí", revision])
    expect(compact).not.toContain(s);
  const { groups, guides, writable, delta } = JSON.parse(compact);
  expect(writable).toBe(false);
  expect(delta.events.length).toBe(4);
  expect(groups).toHaveLength(1);
  expect(groups[0]).toHaveLength(3);
  expect(guides).toHaveLength(2);
  const [first, other, deferred] = groups[0];
  expect(deferred).toMatchObject({
    id: f.id,
    impact: "unaffected",
    revisit_at: iso(500),
    evidence: { unpatched: true },
  });
  expect([first, other].every((x) => x.revisit_at === null && x.impact === "unknown")).toBe(true);
  expect([first, other].filter((x) => x.evidence.unpatched)).toHaveLength(1);
  expect((await api("/v1/findings/" + f.id)).status).toBe(200);
  expect((await (await api("/v1/findings/" + f.id)).json()).finding.citation).toEqual("internal/app.js:7");
  expect((await (await api("/v1/findings")).json()).groups).toHaveLength(2);
});

it("ranní souhrn spojuje hlášení knihovny stejně jako přehled a nepřenáší poznámky ani důkazy", async () => {
  const second = { ...example, ghsa: "GHSA-6789-2345-6789", id: "CVE-2026-1001", numbers: [12], fixed: ["1.2.0"] };
  await scan(repo([example, second]), 0, repo([example]));
  const findings = await activeFindings(db);
  expect(findings).toHaveLength(3);
  const data = {
    overview: await overview(db, at(1)),
    checks: [],
    events: [],
    findings: findings.map((f) => ({ ...f, note: "tajná poznámka", citation: "soukromý důkaz" })),
  };
  const { subject, html } = buildDigest(data, at(2), url);
  expect(subject).toContain("1 problém");
  expect(html).toContain("demo · 2 hlášení");
  expect(html.split("a.example.org")).toHaveLength(2);
  expect(html.replace(/<[^>]*>/g, "").split("b.example.org")).toHaveLength(2);
  expect(html).toContain("Pro část hlášení chybí opravená verze");
  expect(html).toContain(`href="${url}/#nalezy/${findings[0].id}"`);
  expect(html).not.toMatch(/tajná poznámka|soukromý důkaz|package-lock|Shrnutí/);
  const waiting = { ...data, findings: data.findings.map((f) => ({ ...f, phase: "deployed" })) };
  expect(buildDigest(waiting, at(2), url).html).toContain("Porovnej nasazenou verzi");
  const deferred = {
    ...data,
    findings: data.findings.map((f) => ({
      ...f,
      revisit_at: JSON.parse(f.evidence).ghsa === example.ghsa ? iso(20) : null,
    })),
  };
  const partial = buildDigest(deferred, at(2), url);
  expect(partial.html).toContain(second.ghsa);
  expect(partial.html.replace(/<[^>]*>/g, "")).not.toContain("b.example.org");
  // Odložené věci e-mail nepřipomíná jednotlivě ani v předmětu, zůstane jediný řádek.
  expect(partial.subject).not.toContain("odlož");
  expect(partial.html).toContain("Odloženo: 2, nejbližší kontrola 1. 12.");
  expect(buildDigest(data, at(2), "https://heslo@hub.example.org/?p=1").html).not.toContain("heslo");
});

it("ranní souhrn u společného úkolu řekne důvod pro každý web, text od webů dál zamlčí", async () => {
  await scan(repo([example]), 0, repo([example]));
  const base = (await activeFindings(db)).slice(0, 2);
  const domain = (source: string) =>
    base.map((f, i) => ({
      ...f,
      kind: "check" as const,
      source,
      check_id: "domain.expires",
      group_key: "domain.expires",
      severity: i ? ("warn" as const) : ("fail" as const),
      evidence: JSON.stringify({ message: `Konec <b>${i ? "14" : "9"}</b>. 1. 2027.` }),
    }));
  const html = async (source: string) =>
    buildDigest({ overview: await overview(db, at(1)), checks: [], events: [], findings: domain(source) }, at(2), url).html;
  const own = await html("hub-domains");
  expect(own).toContain(`<br>${base[0].name}: Konec &lt;b&gt;9&lt;/b&gt;. 1. 2027.<br>${base[1].name}: Konec &lt;b&gt;14&lt;/b&gt;. 1. 2027.<br>`);
  expect(own).not.toContain(`</b> · ${base[0].name}, ${base[1].name}`);
  const foreign = await html("web");
  expect(foreign).toContain(`</b> · ${base[0].name}, ${base[1].name}`);
  expect(foreign).not.toContain("2027");
});

it("ranní souhrn odliší nasazenou opravu a přípravu od čerstvého posouzení", async () => {
  await scan(repo([example]), 0, repo([example]));
  const findings = (await activeFindings(db)).map((f) => ({ ...f, severity: "review" as const, phase: "deployed" }));
  const data = { overview: await overview(db, at(1)), checks: [], events: [], findings };
  const first = buildDigest(data, at(2), url);
  expect(first.subject).toContain("čeká na ověření");
  expect(first.html).not.toContain("K posouzení");
  findings[0].phase = "prepared";
  const mixed = buildDigest(data, at(2), url);
  expect(mixed.html).toContain("Opravy k dokončení");
  findings[1].phase = "review";
  expect(buildDigest(data, at(2)).subject).toContain("čeká na posouzení");
});

it("trvalý stav robotů e-mail ohlásí při vzniku a pak jen v pondělí, zhoršení hned", async () => {
  await scan(repo([example]));
  const [f] = await activeFindings(db);
  const mail = async (now: string, extra = {}) =>
    buildDigest(
      {
        overview: await overview(db, at(1)),
        checks: [],
        events: [],
        since: new Date(Date.parse(now) - 86400_000).toISOString(),
        findings: [{ ...f, kind: "check", source: "hlidac", check_id: "roboti.provoz", group_key: "r", severity: "warn", opened_at: iso(0), ...extra }],
      },
      new Date(now),
      url,
    );
  const wednesday = "2026-12-09T07:00:00Z", monday = "2026-12-14T07:00:00Z";
  expect((await mail("2026-12-02T07:00:00Z")).subject).toContain("1 varování");
  const calm = await mail(wednesday);
  expect(calm.subject).not.toContain("varování");
  expect(calm.html).toContain("beze změny: a.example.org. Znovu v pondělí.");
  expect((await mail(monday)).subject).toContain("1 varování");
  expect((await mail(wednesday, { severity: "fail" })).subject).toContain("1 problém");
  expect((await mail(wednesday, { check_id: "web.uptime" })).subject).toContain("1 varování");
});

describe("Rozhodnutí předaná hlídačem", () => {
  const gone = (dismissed: unknown[], n: number) => scan(repo([], { dismissed }, n), n);
  const judged = (number: number, reason = "not_used") => ({ number, reason, comment: "Kód nevoláme." });
  it("posouzené a uzavřené na GitHubu se nevrací jako chybějící ověření ani jako oprava", async () => {
    await scan(repo());
    await db.prepare("UPDATE alerts SET last_notified_at=?").bind(iso(1)).run();
    await gone([judged(3), judged(7)], 10);
    expect(await one(db, 1)).toMatchObject({ closed_at: iso(10), event: "dismissed", impact: "unaffected", rationale: "Kód nevoláme.", gap_since: null });
    expect(await activeFindings(db)).toEqual([]);
    expect(await pendingNotifications(db, at(11))).toEqual([]);
    expect(await db.prepare("SELECT state FROM checks_current WHERE project_id='a' AND check_id='security.alerts'").first()).toEqual({ state: "ok" });
    await scan(repo([example], {}, 20), 20);
    expect(await one(db, 1)).toMatchObject({ closed_at: null, event: "returned", impact: "unknown", rationale: null });
  });
  it("uzavírá i nález, který už v mezerách je", async () => {
    await scan(repo());
    await gone([], 10);
    expect(await one(db, 1)).toMatchObject({ closed_at: null, gap_since: iso(10) });
    await gone([judged(3, "tolerable_risk"), judged(7)], 20);
    expect(await one(db, 1)).toMatchObject({ closed_at: iso(20), gap_since: null, impact: "affected" });
  });
  it.each([
    ["jen část výskytů", [judged(3)]],
    ["není čas", [judged(3, "no_bandwidth"), judged(7)]],
    ["pracuje se na tom", [judged(3, "fix_started"), judged(7, "fix_started")]],
    ["bez důvodu", [judged(3, ""), judged(7, "")]],
    ["nesmysl", ["x", { number: "3" }, null]],
  ])("neuzavře: %s", async (_, dismissed) => {
    await scan(repo());
    await gone(dismissed, 10);
    expect(await one(db, 1)).toMatchObject({ closed_at: null, gap_since: iso(10) });
  });

  const wait = { reason: "Čekáme na cheerio.", until: "2026-12-20", ready: false };
  const run = (extra: object, n: number) => scan(repo([{ ...example, ...extra }], {}, n), n);
  it("čekání na opravu nález odloží jednou, změna podkladů ho probudí a stejný zápis neuspí", async () => {
    await run({}, 0);
    await run({ waiting: wait }, 10);
    expect(await one(db, 1)).toMatchObject({ phase: "deferred", revisit_at: "2026-12-20T00:00:00.000Z", note: wait.reason });
    expect(await pendingNotifications(db, at(11))).toEqual([]);
    const { revision: steady } = (await one(db, 1))!;
    await run({ waiting: wait }, 20);
    expect(await one(db, 1)).toMatchObject({ phase: "deferred", revision: steady });
    await run({ waiting: wait, numbers: [3, 7, 9] }, 30);
    expect(await one(db, 1)).toMatchObject({ phase: "review", revisit_at: null });
    await run({ waiting: wait, numbers: [3, 7, 9] }, 40);
    expect(await one(db, 1)).toMatchObject({ phase: "review" });
    await run({ waiting: { ...wait, until: "2026-12-28" }, numbers: [3, 7, 9] }, 50);
    expect(await one(db, 1)).toMatchObject({ phase: "deferred", revisit_at: "2026-12-28T00:00:00.000Z" });
  });
  it.each([
    ["oprava vyšla", { waiting: { ...wait, ready: true } }],
    ["položka smazaná", {}],
  ])("vrátí odložený nález: %s", async (_, extra) => {
    await run({}, 0);
    await run({ waiting: wait }, 10);
    await run(extra, 20);
    expect(await one(db, 1)).toMatchObject({ phase: "review", revisit_at: null, event: "reassess" });
  });
  it("nový výskyt spolu s čekáním zůstane vidět, i když se čekání dál opakuje", async () => {
    await run({}, 0);
    await run({ waiting: wait, numbers: [3, 7, 9] }, 10);
    await run({ waiting: wait, numbers: [3, 7, 9] }, 20);
    expect(await one(db, 1)).toMatchObject({ phase: "review", revisit_at: null });
  });
  it("vrácený nález zůstane vidět i se starým čekáním", async () => {
    await run({}, 0);
    await gone([judged(3), judged(7)], 10);
    await run({ waiting: wait }, 20);
    expect(await one(db, 1)).toMatchObject({ event: "returned", phase: "returned", revisit_at: null });
  });
  it("čekání známé už při vzniku se použije příště, posudek z hubu ale nepřepíše", async () => {
    await run({ waiting: wait }, 0);
    expect(await one(db, 1)).toMatchObject({ phase: "new", revisit_at: null });
    await db.prepare("UPDATE findings SET impact='affected',citation='src/a.ts:1',phase='review',revision=revision+1").run();
    await run({ waiting: wait }, 10);
    await run({ waiting: wait }, 20);
    expect(await one(db, 1)).toMatchObject({ impact: "affected", citation: "src/a.ts:1", revisit_at: null });
    await run({ waiting: { ...wait, until: "2026-12-28" } }, 30);
    expect(await one(db, 1)).toMatchObject({ phase: "deferred", revisit_at: "2026-12-28T00:00:00.000Z" });
  });
  it("čekání známé už při vzniku nález bez posudku příště odloží", async () => {
    await run({ waiting: wait }, 0);
    await run({ waiting: wait }, 10);
    expect(await one(db, 1)).toMatchObject({ phase: "deferred" });
  });
  it("opravený výskyt vedle posouzeného čeká na doklad o nasazení", async () => {
    const sha = "b".repeat(40);
    const mixed = (n: number) => scan(repo([], { dismissed: [judged(3)], fixed: [7], revision: sha }, n), n);
    await scan(repo());
    await mixed(10);
    expect(await one(db, 1)).toMatchObject({ closed_at: null, gap_since: iso(10) });
    await db.prepare("UPDATE findings SET phase='deployed',deployed_sha=?,deployed_at=?").bind(sha, iso(11)).run();
    await mixed(20);
    expect(await one(db, 1)).toMatchObject({ closed_at: iso(20), event: "dismissed" });
  });
  it("smíšené důvody zachovají přijaté riziko i oba komentáře", async () => {
    for (const [i, order] of [[3, 7], [7, 3]].entries()) {
      await scan(repo([example], {}, i * 20), i * 20);
      await gone([judged(order[0]), { ...judged(order[1], "tolerable_risk"), comment: "Riziko neseme." }], 10 + i * 20);
      const row = await one(db, 1);
      expect(row).toMatchObject({ impact: "affected", citation: null });
      expect(row!.rationale).toContain("Kód nevoláme.");
      expect(row!.rationale).toContain("Riziko neseme.");
    }
  });
  it("prošlé nebo neúplné čekání nález neskryje", async () => {
    await run({}, 0);
    for (const [i, bad] of [{ ...wait, until: "2026-11-30" }, { ...wait, until: "2028-01-01" }, { ...wait, reason: "" }, { ...wait, ready: undefined }, "x"].entries()) {
      await run({ waiting: bad }, 10 + i * 10);
      expect(await one(db, 1)).toMatchObject({ revisit_at: null });
    }
  });
});

describe("Změna revize webu a změna priority hlášení", () => {
  it("samotný commit zachová odklad i ztlumení, změna výskytů ho probudí", async () => {
    await scan(repo());
    await db.prepare("UPDATE alerts SET last_notified_at=?").bind(iso(1)).run();
    const reason = "Vyjde opravená verze";
    expect((await change(1, 1, { action: "defer", condition: reason, note: "Čekáme na vydání", until: iso(300) })).status).toBe(200);
    await scan(repo([example], { revision: deployed }, 5), 5);
    expect(await one(db, 1)).toMatchObject({ phase: "deferred", revisit_at: iso(300), revisit_reason: reason });
    expect(await pendingNotifications(db, at(7))).toEqual([]);
    await scan(repo([{ ...example, numbers: [3, 7, 9] }], { revision: deployed }, 10), 10);
    expect(await one(db, 1)).toMatchObject({ phase: "review", revisit_at: null, event: "reassess" });
    expect(await pendingNotifications(db, at(11))).toMatchObject([{ kind: "open" }]);
  });

  it("připravená oprava přežije sloučení, potvrzení nasazení stále potřebuje přesnou verzi", async () => {
    await scan(repo());
    const pr = "https://github.com/owner/a/pull/8";
    expect((await change(1, 1, { action: "prepare", note: "Změna závislosti", pr, tests: "prošly" })).status).toBe(200);
    await scan(repo([example], { revision: deployed }, 5), 5);
    const f = (await one(db, 1))!;
    expect(present(f)).toMatchObject({ phase: "prepared", pr, tests: "prošly", evidence: { revision: deployed } });
    expect((await change(1, f.revision, { action: "deploy", sha: deployed, note: "Ověřeno na webu" }, 6)).status).toBe(200);
    await scan(repo([example], { revision: deployed }, 10), 10);
    expect(await one(db, 1)).toMatchObject({ phase: "review", event: "still_present", closed_at: null });
  });

  it("rozhodnutí člověka se zachová s původním dokladem, citace se nepřepíše na nový commit", async () => {
    await scan(repo());
    const note = "Závislost se používá jen v izolovaném testu";
    expect((await change(1, 1, { action: "assess", impact: "unaffected", citation: "src/a.ts:15", note, until: iso(300) })).status).toBe(200);
    await scan(repo([example], { revision: deployed }, 10), 10);
    expect(await one(db, 1)).toMatchObject({
      impact: "unaffected", rationale: note, citation: "src/a.ts:15", citation_sha: revision, revisit_at: iso(300),
    });
    const data = await handleFetch(new Request(url + "/v1/findings/1", { headers: { authorization: "Bearer " + read } }), env);
    expect((await data.json()).citationLink).toBeNull();
    expect(await pendingNotifications(db, at(20))).toHaveLength(0);
    await revisit(db, at(301));
    expect(await one(db, 1)).toMatchObject({ impact: "unknown", citation: null, citation_sha: null });
  });

  it.each([
    ["do týdne", "warn"], ["sledovat", "review"], ["sledovat", "watch"],
  ])("pokles z fail na %s (%s) zastaví upomínky bez hlášení o zotavení", async (verdict, expected) => {
    await scan(repo());
    const [opened] = await pendingNotifications(db, at(1));
    expect(opened.kind).toEqual("open");
    await db.prepare("UPDATE alerts SET last_notified_at=? WHERE id=?").bind(iso(1), opened.alertId).run();
    await db.prepare("INSERT INTO deliveries(alert_id,channel,last_sent) VALUES(?,'slack',?)").bind(opened.alertId, iso(1)).run();
    const next = { ...example, verdict, group: expected === "watch" ? "sledovat" : "posoudit" };
    await scan({ ...repo([next], {}, 5), hned: 0, tyden: verdict === "do týdne" ? 1 : 0 }, 5);
    expect(await one(db, 1)).toMatchObject({ severity: expected, closed_at: null, archived_at: null });
    expect(await pendingNotifications(db, at(1500))).toEqual([]);
    expect(await pendingNotifications(db, at(1500), "slack")).toEqual([]);
    expect(await db.prepare("SELECT closed_at FROM alerts WHERE id=?").bind(opened.alertId).first()).toEqual({ closed_at: iso(5) });
    await scan(repo([example], {}, 1510), 1510);
    const again = await pendingNotifications(db, at(1511));
    expect(again).toMatchObject([{ kind: "open" }]);
    expect(again[0].alertId).not.toBe(opened.alertId);
  });
});
