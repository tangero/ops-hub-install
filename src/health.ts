import { REFUSED } from "./domains";
import { definitionScope, changeDefinitionScope } from "./definition-scope";
import { readJson } from "./http";
import { account } from "./accounts";
import { keyReaders } from "./keys";
import type { Env } from "./types";
import { canEmail } from "./alerts";
import { safeError } from "./redact";
export { safeError } from "./redact";

export async function credential(db: D1Database, source: string, now: Date, expires: string | null) {
  if (expires && !Number.isFinite(Date.parse(expires))) throw new Error("Nesrozumitelné datum platnosti klíče.");
  // Vymizení hlavičky není důkaz změny klíče. Starý termín přestane platit při
  // novém datu nebo po úspěšném čtení, které proběhlo až po tomto termínu.
  const expiry = expires ? new Date(expires).toISOString() : null;
  await db
    .prepare(
      `INSERT INTO credentials(source,checked_at,expires_at) VALUES(?,?,?)
    ON CONFLICT(source) DO UPDATE SET checked_at=excluded.checked_at,expires_at=CASE WHEN excluded.expires_at IS NULL AND expires_at>excluded.checked_at THEN expires_at ELSE excluded.expires_at END WHERE checked_at<=excluded.checked_at`,
    )
    .bind(source, now.toISOString(), expiry)
    .run();
}

export async function verifyCredentials(env: Env, now: Date) {
  const failed: string[] = [];
  const cf = async (token: string, source: string, also?: string) => {
    const read = (scope: string) =>
      fetch(`https://api.cloudflare.com/client/v4/${scope}/tokens/verify`, {
        headers: { authorization: "Bearer " + token.trim() },
        signal: AbortSignal.timeout(8000),
        redirect: "manual",
      });
    let r = await read("user");
    if (source === "cloudflare" && (r.status === 401 || r.status === 403) && env.CF_CONFIG) {
      const id = JSON.parse(env.CF_CONFIG)?.account;
      if (typeof id === "string" && /^[0-9a-f]{32}$/.test(id)) {
        await r.body?.cancel();
        r = await read("accounts/" + id);
      }
    }
    const parsed = await readJson(r, 16384);
    if ("error" in parsed) throw new Error("Neplatná odpověď služby Cloudflare.");
    const body = parsed.body as { success: boolean; result?: { status: string; expires_on?: string } };
    if (!r.ok || body?.success !== true || body.result?.status !== "active")
      throw new Error("Klíč Cloudflare není aktivní");
    for (const name of also ? [source, also] : [source])
      await credential(env.DB, name, now, body.result.expires_on ?? null);
  };
  // Společný klíč z tlačítka se ověří jedním požadavkem.
  const shared = !!env.CF_TOKEN && env.CF_ANALYTICS_TOKEN === env.CF_USAGE_TOKEN;
  if (env.CF_ANALYTICS_TOKEN && !shared)
    await cf(env.CF_ANALYTICS_TOKEN, "ai").catch(() => failed.push("Cloudflare pro AI roboty"));
  if (env.CF_USAGE_TOKEN)
    await cf(env.CF_USAGE_TOKEN, "cloudflare", shared ? "ai" : undefined).catch(() => failed.push("Cloudflare pro účet"));
  if (env.GITHUB_TOKEN && env.REGISTRY_REPO) {
    try {
      const r = await fetch(`https://api.github.com/repos/${env.REGISTRY_REPO}`, {
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          "User-Agent": "ops-hub",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
      });
      await r.body?.cancel();
      if (!r.ok) throw new Error("GitHub");
      await credential(env.DB, "security", now, r.headers.get("github-authentication-token-expiration"));
    } catch {
      failed.push("GitHub");
    }
  }
  if (failed.length)
    throw new Error(`Platnost klíče se nepodařilo ověřit pro ${failed.join(", ")}. Ověř oprávnění v instalátoru.`);
  return "Platnost ověřena u dostupných klíčů.";
}

