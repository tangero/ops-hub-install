/**
 * AI roboti: seznam jmen s účelem a ověření podle adres, které provozovatelé zveřejňují.
 * Seznam a postup převzaté z https://github.com/StovBuilds/ai-crawler-analytics (MIT, viz THIRD-PARTY.md).
 */
export const PURPOSES = ["user", "search", "training"] as const;
export type Purpose = (typeof PURPOSES)[number];
export const PURPOSE_NAMES: Record<Purpose, string> = {
  user: "na dotaz člověka", search: "AI vyhledávání", training: "trénování modelů",
};

export interface AiBot { name: string; purpose: Purpose; /** Část User-Agent přesně tak, jak se robot hlásí: `like` v Cloudflare rozlišuje velikost písmen. */ match: string }

const bot = (purpose: Purpose) => (name: string): AiBot => ({ name, purpose, match: name });
export const AI_BOTS: AiBot[] = [
  ...["ChatGPT-User", "Claude-User", "Perplexity-User", "MistralAI-User", "DuckAssistBot", "meta-externalfetcher"].map(bot("user")),
  ...["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "Amzn-SearchBot", "YouBot", "Epochal-Search", "Applebot"].map(bot("search")),
  ...["GPTBot", "ClaudeBot", "anthropic-ai", "meta-externalagent", "Amazonbot", "CCBot", "Bytespider", "cohere-ai", "Diffbot", "AI2Bot", "Timpibot", "omgili", "FacebookBot", "Google-CloudVertexBot"].map(bot("training")),
];

// Srovnání s grafem AI Crawl Control. Běžné vyhledávače nepatří do součtu AI.
// https://developers.cloudflare.com/ai-crawl-control/reference/bots/
export const CLASSIC_SEARCH = [
  {name:"Googlebot", match:"Googlebot"}, {name:"BingBot", match:"bingbot"}, {name:"Baidu", match:"Baidu"},
] as const;
export const CRAWL_CONTROL = [...AI_BOTS, ...CLASSIC_SEARCH];

export function matchBot(userAgent: string): AiBot | null {
  const ua = userAgent.toLowerCase();
  return AI_BOTS.find((b) => ua.includes(b.match.toLowerCase())) ?? null;
}

/** Cesty, které hledají skenery zranitelností. Často se vydávají za AI roboty a weby jim odpoví 200. */
export const PROBE_PATHS = ["/.%", "%/.env%", "%/.git%", "%.php%", "%/wp-%", "%/cgi-bin/%", "%/actuator%", "%.sql", "%.bak"];
const PROBE_RE = new RegExp(PROBE_PATHS.map((p) => `^${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("%", ".*")}$`).join("|"));
export const isProbe = (path: string) => PROBE_RE.test(path);


interface Ip { v: 4 | 6; n: bigint }
export interface Cidr extends Ip { shift: bigint }

export function parseIp(text: string): Ip | null {
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(text);
  if (v4) {
    const p = v4.slice(1).map(Number);
    return p.some((x) => x > 255) ? null : { v: 4, n: p.reduce((a, x) => (a << 8n) | BigInt(x), 0n) };
  }
  const halves = text.split("::");
  if (!text.includes(":") || halves.length > 2) return null;
  const [head, tail] = [halves[0], halves[1] ?? ""].map((h) => (h ? h.split(":") : []));
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array<string>(missing).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return { v: 6, n: groups.reduce((a, g) => (a << 16n) | BigInt(`0x${g}`), 0n) };
}

export function parseCidr(text: string): Cidr | null {
  const [addr, len, more] = text.split("/");
  const ip = parseIp(addr);
  if (!ip || more !== undefined) return null;
  const max = ip.v === 4 ? 32 : 128;
  const bits = len === undefined ? max : /^\d+$/.test(len) ? Number(len) : -1;
  if (bits < 0 || bits > max) return null;
  const shift = BigInt(max - bits);
  return { v: ip.v, n: ip.n >> shift, shift };
}

export const inRanges = (ip: Ip, ranges: Cidr[]) => ranges.some((c) => c.v === ip.v && ip.n >> c.shift === c.n);
