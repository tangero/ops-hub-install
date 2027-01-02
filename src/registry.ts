import { parse } from "yaml";
import { reservedCheck } from "./check-id.ts";
import { plain } from "./page-text.ts";

export interface RegistrySource {
  id: string;
  interval_min: number;
  required_checks?: Record<string, number>;
}

export interface BuildEvidence {
  soubor: string;
  knihovna: string;
  ghsa: string;
  verze: string;
  dukaz: string;
  revize: string;
  plati_do: string;
}

export interface RegistryProject {
  id: string;
  name: string;
  repo: string | null;
  level: number;
  tier: string;
  url: string | null;
  admin_url: string | null;
  health_url: string | null;
  gsc_property: string | null;
  ga4_property: string | null;
  matomo_site_id: string | null;
  expected_text: string | null;
  slow_ms: number | null;
  vercel_project: string | null;
  cost_repo: string | null;
  sources: RegistrySource[];
  sestaveni?: BuildEvidence[];
}

const ID_RE = /^[a-z0-9][a-z0-9._:-]{0,79}$/;

export function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/\.(cz|com|eu|org|net)$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

const REPO = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
/** Jméno repozitáře bez vlastníka a jméno projektu na Vercelu. Stejná pravidla platí pro soubor i pro stránku. */
export const nameRules = {
  repo: { ok: (v: string) => REPO.test(v), error: "repo je jen název repozitáře bez vlastníka, například muj-web" },
  cost_repo: { ok: (v: string) => v.split("/").length <= 2 && v.split("/").every((x) => REPO.test(x)), error: "cost_repo je repozitář pro přiřazení nákladů, například muj-ucet/muj-web" },
  vercel_project: { ok: (v: string) => REPO.test(v), error: "vercel_project je jméno projektu na Vercelu, například muj-web" },
};

/** Očekávaný text a mez pomalé odezvy. Stejná pravidla platí pro soubor i pro formulář na stránce. */
export function pageRules(o: {
  expected_text?: unknown;
  slow_seconds?: unknown;
}): { error: string } | Pick<RegistryProject, "expected_text" | "slow_ms"> {
  const { expected_text: text = null, slow_seconds: slow = null } = o;
  if (text !== null && (typeof text !== "string" || !plain(text) || text.trim().length > 100 || /\p{Cc}/u.test(text.trim())))
    return { error: "Očekávaný text musí mít 1 až 100 znaků na jednom řádku. Číslo dej v souboru do uvozovek." };
  // Na odpověď hub čeká 10 sekund, delší mez by se nikdy neuplatnila.
  if (slow !== null && (typeof slow !== "number" || !(slow >= 1 && slow <= 9)))
    return { error: "Mez pomalé odezvy musí být 1 až 9 sekund. Na odpověď hub čeká nejvýš 10 sekund." };
  return { expected_text: text === null ? null : text.trim(), slow_ms: slow === null ? null : Math.round(slow * 1000) };
}

/**
 * Registr webů = inventory.yml ze security-watch (SPEC §2). Bere všechny položky `tier1`
 * a z ostatních seznamů jen ty, které mají blok `ops:`. Položky bez `ops:` mají úroveň 0.
 * Sekce `retired` se ignoruje.
 */
export function parseInventory(text: string): RegistryProject[] {
  const inv = parse(text) as Record<string, unknown> | null;
  if (!inv || typeof inv !== "object") throw new Error("inventory.yml: čekán objekt");
  if ("tier1" in inv && !Array.isArray(inv.tier1)) throw new Error("inventory.yml: tier1 musí být seznam");
  const projects = toProjects(inv, "inventory.yml");
  if (!projects.length) throw new Error("inventory.yml: chybí seznam aktivních webů");
  return projects;
}

