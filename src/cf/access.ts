import type { CheckState, ReportCheck } from "../types";
export interface AccessApp {
  type?: string;
  domain?: string;
  self_hosted_domains?: string[];
  destinations?: { type: string; uri?: string; worker_id?: string; overrides?: unknown[] }[];
  policies?: { decision?: string; include?: Record<string, unknown>[] }[];
}

function coverage(pattern: string, wanted: string) {
  const [domain, ...path] = pattern.toLowerCase().split("/");
  const segments = domain.split("."),
    target = wanted.toLowerCase().split(".");
  if (segments.length !== target.length) return "none";
  let partial = path.length > 0 && path.join("/") !== "";
  for (let i = 0; i < segments.length; i++) {
    const a = segments[i],
      b = target[i];
    if (a === "*" || a === b) continue;
    if (a.startsWith("*") && b.endsWith(a.slice(1))) continue;
    if (b.startsWith("*") && a.endsWith(b.slice(1))) {
      partial = true;
      continue;
    }
    if (a.endsWith("*") && b.startsWith(a.slice(0, -1))) {
      if (b.startsWith("*")) partial = true;
      continue;
    }
    if (a.includes("*") && b.includes("*")) partial = true;
    else return "none";
  }
  return partial ? "partial" : "full";
}

/** Je to porovnání konfigurace. Nezkoušíme se na cizí adresu přihlašovat. */
export function access(host: string, apps: AccessApp[] | null, worker?: string, preview = false): [CheckState, string] {
  const unclear: [CheckState, string] = ["unknown", "Ochranu přes Access nelze ověřit."];
  if (!apps) return unclear;
  // Některým přístupům API vrátí i při existující ochraně HTTP 200 s prázdným seznamem.
  if (!apps.length)
    return ["unknown", "Access nevrátil žádnou viditelnou aplikaci. Ověř čtecí oprávnění a pravidlo pro tuto adresu."];
  let matches = 0,
    partial = false;
  try {
    for (const a of apps) {
      const dests: NonNullable<AccessApp["destinations"]> = a.destinations?.length
        ? a.destinations
        : (a.self_hosted_domains?.length ? a.self_hosted_domains : a.domain ? [a.domain] : []).map((uri) => ({
            type: "public",
            uri,
          }));
      if (!dests.length && a.type === "self_hosted") return unclear;
      for (const d of dests) {
        const applicable =
          d.type === "public" && d.uri
            ? coverage(d.uri, host)
            : worker &&
                (d.type === "all_workers" ||
                  (d.type === "all_preview_workers" && preview) ||
                  (d.worker_id === worker && (d.type === "worker" || (d.type === "preview_worker" && preview))))
              ? "full"
              : "none";
        if (applicable === "none") continue;
        if (applicable === "partial") partial = true;
        matches++;
        if (d.overrides?.length) return ["warn", "Access má výjimky pro některé cesty."];
        if (!a.policies?.length) return unclear;
        for (const p of a.policies) {
          if (
            p.decision === "bypass" ||
            (p.decision === "allow" && p.include?.some((c) => Object.hasOwn(c, "everyone")))
          )
            return ["warn", "Prověř pravidlo Access s výjimkou nebo přístupem pro všechny."];
          if (p.decision === "deny") continue;
          if (!["allow", "non_identity"].includes(p.decision ?? "") || !p.include?.length) return unclear;
        }
      }
    }
  } catch {
    return unclear;
  }
  if (!matches) return ["warn", "V načtené konfiguraci není odpovídající pravidlo Access."];
  if (partial || matches !== 1) return ["unknown", "Pokrytí cest a pořadí pravidel Access vyžaduje ověření."];
  return ["ok", "Nalezeno přiřazené omezení Access. Účinnost ověř v nastavení."];
}
export function addresses(
  name: string,
  host: string,
  main: boolean,
  previews: boolean,
  apps: AccessApp[] | null,
  worker?: string,
): ReportCheck[] {
  return [false, true].map((preview) => {
    const target = preview ? (worker ? "*-" : "*.") + host : host;
    const id = "cf.preview:" + name + ":" + (preview ? "versions" : "default");
    if (!(preview ? previews : main)) return { id, state: "ok", message: `Adresa ${target} je vypnutá.` };
    const [state, reason] = access(target, apps, worker, preview);
    return { id, state, message: `Nastavena adresa ${target}. ${reason}` };
  });
}
