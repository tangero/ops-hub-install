import type { Env } from "./types";

// Text výjimek může nést adresu včetně podpisu nebo opsaný klíč ze služby.
export function safeError(e: unknown, env?: Env, limit = 350) {
  let s = String(e instanceof Error ? e.message : e);
  if (env)
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === "string" && /KEY|TOKEN|SECRET|WEBHOOK|PASSWORD|JSON|HEARTBEAT/.test(k) && v.length >= 5)
        s = s.replaceAll(v, "[skryto]");
    }
  return s
    .slice(0, limit + 512)
    .replace(/https?:\/\/\S+/gi, "[adresa]")
    .replace(/(?:Bearer|Basic)\s+\S+/gi, "[údaj]")
    .replace(
      /\b(?:password|heslo|token|key|secret|access[_-]?token|api[_-]?key)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
      "[údaj]",
    )
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/[\w/+=.-]{40,}/g, "[údaj]")
    .replace(/[^\s@]+@[^\s@]+/g, "[e-mail]")
    .slice(0, limit);
}
