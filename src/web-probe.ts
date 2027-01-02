// Instalátor načítá tento modul přímo v Node.js. Stejná pravidla používá Worker.
import { readText } from "./http.ts";
import { decodePage, hasText } from "./page-text.ts";
import { displayLink, safeError } from "./redact.ts";
import type { CheckState, ReportCheck } from "./types";

const TIMEOUT_MS = 10_000;
const MAX_HEALTH_BYTES = 64 * 1024;
/** `cut`: text není v prvních 64 KB a stránka pokračuje. `unread`: stránka se nestihla načíst celá. */
type Found = "found" | "missing" | "cut" | "unread";
type Probe =
  | { status: number; ms: number; text: string; tooLarge?: boolean; empty?: boolean; expected?: Found }
  | { error: string };

// Na veřejné úvodní stránce lze ověřit i přesun na jazykovou variantu.
// Cizí doména ani odpověď přihlášení nepotvrdí dostupnost původní stránky.
function canonical(from: URL, response: Response, health: boolean): URL | null {
  const location = response.headers.get("location");
  if (![301, 302, 303, 307, 308].includes(response.status) || !location || !URL.canParse(location, from)) return null;
  const to = new URL(location, from);
  if (to.protocol !== "https:" || to.port !== from.port || to.username || to.password || to.search !== from.search)
    return null;
  const host = (u: URL) => u.hostname.replace(/^www\./, "");
  const path = (u: URL) => u.pathname.replace(/\/$/, "");
  const language = !health && from.origin === to.origin && !from.search && from.pathname === "/" &&
    /^\/[a-z]{2}(?:[-_][a-z]{2})?\/?$/i.test(to.pathname);
  if (host(to) !== host(from) || (path(to) !== path(from) && !language)) return null;
  if (from.search && to.origin !== from.origin) return null;
  to.hash = "";
  return to;
}

