import { timestamp } from "./time";
import { proposal, validCitation } from "./proposal";
import { guidance } from "./guidance";
import { findingDeploy } from "./outage";
import { REVISION, type Priority } from "./advisories";
import { author, sameOriginWrite } from "./auth";
import { readJson, json } from "./http";
import type { Env } from "./types";

export interface Finding {
  id: number;
  project_id: string;
  fingerprint: string;
  group_key: string;
  source: string;
  check_id: string;
  title: string;
  kind: "advisory" | "check";
  severity: Priority;
  evidence: string;
  first_seen: string;
  opened_at: string;
  last_seen: string;
  gap_since: string | null;
  closed_at: string | null;
  archived_at: string | null;
  phase: string;
  impact: string;
  rationale: string | null;
  citation: string | null;
  citation_sha: string | null;
  revisit_at: string | null;
  revisit_reason: string | null;
  pr: string | null;
  tests: string | null;
  deployed_sha: string | null;
  deployed_at: string | null;
  updated_at: string;
  revision: number;
  actor: string;
  event: string;
  note: string | null;
  proposal: string | null;
}
export interface FindingRow extends Finding {
  name: string;
  repo: string | null;
  prior_deploy: string | null;
  /** Výpadek, ke kterému hub hledal nasazení. Čte se jen v detailu. */
  outage?: string | null;
}
const from = "FROM enabled_findings f JOIN projects p ON p.id=f.project_id AND p.active=1";
const columns = `SELECT f.*,p.name,p.repo,
  (SELECT json_object('version',d.version,'at',d.deployed_at,'revision',d.revision,'provider',d.provider)
   FROM deployments d WHERE d.project_id=f.project_id AND d.deployed_at<=f.opened_at
     AND d.deployed_at>=strftime('%Y-%m-%dT%H:%M:%fZ',f.opened_at,'-1 day') ORDER BY d.deployed_at DESC LIMIT 1) prior_deploy`;
const fields = `${columns} ${from}`;

export function present(r: FindingRow) {
  const { fingerprint: _, outage: __, ...info } = r;
  const evidence = JSON.parse(r.evidence);
  return {
    ...info,
    guidance: guidance(r.check_id, evidence),
    proposal: r.proposal ? JSON.parse(r.proposal) : null,
    evidence,
    prior_deploy: r.prior_deploy ? JSON.parse(r.prior_deploy) : null,
    deploy: findingDeploy(r),
  };
}
// Úvodní obrazovka potřebuje každý výskyt pro filtr, nikoli jeho soukromé podklady.
// Výběr sloupců v SQL vynechá mj. soubory, poznámky, citace, návrhy a verzi nasazení.
type TaskRow = Pick<
  FindingRow,
  | "id"
  | "project_id"
  | "name"
  | "kind"
  | "source"
  | "check_id"
  | "group_key"
  | "title"
  | "severity"
  | "phase"
  | "impact"
  | "revisit_at"
  | "opened_at"
  | "gap_since"
> & {
  packageName: string | null;
  ghsa: string | null;
  reference: string | null;
  message: string | null;
  unpatched: number | null;
};
const order = `ORDER BY f.revisit_at IS NOT NULL, CASE f.severity WHEN 'fail' THEN 0 WHEN 'warn' THEN 1 WHEN 'review' THEN 2 ELSE 3 END,
    p.level DESC,f.opened_at DESC,f.id DESC`;

function taskKey(row: Pick<FindingRow, "kind" | "group_key">, packageName?: string | null) {
  return row.kind === "advisory" && packageName ? "package:" + packageName : row.group_key;
}