interface Run {
  first_result: string | null;
  first_attempt_at: string | null;
  last_ok_at: string | null;
  failures: number;
  last_error?: string | null;
  missing?: string | null;
  last_complete_at?: string | null;
}
interface Job extends Run {
  job: string;
  last_run_at: string;
  last_ok: number;
  last_message: string | null;
}
interface Source extends Run {
  project_id: string;
  name: string;
  source: string;
  interval_min: number;
  last_seen_at: string | null;
  last_sample_at: string | null;
  registered_at: string | null;
}
type Setup = [string, boolean, string, number];
export function configurations(e: Env): Record<string, Setup> {
  const google = !!e.GOOGLE_SA_JSON;
  return {
    definitions: [
      "Definice kontrol",
      !!e.GITHUB_DEFINITIONS_TOKEN,
      "Ověř výběr repozitářů a přístup k souborům ops/stack.yaml a ops/monitors.yaml.",
      1440,
    ],
    registry: ["Seznam webů", true, "Zkontroluj formát registru a právo číst jeho obsah.", 1440],
    web: ["Dostupnost", true, "Ověř adresu webu a formát kontroly zdraví.", 15],
    security: [
      "Zranitelnosti",
      !!e.REGISTRY_REPO,
      "Ověř poslední běh hlídače, čtení souhrnu a přístup k hlášením Dependabotu.",
      60,
    ],
    ga4: ["Google Analytics", google, "Povol čtení dané služby účtu Google a ověř číselné ID.", 360],
    matomo: ["Matomo", !!e.MATOMO_TOKEN && !!e.MATOMO_URL, "Ověř adresu Matoma, číslo webu a klíč pro čtení.", 360],
    ai: ["AI roboti", !!e.CF_ANALYTICS_TOKEN, "Ověř čtení zón a analytiky, výběr domén a provoz přes Cloudflare.", 360],
    cloudflare: ["Účet Cloudflare", !!e.CF_USAGE_TOKEN, e.CF_TOKEN && !e.CF_CONFIG ? "Vytvoř klíč CF_TOKEN znovu podle návodu a vlož ho do nastavení Workeru." : "Zkontroluj CF_CONFIG, čtení analytiky účtu a plánů úloh.", 60],
    inventory: [
      "Nastavení Cloudflare",
      !!e.CF_USAGE_TOKEN,
      "Zkontroluj čtení seznamů prostředků, DNS a certifikátů.",
      1440,
    ],
    ambersight: [
      "Ambersight",
      !!e.AMBERSIGHT_URL && !!e.AMBERSIGHT_TOKEN,
      "Zkontroluj dostupnost vlastní instalace a čtecí token.",
      60,
    ],
    domains: [
      "Registrace domén",
      e.DOMAINS_ENABLED === "1",
      "Ověř datum prodloužení u registrátora. Některé registry datum nezveřejňují.",
      10080,
    ],
    "github-billing": [
      "Výdaje za GitHub",
      !!e.GITHUB_BILLING_TOKEN,
      "Ověř uživatelský účet, případně organizaci a oprávnění pro čtení vyúčtování.",
      1440,
    ],
    "cloudflare-billing": [
      "Výdaje za Cloudflare",
      !!e.CF_BILLING_TOKEN,
      "Ověř ID účtu, oprávnění Billing Read a dostupnost rozhraní pro čtení cen na účtu Cloudflare.",
      1440,
    ],
    "vercel-billing": [
      "Výdaje za Vercel",
      !!e.VERCEL_BILLING_TOKEN,
      "Ověř ID týmu Vercel, jeho tarif a právo číst vyúčtování týmu.",
      1440,
    ],
    "railway-usage": [
      "Spotřeba Railway",
      !!e.RAILWAY_VIEW_TOKEN,
      "Zkontroluj vybraný prostor, oprávnění číst spotřebu a platnost přístupu.",
      1440,
    ],
    gsc: [
      "Google Search Console",
      google && e.GSC_ENABLED === "1",
      "Ověř oprávnění účtu a přesný název služby Search Console.",
      1440,
    ],
    credentials: [
      "Platnost klíčů",
      !!(e.CF_ANALYTICS_TOKEN || e.CF_USAGE_TOKEN || (e.GITHUB_TOKEN && e.REGISTRY_REPO)),
      "Ověř platnost klíčů a obnov je u poskytovatele.",
      1440,
    ],
    notify: [
      "Upozornění",
      canEmail(e) || !!(e.SLACK_WEBHOOK || e.DISCORD_WEBHOOK || e.TELEGRAM_BOT_TOKEN || e.TELEGRAM_CHAT_ID),
      "Zkontroluj spojení a nastavení jednotlivých příjemců.",
      15,
    ],
    heartbeat: [
      "Dohled nad hubem",
      !!e.HEARTBEAT_URL,
      "Ověř adresu a dostupnost nezávislé služby, která hlídá běh hubu.",
      15,
    ],
    digest: ["Ranní e-mail", canEmail(e), "Ověř doménu odesílatele a příjemce u služby, která e-maily posílá (Cloudflare nebo Resend).", 1440],
  };
}

