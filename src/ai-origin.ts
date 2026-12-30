import { AI_BOTS, matchBot, parseIp, parseCidr } from "./ai-bots";
import { readJson } from "./http";

// Ověřujeme pouze požadavky robotů, pro které vydává provozovatel seznam adres.
const claude = "https://claude.com/crawling/bots.json";
const endpoints: Record<string, string> = {
  GPTBot: "https://openai.com/gptbot.json",
  "ChatGPT-User": "https://openai.com/chatgpt-user.json",
  "OAI-SearchBot": "https://openai.com/searchbot.json",
  ClaudeBot: claude,
  "Claude-User": claude,
  "Claude-SearchBot": claude,
  PerplexityBot: "https://www.perplexity.ai/perplexitybot.json",
  "Perplexity-User": "https://www.perplexity.ai/perplexity-user.json",
  Applebot: "https://search.developer.apple.com/applebot.json",
  Amazonbot: "https://amzndevresources.com/amazonbot/amazonbot-ip-addresses.json",
  "Amzn-SearchBot": "https://amzndevresources.com/amazonbot/searchbot-ip-addresses.json",
  DuckAssistBot: "https://duckduckgo.com/duckassistbot.json",
  CCBot: "https://index.commoncrawl.org/ccbot.json",
  "MistralAI-User": "https://mistral.ai/mistralai-user-ips.json",
};
export const VERIFIABLE = AI_BOTS.filter((b) => Object.hasOwn(endpoints, b.name));
export const MAX_IPS = 5000;
type Ip = NonNullable<ReturnType<typeof parseIp>>;
type Matches = (ip: Ip) => boolean;

// Veřejné prefixy seskupíme podle délky. Každou adresu porovnáme jednou
// pro každou takovou délku, bez procházení stovek samostatných sítí.
function indexPrefixes(data: unknown): Matches | null {
  const values = (data as { prefixes?: unknown })?.prefixes;
  if (!Array.isArray(values) || !values.length || values.length > 4096) return null;
  const sets = { 4: new Map<bigint, Set<bigint>>(), 6: new Map<bigint, Set<bigint>>() };
  for (const item of values) {
    if (!item || typeof item !== "object") return null;
    const v4 = "ipv4Prefix" in item;
    if (v4 === "ipv6Prefix" in item) return null;
    const raw = v4 ? item.ipv4Prefix : item.ipv6Prefix;
    const prefix = typeof raw === "string" && raw.length <= 64 ? parseCidr(raw) : null;
    if (!prefix || prefix.v !== (v4 ? 4 : 6) || prefix.shift === (v4 ? 32n : 128n)) return null;
    const set = sets[prefix.v].get(prefix.shift) ?? new Set<bigint>();
    set.add(prefix.n);
    sets[prefix.v].set(prefix.shift, set);
  }
  return (ip) => {
    for (const [shift, set] of sets[ip.v]) if (set.has(ip.n >> shift)) return true;
    return false;
  };
}

async function readList(url: string) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: "manual" });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const json = await readJson(response, 256 * 1024);
    return "body" in json ? indexPrefixes(json.body) : null;
  } catch {
    return null;
  }
}

// Sdíleno jen uvnitř jednoho běhu. Pro nepřítomné roboty na síť nesaháme.
export function rangeLoader() {
  const sources = new Map<string, Promise<Matches | null>>();
  return async (robots: readonly { name: string }[]) => {
    const ranges = new Map<string, Matches>();
    await Promise.all(
      robots.map(async (bot) => {
        const url = endpoints[bot.name];
        const pending = sources.get(url) ?? readList(url);
        sources.set(url, pending);
        const matches = await pending;
        if (matches) ranges.set(bot.name, matches);
      }),
    );
    return ranges;
  };
}

interface Row {
  count: number;
  dimensions: { clientIp?: string; userAgent?: string };
}
interface Share {
  matched: number;
  total: number;
}
export interface OriginSummary {
  shares: Map<string, Share>;
  missing: string;
}

// Rozpis adres je hrubší odhad než počty, u malých webů po desítkách. Robot s pár návštěvami z něj vypadne celý
// a není to mezera v měření. Od padesáti návštěv už by vypadnout neměl.
const MIN_VERIFIABLE_READS = 50;

// Adresy ani celé hlavičky opouštějící síť Cloudflare nesmějí do D1 ani chybové zprávy.
export function checkOrigins(
  bots: { bot: { name: string }; reads: number }[],
  groups: Row[] | undefined,
  scans: Row[] | undefined,
  ranges: Map<string, Matches>,
): OriginSummary {
  const required = bots.filter((b) => b.reads > 0 && Object.hasOwn(endpoints, b.bot.name)).map((b) => b.bot.name);
  const empty = (missing: string): OriginSummary => ({ shares: new Map(), missing });
  if (!required.length) return empty("");
  if (!Array.isArray(groups) || !Array.isArray(scans)) return empty("ověření původu");
  if (groups.length >= MAX_IPS || scans.length >= MAX_IPS) return empty("ověření původu (limit výběru adres)");
  const shares = new Map<string, Share>();
  const ignored = new Map<string, number>();
  const valid = (r: Row) =>
    Number.isSafeInteger(r?.count) &&
    r.count >= 0 &&
    typeof r.dimensions?.userAgent === "string" &&
    typeof r.dimensions.clientIp === "string";
  const key = (r: Row) => r.dimensions.clientIp + " " + r.dimensions.userAgent;
  const invalid = () => empty("ověření původu (neúplné údaje o adresách)");
  for (const row of scans) {
    if (!valid(row)) return invalid();
    const address = parseIp(row.dimensions.clientIp!);
    if (!address?.n) return invalid();
    ignored.set(key(row), (ignored.get(key(row)) ?? 0) + row.count);
  }
  for (const row of groups) {
    if (!valid(row)) return invalid();
    const name = matchBot(row.dimensions.userAgent!)?.name;
    if (!name || !required.includes(name)) continue;
    const match = ranges.get(name);
    if (!match) continue;
    const ip = parseIp(row.dimensions.clientIp!);
    if (!ip?.n) return invalid();
    const count = row.count - (ignored.get(key(row)) ?? 0);
    if (count <= 0) continue;
    const share = shares.get(name) ?? { matched: 0, total: 0 };
    share.total += count;
    if (!Number.isSafeInteger(share.total)) return invalid();
    if (match(ip)) share.matched += count;
    shares.set(name, share);
  }
  const unavailable = required.filter((name) => !ranges.has(name));
  const rare = new Set(bots.filter((b) => b.reads < MIN_VERIFIABLE_READS).map((b) => b.bot.name));
  const unknown = required.filter((name) => ranges.has(name) && !shares.has(name) && !rare.has(name));
  const missing = [
    unavailable.length ? "seznam adres (" + unavailable.join(", ") + ")" : "",
    unknown.length ? "ověření původu (" + unknown.join(", ") + ")" : "",
  ]
    .filter(Boolean)
    .join(", ");
  return { shares, missing };
}

export function originLabel(summary: OriginSummary, name: string): string {
  const share = summary.shares.get(name);
  if (!share) return Object.hasOwn(endpoints, name) ? "původ nelze ověřit" : "jen podle jména";
  const { matched, total } = share;
  const pct = Math.round((100 * matched) / total);
  const shown = matched && pct === 0 ? "<1" : matched < total && pct === 100 ? ">99" : String(pct);
  return `shoda adres ${matched}/${total} (${shown} %)`;
}
