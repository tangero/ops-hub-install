import { definitionScope, changeDefinitionScope } from "./definition-scope";
import { parse } from "yaml";
import { applyReport } from "./report";
import { credential } from "./health";
import type { Env } from "./types";
import { fetchRepoFile } from "./http";

const cleanName = /^[\p{L}\d._: /()-]{1,80}$/u;
type Entry = Record<string, string | number>;
const fields = new Set([
  "id",
  "name",
  "type",
  "provider",
  "service",
  "region",
  "runtime",
  "framework",
  "area",
  "source",
  "interval_min",
  "cost",
  "description",
  "purpose",
]);
const sensitive = /(?:https?:|@|bearer|password|token|secret|[\w-]{32,})/i;
function cleanEntry(v: unknown): Entry | null {
  if (typeof v === "string" && cleanName.test(v) && !sensitive.test(v)) return { name: v };
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const entry: Entry = {};
  for (const [k, value] of Object.entries(v)) {
    if (!fields.has(k)) continue;
    if (typeof value === "number" && Number.isFinite(value)) entry[k] = value;
    if (typeof value === "string" && value.length <= 240 && !sensitive.test(value)) entry[k] = value;
  }
  return Object.keys(entry).length ? entry : null;
}
/** Nepřenášíme celý YAML, jen popisné položky z povolených polí. Aliasy a dlouhé soubory odmítáme. */
export function parseDefinition(raw: string, kind: "stack" | "monitors") {
  if (raw.length > 64000) throw new Error("Velká definice");
  const parsed = parse(raw, { maxAliasCount: 0 }) as Record<string, unknown>;
  const v = parsed?.[kind] ?? parsed?.[kind === "stack" ? "services" : "checks"] ?? parsed;
  const list = Array.isArray(v)
    ? v
    : v && typeof v === "object"
      ? Object.entries(v).map(([k, x]) =>
          typeof x === "string" ? { type: k, name: x } : x && typeof x === "object" ? { id: k, ...x } : {},
        )
      : [];
  if (!list.length || list.length > 100) throw new Error("Neplatná definice");
  const entries = list.map(cleanEntry).filter((x): x is Entry => x !== null);
  if (
    entries.length !== list.length ||
    (kind === "monitors" && new Set(entries.map((e) => e.id)).size !== entries.length) ||
    (kind === "monitors" &&
      entries.some(
        (x) =>
          typeof x.id !== "string" ||
          !/^[a-z0-9][a-z0-9._:-]{0,79}$/.test(x.id) ||
          (x.cost !== undefined && !["cheap", "heavy"].includes(String(x.cost))) ||
          (x.interval_min !== undefined &&
            (typeof x.interval_min !== "number" || !Number.isSafeInteger(x.interval_min) || x.interval_min < 1)) ||
          (x.cost === "heavy" && Number(x.interval_min ?? 60) < 60),
      ))
  )
    throw new Error("Neplatný popis kontroly nebo krátký interval měření.");
  return entries;
}
export async function collectDefinitions(env: Env, now: Date) {
  const { owner, allows, key, repos } = definitionScope(env);
  if (!key || !env.GITHUB_DEFINITIONS_TOKEN)
    throw new Error("Zkontroluj účet, klíč k definicím a seznam názvů repozitářů oddělených čárkou.");
  const sites = (
    await env.DB.prepare("SELECT id,repo FROM projects WHERE active=1 AND repo IS NOT NULL").all<{
      id: string;
      repo: string;
    }>()
  ).results.filter((p) => allows(p.repo));
  if (repos?.some((repo) => !sites.some((s) => s.repo.toLowerCase() === repo)))
    throw new Error("Vybraný repozitář pro čtení definic chybí v seznamu aktivních webů.");
  const [, selection] = await env.DB.batch([
    changeDefinitionScope(env, now, key),
    env.DB.prepare("SELECT selection FROM definition_scope WHERE id=1"),
  ]);
  if ((selection.results[0] as { selection: string }).selection !== key) return null;
  let missing = 0;
  let expiration: string | null | undefined;
  const time = now.toISOString();
  type FileResult = { value: string | null; issue: string; absent: boolean };
  const cached = new Map<string, { stack: FileResult; monitors: FileResult; waiting: boolean }>();
  for (const p of sites) {
    if (!/^[\w.-]+$/.test(p.repo) || [".", ".."].includes(p.repo)) throw new Error("Neplatné jméno repozitáře");
    const read = async (kind: "stack" | "monitors") => {
      const file = "ops/" + kind + ".yaml";
      let cause = "spojení selhalo";
      let absent = false;
      try {
        const raw = await fetchRepoFile(owner + "/" + p.repo, file, env.GITHUB_DEFINITIONS_TOKEN, (status, headers) => {
          if (status >= 200 && status < 300) {
            expiration = headers.get("github-authentication-token-expiration") ?? expiration ?? null;
            cause = "chybný obsah nebo velikost";
          } else {
            absent = status === 404;
            cause = `HTTP ${status}` + (absent ? " · zkontroluj soubor a práva" : "");
          }
        });
        return { value: JSON.stringify(parseDefinition(raw, kind)), issue: "", absent: false };
      } catch {
        return { value: null, issue: `${file} (${cause})`, absent };
      }
    };
    const name = p.repo.toLowerCase();
    let result = cached.get(name);
    if (!result) {
      const [stack, monitors] = await Promise.all([read("stack"), read("monitors")]);
      let waiting = false;
      if (stack.absent && monitors.absent) {
        // GitHub vrací 404 i u nepřístupného repozitáře. Ověříme právo číst obsah bez stahování seznamu souborů.
        try {
          const root = await fetch(`https://api.github.com/repos/${owner}/${p.repo}/contents`, {
            method: "HEAD",
            redirect: "manual",
            signal: AbortSignal.timeout(15000),
            headers: { "User-Agent": "ops-hub", Authorization: `Bearer ${env.GITHUB_DEFINITIONS_TOKEN}` },
          });
          waiting = root.status === 200;
          if (waiting) expiration = root.headers.get("github-authentication-token-expiration") ?? expiration ?? null;
        } catch {
          // Přístup se nepodařilo potvrdit. Zachováme chybu obou souborů.
        }
      }
      result = { stack, monitors, waiting };
      cached.set(name, result);
    }
    const { stack, monitors, waiting } = result;
    const issues = waiting
      ? "Chybí ops/stack.yaml a ops/monitors.yaml."
      : [stack.issue, monitors.issue].filter(Boolean).join(", ");
    if (issues) missing++;
    // Výsledek souboru, který chybí, se smí ukázat jen s jeho vlastním starším časem.
    await applyReport(
      env.DB,
      { project: p.id, source: "hub-definitions", schema: "ops-hub/report@1", checks: [] },
      now,
      1440,
      {
        missing: issues,
        waiting,
        error: !stack.value && !monitors.value && !waiting ? issues : "",
        scope: { column: "repo", key: p.repo, definitionScope: key },
        onSample: (guard) => [
          env.DB.prepare(
            `INSERT INTO definitions(project_id,repo,owner,checked_at,stack,monitors,stack_at,monitors_at,complete)
          SELECT ?,?,?,?,?,?,?,?,? WHERE ${guard.sql}
          ON CONFLICT(project_id) DO UPDATE SET repo=excluded.repo,owner=excluded.owner,checked_at=excluded.checked_at,
            stack=coalesce(excluded.stack,CASE WHEN owner=excluded.owner THEN stack END),
            monitors=coalesce(excluded.monitors,CASE WHEN owner=excluded.owner THEN monitors END),
            stack_at=coalesce(excluded.stack_at,CASE WHEN owner=excluded.owner THEN stack_at END),
            monitors_at=coalesce(excluded.monitors_at,CASE WHEN owner=excluded.owner THEN monitors_at END),
            complete=excluded.complete WHERE definitions.checked_at<=excluded.checked_at`,
          ).bind(
            p.id,
            p.repo,
            owner,
            time,
            stack.value,
            monitors.value,
            stack.value ? time : null,
            monitors.value ? time : null,
            issues ? 0 : 1,
            ...guard.args,
          ),
          env.DB.prepare(
            `UPDATE checks_current SET defined=check_id IN (SELECT value->>'id' FROM json_each(?))
          WHERE project_id=? AND source NOT LIKE 'hub-%' AND source<>'hub'
          AND EXISTS(SELECT 1 FROM definitions WHERE project_id=? AND repo=? AND owner=? AND checked_at=?) AND ${guard.sql}`,
          ).bind(monitors.value || "[]", p.id, p.id, p.repo, owner, time, ...guard.args),
        ],
      },
    );
  }
  if (expiration !== undefined) await credential(env.DB, "definitions", now, expiration);
  return `Přečteno ${sites.length - missing} z ${sites.length} dvojic definic.`;
}