export async function syncEnabled(e: Env, now = new Date()) {
  const key = e.GITHUB_DEFINITIONS_TOKEN && definitionScope(e).key;
  const paused = JSON.stringify(
    Object.entries(configurations(e))
      .filter(([, c]) => !c[1])
      .map(([id]) => "hub-" + id),
  );
  // Znovu zapnutá úloha musí načíst čerstvá data i po krátkém vypnutí.
  await e.DB.batch([
    e.DB.prepare(
      "UPDATE hub_jobs SET last_ok=0 WHERE 'hub-'||job IN (SELECT source FROM paused_sources) AND 'hub-'||job NOT IN (SELECT value FROM json_each(?))",
    ).bind(paused),
    e.DB.prepare("DELETE FROM paused_sources WHERE source NOT IN (SELECT value FROM json_each(?))").bind(paused),
    e.DB.prepare("INSERT OR IGNORE INTO paused_sources SELECT value FROM json_each(?)").bind(paused),
    ...(key ? [changeDefinitionScope(e, now, key)] : []),
  ]);
}
const day = 86400_000;
/** Doplňky, bez kterých hlavní čísla platí a které hub načte sám při dalším měření. Uživatel s nimi nic neudělá. */
const EXTRAS: Record<string, RegExp> = {
  "hub-ai": /^(?:starší týden|ověření původu|seznam adres|navštívené stránky)/,
  "hub-ga4": /^zdroje návštěv$/,
  "hub-matomo": /^zdroje návštěv$/,
};
/** Co má uživatel udělat. Obecný návod ke službě platí, jen když se ho problém může týkat. */
function advice(s: Source, state: string, general: string, now: number) {
  if (state === "waiting" && (s.source === "hub-vercel-billing" || s.source === "hub-cloudflare-billing"))
    return "Nemusíš dělat nic, čekáme na první položky za tento měsíc.";
  if (s.source === "hub-cloudflare-billing" &&
      (state === "partial" || (state === "error" && s.last_error?.includes("jen položky bez účtu"))))
    return "Porovnej údaje s výpisem Cloudflare. Do částky patří jen položky daného účtu v USD.";
  if (s.source === "hub-github-billing" && state === "partial")
    return "Zkontroluj výpis produktů GitHubu. Hub dál hlídá rozpočet Actions.";
  if (state === "partial" && s.missing && EXTRAS[s.source]?.test(s.missing)) {
    const since = s.last_complete_at ?? s.first_attempt_at;
    return since && now - Date.parse(since) > 2 * day
      ? "Počty návštěv platí, ale úplné měření se nepovedlo déle než dva dny. " + general
      : "Nemusíš dělat nic. Počty návštěv platí, chybí jen doplňkový údaj. Hub ho zkusí načíst znovu do 6 hodin.";
  }
  // Prázdná odpověď služby: měření funguje, jen web ještě nemá žádné návštěvy.
  if (state === "partial" && s.missing === "traffic.visits")
    return "Služba odpovídá, ale zatím nevrátila žádné návštěvy. U nového webu je to v pořádku. Pokud už návštěvy mít má, ověř, že je na něm měřicí kód a že sedí číslo webu.";
  if (state === "error" && s.source === "hub-domains" && s.last_error?.startsWith(REFUSED) && s.failures < 5)
    return "Nemusíš dělat nic, hub to zkusí znovu sám. Kdyby to trvalo několik dní, ověř datum u registrátora.";
  if (state === "waiting") return "Nemusíš dělat nic, hub čeká na první měření.";
  return general;
}
export async function monitoring(env: Env, now = new Date()) {
  const [runs, sourceList, valid, projects] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM hub_jobs"),
    env.DB.prepare(
      `SELECT s.project_id,s.source,s.interval_min,s.last_seen_at,s.last_error,s.declared,s.registered_at,
       s.first_attempt_at,s.first_result,s.last_ok_at,s.last_complete_at,s.failures,s.missing,s.last_sample_at,p.name
       FROM sources s JOIN projects p ON p.id=s.project_id WHERE p.active=1 ORDER BY s.source,p.name`,
    ),
    env.DB.prepare("SELECT * FROM credentials"),
    env.DB.prepare("SELECT id,name,repo,ga4_property,matomo_site_id,gsc_property,url FROM projects WHERE active=1"),
  ]);
  const jobs = new Map((runs.results as unknown as Job[]).map((r) => [r.job, r]));
  const keys = new Map(
    (valid.results as { source: string; expires_at: string | null }[]).map((r) => [r.source, r.expires_at]),
  );
  const configs = configurations(env);
  const definitions = definitionScope(env);
  const ts = now.getTime();
  const webList = projects.results as Record<string, unknown>[];
  const enabledRepos = new Set(webList.filter((p) => definitions.allows(p.repo)).map((p) => p.id));
  const sources = (sourceList.results as unknown as Source[]).filter(
    (s) => s.source !== "hub-definitions" || !env.GITHUB_DEFINITIONS_TOKEN || enabledRepos.has(s.project_id),
  );
  // Sdílený klíč Google se používá také pro samotnou Search Console.
  if (!webList.some((p) => p.ga4_property)) configs.ga4[1] = false;

  const setup: Record<string, boolean> = {
    matomo: !!env.MATOMO_TOKEN !== !!env.MATOMO_URL,
    definitions:
      !!env.GITHUB_DEFINITIONS_TOKEN &&
      (!definitions.valid ||
        !!definitions.repos?.some(
          (r) => !webList.some((p) => typeof p.repo === "string" && p.repo.toLowerCase() === r),
        )),
    ambersight: !!env.AMBERSIGHT_URL !== !!env.AMBERSIGHT_TOKEN,
    gsc: env.GSC_ENABLED === "1" && !env.GOOGLE_SA_JSON,
    cloudflare: !!env.CF_USAGE_TOKEN !== !!(env.CF_CONFIG || env.CF_TOKEN),
    "github-billing": !!env.GITHUB_BILLING_ACCOUNT !== !!env.GITHUB_BILLING_TOKEN,
    "cloudflare-billing": !!env.CF_BILLING_ACCOUNT !== !!env.CF_BILLING_TOKEN,
    "vercel-billing": !!env.VERCEL_BILLING_TEAM !== !!env.VERCEL_BILLING_TOKEN,
    "railway-usage": !!env.RAILWAY_WORKSPACE !== !!env.RAILWAY_VIEW_TOKEN,
    digest: !!(env.RESEND_API_KEY || env.ALERT_EMAIL_FROM || env.ALERT_EMAIL_TO) && !canEmail(env),
    notify: !!env.TELEGRAM_BOT_TOKEN !== !!env.TELEGRAM_CHAT_ID,
  };
  const bySite = sources.map((s) => {
    const config = s.source.startsWith("hub-") ? configs[s.source.slice(4)] : undefined;
    const last = s.last_sample_at ?? s.last_seen_at ?? s.registered_at;
    const waitingForPrices = (s.source === "hub-vercel-billing" || s.source === "hub-cloudflare-billing") &&
      s.last_sample_at !== s.last_ok_at;
    const state =
      config && !config[1]
        ? "off"
        : last && ts - Date.parse(last) > s.interval_min * 120_000
          ? "late"
          : !s.last_seen_at
            ? "waiting"
            : s.last_error
              ? "error"
              : s.missing
                ? "partial"
                : s.last_ok_at && !waitingForPrices
                  ? "ok"
                  : "waiting";
    const general = config?.[2] ?? "Zkontroluj plánovač a odesílání zpráv z webu.";
    return { ...s, state, action: state === "off" ? general : advice(s, state, general, ts) };
  });
  const targets: Record<string, string> = {
    security: "repo",
    definitions: "repo",
    ga4: "ga4_property",
    matomo: "matomo_site_id",
    gsc: "gsc_property",
    web: "url",
    ai: "url",
    domains: "url",
  };
  const items = Object.entries(configs).map(([id, [label, enabled, defaultAction, interval]]) => {
    const j = jobs.get(id);
    const expires = enabled ? (keys.get(id) ?? null) : null;
    const key_state = !expires
      ? null
      : Date.parse(expires) <= ts
        ? "expired"
        : Date.parse(expires) - ts <= 14 * day
          ? "expiring"
          : null;
    const matches = bySite.filter((s) => s.source === "hub-" + id);
    const target = targets[id];
    const absent = target
      ? webList
          .filter(
            (p) =>
              p[target] &&
              (id !== "definitions" || definitions.allows(p.repo)) &&
              !matches.some((s) => s.project_id === p.id),
          )
          .map((p) => String(p.name))
      : [];
    // Konkrétní weby a důvody. Bez nich by řádek hlásil problém, který nejde dohledat.
    const waitingForPrices = (id === "vercel-billing" || id === "cloudflare-billing") &&
      matches.length > 0 && matches.every((s) => s.state === "waiting");
    const gaps = matches
      .filter((s) => !waitingForPrices && !["ok", "off"].includes(s.state))
      .map((s) => ({ name: s.name, state: s.state, reason: s.last_error || (s.missing === "traffic.visits" ? "zatím žádné návštěvy" : s.missing) || null, action: s.action }));
    const expectsData = !!target || ["github-billing", "vercel-billing", "cloudflare-billing", "railway-usage", "ambersight"].includes(id);
    const incomplete = waitingForPrices ? 0 : matches.filter((s) => s.state !== "ok").length;
    // Úspěch úlohy neprokazuje čtení všech webů. Zpoždění jednoho zdroje zůstane vidět,
    // i když se úloha naposledy spustila včas a ve službě končí platnost klíče.
    const state = () => {
      if (setup[id]) return "error";
      if (!enabled) return "off";
      if (!j) return "waiting";
      if (!j.last_ok || (matches.length && matches.every((s) => s.state === "error"))) return "error";
      if (
        ts - Date.parse(j.last_run_at) > interval * 120_000 ||
        (matches.length && matches.every((s) => s.state === "late"))
      )
        return "late";
      if (key_state === "expired") return key_state;
      if (incomplete || (absent.length && id !== "ai")) return "partial";
      if (key_state) return key_state;
      if (waitingForPrices) return "waiting";
      return !matches.length && expectsData ? "empty" : "ok";
    };
    const first = matches.filter((s) => s.first_attempt_at && s.first_attempt_at === j?.first_attempt_at);
    const first_result =
      j?.first_result !== "ok" || !first.length
        ? j?.first_result
        : first.every((s) => s.first_result === "error")
          ? "error"
          : first.some((s) => s.first_result !== "ok")
            ? "partial"
            : "ok";
    const last = matches
      .flatMap((s) => (s.last_ok_at ? [s.last_ok_at] : []))
      .sort()
      .at(-1);
    const action = id.endsWith("-billing") && matches.length === 1 && state() === matches[0].state
      ? matches[0].action : defaultAction;
    return {
      id,
      label,
      state: state(),
      action:
        id === "domains" && j?.last_ok && absent.length && !gaps.some((g) => g.state === "error")
          ? "Nemusíš dělat nic. Hub se registru ptá postupně, aby ho neodmítl, první ověření všech domén může trvat několik hodin."
          : action,
      first_attempt_at: j?.first_attempt_at,
      first_result,
      last_attempt_at: j?.last_run_at,
      last_ok_at: expectsData || matches.length ? (last ?? null) : j?.last_ok_at,
      failures: j?.failures ?? 0,
      expires_at: expires,
      key_state,
      message: setup[id] ? "Chybí část nastavení. " + action : enabled ? j?.last_message : null,
      missing: enabled ? absent : [],
      measured: waitingForPrices ? 0 : matches.length,
      partial: incomplete,
      gaps: enabled ? gaps : [],
    };
  });
  return { generated_at: now.toISOString(), items, sources: bySite };
}

