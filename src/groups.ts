import { registrable } from "./domains";

/** Skupiny webů (SPEC §2). V D1 je jen ruční zařazení a jména, výchozí skupina se počítá z hlavní domény. */
interface Web {
  id: string;
  url: string | null;
}
interface Group {
  id: string;
  name: string;
}
interface Member {
  project_id: string;
  group_id: string | null;
}
export interface Placement {
  group: string | null;
  /** Zařazení určil správce, doména ho nezmění. */
  group_manual: boolean;
}

/** Hostingy, kde má každý web jiného majitele, ale seznam veřejných přípon v tldts je mezi společnými nevede. */
const SHARED = new Set(
  `wordpress.com webnode.cz webnode.com webnode.page tumblr.com substack.com weebly.com squarespace.com estranky.cz websnadno.cz
   webgarden.cz blog.cz mystrikingly.com ghost.io medium.com myshoptet.com godaddysites.com mozello.cz v0.app`.split(/\s+/),
);
function domainGroup(url: string | null) {
  const domain = url && URL.canParse(url) ? registrable(url) : null;
  return domain && !SHARED.has(domain) ? domain : null;
}

export const groupQueries = (db: D1Database) => [
  db.prepare("SELECT id, name FROM site_groups"),
  db.prepare("SELECT project_id, group_id FROM site_group_members"),
];

/** Skupina existuje od dvou hlídaných webů. Osamocený web zůstává samostatný, i když má zařazení uložené. */
export function groupSites(webs: Web[], names: Group[], members: Member[]) {
  const manual = new Map(members.map((m) => [m.project_id, m.group_id]));
  const wanted = new Map<string, string | null>();
  const size = new Map<string, number>();
  for (const { id, url } of webs) {
    const group = manual.has(id) ? manual.get(id)! : domainGroup(url);
    wanted.set(id, group);
    if (group) size.set(group, (size.get(group) ?? 0) + 1);
  }
  const label = new Map(names.map((g) => [g.id, g.name]));
  const groups = [...size]
    .filter(([, count]) => count > 1)
    .map(([id]) => ({ id, name: label.get(id) ?? id }))
    .sort((a, b) => a.name.localeCompare(b.name, "cs") || a.id.localeCompare(b.id));
  // Skrytá skupina se může vrátit ke jménu, které mezitím dostala jiná.
  const used = new Set<string>();
  for (const g of groups) {
    const name = g.name;
    for (let n = 2; used.has(g.name.toLocaleLowerCase("cs")); n++) g.name = `${name} (${n})`;
    used.add(g.name.toLocaleLowerCase("cs"));
  }
  const placements = new Map<string, Placement>();
  for (const [id, group] of wanted)
    placements.set(id, { group: group && size.get(group)! > 1 ? group : null, group_manual: manual.has(id) });
  return { groups, placements };
}

async function load(db: D1Database) {
  const [webs, names, members] = await db.batch([
    db.prepare("SELECT id, url FROM projects WHERE active=1 AND scope='web' ORDER BY id"),
    ...groupQueries(db),
  ]);
  return groupSites(webs.results as unknown as Web[], names.results as unknown as Group[], members.results as unknown as Member[]);
}

const OPERATIONS = { move: ["to"], auto: [], create: ["projects"], rename: ["name"] } as const;

/** Jedna změna skupin. Volej jen po ověření správce. */
export async function changeGroups(db: D1Database, body: unknown) {
  const bad = (error: string, status = 400) => ({ error, status });
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const chosen = (Object.keys(OPERATIONS) as (keyof typeof OPERATIONS)[]).filter((k) => b[k] !== undefined);
  const op = chosen[0];
  if (chosen.length !== 1 || Object.keys(b).some((k) => k !== op && !(OPERATIONS[op] as readonly string[]).includes(k)))
    return bad("Zadej jednu změnu skupin.");
  const { groups, placements } = await load(db);
  const unknownSite = bad("Tento web hub nehlídá. Obnov stránku a zkus to znovu.", 404);
  const unknownGroup = bad("Tato skupina už neexistuje. Obnov stránku a zkus to znovu.", 404);
  const place = (project: string, group: string | null) =>
    db
      .prepare(
        `INSERT INTO site_group_members(project_id,group_id) VALUES(?,?)
         ON CONFLICT(project_id) DO UPDATE SET group_id=excluded.group_id WHERE group_id IS NOT excluded.group_id`,
      )
      .bind(project, group);
  const named = (input: unknown, own?: string) => {
    const name = typeof input === "string" ? input.trim() : "";
    if (!name || name.length > 60 || /[\p{Cc}\p{Cf}]/u.test(name))
      return bad("Napiš jméno skupiny, nejvýš 60 znaků na jednom řádku.");
    const same = (x: string) => x.toLocaleLowerCase("cs") === name.toLocaleLowerCase("cs");
    if (groups.some((g) => g.id !== own && same(g.name))) return bad("Skupinu s tímto jménem už máš. Zvol jiné jméno.", 409);
    return { name };
  };
  const statements: D1PreparedStatement[] = [];
  if (op === "move" || op === "auto") {
    const id = b[op];
    if (typeof id !== "string" || !placements.has(id)) return unknownSite;
    if (op === "auto") statements.push(db.prepare("DELETE FROM site_group_members WHERE project_id=?").bind(id));
    else if (b.to === null) statements.push(place(id, null));
    else if (typeof b.to !== "string") return bad("Vyber skupinu, do které web patří.");
    else if (!groups.some((g) => g.id === b.to)) return unknownGroup;
    else statements.push(place(id, b.to));
  } else if (op === "create") {
    const ids = Array.isArray(b.projects) ? [...new Set(b.projects as unknown[])] : [];
    if (ids.length < 2) return bad("Skupina potřebuje aspoň dva weby.");
    if (ids.some((id) => typeof id !== "string" || !placements.has(id))) return unknownSite;
    const made = named(b.create);
    if ("error" in made) return made;
    const group = "g-" + crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    statements.push(
      db.prepare("INSERT INTO site_groups(id,name) VALUES(?,?)").bind(group, made.name),
      ...ids.map((id) => place(id as string, group)),
    );
  } else {
    const id = b.rename;
    if (typeof id !== "string" || !groups.some((g) => g.id === id)) return unknownGroup;
    const made = named(b.name, id);
    if ("error" in made) return made;
    statements.push(
      // Návrat ke jménu domény nepotřebuje vlastní řádek.
      made.name === id
        ? db.prepare("DELETE FROM site_groups WHERE id=?").bind(id)
        : db
            .prepare(
              `INSERT INTO site_groups(id,name) VALUES(?,?)
               ON CONFLICT(id) DO UPDATE SET name=excluded.name WHERE name<>excluded.name`,
            )
            .bind(id, made.name),
    );
  }
  // Ručně založená skupina bez jediného webu už nejde vybrat, jméno po ní nezůstane.
  statements.push(
    db.prepare(`DELETE FROM site_groups WHERE id LIKE 'g-%' AND instr(id,'.')=0
      AND NOT EXISTS (SELECT 1 FROM site_group_members m WHERE m.group_id=site_groups.id)`),
  );
  await db.batch(statements);
  const after = await load(db);
  return { groups: after.groups, sites: [...after.placements].map(([id, p]) => ({ id, ...p })) };
}