/** Má stránka co ukázat? Obsah sestavený skriptem odsud nepoznáme, stránku se skriptem proto za prázdnou nepovažujeme. */
export function hasContent(html: string) {
  const text = html.replace(/^\uFEFF/, "").replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  if (/<(?:script|img|svg|picture|canvas|video|audio|iframe|frame|object|embed|input|button)\b|http-equiv\s*=\s*["']?refresh/i.test(text)) return true;
  return !!text
    .replace(/<(title|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
    .replace(/<[^>]*(?:>|$)/g, "")
    .replace(/&nbsp;|&#160;/gi, "")
    .trim();
}

/** Čte jen do prvního obsahu, zbytek stránky se nestahuje. */
async function isBlank(r: Response) {
  const reader = r.body?.getReader();
  if (!reader) return true;
  const decoder = new TextDecoder();
  let html = "";
  while (html.length < MAX_HEALTH_BYTES) {
    const { done, value } = await reader.read();
    if (done) return true;
    html += decoder.decode(value, { stream: true });
    if (hasContent(html)) break;
  }
  await reader.cancel();
  return false;
}

/** Jen u webu s očekávaným textem: přečte nejvýš 64 KB a text v nich najde. */
async function readPage(r: Response, wanted: string): Promise<{ empty: boolean; expected: Found }> {
  const bytes = new Uint8Array(MAX_HEALTH_BYTES),
    reader = r.body?.getReader();
  let size = 0,
    rest: Found = "missing";
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, MAX_HEALTH_BYTES - size);
      bytes.set(part, size);
      size += part.length;
      if (part.length < value.length) {
        rest = "cut";
        break;
      }
    }
  } catch (e) {
    // Stránka, která už něco ukázala, je dostupná i bez dočtení. Stejně ji posoudí čtení bez textu.
    if (!hasContent(decodePage(bytes.subarray(0, size), r.headers.get("content-type")))) throw e;
    rest = "unread";
  }
  if (rest !== "missing") void reader?.cancel().catch(() => {});
  const html = decodePage(bytes.subarray(0, size), r.headers.get("content-type"));
  return { empty: rest === "missing" && !hasContent(html), expected: hasText(html, wanted) ? "found" : rest };
}

async function probeOnce(url: string, readBody: boolean, meter: { requests: number }, wanted?: string | null): Promise<Probe> {
  const start = Date.now(),
    signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    let current = new URL(url);
    const visited = new Set<string>();
    for (;;) {
      if (current.protocol !== "https:" || current.username || current.password)
        return { error: "neplatná adresa pro měření" };
      visited.add(current.href);
      meter.requests++;
      const r = await fetch(current.href, {
        headers: { "User-Agent": "ops-hub", "Cache-Control": "no-cache" },
        signal,
        redirect: "manual",
      });
      const ms = Date.now() - start;
      if (r.status >= 300 && r.status < 400) {
        await r.body?.cancel();
        const to = canonical(current, r, readBody);
        if (!to || visited.has(to.href) || visited.size >= 3) return { status: r.status, ms, text: "" };
        current = to;
        continue;
      }
      if (readBody) {
        const body = await readText(r, MAX_HEALTH_BYTES);
        return "error" in body
          ? { status: r.status, ms, text: "", tooLarge: body.error.status === 413 }
          : { status: r.status, ms, text: body.content };
      }
      if (r.status === 200 && wanted) return { status: 200, ms, text: "", ...(await readPage(r, wanted)) };
      if (r.status === 200) return { status: 200, ms, text: "", empty: await isBlank(r) };
      await r.body?.cancel();
      return { status: r.status, ms, text: "" };
    }
  } catch {
    return { error: signal.aborted ? "po 10 sekundách vypršel čas" : "spojení se nezdařilo" };
  }
}

const HEALTH_STATES: Record<string, CheckState> = {
  ok: "ok",
  healthy: "ok",
  up: "ok",
  warn: "warn",
  warning: "warn",
  degraded: "warn",
  fail: "fail",
  error: "fail",
  unhealthy: "fail",
  down: "fail",
};

const unexpected = (status: number) =>
  status >= 300 && status < 400
    ? `HTTP ${status} · ověř přesměrování a nastav přímo cílovou adresu`
    : `HTTP ${status} · chybí výsledná odpověď`;

export function uptimeCheck(url: string, p: Probe): ReportCheck {
  const base = { id: "web.uptime", area: "web", link: displayLink(url, true) };
  if ("error" in p) return { ...base, state: "fail", message: `nedostupný: ${p.error}` };
  if (p.status < 200 || (p.status >= 300 && p.status < 400))
    return { ...base, state: "unknown", waiting: p.status >= 300, message: unexpected(p.status) };
  if (p.empty) return { ...base, state: "fail", message: "HTTP 200, ale stránka je prázdná" };
  return { ...base, state: p.status < 300 ? "ok" : "fail", value: p.ms, unit: "ms", message: `HTTP ${p.status}` };
}

/** Očekávaný text. Když stránka neodpověděla, platí výpadek a o textu hub nic netvrdí. */
export function textCheck(url: string, p: Probe, wanted: string): ReportCheck | null {
  if (uptimeCheck(url, p).state !== "ok") return null;
  const base = { id: "hub.web.text", area: "web", link: displayLink(url, true) };
  const expected = "error" in p ? undefined : p.expected;
  if (expected === "found") return { ...base, state: "ok", message: "Očekávaný text na stránce je" };
  if (expected === "unread")
    return { ...base, state: "unknown", message: "Stránka se do 10 sekund nenačetla celá, text nejde ověřit" };
  return {
    ...base,
    state: "fail",
    message:
      expected === "cut"
        ? `V prvních 64 KB stránky chybí text „${wanted}“. Stránka je delší a zbytek hub nečte.`
        : `Na stránce chybí text „${wanted}“`,
  };
}

function healthBody(text: string) {
  let body: Record<string, unknown> | null = null;
  try {
    const j: unknown = JSON.parse(text);
    if (j && typeof j === "object" && !Array.isArray(j)) body = j as Record<string, unknown>;
  } catch {
    /* není JSON */
  }
  const key = typeof body?.status === "string" ? body.status.toLowerCase() : "";
  return { body, key, declared: Object.hasOwn(HEALTH_STATES, key) ? HEALTH_STATES[key] : undefined };
}

/** Úplné čtení vyžaduje známý status. Aktivní problém v seznamu má přednost před stavem ok. */
export function healthCheck(url: string, p: Probe): ReportCheck {
  const base = { id: "web.health", area: "zdraví", link: displayLink(url, true) };
  if ("error" in p) return { ...base, state: "fail", message: `kontrola neodpovídá: ${p.error}` };
  if (p.status < 200 || (p.status >= 300 && p.status < 400))
    return { ...base, state: "unknown", waiting: p.status >= 300, message: unexpected(p.status) };
  const { body, key, declared } = healthBody(p.text);
  const lists = [body?.alerts, body?.issues].filter((l) => l !== undefined);
  const items = lists.flatMap((l) => (Array.isArray(l) ? l : []));
  const problems = items
    .filter((t): t is string => typeof t === "string" && !!t.trim())
    .slice(0, 8)
    .map((t) => safeError(t, undefined, 250).trim());
  const message = [...new Set(problems)].join("; ").slice(0, 250);
  if (p.status >= 400) return { ...base, state: "fail", message: message || `HTTP ${p.status}` };
  if (p.tooLarge) return { ...base, state: "unknown", message: "odpověď kontroly přesáhla 64 KiB" };
  if (!declared) return { ...base, state: "unknown", message: "nečitelná odpověď kontroly, ověř JSON a pole status" };
  if (declared === "ok" && lists.some((l) => !Array.isArray(l)))
    return { ...base, state: "unknown", message: "nečitelný seznam potíží v alerts nebo issues" };
  if (declared === "ok" && items.length)
    return {
      ...base,
      state: "warn",
      message: "Aplikace hlásí úspěch i potíže. " + (message || "Ověř alerts a issues."),
    };
  return { ...base, state: declared, message: message || key };
}

/** Jeden neúspěch sítě nebo HTTP 5xx hned zopakujeme. Na terminál nevypisujeme cizí text. */
export async function measureAddress(url: string, health: boolean, wanted?: string | null) {
  const meter = { requests: 0 };
  const first = await probeOnce(url, health, meter, wanted);
  const initial = meter.requests;
  const failed = (p: Probe) => "error" in p || p.status >= 500 || !!p.empty;
  // Chybějící text ověří ještě jeden pokus. Jeho selhání (i 403 nebo 429) samo o sobě není výpadek, web před chvílí odpověděl.
  const absent = !("error" in first) && !failed(first) && (first.expected === "missing" || first.expected === "cut");
  let p = failed(first) || absent ? await probeOnce(url, health, meter, wanted) : first;
  if (absent && uptimeCheck(url, p).state !== "ok") p = first;
  const check = health ? healthCheck(url, p) : uptimeCheck(url, p);
  const summary =
    "error" in p
      ? p.error
      : p.status >= 400
        ? `HTTP ${p.status}`
        : !health || p.empty || check.state === "unknown"
          ? check.message
          : check.state === "fail"
            ? "aplikace hlásí problém"
            : check.state === "warn"
              ? "aplikace hlásí varování nebo potíže"
              : "v pořádku";
  // Počítáme i fetch, který skončil chybou spojení. Pro odhad opakování
  // bereme z obou pokusů ten s více kroky, nikoliv součet obou cest.
  const second = meter.requests - initial;
  return {
    check,
    /** Adresa vrací kontrolu zdraví, i když aplikace právě hlásí problém. */
    recognized: health && !("error" in p) && !!healthBody(p.text).declared,
    text: wanted && !health ? textCheck(url, p, wanted) : null,
    ms: check.state === "ok" && "ms" in p ? p.ms : null,
    summary,
    requests: meter.requests,
    retried: second > 0,
    steps: Math.max(initial, second),
  };
}
