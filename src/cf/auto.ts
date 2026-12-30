import type { Env } from "../types";
import { zoneFor } from "../ai";
import type { CfConfig } from "./config";
import type { cfClient } from "./client";

/** Druhý cron v instalace/wrangler.jsonc. Musí se shodovat, hlídá to test. */
export const ACCOUNT_CRON = "7-59/10 * * * *";

/** Kopie z tlačítka má pro celé Cloudflare jediný klíč CF_TOKEN. Samostatné klíče mají přednost. */
export function withCfToken(env: Env): Env {
  const token = env.CF_TOKEN?.trim();
  if (!token) return { ...env, CF_TOKEN: undefined };
  return {
    ...env,
    CF_TOKEN: token,
    CF_ANALYTICS_TOKEN: env.CF_ANALYTICS_TOKEN || token,
    CF_USAGE_TOKEN: env.CF_USAGE_TOKEN || token,
  };
}

type ZoneRow = { id: string; name: string; account?: { id?: string } };
const isId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{32}$/.test(v);

/** Nastavení bez CF_CONFIG: účet a zóny podle hlídaných webů. Web mimo Cloudflare se vynechá. */
export async function detectConfig(
  client: ReturnType<typeof cfClient>,
  webs: { id: string; url: string | null }[],
): Promise<CfConfig> {
  const zones = (await client.list<ZoneRow>("/zones?per_page=50")).filter((z) => isId(z?.id) && isId(z.account?.id));
  const found = webs
    .filter((w) => w.url)
    .map((w) => ({ project: w.id, host: new URL(w.url!).hostname.toLowerCase() }))
    .flatMap((w) => {
      const zone = zoneFor(w.host, zones) as ZoneRow | null;
      return zone ? [{ ...w, id: zone.id, account: zone.account!.id! }] : [];
    })
    .sort((a, b) => a.host.length - b.host.length || a.host.localeCompare(b.host));
  const accounts = [...new Set(found.map((z) => z.account))];
  if (!accounts.length) accounts.push(...(await client.list<{ id: string }>("/accounts?per_page=50")).map((a) => a?.id));
  if (!accounts.length || !accounts.every(isId))
    throw new Error("Klíč CF_TOKEN nevidí žádný účet Cloudflare. Vytvoř ho znovu podle odkazu v návodu.");
  // Výběr nehádáme. Změna účtu by potichu uzavřela nálezy toho předchozího.
  if (accounts.length > 1)
    throw new Error("Klíč CF_TOKEN vidí víc účtů Cloudflare. Vytvoř nový jen pro jeden z nich.");
  const seen = new Set<string>();
  return {
    account: accounts[0],
    // Certifikát má každá adresa svůj, záznamy DNS stačí číst jednou za zónu.
    zones: found.map(({ id, project, host }) => {
      const dns = !seen.has(id);
      seen.add(id);
      return { id, project, host, dns, certificates: true };
    }),
  };
}

/** Web, který zónu měl a klíč ji už nevidí. Bez chyby by jeho nevyřešené nálezy zmizely, jako by se opravily. */
export async function requireKnownZones(db: D1Database, config: CfConfig) {
  const { results } = await db
    .prepare(
      `SELECT p.id,p.name FROM projects p WHERE p.active=1 AND p.scope='web' AND EXISTS
       (SELECT 1 FROM checks_current c WHERE c.project_id=p.id AND c.source='hub-inventory' AND c.check_id LIKE 'cf.certificates:%')
       ORDER BY p.name`,
    )
    .all<{ id: string; name: string }>();
  const lost = results.filter((p) => !config.zones?.some((z) => z.project === p.id)).map((p) => p.name);
  if (lost.length)
    throw new Error(
      `Klíč CF_TOKEN už nevidí doménu webu ${lost.slice(0, 5).join(", ")}. Přidej ji do klíče. Pokud web z Cloudflare odešel, odeber ho v hubu a přidej znovu.`,
    );
}