const SITE_TEXT = ["name", "id", "url", "health_url", "admin_url", "repo", "vercel_project", "cost_repo"];
const SITE_KEYS = [...SITE_TEXT, "gsc_property", "ga4_property", "matomo_site_id", "expected_text", "slow_seconds", "sources", "sestaveni"];

function buildEvidence(input: unknown, fail: (why: string) => Error): BuildEvidence[] {
  if (!Array.isArray(input) || input.length > 100) throw fail("sestaveni musí být seznam do 100 položek");
  const fields: Record<keyof BuildEvidence, RegExp> = {
    soubor: /^(?:[a-zA-Z0-9._-]+\/)*(?:package-lock\.json|pnpm-lock\.yaml)$/,
    knihovna: /^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
    ghsa: /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/,
    verze: /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    revize: /^[a-f0-9]{40}$/,
    dukaz: /^(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+:[1-9]\d{0,6}$/,
    plati_do: /^\d{4}-\d{2}-\d{2}$/,
  };
  return input.map((item, index) => {
    const where = `sestaveni, položka ${index + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw fail(where + " musí obsahovat údaje o knihovně");
    for (const key of Object.keys(item)) if (!Object.hasOwn(fields, key)) throw fail(where + ", neznámé pole " + key);
    for (const [field, re] of Object.entries(fields)) {
      const v = item[field];
      if (
        typeof v !== "string" ||
        v.length > 240 ||
        !re.test(v) ||
        (["soubor", "dukaz"].includes(field) &&
          v
            .split(":")[0]
            .split("/")
            .some((x: string) => x === "." || x === ".."))
      )
        throw fail(where + ", chybí nebo je neplatné pole " + field);
    }
    const day = new Date(item.plati_do + "T00:00:00Z");
    if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== item.plati_do)
      throw fail(where + ", neplatné datum plati_do");
    return Object.fromEntries(Object.keys(fields).map((k) => [k, item[k]])) as unknown as BuildEvidence;
  });
}

/** Hlídač posuzuje repozitář jako celek. Stejná knihovna může mít na jednotlivých webech jinou roli. */
export function securityInventory(sites: RegistryProject[]) {
  const seen = new Map<string, { name: string; repo: string; triage?: { sestaveni: BuildEvidence[] } }>();
  for (const { name, repo, sestaveni } of sites) {
    if (!repo) continue;
    const prev = seen.get(repo);
    const triage = sestaveni?.length ? { sestaveni } : undefined;
    if (prev && JSON.stringify(prev.triage) !== JSON.stringify(triage))
      throw new Error(`weby.yml: ${repo}: sestaveni se liší mezi weby. Uveď jen podklady platné pro celý repozitář.`);
    if (!prev) seen.set(repo, { name, repo, ...(triage ? { triage } : {}) });
  }
  return { tier1: [...seen.values()] };
}

/**
 * Seznam webů instalace = `weby.yml` nasazený spolu s hubem (SPEC §2). Na rozdíl od inventory.yml ho píše
 * člověk jen pro hub, proto je překlep v názvu pole chyba, ne tiše vynechaný údaj.
 */
export function parseSites(text: string): RegistryProject[] {
  const doc = parse(text) as Record<string, unknown> | null;
  const list = doc && typeof doc === "object" ? doc.weby : null;
  if (!Array.isArray(list) || !list.length) throw new Error("weby.yml: chybí seznam `weby:` aspoň s jedním webem");
  const items = list.map((item: unknown, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new Error(`weby.yml: ${i + 1}. položka musí začínat \`- name: …\``);
    const e = item as Record<string, unknown>;
    if (typeof e.name !== "string" || !e.name.trim()) throw new Error(`weby.yml: ${i + 1}. položka nemá name`);
    const fail = (why: string) => new Error(`weby.yml: ${e.name}: ${why}`);
    for (const [k, v] of Object.entries(e)) {
      if (!SITE_KEYS.includes(k)) throw fail(`neznámé pole ${k}, znám jen ${SITE_KEYS.join(", ")}`);
      if (SITE_TEXT.includes(k) && typeof v !== "string") throw fail(`${k} musí být text`);
      if (k.endsWith("_url") || k === "url") {
        if (!URL.canParse(v as string) || !(v as string).startsWith("https://"))
          throw fail(`${k} musí být celá adresa s https://`);
      }
      if ((k === "ga4_property" || k === "matomo_site_id") && typeof v !== "string" && typeof v !== "number")
        throw fail(`${k} musí být číslo`);
      if ((k === "repo" || k === "vercel_project" || k === "cost_repo") && !nameRules[k].ok(v as string)) throw fail(nameRules[k].error);
      if (k === "sources" && !Array.isArray(v)) throw fail("sources musí být seznam");
    }
    if (!e.url && !/^[^\s/:@?#]+\.[^\s/:@?#.]+$/.test(e.name)) throw fail("name není samotná doména, doplň url");
    if ("sestaveni" in e) {
      if (!e.repo) throw fail("sestaveni vyžaduje repo");
      e.sestaveni = buildEvidence(e.sestaveni, fail);
    }
    const { name, repo, ...ops } = e;
    return { name, repo, ops };
  });
  const projects = toProjects({ weby: items }, "weby.yml");
  securityInventory(projects);
  return projects;
}

/** Seznam z D1 má tvar weby.yml. Na rozdíl od souboru smí být prázdný, správce mohl odebrat poslední web. */
export function parseStoredSites(text: string): RegistryProject[] {
  if (!(JSON.parse(text) as { weby: unknown[] }).weby.length) return [];
  try {
    return parseSites(text);
  } catch (e) {
    throw new Error((e as Error).message.replace(/^weby\.yml/, "Seznam webů"));
  }
}

function toProjects(inv: Record<string, unknown>, file: string): RegistryProject[] {
  const out = new Map<string, RegistryProject>();
  for (const [section, list] of Object.entries(inv)) {
    if (section === "retired" || !Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        if (section === "tier1") throw new Error(`${file}: neplatná položka tier1`);
        continue;
      }
      const e = item as Record<string, unknown>;
      const ops = (e.ops && typeof e.ops === "object" ? e.ops : null) as Record<string, unknown> | null;
      if ("ops" in e && (!ops || Array.isArray(ops))) throw new Error(`${file}: ops musí obsahovat pojmenovaná pole`);
      if (section !== "tier1" && !ops) continue;
      if (typeof e.name !== "string" || !e.name.trim()) throw new Error(`${file}: chybí název webu`);
      if (ops && file === "inventory.yml") {
        const keys = [
          "id",
          "level",
          "url",
          "health_url",
          "admin_url",
          "gsc_property",
          "ga4_property",
          "matomo_site_id",
          "expected_text",
          "slow_seconds",
          "vercel_project",
          "cost_repo",
          "sources",
          "monitors",
        ];
        if (Object.keys(ops).some((k) => !keys.includes(k)))
          throw new Error(`${file}: ${e.name}: neznámé nastavení v ops`);
        if ("sources" in ops && !Array.isArray(ops.sources))
          throw new Error(`${file}: ${e.name}: sources musí být seznam`);
        for (const k of ["id", "url", "health_url", "admin_url", "gsc_property", "vercel_project", "cost_repo"])
          if (k in ops && typeof ops[k] !== "string") throw new Error(`${file}: ${e.name}: ${k} musí být text`);
      }
      const id = typeof ops?.id === "string" ? ops.id : slug(e.name);
      if (!ID_RE.test(id) || id.startsWith("account:")) throw new Error(`${file}: neplatné id ${id}`);
      if (out.has(id)) throw new Error(`${file}: duplicitní id ${id}, dej jednomu z webů vlastní id`);
      const sources: RegistrySource[] = [];
      const requiredIds = new Set<string>();
      if (Array.isArray(ops?.sources)) {
        for (const s of ops.sources as unknown[]) {
          if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error(`${file}: ${id}: neplatný zdroj`);
          const so = s as Record<string, unknown>;
          if (sources.some((item) => item.id === so.id)) throw new Error(`${file}: ${id}: duplicitní zdroj`);
          if (
            typeof so?.id === "string" &&
            ID_RE.test(so.id) &&
            !/^hub(?:$|[.:-])/.test(so.id) &&
            typeof so.interval_min === "number" &&
            so.interval_min >= 1 &&
            Number.isFinite(so.interval_min)
          ) {
            const source: RegistrySource = { id: so.id, interval_min: Math.round(so.interval_min) };
            const required = so.required_checks;
            if (Object.keys(so).some(k => !["id", "interval_min", "required_checks"].includes(k)))
              throw new Error(`${file}: ${id}: neznámé pole zdroje`);
            if (required !== undefined) {
              if (!required || typeof required !== "object" || Array.isArray(required))
                throw new Error(`${file}: ${id}: required_checks musí uvádět id kontrol a intervaly v minutách`);
              for (const [check, minutes] of Object.entries(required)) {
                if (!ID_RE.test(check) || reservedCheck(check) || requiredIds.has(check) || requiredIds.size >= 100 ||
                    !Number.isInteger(minutes) || minutes < 1 || minutes > 525600)
                  throw new Error(`${file}: ${id}: neplatná nebo opakovaná kontrola v required_checks`);
                requiredIds.add(check);
              }
              source.required_checks = required as Record<string, number>;
            }
            sources.push(source);
          } else throw new Error(`${file}: ${id}: zdroj musí mít id a kladný interval_min`);
        }
      }
      const s = (k: string) => (typeof ops?.[k] === "string" ? (ops[k] as string) : null);
      const name = e.name;
      const https = (k: string) => {
        let v = s(k);
        if (v === null && k === "url" && name.includes(".")) {
          if (!/^[^\s\/\\:@?#]+\.[^\s\/\\:@?#.]+$/.test(name))
            throw new Error(`${file}: ${id}: doplň url, name není doména`);
          v = `https://${name}/`;
        }
        if (v === null) return null;
        const u = URL.canParse(v) ? new URL(v) : null;
        if (
          !u ||
          !/^https:\/\/[^/?#]/.test(v) ||
          /[\s\\]/.test(v) ||
          u.username ||
          u.password ||
          /[?#]/.test(v)
        )
          throw new Error(
            `${file}: ${id}: ${k} musí být https URL bez přihlašovacích údajů, parametrů a části za #`,
          );
        return v;
      };
      const idOf = (k: string) => (typeof ops?.[k] === "number" ? String(ops[k]) : s(k));
      const gsc = s("gsc_property");
      if (gsc !== null && !/^(sc-domain:[a-z0-9.-]+|https?:\/\/[^\s@?#]+)$/i.test(gsc))
        throw new Error(`${file}: ${id}: neplatná služba Search Console`);
      const ga4 = idOf("ga4_property");
      const matomo = idOf("matomo_site_id");
      if (matomo && !/^\d+$/.test(matomo)) throw new Error(`${file}: ${id}: matomo_site_id musí být číslo`);
      if (ga4 && matomo)
        throw new Error(`${file}: ${id}: návštěvnost jen z jednoho zdroje, ga4_property nebo matomo_site_id`);
      if (ga4 && !/^\d+$/.test(ga4)) throw new Error(`${file}: ${id}: ga4_property je číselné ID property, ne G-…`);
      const rules = pageRules(ops ?? {});
      if ("error" in rules) throw new Error(`${file}: ${id}: ${rules.error}`);
      const url = https("url");
      if (!url && (rules.expected_text || rules.slow_ms))
        throw new Error(`${file}: ${id}: expected_text a slow_seconds potřebují url`);
      out.set(id, {
        id,
        name: e.name,
        repo: typeof e.repo === "string" ? e.repo : null,
        level: typeof ops?.level === "number" ? ops.level : 0,
        tier: section,
        url,
        admin_url: https("admin_url"),
        health_url: https("health_url"),
        gsc_property: gsc,
        ga4_property: ga4,
        matomo_site_id: matomo,
        ...rules,
        vercel_project: s("vercel_project"),
        cost_repo: s("cost_repo"),
        ...(file === "weby.yml" && ops?.sestaveni ? { sestaveni: ops.sestaveni as BuildEvidence[] } : {}),
        sources,
      });
    }
  }
  return [...out.values()];
}

/** Zapíše registr do D1. Zdroje si drží last_seen_at; projekt, který z registru zmizel, se jen deaktivuje. */
export async function syncRegistry(
  db: D1Database,
  projects: RegistryProject[],
  now: Date,
  removeInactive = false,
): Promise<void> {
  const nowIso = now.toISOString();
  const scopes = webScopes(projects);
  const stmts: D1PreparedStatement[] = [
    // Rozlišujeme skutečný návrat po pauze od průběžné úpravy téhož aktivního webu.
    db.prepare(`UPDATE projects SET active=0,updated_at=? WHERE scope='web' AND active=1
      AND id NOT IN (SELECT value FROM json_each(?))`).bind(nowIso, JSON.stringify(projects.map(p => p.id))),
  ];
  for (const p of projects) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO projects (id, name, repo, level, tier, url, admin_url, health_url, gsc_property, ga4_property, matomo_site_id, expected_text, slow_ms, vercel_project, cost_repo, active, updated_at,ai_scope)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?,?)
           ON CONFLICT (id) DO UPDATE SET name = excluded.name, repo = excluded.repo, level = excluded.level,
             tier = excluded.tier, url = excluded.url, admin_url = excluded.admin_url, health_url = excluded.health_url,
             gsc_property = excluded.gsc_property, ga4_property = excluded.ga4_property,
             matomo_site_id = excluded.matomo_site_id, expected_text = excluded.expected_text,
             slow_ms = excluded.slow_ms, vercel_project = excluded.vercel_project, cost_repo = excluded.cost_repo, active = 1,
             updated_at = excluded.updated_at,ai_scope=excluded.ai_scope`,
        )
        .bind(
          p.id,
          p.name,
          p.repo,
          p.level,
          p.tier,
          p.url,
          p.admin_url,
          p.health_url,
          p.gsc_property,
          p.ga4_property,
          p.matomo_site_id,
          p.expected_text,
          p.slow_ms,
          p.vercel_project,
          p.cost_repo,
          nowIso,
          scopeKey(p.url, scopes.get(p.id)),
        ),
    );
    for (const s of p.sources) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO sources (project_id, source, interval_min, declared,registered_at) VALUES (?, ?, ?, 1,?)
             ON CONFLICT (project_id, source) DO UPDATE SET interval_min = excluded.interval_min, declared = 1,registered_at=coalesce(registered_at,excluded.registered_at)`,
          )
          .bind(p.id, s.id, s.interval_min, nowIso),
      );
    }
  }
  // Platí jak pro inventory.yml, tak pro weby.yml. Zdroje, které se ohlásily samy,
  // nikdy nestanovujeme podle absence v registru. Při smazání deklarovaného zdroje
  // odstraní trigger jeho kontroly a ticho. Oznámení o nápravě nevznikne.
  const allowed = projects.flatMap((p) => p.sources.map((s) => [p.id, s.id]));
  stmts.push(
    db
      .prepare(
        `DELETE FROM sources WHERE declared=1 AND project_id IN (SELECT id FROM projects WHERE active=1 AND scope='web')
      AND (project_id,source) NOT IN (SELECT value->>0,value->>1 FROM json_each(?))`,
      )
      .bind(JSON.stringify(allowed)),
  );
  // Samotný příchod nového inventáře nesmí prodloužit lhůtu. Při pauze webu
  // zaniká povinnost i otevřená mezera. Po návratu běží lhůta od nové registrace.
  const expected = JSON.stringify(projects.flatMap(p => p.sources.flatMap(s =>
    Object.entries(s.required_checks ?? {}).map(([check, minutes]) => [p.id, s.id, check, minutes]))));
  stmts.push(
    db.prepare(`DELETE FROM required_checks WHERE (project_id,source,check_id) NOT IN
      (SELECT value->>0,value->>1,value->>2 FROM json_each(?))`).bind(expected),
    db.prepare(`INSERT INTO required_checks(project_id,source,check_id,interval_min,since)
      SELECT value->>0,value->>1,value->>2,value->>3,? FROM json_each(?) WHERE true
      ON CONFLICT(project_id,check_id) DO UPDATE SET interval_min=excluded.interval_min
      WHERE required_checks.interval_min<>excluded.interval_min`).bind(nowIso, expected),
  );
  if (removeInactive) {
    // Místní registr na rozdíl od inventáře úmyslně vyřazené weby odpojí.
    // První měření po případném opětovném připojení musí přijít znovu.
    const removed = "project_id IN (SELECT id FROM projects WHERE active=0 AND scope='web')";
    stmts.push(
      db.prepare("DELETE FROM checks_current WHERE " + removed),
      db.prepare("DELETE FROM sources WHERE " + removed),
    );
  }
  await db.batch(stmts);
}
/** Adresa webu vymezuje i jeho část provozu. Každá cesta patří nejkonkrétnějšímu projektu. */
export interface PathScope {
  prefix: string;
  exclude: string[];
  ambiguous: boolean;
}
export function webScopes(items: { id: string; url: string | null }[]) {
  const result = new Map<string, PathScope>();
  const groups = new Map<string, { id: string; prefix: string }[]>();
  for (const w of items) {
    if (!w.url) continue;
    const url = new URL(w.url);
    const name = url.hostname.toLowerCase().replace(/^www\./, "");
    const prefix = url.pathname.replace(/\/+$/, "");
    const set = groups.get(name) ?? [];
    set.push({ id: w.id, prefix });
    groups.set(name, set);
  }
  for (const values of groups.values()) {
    for (const { id, prefix } of values) {
      const exclude = [...new Set(values.map((v) => v.prefix).filter((p) => p.startsWith(prefix + "/")))].sort();
      const ambiguous = values.some((v) => v.id !== id && v.prefix === prefix);
      result.set(id, { prefix, exclude, ambiguous });
    }
  }
  return result;
}
export function scopeKey(url: string | null, s: PathScope | undefined) {
  if (!url || !s) return null;
  // V původním měření platila samotná adresa pro celý host.
  if (!s.prefix && !s.exclude.length && !s.ambiguous) return url;
  return url + "|" + JSON.stringify(s);
}

/** clientRequestPath_like používá % a _ jako zástupné znaky.
 * Pro libovolnou cestu včetně zakódované používáme přesné jméno a rozsah začínající lomítkem.
 * V abecedním pořadí těsně za '/' následuje '0'. */
export function pathConstraints(scope: PathScope): Record<string, unknown>[] {
  const { prefix, exclude, ambiguous } = scope;
  if (ambiguous) throw new Error("Více webů má stejnou adresu a cestu. Urči pro každý samostatnou cestu.");
  const restrictions: Record<string, unknown>[] = [];
  if (prefix)
    restrictions.push({
      OR: [{ clientRequestPath: prefix }, { clientRequestPath_geq: prefix + "/", clientRequestPath_lt: prefix + "0" }],
    });
  for (const p of exclude) {
    restrictions.push({
      clientRequestPath_neq: p,
      OR: [{ clientRequestPath_lt: p + "/" }, { clientRequestPath_geq: p + "0" }],
    });
  }
  return restrictions;
}
