/** Poslední nasazení před výpadkem: uložená podoba a texty. Hledá ho src/cf/deploys.ts. */
export const OUTAGE_CHECKS = ["web.uptime", "hub.web.text", "web.health"];
/** Nasazení starší než den s výpadkem nespojujeme. */
export const DEPLOY_WINDOW_MS = 24 * 3600_000;
/** Jak dlouho po začátku výpadku hub nasazení ještě hledá. */
export const LOOKUP_MS = 3600_000;

type Target = { kind: "Worker" | "Pages"; name: string };
/** `key` bez klíče, `address` adresa v účtu není, `permission` chybí oprávnění, `read` čtení selhalo. */
export type Deploy =
  | (Target & { state: "found"; version: string; at: string })
  | (Target & { state: "none" })
  | { state: "unknown"; why: "key" | "address" | "permission" | "read" };

const UNKNOWN = {
  key: "Poslední nasazení hub nezná, nemá klíč k účtu Cloudflare. Zkontroluj ho u poskytovatele webu.",
  address:
    "Poslední nasazení hub nezná, adresu webu nenašel u Workerů ani projektů Pages v Cloudflare. Zkontroluj ho u poskytovatele webu.",
  permission:
    "Poslední nasazení hub nezná, klíči k Cloudflare chybí oprávnění číst Workery nebo Pages. Zkontroluj ho přímo v Cloudflare.",
  read: "Poslední nasazení se z Cloudflare nepodařilo načíst. Zkontroluj ho přímo tam.",
};
const local = new Intl.DateTimeFormat("cs-CZ", { timeZone: "Europe/Prague", dateStyle: "medium", timeStyle: "short" });

const when = (at: string, utc: boolean) => (utc ? new Date(at).toISOString() : local.format(new Date(at)) + " pražského času");
const CAUTION = "Časová souvislost sama o sobě nedokazuje příčinu.";

/** Věta do upozornění i do detailu. `utc` je pro zadání asistentovi. */
export function deployText(d: Deploy, utc = false) {
  if (d.state === "unknown") return UNKNOWN[d.why];
  const target = (d.kind === "Worker" ? "Workeru " : "projektu Pages ") + d.name;
  if (d.state === "none") return `Za 24 hodin před výpadkem hub nenašel žádné nasazení ${target}.`;
  return `Před výpadkem proběhlo nasazení ${target}, verze ${d.version.slice(0, 8)}, ${when(d.at, utc)}. ${CAUTION}`;
}

/** Upozornění na výpadek řekne i to, že hub nasazení ještě nehledal. */
export function alertDeploy(raw: string | null, openedAt: string, now: Date) {
  if (raw) return deployText(JSON.parse(raw));
  return +now - Date.parse(openedAt) < LOOKUP_MS
    ? "Poslední nasazení hub ještě neověřil, doplní ho do detailu nálezu."
    : "Poslední nasazení hub neověřil. Zkontroluj ho u poskytovatele webu.";
}

interface Row {
  check_id: string;
  kind: string;
  closed_at?: string | null;
  prior_deploy?: string | null;
  outage?: string | null;
}
/** Detail nálezu. U výpadku říká totéž co upozornění, u ostatních potíží poslouží záznam z denního inventáře. */
export function findingDeploy(f: Row, now = new Date(), utc = false) {
  if (OUTAGE_CHECKS.includes(f.check_id) && f.outage) {
    const { at, deploy } = JSON.parse(f.outage) as { at: string; deploy: string | null };
    if (deploy) return deployText(JSON.parse(deploy), utc);
    // U skončeného výpadku už není co ověřovat.
    return f.closed_at ? null : alertDeploy(null, at, now);
  }
  if (!f.prior_deploy) return null;
  const { version, at, provider } = JSON.parse(f.prior_deploy) as { version: string; at: string; provider: string };
  const [kind, name] = provider.split(" · ");
  // Inventář zná označení nasazení, u Workeru to není verze.
  return `Před začátkem potíží proběhlo nasazení ${kind === "Pages" ? "projektu Pages" : "Workeru"} ${name ?? ""}, označení ${version.slice(0, 8)}, ${when(at, utc)}. ${CAUTION}`;
}
