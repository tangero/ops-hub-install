import type { Env } from "./types";

// Známé hodnoty nahrazujeme před zkrácením textu. I samostatné tajné údaje umí
// přijít bez názvu pole. Čísla, běžné věty a jména služeb necháváme čitelná.
export function safeError(e: unknown, env?: Env, limit = 350) {
  let s = String(e instanceof Error ? e.message : e);
  if (env)
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === "string" && /KEY|TOKEN|SECRET|WEBHOOK|PASSWORD|JSON|HEARTBEAT_URL|SETUP_CODE|ENROLL|RECOVERY/.test(k) && v.length >= 5)
        s = s.replaceAll(v, "[skryto]");
    }
  return s
    .slice(0, limit + 1024)
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "")
    .replace(/https?:\/\/\S+/gi, "[adresa]")
    .replace(/\b(?:set-cookie|cookie|authorization|proxy-authorization)["']?\s*[:=][^\r\n]*/gi, "[údaj]")
    .replace(/(?:Bearer|Basic)\s+\S+/gi, "[údaj]")
    .replace(
      /\b(?:password|passwd|heslo|token|key|secret|(?:access|refresh|id|auth|api|bot)[_-]?token|api[_-]?key|client[_-]?secret|sid|session(?:[_-]?id)?|phpsessid|jsessionid|signature)["']?\s*[:=]\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;]+)/gi,
      "[údaj]",
    )
    .replace(/\b(?:bot)?\d{5,16}:[\w-]{18,}/gi, "[údaj]")
    .replace(/\b(?:[rs]k_(?:test|live)_|vcp_|whsec_|gh[pousr]_|github_pat_|xox[baprs]-|sk-(?:proj-)?)[\w-]{4,}/gi, "[údaj]")
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}/g, "[údaj]")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/[\w/+=.-]{40,}/g, "[údaj]")
    .replace(/[^\s@]+@[^\s@]+/g, "[e-mail]")
    .slice(0, limit);
}

/** Odkaz z cizí zprávy není podklad k měření. Ponecháme jen bezpečný původ.
 * U správcem zadaného cíle webové kontroly je užitečná i cesta. */
export function displayLink(input: string, keepPath = false): string | undefined {
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    if (safeError(url.hostname, undefined, 255) !== url.hostname) return undefined;
    if (keepPath) {
      const path = decodeURIComponent(url.pathname);
      if (path.length <= 256 && safeError(path) === path) return url.origin + url.pathname;
    }
    return url.origin + "/";
  } catch {
    return undefined;
  }
}