export async function taskGroups(db: D1Database) {
  const { results } = await db
    .prepare(
      `SELECT f.id,f.project_id,p.name,f.kind,f.source,f.check_id,f.group_key,f.title,f.severity,
      f.phase,f.impact,f.revisit_at,f.opened_at,f.gap_since,
      f.evidence->>'package' packageName, f.evidence->>'ghsa' ghsa, f.evidence->>'id' reference,
      CASE WHEN f.kind='check' THEN f.evidence->>'message' END message,
      CASE WHEN json_type(f.evidence,'$.fixed')='array' THEN json_array_length(f.evidence,'$.fixed')=0 END unpatched
      FROM enabled_findings f JOIN projects p ON p.id=f.project_id AND p.active=1
      WHERE f.archived_at IS NULL AND f.closed_at IS NULL ${order}`,
    )
    .all<TaskRow>();
  const guides: ReturnType<typeof guidance>[] = [];
  const compact = (row: TaskRow) => {
    const { group_key, packageName, ghsa, reference, message, unpatched, ...r } = row;
    const g = guidance(r.check_id, unpatched ? { fixed: [] } : undefined);
    let guide = guides.indexOf(g);
    if (guide < 0) guide = guides.push(g) - 1;
    const evidence =
      r.kind === "advisory" ? { package: packageName, ghsa, id: reference, unpatched: !!unpatched } : { message };
    return { ...r, guide, evidence };
  };
  const groups = new Map<string, ReturnType<typeof compact>[]>();
  for (const row of results) {
    // Sloučení pouze v přehledu. Rozhodnutí, odklad i historie patří jednomu GHSA a webu.
    const key = taskKey(row, row.packageName);
    const group = groups.get(key);
    const item = compact(row);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return { groups: [...groups.values()], guides };
}

export async function activeFindings(db: D1Database) {
  const { results } = await db
    .prepare(`${fields} WHERE f.archived_at IS NULL AND f.closed_at IS NULL ${order}`)
    .all<FindingRow>();
  return results;
}
export function grouped(rows: FindingRow[], mode: "issue" | "task" = "issue") {
  const groups = new Map<string, FindingRow[]>();
  for (const f of rows) {
    const key = mode === "task" && f.kind === "advisory" ? taskKey(f, JSON.parse(f.evidence).package) : f.group_key;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(f);
  }
  return [...groups.values()];
}

export async function one(db: D1Database, id: number) {
  return db
    .prepare(
      `${columns},(SELECT json_object('at',a.opened_at,'deploy',a.deploy) FROM alerts a WHERE a.project_id=f.project_id
         AND a.check_id=f.check_id AND a.opened_at>=f.opened_at ORDER BY a.id DESC LIMIT 1) outage ${from} WHERE f.id=?`,
    )
    .bind(id)
    .first<FindingRow>();
}
export async function history(db: D1Database, id: number, before = Number.MAX_SAFE_INTEGER) {
  const r = await db
    .prepare(
      `SELECT revision,at,actor,event,phase,impact,severity,note,data
    FROM finding_events WHERE finding_id=? AND revision<? ORDER BY revision DESC LIMIT 50`,
    )
    .bind(id, before)
    .all<{ data: string }>();
  return r.results.map((e) => ({ ...e, data: JSON.parse(e.data) }));
}

/** Kurzor je pořadí změny v D1. Zahrne i problém, který vznikl a skončil mezi dvěma návštěvami. */
export async function changes(db: D1Database, since: number | null, sites?: string[]) {
  const high = await db.prepare("SELECT coalesce(MAX(id),0) AS id FROM finding_events").first<{ id: number }>();
  const through = high?.id ?? 0;
  if (since === null) return { cursor: through, events: [], more: false };
  // Na stejné adrese může být po obnově zálohy kratší historie.
  const reset = since > through;
  const r = await db
    .prepare(
      `SELECT e.id,e.finding_id,e.at,e.event,e.phase,e.severity,f.project_id,f.title,p.name
    FROM finding_events e JOIN enabled_findings f ON f.id=e.finding_id JOIN projects p ON p.id=f.project_id
    WHERE p.active=1 AND e.id>? AND e.id<=? ${sites ? "AND p.id IN (SELECT value FROM json_each(?))" : ""} ORDER BY e.id LIMIT 201`,
    )
    .bind(reset ? 0 : since, through, ...(sites ? [JSON.stringify(sites)] : []))
    .all<{ id: number }>();
  const more = r.results.length > 200;
  return {
    ...(reset ? { reset: true } : {}),
    cursor: more ? r.results[199].id : through,
    events: r.results.slice(0, 200),
    more,
  };
}

export async function revisit(db: D1Database, now: Date) {
  const at = now.toISOString();
  const result = await db
    .prepare(
      `UPDATE findings SET revisit_at=NULL,revisit_reason=NULL,impact='unknown',
    phase='review',rationale=NULL,citation=NULL,citation_sha=NULL,event='due',actor='hub',updated_at=?,note='Nastal čas nového posouzení',revision=revision+1
    WHERE revisit_at<=? AND archived_at IS NULL AND closed_at IS NULL`,
    )
    .bind(at, at)
    .run();
  return result.meta.changes;
}

type Mutation = Record<string, string | null>;
const clean = (x: unknown, max = 1000) =>
  typeof x === "string" && x.length <= max && !/[\u0000-\u0008\u000b-\u001f]/.test(x) ? x.trim() : "";
const bad = (error: string) => json({ error }, 400);
const conflict = () => json({ error: "Nález se mezitím změnil. Načti jeho současnou podobu." }, 409);

function decision(f: FindingRow, body: Record<string, unknown>, now: Date, owner?: string): Mutation | Response {
  const note = clean(body.note),
    citation = clean(body.citation, 300),
    until = clean(body.until, 40);
  const due = Date.parse(timestamp(until) ?? "");
  const dateOK = due > now.getTime() && due <= now.getTime() + 366 * 86400_000;
  const clear = { revisit_at: null, revisit_reason: null };
  switch (body.action) {
    case "note":
      return note ? { note, event: "note" } : bad("Napiš poznámku o délce do 1 000 znaků.");
    case "propose": {
      const proposed = proposal(f, body.proposal);
      if (!proposed)
        return bad("Posudek neodpovídá nálezu nebo nemá ověřitelný podklad. Zkontroluj verzi, citaci a typ návrhu.");
      return { event: "proposed", proposal: JSON.stringify(proposed) };
    }
    case "accept":
    case "reject": {
      if (!f.proposal || f.kind !== "advisory" || !note) return bad("K rozhodnutí o návrhu uveď vlastní zdůvodnění.");
      if (body.action === "reject") return { event: "rejected", proposal: null, note };
      const draft = JSON.parse(f.proposal);
      if (
        f.gap_since ||
        draft.suggestion !== "affected" ||
        draft.commit !== JSON.parse(f.evidence).revision ||
        !validCitation(draft.citation) ||
        now.getTime() - Date.parse(f.last_seen) > 36 * 3600000
      )
        return bad("Chybí čerstvé měření, jednoznačný návrh nebo citace v aktuální verzi.");
      return {
        event: "accepted",
        impact: "affected",
        rationale: note,
        citation: draft.citation,
        citation_sha: draft.commit,
        proposal: null,
        phase: ["prepared", "deployed"].includes(f.phase) ? f.phase : "review",
        ...clear,
      };
    }
    case "assess": {
      const impact = clean(body.impact);
      if (f.kind !== "advisory" || !["affected", "unaffected", "unknown"].includes(impact) || !note)
        return bad("Uveď dopad a jeho zdůvodnění.");
      if (impact !== "unknown" && !validCitation(citation))
        return bad("Uveď důkaz v kódu ve tvaru cesta/k/souboru:řádek.");
      if (
        impact === "unaffected" &&
        (!dateOK ||
          f.gap_since ||
          !JSON.parse(f.evidence).revision ||
          now.getTime() - Date.parse(f.last_seen) > 36 * 3600000)
      )
        return bad("Pro tento závěr potřebujeme úplnou kontrolu s verzí kódu a termín opakování do jednoho roku.");
      return {
        event: "assessed",
        proposal: null,
        impact,
        rationale: note,
        citation: citation || null,
        citation_sha: citation ? JSON.parse(f.evidence).revision ?? null : null,
        phase: ["prepared", "deployed"].includes(f.phase) ? f.phase : "review",
        ...clear,
        ...(impact === "unaffected"
          ? { revisit_at: new Date(due).toISOString(), revisit_reason: "Změna výskytů, opravy nebo závažnosti" }
          : {}),
      };
    }
    case "defer": {
      const reason = clean(body.condition, 300);
      if (!dateOK || !note || !reason || ["prepared", "deployed"].includes(f.phase))
        return bad("Odložení vyžaduje důvod, podmínku návratu a budoucí termín do jednoho roku.");
      return {
        phase: "deferred",
        event: "deferred",
        proposal: null,
        note,
        revisit_at: new Date(due).toISOString(),
        revisit_reason: reason,
      };
    }
    case "review":
      return {
        phase: "review",
        event: "review",
        proposal: null,
        impact: "unknown",
        rationale: null,
        citation: null,
        citation_sha: null,
        ...clear,
        note: note || null,
      };
    case "prepare": {
      const pr = clean(body.pr, 500),
        tests = clean(body.tests);
      if (!note || !tests || (body.pr && !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(pr)))
        return bad("Popiš změnu a výsledek testů. Volitelný odkaz musí vést na PR na GitHubu.");
      if (pr) {
        const [, org, project, section, number] = new URL(pr).pathname.split("/");
        if (
          !org ||
          section !== "pull" ||
          !number ||
          !project ||
          (owner && org.toLowerCase() !== owner.toLowerCase()) ||
          (f.repo && project.toLowerCase() !== f.repo.toLowerCase())
        )
          return bad("PR patří jinému repozitáři.");
      }
      return {
        phase: "prepared",
        event: "prepared",
        pr: pr || null,
        tests,
        note,
        deployed_at: null,
        deployed_sha: null,
        ...clear,
      };
    }
    case "deploy": {
      const sha = clean(body.sha, 40).toLowerCase();
      if (!REVISION.test(sha) || !note) return bad("Uveď celý otisk nasazeného commitu a kde jsi nasazení ověřil.");
      return {
        phase: "deployed",
        event: "deployed",
        deployed_sha: sha,
        deployed_at: now.toISOString(),
        note,
        ...clear,
      };
    }
    default:
      return bad("Tuto změnu nelze provést. Vyřešení může potvrdit jen kontrola.");
  }
}

export async function writeFinding(req: Request, env: Env, id: number, now = new Date()) {
  if (!sameOriginWrite(req, env)) return json({ error: "Zápis jen ze stejného původu a ve formátu JSON." }, 403);
  const actor = await author(req, env);
  if (!actor) return json({ error: "Chybí oprávnění vlastníka." }, 403);
  const parsed = await readJson(req, 12 * 1024);
  if ("error" in parsed) return parsed.error;
  const body = parsed.body as Record<string, unknown>;
  if (!body || !Number.isSafeInteger(body.revision)) return bad("Chybí číslo revize nálezu.");
  const f = await one(env.DB, id);
  if (!f) return json({ error: "Neznámý nález." }, 404);
  if (f.archived_at || f.closed_at || body.revision !== f.revision) return conflict();
  const patch = decision(f, body, now, env.GITHUB_OWNER || env.REGISTRY_REPO?.split("/")[0]);
  if (patch instanceof Response) return patch;
  // Klíče vznikají výhradně v decision. Podmínka brání přepsání změny z jiné karty nebo z cronu.
  const values: Mutation = { note: null, ...patch, actor, updated_at: now.toISOString() };
  const result = await env.DB.prepare(
    `UPDATE findings SET ${Object.keys(values)
      .map((k) => k + "=?")
      .join(",")},revision=revision+1
    WHERE id=? AND revision=? AND closed_at IS NULL AND archived_at IS NULL
    AND EXISTS (SELECT 1 FROM projects WHERE id=findings.project_id AND active=1)`,
  )
    .bind(...Object.values(values), id, f.revision)
    .run();
  return result.meta.changes ? json({ id, revision: f.revision + 1 }) : conflict();
}
