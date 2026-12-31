/** Úplný index z denního běhu. Starší, zkrácený výstup dál slouží pouze k přehledu. */
import { timestamp } from "./time";
type Raw = Record<string, unknown>;
const object = (v: unknown): v is Raw => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, n = 300) => (typeof v === "string" ? v.slice(0, n) : "");
const numbers = (v: unknown): v is number[] => Array.isArray(v) && v.every((n) => Number.isSafeInteger(n) && n > 0);
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= 500 && v.every((s) => typeof s === "string" && s.length <= 512);
export const REVISION = /^[a-f0-9]{40}$/;
export const GHSA = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i;
export type Priority = "fail" | "warn" | "review" | "watch";

export interface Entry {
  package: string;
  ghsa: string;
  id: string;
  severity: string;
  priority: Priority;
  group: string;
  summary: string;
  reason: string;
  fixed: string[];
  installed: string[];
  files: string[];
  numbers: number[];
  url: string;
  /** Čekáme na opravu, rozhodnutí z hlídače. Neplatné nebo prošlé se zahodí a nález zůstane vidět. */
  waiting?: { reason: string; until: string };
}
/** Hlášení, které člověk na GitHubu uzavřel jako posouzené. */
interface Dismissed {
  number: number;
  reason: string;
  comment: string;
}
// „Pracuje se na tom“ ani „není čas“ nejsou posouzení, takový nález dál čeká na ověření.
const JUDGED: Record<string, string> = {
  not_used: "zranitelný kód se nepoužívá",
  inaccurate: "hlášení se projektu netýká",
  tolerable_risk: "riziko je přijaté",
};
export interface SecurityIndex {
  started: string;
  revision: string | null;
  entries: Entry[];
  fixed: number[];
  dismissed: Dismissed[];
}

function readWaiting(v: unknown, generated: string) {
  if (!object(v) || v.ready !== false || typeof v.until !== "string" || !/^\d{4}-\d\d-\d\d$/.test(v.until)) return null;
  const until = Date.parse(v.until);
  const reason = text(v.reason).trim();
  return reason && until > Date.parse(generated) && until <= Date.parse(generated) + 366 * 86400_000
    ? { reason, until: v.until }
    : null;
}

function readEntry(v: unknown, generated: string): Entry | null {
  if (
    !object(v) ||
    typeof v.package !== "string" ||
    !v.package.trim() ||
    v.package.length > 255 ||
    typeof v.ghsa !== "string" ||
    !GHSA.test(v.ghsa) ||
    !numbers(v.numbers) ||
    !v.numbers.length ||
    !strings(v.files) ||
    !strings(v.fixed) ||
    !strings(v.installed) ||
    !["critical", "high", "medium", "low"].includes(String(v.severity)) ||
    !["hned", "do týdne", "sledovat", "netýká se"].includes(String(v.verdict))
  )
    return null;
  const group = text(v.group, 32);
  const review =
    ["posoudit", "neovereno", "vetsi"].includes(group) || (!group && ["critical", "high"].includes(String(v.severity)));
  const waiting = readWaiting(v.waiting, generated);
  const priority = v.verdict === "hned" ? "fail" : v.verdict === "do týdne" ? "warn" : review ? "review" : "watch";
  return {
    package: v.package,
    ghsa: v.ghsa,
    id: text(v.id, 64),
    priority,
    group,
    severity: text(v.severity),
    summary: text(v.summary),
    reason: text(v.reason),
    fixed: v.fixed.sort(),
    installed: v.installed.sort(),
    files: v.files.sort(),
    numbers: v.numbers.sort((a, b) => a - b),
    url: `https://github.com/advisories/${v.ghsa}`,
    ...(waiting ? { waiting } : {}),
  };
}

export function parseIndex(v: unknown, repo: Raw, generated: string): SecurityIndex | null {
  const started = object(v) ? timestamp(v.started_at) : undefined;
  if (
    !object(v) ||
    v.complete !== true ||
    !Array.isArray(v.entries) ||
    v.entries.length !== repo.open ||
    !numbers(v.fixed) ||
    !started ||
    !(Date.parse(started) <= Date.parse(generated)) ||
    Date.parse(generated) - Date.parse(started) > 6 * 3600_000
  )
    return null;
  const entries = v.entries.map((e) => readEntry(e, generated)).filter((x): x is Entry => x !== null);
  const seen = new Set(entries.map((e) => JSON.stringify([e.package, e.ghsa])));
  const ids = entries.flatMap((e) => e.numbers);
  if (
    seen.size !== repo.open ||
    new Set([...ids, ...v.fixed]).size !== ids.length + v.fixed.length ||
    entries.filter((e) => e.priority === "fail").length !== repo.hned ||
    entries.filter((e) => e.priority === "warn").length !== repo.tyden
  )
    return null;
  return {
    entries,
    fixed: v.fixed,
    dismissed: (Array.isArray(v.dismissed) ? v.dismissed : [])
      .filter((d): d is Raw => object(d) && numbers([d.number]) && !ids.includes(d.number as number))
      .map((d) => ({ number: d.number as number, reason: text(d.reason, 32), comment: text(d.comment) })),
    started,
    revision: typeof v.revision === "string" && REVISION.test(v.revision) ? v.revision : null,
  };
}

