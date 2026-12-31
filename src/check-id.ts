// Pevná jména konektorů. Samostatnou předponu potřebují jen rodiny s proměnnou částí.
// Třeba web.build a billing.stripe jsou platné kontroly odesílané webem.
const INTERNAL_CHECKS = new Set([
  "web.uptime", "web.health", "security.alerts", "security.triage", "traffic.visits",
  "ai.roboti", "ambersight.summary", "gsc.search", "domain.expires", "guard.policy",
  "billing.actions", "billing.railway",
]);
export function reservedCheck(id: string) {
  return INTERNAL_CHECKS.has(id) || /^(?:hub[.:]|cf\.|finding:)/.test(id) || id.endsWith(":silent");
}
