import type { Env } from "./types";

/** Jen klíče, u kterých může služba při čtení zveřejnit datum konce platnosti. */
export function keyReaders(e: Partial<Env>) {
  return [
    { source: "ai", label: "AI roboty", enabled: !!e.CF_ANALYTICS_TOKEN },
    { source: "cloudflare", label: "účet Cloudflare", enabled: !!e.CF_USAGE_TOKEN },
    { source: "security", label: "souhrn z GitHubu", enabled: !!(e.GITHUB_TOKEN && e.REGISTRY_REPO) },
    { source: "definitions", label: "definice kontrol", enabled: !!e.GITHUB_DEFINITIONS_TOKEN },
    { source: "github-billing", label: "výdaje za GitHub Actions", enabled: !!e.GITHUB_BILLING_TOKEN },
  ];
}

export function keyTitle(check: string) {
  if (!check.startsWith("hub.expiry:")) return null;
  const entry = keyReaders({}).find((k) => check === "hub.expiry:" + k.source);
  return entry ? "Platnost klíče pro " + entry.label : null;
}
