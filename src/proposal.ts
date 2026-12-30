import type { FindingRow } from "./findings";
import { GHSA, REVISION } from "./advisories";

/** Import je podklad pro člověka, soubor nepředstavuje autoritu. Podklady mohou být cizí. */
const keys = [
  "schema",
  "finding",
  "version",
  "commit",
  "repository",
  "ghsa",
  "package",
  "condition",
  "support",
  "suggestion",
  "rule",
  "citation",
];
const short = (v: unknown, n: number): v is string =>
  typeof v === "string" && v.length <= n && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(v);
export function validCitation(s: string) {
  const match = /^([\p{L}\d_./@ ()-]+):([1-9]\d{0,6})(?:-([1-9]\d{0,6}))?$/u.exec(s);
  if (!match || (match[3] && Number(match[3]) < Number(match[2]))) return false;
  return match[1].split("/").every((part) => part.trim() !== "" && part !== "." && part !== "..");
}
export function proposal(f: FindingRow, raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>,
    e = JSON.parse(f.evidence);
  if (
    Object.keys(r).length !== keys.length ||
    keys.some((k) => !Object.hasOwn(r, k)) ||
    f.kind !== "advisory" ||
    f.impact !== "unknown" ||
    f.gap_since ||
    f.proposal ||
    f.revisit_at ||
    r.schema !== "ops-hub/posudek@1" ||
    r.finding !== f.id ||
    r.version !== f.revision ||
    r.repository !== f.repo ||
    r.commit !== e.revision ||
    !short(r.commit, 40) ||
    !REVISION.test(r.commit) ||
    r.ghsa !== e.ghsa ||
    !short(r.ghsa, 20) ||
    !GHSA.test(r.ghsa) ||
    r.package !== e.package ||
    !short(r.condition, 400) ||
    !r.condition.trim() ||
    !short(r.citation, 300) ||
    !short(r.rule, 64) ||
    (r.rule !== "" && !/^[a-f0-9]{64}$/.test(r.rule)) ||
    typeof r.support !== "number" ||
    ![0, 1, 2].includes(r.support) ||
    !["affected", "unknown"].includes(String(r.suggestion)) ||
    typeof r.suggestion !== "string" ||
    (r.suggestion === "unknown" ? r.support !== 0 || r.citation !== "" : !r.support || !validCitation(r.citation))
  )
    return null;
  return {
    suggestion: r.suggestion,
    condition: r.condition.trim(),
    citation: r.citation,
    support: r.support,
    rule: r.rule,
    commit: r.commit,
  };
}

/** Odkaz vznikne pouze pro aktuální důkaz u daného webu. Řádky načte až prohlížeč po volbě člověka. */
export function citationLink(owner: string | undefined, f: FindingRow) {
  if (
    f.kind !== "advisory" ||
    f.archived_at ||
    !owner ||
    !/^[a-zA-Z0-9-]+$/.test(owner) ||
    !f.repo ||
    !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(f.repo)
  )
    return null;
  const { revision } = JSON.parse(f.evidence);
  const draft = f.proposal ? JSON.parse(f.proposal) : null;
  const citation = draft ? draft.citation : f.citation;
  if (
    typeof revision !== "string" ||
    !REVISION.test(revision) ||
    (draft ? draft.commit : f.citation_sha) !== revision ||
    typeof citation !== "string" ||
    !validCitation(citation)
  )
    return null;
  const [file, range] = citation.split(":");
  const path = file.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${owner}/${f.repo}/blob/${revision}/${path}#L${range.replace("-", "-L")}`;
}