/** Od 14 dnů upozorňuje přehled a souhrn. Během posledních 72 hodin také
 * všechny zapnuté kanály. Přepočet běží i při výpadku služby. */
export async function checkExpirations(env: Env, now: Date) {
  const sources = keyReaders(env)
    .filter((k) => k.enabled)
    .map((k) => k.source);
  if (!sources.length) return 0;
  const limit = new Date(+now + 3 * day).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT k.source,k.expires_at,k.checked_at FROM credentials k
    WHERE k.source IN (SELECT value FROM json_each(?)) AND k.checked_at<=?
    AND (k.expires_at<=? OR EXISTS(SELECT 1 FROM checks_current c JOIN projects p ON p.id=c.project_id
          WHERE p.id LIKE 'account:credentials:%' AND c.check_id='hub.expiry:'||k.source AND c.state<>'ok'))`,
  )
    .bind(JSON.stringify(sources), now.toISOString(), limit)
    .all<{ source: string; expires_at: string | null; checked_at: string }>();
  if (!results.length) return 0;
  const id = await account(env.DB, "credentials", "Přístupy hubu", "hub", now);
  const ts = now.toISOString();
  const writes = results.map(({ source, expires_at, checked_at }) => {
    const urgent = expires_at && expires_at <= limit;
    const message = urgent
      ? `Poslední potvrzená platnost ${expires_at.slice(0, 16).replace("T", " ")} UTC. Zkontroluj klíč a jeho obnovu.`
      : "Služba přijala klíč" + (expires_at ? " s novou dobou platnosti." : " bez uvedené expirace.");
    // Identita zdroje slouží i k pozastavení upozornění při vypnutí služby.
    // Úklid jejích měření proto musí vynechat samostatné kontroly hub.expiry:*.
    return env.DB.prepare(
      `INSERT INTO checks_current(project_id,check_id,source,area,state,message,observed_at,changed_at,written_at)
      SELECT ?,?,?, 'přístupy',?,?,?,?,? FROM credentials WHERE source=? AND checked_at=? AND expires_at IS ?
      ON CONFLICT(project_id,check_id) DO UPDATE SET state=excluded.state,message=excluded.message,observed_at=excluded.observed_at,
      changed_at=CASE WHEN state<>excluded.state THEN excluded.changed_at ELSE changed_at END,written_at=excluded.written_at
      WHERE written_at<=excluded.written_at AND (state<>excluded.state OR message IS NOT excluded.message)`,
    ).bind(
      id,
      "hub.expiry:" + source,
      "hub-" + source,
      urgent ? "fail" : "ok",
      message,
      checked_at,
      ts,
      ts,
      source,
      checked_at,
      expires_at,
    );
  });
  await env.DB.batch(writes);
  return results.filter((r) => r.expires_at && r.expires_at <= limit).length;
}