const priority = { fail: 3, warn: 2, review: 1, watch: 0 };
const seriousness = { critical: 4, high: 3, medium: 2, low: 1 };
interface Old {
  id: number;
  fingerprint: string;
  context: string;
  evidence: string;
  severity: Priority;
  archived_at: string | null;
  closed_at: string | null;
  gap_since: string | null;
  deployed_sha: string | null;
  deployed_at: string | null;
  phase: string;
  impact: string;
  revision: number;
}
type Evidence = Entry & {
  repo: string;
  revision: string | null;
  tracked?: number[];
  /** Čekání zapsané už při vzniku nálezu. Použije se v další kontrole, pokud mezitím nerozhodl člověk v hubu. */
  offered?: Entry["waiting"];
};
// Čísla potvrzujeme za celou dobu od otevření problému. Ve výpisu otevřených
// hlášení se ručně uzavřený výskyt už nemusí nikdy objevit.
const trackedNumbers = (e: Evidence) => (e.tracked?.length ? e.tracked : e.numbers);
const key = (repo: string, entry: Entry) => JSON.stringify([repo, entry.package, entry.ghsa]);
// Revize repozitáře váže návrhy a důkaz nasazení. Sama o sobě neříká,
// zda se změnila závislost nebo podmínky rozhodnutí člověka.
const ctx = (entry: Entry) =>
  JSON.stringify([entry.fixed, entry.files, entry.installed, entry.numbers, entry.group, entry.severity]);
const guard = "EXISTS (SELECT 1 FROM security_scans WHERE project_id=? AND repo=? AND generated_at=?)";

