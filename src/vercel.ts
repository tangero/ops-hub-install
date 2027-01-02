import { remoteJson } from "./accounts";
import { nameRules } from "./registry";
import type { Env } from "./types";

const API = "https://api.vercel.com";
/** Projekty po dvaceti: jeden záznam nese i poslední nasazení a velká odpověď by přesáhla výpočetní čas tarifu Free. */
const PAGE = 20;
const MAX_PAGES = 15;

type Alias = { domain?: unknown; target?: unknown; gitBranch?: unknown; redirect?: unknown };
type Project = { name?: unknown; link?: { type?: unknown; org?: unknown; repo?: unknown } | null; alias?: Alias[] | null; targets?: Record<string, { alias?: unknown[] | null } | null> | null };

const set = (v?: string) => v?.trim() || undefined;

/** Jen integrace s právem číst. Osobní token Vercelu umí i zapisovat, hub si o něj proto neříká. */
export function vercelAccess(env: Env) {
  const id = set(env.VERCEL_CLIENT_ID),
    secret = set(env.VERCEL_CLIENT_SECRET),
    installation = set(env.VERCEL_INSTALLATION);
  if (id && secret && installation) return { id, secret, installation };
  // Starší integrace s trvalým klíčem, přes kterou hub už čte náklady.
  const token = set(env.VERCEL_BILLING_TOKEN),
    team = set(env.VERCEL_BILLING_TEAM);
  return token && team ? { token, team } : null;
}

async function login(access: NonNullable<ReturnType<typeof vercelAccess>>) {
  if ("token" in access) return { token: access.token, team: access.team };
  // Klíč platí hodinu a hub ho potřebuje jen po kliknutí, neukládá ho tedy.
  const made = (await remoteJson(API + "/v2/oauth/access_token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      installation_id: access.installation,
      client_id: access.id,
      client_secret: access.secret,
    }).toString(),
  })) as { access_token?: unknown; team_id?: unknown } | null;
  if (typeof made?.access_token !== "string" || !made.access_token) throw new Error("Vercel nevydal přístupový klíč.");
  return { token: made.access_token, team: typeof made.team_id === "string" ? made.team_id : undefined };
}

/** Veřejné adresy produkce: vlastní domény, jinak nejkratší adresa na vercel.app. Přesměrované a zkušební vynechá. */
function hosts(p: Project): string[] {
  const aliases = Array.isArray(p?.alias) ? p.alias : [];
  const skip = new Set(aliases.filter((a) => a?.redirect || a?.gitBranch || (a?.target && a.target !== "PRODUCTION")).map((a) => a.domain));
  const live = p?.targets?.production?.alias;
  const all = [...new Set([...aliases.map((a) => a?.domain), ...(Array.isArray(live) ? live : [])])].filter(
    (h): h is string => typeof h === "string" && !skip.has(h),
  );
  const own = all.filter((h) => !h.endsWith(".vercel.app"));
  return own.length ? own : all.sort((a, b) => a.length - b.length || a.localeCompare(b)).slice(0, 1);
}

export type VercelHost = { host: string; project?: string; repo?: string };
/** Jméno projektu páruje náklady na Vercelu, repozitář náklady na GitHubu. Jiné úložiště kódu hub nečte. */
function details(p: Project): VercelHost[] {
  const name = (v: unknown) => (typeof v === "string" && nameRules.repo.ok(v) ? v : undefined);
  const project = name(p?.name),
    github = typeof p?.link?.type === "string" && p.link.type.startsWith("github"),
    owner = github ? name(p.link!.org) : undefined,
    short = github ? name(p.link!.repo) : undefined,
    // Bez vlastníka by se spletl se stejnojmenným repozitářem v jiném účtu.
    repo = owner && short ? owner + "/" + short : undefined;
  return hosts(p).map((host) => ({ host, ...(project && { project }), ...(repo && { repo }) }));
}

/** Adresy projektů na Vercelu. `complete` je false, když projektů bylo víc, než hub přečte. */
export async function vercelHosts(env: Env): Promise<{ hosts: VercelHost[]; complete: boolean }> {
  const access = vercelAccess(env);
  if (!access) return { hosts: [], complete: true };
  const { token, team } = await login(access);
  const found: VercelHost[] = [];
  let from: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = new URLSearchParams({ limit: String(PAGE), ...(team && { teamId: team }), ...(from && { from }) });
    const body = (await remoteJson(`${API}/v10/projects?${query}`, { headers: { authorization: "Bearer " + token } }, 5_000_000)) as
      | { projects?: Project[]; pagination?: { next?: string | number | null } }
      | Project[]
      | null;
    const rows = Array.isArray(body) ? body : body?.projects;
    if (!Array.isArray(rows)) throw new Error("Vercel vrátil neúplná data.");
    found.push(...rows.flatMap(details));
    const next = Array.isArray(body) ? null : body?.pagination?.next;
    if (next === null || next === undefined || next === "") return { hosts: found, complete: true };
    from = String(next);
  }
  return { hosts: found, complete: false };
}
