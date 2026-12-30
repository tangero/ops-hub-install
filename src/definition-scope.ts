import type { Env } from "./types";

/** Prázdný výběr není svolení ke čtení všech repozitářů. Bez nastavené proměnné
 * zachováme dosavadní rozsah klíče, názvy GitHub porovnává bez ohledu na velikost. */
export function definitionScope(env: Env) {
  const owner = (env.GITHUB_OWNER || env.REGISTRY_REPO?.split("/")[0] || "").trim();
  const raw = env.GITHUB_DEFINITIONS_REPOS;
  const repos =
    raw === undefined
      ? null
      : raw
          .split(",")
          .map((x) => x.trim().toLowerCase())
          .sort();
  const valid =
    /^[a-zA-Z0-9-]+$/.test(owner) &&
    (!repos ||
      (repos.length === new Set(repos).size &&
        repos.every((r) => /^[a-z0-9._-]{1,100}$/.test(r) && r !== ".." && r !== ".")));
  const key = valid ? JSON.stringify({ owner, repos }) : null;
  const allows = (repo: unknown) => valid && typeof repo === "string" && (!repos || repos.includes(repo.toLowerCase()));
  return { owner, repos, valid, key, allows };
}

export function changeDefinitionScope(env: Env, now: Date, key: string) {
  return env.DB.prepare(
    "UPDATE definition_scope SET selection=?,applied_at=? WHERE id=1 AND selection IS NOT ? AND applied_at<=?",
  ).bind(key, now.toISOString(), key, now.toISOString());
}