/** Všechny příkazy se provedou ve stejné dávce jako stav kontroly. Stejný snímek nelze použít jako nové měření. */
export async function reconciliation(
  db: D1Database,
  project: string,
  repo: string,
  at: string,
  index?: SecurityIndex | null,
) {
  const prior = await db
    .prepare("SELECT repo,generated_at FROM security_scans WHERE project_id=?")
    .bind(project)
    .first<{ repo: string; generated_at: string }>();
  if (prior?.repo === repo && prior.generated_at >= at) return null;
  const scope = [project, repo, at];
  const out: D1PreparedStatement[] = [];
  if (!index && !prior) return { before: out, unconfirmed: 0 };
  out.push(
    db
      .prepare(
        `INSERT INTO security_scans(project_id,repo,generated_at,complete,revision,previous_at)
    SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM projects p WHERE p.id=? AND p.repo=? AND p.active=1)
    ON CONFLICT(project_id) DO UPDATE SET repo=excluded.repo,generated_at=excluded.generated_at,
    complete=excluded.complete,revision=excluded.revision,previous_at=excluded.previous_at
    WHERE repo<>excluded.repo OR generated_at<excluded.generated_at`,
      )
      .bind(...scope, index ? 1 : 0, index?.revision ?? null, prior?.generated_at ?? null, project, repo),
  );
  if (!index) {
    out.push(
      db
        .prepare(
          `UPDATE findings SET gap_since=?,updated_at=?,actor='hub',event='gap',note='Neúplný přehled',
      revision=revision+1 WHERE project_id=? AND kind='advisory' AND gap_since IS NULL AND archived_at IS NULL
      AND closed_at IS NULL AND ${guard}`,
        )
        .bind(at, at, project, ...scope),
    );
    return { before: out, unconfirmed: 0 };
  }
  // Při přechodu z počtů na položky souhrnný alert potichu nahradíme. Neoznamujeme zotavení.
  if (!prior || prior.repo !== repo)
    out.push(
      db
        .prepare(
          `UPDATE findings SET archived_at=?,updated_at=?,actor='hub',event='archived',note='Přechod na položky',
      revision=revision+1 WHERE project_id=? AND fingerprint='check:security.alerts' AND archived_at IS NULL AND ${guard}`,
        )
        .bind(at, at, project, ...scope),
      db
        .prepare(
          `DELETE FROM alerts WHERE project_id=? AND check_id='security.alerts' AND closed_at IS NULL AND ${guard}`,
        )
        .bind(project, ...scope),
    );
  const rows = await db
    .prepare("SELECT * FROM findings WHERE project_id=? AND kind='advisory'")
    .bind(project)
    .all<Old>();
  const old = new Map(rows.results.map((r) => [r.fingerprint, r]));
  const inserts: unknown[] = [],
    refresh: number[] = [];
  for (const e of index.entries) {
    const k = key(repo, e),
      r = old.get(k);
    old.delete(k);
    const context = ctx(e);
    const previous = r ? (JSON.parse(r.evidence) as Evidence) : undefined;
    const returned = !!(r?.closed_at || r?.archived_at);
    const tracked =
      !previous || returned
        ? e.numbers
        : [...new Set([...trackedNumbers(previous), ...e.numbers])].sort((a, b) => a - b);
    // Nový nález se jednou ukáže, čekání se na něj použije až v další kontrole.
    const { waiting: offered, ...unseen } = e;
    const evidence = JSON.stringify({ ...(previous ? e : { ...unseen, offered }), revision: index.revision, repo, tracked });
    if (!r || !previous) {
      // Drobnosti zůstávají v souhrnném počtu. Dříve důležitou položku při snížení závažnosti nezahodíme.
      if (e.priority !== "watch")
        inserts.push({
          k,
          group: JSON.stringify([e.package, e.ghsa]),
          title: `${e.package} · ${e.ghsa}`,
          severity: e.priority,
          evidence,
          context,
        });
      continue;
    }
    const worse =
      priority[e.priority] > priority[r.severity] ||
      seriousness[e.severity as keyof typeof seriousness] > seriousness[previous.severity as keyof typeof seriousness];
    // Každé rozhodnutí se použije jednou. Když nález mezitím probudí změna, stejný zápis ho znovu neuspí.
    const wait = e.waiting;
    const decided = JSON.stringify(wait) !== JSON.stringify(previous.waiting);
    const released = decided && !wait && r.phase === "deferred";
    // Nový výskyt, návrat ani jiná verze v rozhodnutí být nemusely, takový nález zůstane vidět.
    const same = !worse && !returned && context === r.context;
    const answered =
      JSON.stringify(wait) === JSON.stringify(previous.offered) &&
      (r.impact !== "unknown" || !["new", "review", "returned"].includes(r.phase));
    if (wait && decided && same && !answered && !["prepared", "deployed"].includes(r.phase)) {
      out.push(
        db
          .prepare(
            `UPDATE findings SET severity=?,context=?,evidence=?,last_seen=?,updated_at=?,event='deferred',phase='deferred',
      note=?,revisit_at=?,revisit_reason='Vyjde oprava, změní se výskyty nebo stoupne závažnost',impact='unknown',
      citation=NULL,citation_sha=NULL,rationale=NULL,proposal=NULL,archived_at=NULL,closed_at=NULL,gap_since=NULL,
      actor='hub',revision=revision+1,title=? WHERE id=? AND last_seen<? AND revision=? AND ${guard}`,
          )
          .bind(e.priority, context, evidence, at, at, wait.reason, wait.until + "T00:00:00.000Z", `${e.package} · ${e.ghsa}`, r.id, at, r.revision, ...scope),
      );
      continue;
    }
    const reset = returned || worse || released || context !== r.context;
    const newCommit = previous.revision !== index.revision;
    const retry =
      r.phase === "deployed" && r.deployed_sha === index.revision && !!r.deployed_at && r.deployed_at < index.started;
    if (!reset && !retry && !r.gap_since && r.evidence === evidence) {
      refresh.push(r.id);
      continue;
    }
    const event = returned
      ? "returned"
      : worse
        ? "worse"
        : retry
          ? "still_present"
          : reset
            ? "reassess"
            : r.gap_since
              ? "resumed"
              : "changed";
    const phase = returned
      ? "'returned'"
      : retry
        ? "'review'"
        : reset
          ? "CASE WHEN phase='deployed' THEN phase ELSE 'review' END"
          : "phase";
    // Rozpracovaný návrh pro jiný commit nelze potvrdit. Stav návrhu bereme
    // uvnitř transakce, aby se uplatnila i mezitím provedená změna.
    const action = newCommit && !reset && !retry ? "CASE WHEN proposal IS NOT NULL THEN 'reassess' ELSE ? END" : "?";
    out.push(
      db
        .prepare(
          `UPDATE findings SET severity=?,context=?,evidence=?,last_seen=?,updated_at=?,event=${action},note=NULL,
      archived_at=NULL,closed_at=NULL,gap_since=NULL,actor='hub',phase=${phase},revision=revision+1,
      ${reset ? "impact='unknown',citation=NULL,citation_sha=NULL,rationale=NULL,revisit_at=NULL,revisit_reason=NULL," : ""}
      ${reset || newCommit ? "proposal=NULL," : ""}
      ${returned ? "opened_at=?,pr=NULL,tests=NULL,deployed_at=NULL,deployed_sha=NULL," : ""}
      title=? WHERE id=? AND last_seen<? AND ${guard}`,
        )
        .bind(
          e.priority,
          context,
          evidence,
          at,
          at,
          event,
          ...(returned ? [at] : []),
          `${e.package} · ${e.ghsa}`,
          r.id,
          at,
          ...scope,
        ),
    );
  }
  for (let i = 0; i < inserts.length; i += 25)
    out.push(
      db
        .prepare(
          `
    INSERT INTO findings(project_id,fingerprint,group_key,source,check_id,title,kind,severity,evidence,context,
      first_seen,opened_at,last_seen,updated_at,phase)
    SELECT ?,value->>'k',value->>'group','hub-security','security.alerts',value->>'title','advisory',
      value->>'severity',value->>'evidence',value->>'context',?,?,?,?,CASE WHEN value->>'severity'='review' THEN 'review' ELSE 'new' END
    FROM json_each(?) WHERE ${guard} ON CONFLICT(project_id,fingerprint) DO NOTHING`,
        )
        .bind(project, at, at, at, at, JSON.stringify(inserts.slice(i, i + 25)), ...scope),
    );
  if (refresh.length)
    out.push(
      db
        .prepare(
          `UPDATE findings SET last_seen=? WHERE id IN (SELECT value FROM json_each(?))
    AND last_seen<? AND ${guard}`,
        )
        .bind(at, JSON.stringify(refresh), at, ...scope),
    );
  const fixed = new Set(index.fixed);
  const dismissed = new Map(index.dismissed.filter((d) => JUDGED[d.reason]).map((d) => [d.number, d]));
  let unconfirmed = 0;
  for (const r of old.values()) {
    if (r.closed_at || r.archived_at) continue;
    const evidence = JSON.parse(r.evidence) as Evidence;
    const tracked = trackedNumbers(evidence);
    const running =
      evidence.repo === repo &&
      r.phase === "deployed" &&
      r.deployed_at &&
      r.deployed_at < index.started &&
      index.revision &&
      index.revision === r.deployed_sha;
    const verified = running && tracked.length && tracked.every((n) => fixed.has(n));
    // Posouzení člověka na GitHubu nález ukončí, zprávu o opravě ale nepošle. Po znovuotevření se vrátí jako nový.
    // Opravené výskyty vedle posouzených pořád potřebují doklad, že oprava běží v nasazené verzi.
    const judged = tracked.flatMap((n) => dismissed.get(n) ?? []);
    if (
      judged.length &&
      evidence.repo === repo &&
      tracked.every((n) => dismissed.has(n) || (running && fixed.has(n)))
    ) {
      out.push(
        db
          .prepare(
            `UPDATE findings SET closed_at=?,updated_at=?,event='dismissed',actor='hub',note=?,impact=?,rationale=?,
      citation=NULL,citation_sha=NULL,proposal=NULL,gap_since=NULL,revisit_at=NULL,revisit_reason=NULL,revision=revision+1
      WHERE id=? AND closed_at IS NULL AND ${guard}`,
          )
          .bind(
            at,
            at,
            `Na GitHubu uzavřeno: ${[...new Set(judged.map((d) => JUDGED[d.reason]))].join(", ")}`,
            judged.some((d) => d.reason === "tolerable_risk") ? "affected" : "unaffected",
            [...new Set(judged.map((d) => d.comment).filter(Boolean))].join("\n") || null,
            r.id,
            ...scope,
          ),
      );
      continue;
    }
    if (!verified) unconfirmed++;
    if (verified)
      out.push(
        db
          .prepare(
            `UPDATE findings SET phase='verified',closed_at=?,updated_at=?,event='verified',
      actor='hub',note='Dependabot potvrdil opravu všech výskytů u nahlášené nasazené verze',gap_since=NULL,
      revisit_at=NULL,revisit_reason=NULL,revision=revision+1 WHERE id=? AND deployed_sha=? AND phase='deployed'
      AND deployed_at<? AND closed_at IS NULL AND ${guard}`,
          )
          .bind(at, at, r.id, index.revision, index.started, ...scope),
      );
    else if (!r.gap_since)
      out.push(
        db
          .prepare(
            `UPDATE findings SET gap_since=?,updated_at=?,event='unconfirmed',
      actor='hub',note='Chybí potvrzení opravy a shody nasazení',revision=revision+1
      WHERE id=? AND gap_since IS NULL AND closed_at IS NULL AND ${guard}`,
          )
          .bind(at, at, r.id, ...scope),
      );
  }
  return { before: out, unconfirmed };
}
