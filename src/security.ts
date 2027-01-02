import { timestamp } from "./time";
import { parseIndex, reconciliation, type SecurityIndex } from "./advisories";
import { applyReport } from "./report";
import { fetchRepoFile } from "./http";
import type { CheckDetail, CheckState, Env, ReportCheck } from "./types";

/**
 * Konektor `security` (SPEC §4): výsledek posledního běhu security-watch ze souboru `state/summary.json`
 * v repu registru. Hub nemá přístup k Dependabotu, čte jen hotové počty.
 */
export const SECURITY_SOURCE = "hub-security";
export const SECURITY_INTERVAL_MIN = 1440;
export const SUMMARY_PATH = "state/summary.json";
const CHECK_ID = "security.alerts";
/** Knihovny, u kterých musí člověk rozhodnout, zda se nás chyba týká. */
export const REVIEW_ID = "security.triage";
/** Opravy, na které se čeká, ze souboru `cekame.yml` v hlídači. */
export const WAITING_ID = "security.waiting";
/** Běží denně; rezerva na zpožděný plánovač GitHubu. */
export const MAX_AGE_MS = 36 * 3600_000;

export interface RepoSecurity {
  scanned: boolean;
  index?: SecurityIndex | null;
  why?: string;
  hned: number;
  tyden: number;
  open: number;
  items: SecurityItem[];
  /** undefined = security-watch toto repo netřídil. */
  triage?: Triage;
}
export interface ReviewItem {
  package: string;
  group: string;
  open: number;
  alerts: { id: string; severity: string; summary: string; url: string }[];
  installed: string[];
  /** Verze, která opraví všechna hlášení. `partial` opraví jen část. */
  fixed: string[];
  partial: string;
  files: string[];
  direct: boolean;
  why: string;
}
interface BatchFix {
  file: string;
  workspace: boolean;
  packages: string[];
}
export interface Triage {
  counts: Record<string, number>;
  items: ReviewItem[];
  bulk_files: string[];
  bulk?: BatchFix[];
  no_patch?: number;
}
export interface SecurityItem {
  package: string;
  id: string;
  verdict: string;
  /** Popis přidal security-watch 28. 12. 2026; starší souhrn ho nemá. */
  severity: string;
  summary: string;
  reason: string;
  url: string;
  files: string[];
  /** undefined = souhrn to neříká, prázdné = opravená verze není. */
  fixed?: string[];
}
export interface SecurityCard {
  title: string;
  url: string;
  verdict: string;
  affected: string[];
  why: string;
  action: string;
  first_seen: string;
}
export interface WaitingFix {
  package: string;
  dependency: string;
  /** Nejnižší opravená verze závislosti. */
  since: string;
  repo: string;
  reason: string;
  url: string;
  /** Nejnovější vydaná verze knihovny a kopie závislosti, které přináší. Prázdné = dnes nezjištěno. */
  latest: string;
  copies: string[];
  /** Dnešní čtení npm se povedlo. Jinak `ready` říká poslední ověřený výsledek. */
  checked: boolean;
  ready: boolean;
  /** Aspoň jednou se výsledek podařilo ověřit. */
  known: boolean;
  /** Den, do kterého je nález odložený. */
  until: string;
  /** Ten den už nastal a oprava nevyšla, riziko je potřeba posoudit znovu. */
  due: boolean;
}
export interface SecuritySummary {
  generated_at: string;
  errors: string[];
  repos: Map<string, RepoSecurity>;
  zero_wire: SecurityCard[];
  waiting: WaitingFix[];
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max = 300) => (typeof v === "string" ? v.slice(0, max) : "");
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const texts = (v: unknown, max: number) =>
  list(v)
    .map((x) => text(x, max))
    .filter(Boolean);
const GROUPS = ["posoudit", "neovereno", "vetsi", "hromadne", "sledovat", "sestaveni", "vyvoj"];
/** Skupiny, ve kterých je na řadě člověk. */
const OPEN_GROUPS = ["posoudit", "neovereno", "vetsi"];

function parseTriage(name: string, v: unknown): Triage | undefined {
  if (v === undefined) return undefined;
  if (!isObject(v) || !isObject(v.counts)) throw new Error(`summary.json: ${name}: triage musí mít counts`);
  const counts: Record<string, number> = {};
  for (const g of GROUPS) {
    const n = v.counts[g];
    if (!Number.isInteger(n) || (n as number) < 0) throw new Error(`summary.json: ${name}: triage.${g} musí být počet`);
    counts[g] = n as number;
  }
  return {
    counts,
    bulk_files: list(v.bulk_files).filter((f): f is string => typeof f === "string" && f.length <= 200),
    no_patch:
      typeof v.no_patch === "number" &&
      Number.isSafeInteger(v.no_patch) &&
      v.no_patch >= 0 &&
      v.no_patch <= OPEN_GROUPS.reduce((n, g) => n + counts[g], 0)
        ? v.no_patch
        : undefined,
    bulk: list(v.bulk)
      .filter(isObject)
      .flatMap((row) => {
        if (
          typeof row.file !== "string" ||
          row.file.length > 200 ||
          typeof row.workspace !== "boolean" ||
          !Array.isArray(row.packages) ||
          !row.packages.length ||
          row.packages.length > 100 ||
          !row.packages.every((n) => typeof n === "string" && safeName(n))
        )
          return [];
        return [{ file: row.file, workspace: row.workspace, packages: [...new Set<string>(row.packages)] }];
      }),
    items: list(v.items)
      .filter(isObject)
      .filter((i) => OPEN_GROUPS.includes(text(i.group)))
      .map((i) => ({
        package: text(i.package, 255),
        group: text(i.group, 20),
        open: Number.isInteger(i.open) ? (i.open as number) : 0,
        alerts: list(i.alerts)
          .filter(isObject)
          .map((a) => ({
            id: text(a.id, 40),
            severity: text(a.severity, 20),
            summary: text(a.summary),
            url: text(a.url, 500),
          })),
        installed: texts(i.installed, 40),
        fixed: texts(i.fixed, 40),
        partial: text(i.partial, 40),
        files: list(i.files).filter((f): f is string => typeof f === "string" && f.length <= 200),
        direct: i.direct === true,
        why: text(i.why),
      })),
  };
}

/** Vadný záznam nesmí shodit celé čtení bezpečnosti ani tiše zmizet, proto se vrací počet vynechaných. */
function parseWaiting(v: unknown, generated: string): { rows: WaitingFix[]; broken: number } {
  if (v === undefined) return { rows: [], broken: 0 };
  if (!Array.isArray(v)) return { rows: [], broken: 1 };
  const rows = v.filter(isObject).flatMap((w): WaitingFix[] => {
    const ready = typeof w.hotovo === "boolean" ? w.hotovo : w.naposledy === true;
    const until = /^\d{4}-\d\d-\d\d$/.test(text(w.znovu, 20)) ? text(w.znovu, 20) : "";
    const row = {
      package: text(w.balicek, 214),
      dependency: text(w.zavislost, 214),
      since: text(w.opraveno_od, 40),
      repo: text(w.repo, 100),
      reason: text(w.duvod),
      url: text(w.url, 500),
      latest: text(w.verze, 40),
      copies: texts(w.kopie, 40),
      checked: typeof w.hotovo === "boolean",
      ready,
      known: typeof w.hotovo === "boolean" || typeof w.naposledy === "boolean",
      until,
      due: !ready && !!until && until <= generated.slice(0, 10),
    };
    return row.package && row.dependency && row.since && row.repo ? [row] : [];
  });
  return { rows, broken: v.length - rows.length };
}

/** Nečitelný tvar je chyba úlohy, ne „žádné nálezy“. */
export function parseSummary(raw: string): SecuritySummary {
  const s: unknown = JSON.parse(raw);
  if (!isObject(s) || s.schema !== "security-watch/summary@1") throw new Error("summary.json: neznámé schema");
  const generated = timestamp(s.generated_at);
  if (!generated) throw new Error("summary.json: chybí nebo je neplatné generated_at");
  if (!isObject(s.repos)) throw new Error("summary.json: chybí repos");
  const repos = new Map<string, RepoSecurity>();
  for (const [name, r] of Object.entries(s.repos)) {
    if (!isObject(r)) throw new Error(`summary.json: ${name}: čekán objekt`);
    const n = (k: string) => {
      if (!r.scanned) return 0;
      if (!Number.isInteger(r[k]) || (r[k] as number) < 0)
        throw new Error(`summary.json: ${name}: ${k} musí být počet`);
      return r[k] as number;
    };
    repos.set(name, {
      index: r.index === undefined ? undefined : r.scanned === true ? parseIndex(r.index, r, generated) : null,
      scanned: r.scanned === true,
      why: text(r.why) || undefined,
      hned: n("hned"),
      tyden: n("tyden"),
      open: n("open"),
      items: list(r.items)
        .filter(isObject)
        .map((i) => ({
          package: text(i.package, 100),
          id: text(i.id, 40),
          verdict: text(i.verdict, 20),
          severity: text(i.severity, 20),
          summary: text(i.summary),
          reason: text(i.reason),
          url: text(i.url, 500),
          files: list(i.files)
            .map((f) => text(f, 200))
            .filter(Boolean),
          fixed: Array.isArray(i.fixed) ? i.fixed.map((f) => text(f, 40)).filter(Boolean) : undefined,
        })),
      triage: parseTriage(name, r.triage),
    });
  }
  const waiting = parseWaiting(s.waiting, generated);
  return {
    generated_at: generated,
    errors: [
      ...list(s.errors)
        .map((e) => text(e))
        .filter(Boolean),
      ...(waiting.broken ? [`Čekání na opravu: ${waiting.broken}× neplatný záznam, zkontroluj cekame.yml`] : []),
    ],
    waiting: waiting.rows,
    repos,
    zero_wire: list(s.zero_wire)
      .filter(isObject)
      .map((c) => ({
        title: text(c.title),
        url: text(c.url, 500),
        verdict: text(c.verdict, 20),
        why: text(c.why, 500),
        action: text(c.action, 500),
        affected: list(c.affected)
          .map((a) => text(a, 100))
          .filter(Boolean),
        first_seen: text(c.first_seen, 40),
      })),
  };
}

export const isStale = (s: SecuritySummary, now: Date) => now.getTime() - Date.parse(s.generated_at) > MAX_AGE_MS;

export async function fetchSummary(env: Env): Promise<SecuritySummary> {
  if (!env.REGISTRY_REPO) throw new Error("security-watch není připojený");
  return parseSummary(
    await fetchRepoFile(env.REGISTRY_REPO, SUMMARY_PATH, env.GITHUB_TOKEN, undefined, env.SECURITY_STATE_REF),
  );
}

const SEVERITY_CS: Record<string, string> = { critical: "kritická", high: "vysoká", medium: "střední", low: "nízká" };

/** Co to je, proč to spěchá a co s tím. Popis zranitelnosti je z GitHubu a zůstává anglicky. */
export function securityDetail(i: SecurityItem): CheckDetail {
  const where = i.files.length ? ` (${i.files.join(", ")})` : "";
  const fix = !i.fixed
    ? ""
    : !i.fixed.length
      ? `zdroj neuvádí opravenou verzi${where}`
      : i.fixed.length === 1
        ? `aktualizovat ${i.package} aspoň na ${i.fixed[0]}${where}`
        : `aktualizovat ${i.package} na opravenou verzi své řady: ${i.fixed.join(", ")}${where}`;
  return {
    title: `${i.package} · ${i.id}`,
    lines: [
      i.summary && `Co to je: ${i.summary}`,
      `Naléhavost: ${i.verdict}${i.severity ? `, závažnost ${SEVERITY_CS[i.severity] ?? i.severity}` : ""}`,
      i.reason && `Proč: ${i.reason}`,
      fix && `Co udělat: ${fix}`,
    ].filter(Boolean),
    ...(i.url.startsWith("https://") ? { link: i.url } : {}),
  };
}

const libraries = (n: number) => `${n} ${n === 1 ? "knihovna" : n >= 2 && n <= 4 ? "knihovny" : "knihoven"}`;
/** Jméno balíčku je z cizích dat a příkaz si člověk zkopíruje do terminálu. */
const safeName = (name: string) =>
  name.length <= 214 && /^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
function inFolder(file: string, cmd: string) {
  const segments = file.split("/");
  if (!segments.every((s) => /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(s))) return "Zkontroluj cestu v repozitáři ručně.";
  segments.pop();
  return segments.length ? `(cd ${segments.join("/")} && ${cmd})` : cmd;
}
function tryUpdate(file: string, all: BatchFix[] = []) {
  const matches = all.filter((b) => b.file === file);
  const batch = matches.length === 1 ? matches[0] : null;
  if (!batch || !batch.packages.length || !batch.packages.every(safeName))
    return "Podrobnosti zkoušky chybí. Ověř v hlídači správce balíčků, názvy knihoven a umístění zámku.";
  const names = batch.packages.join(" ");
  if (file.split("/").at(-1) === "pnpm-lock.yaml")
    return inFolder(
      file,
      `pnpm update${batch.workspace ? " -r" : ""} --lockfile-only --ignore-scripts --depth Infinity ${names}`,
    );
  if (file.split("/").at(-1) === "package-lock.json")
    return inFolder(file, `npm update --package-lock-only --ignore-scripts --no-audit ${names}`);
  return "Neznámý správce balíčků. Zkontroluj postup projektu.";
}

const HOW_TO: CheckDetail = {
  title: "Jak posoudit, jestli se nás chyba týká",
  lines: [
    "1. Přečti v hlášení podmínky chyby. Zjisti, kde web používá danou funkci, s jakým nastavením a odkud přichází vstup.",
    "2. U nálezu v hubu ulož závěr a konkrétní důkaz. Chybí-li podklady, ponech otázku otevřenou. K závěru o vyloučení dopadu přidej datum další kontroly.",
    "3. Je-li dopad možný, připrav změnu v samostatné větvi. Ověř verze, testy a sestavení. Když chybí oprava, zvaž omezení funkce nebo náhradu knihovny.",
    "4. Po nasazení ulož revizi do hubu. K ověření oprav slouží nová úplná kontrola dané revize. Pouhé zmizení hlášení nestačí.",
  ],
};

/** Jedna knihovna: co se jí vytýká, co máme a první příkaz, kterým posouzení začít. */
export function reviewDetail(i: ReviewItem): CheckDetail {
  const file = i.files[0] ?? "",
    pnpm = i.files.some((f) => f.endsWith("pnpm-lock.yaml")),
    ruby = file.endsWith("Gemfile.lock");
  const tree = ruby
    ? inFolder(file, `bundle info ${i.package}`)
    : pnpm
      ? inFolder(
          i.files.find((f) => f.endsWith("pnpm-lock.yaml"))!,
          `pnpm why ${i.package}`,
        )
      : file.endsWith("package-lock.json")
        ? inFolder(file, `npm ls ${i.package} --all --package-lock-only`)
        : "Ověř strom závislostí ve správci balíčků projektu.";
  const usage = `git grep -nF '${i.package}' -- ':!*package-lock.json' ':!*pnpm-lock.yaml' ':!*Gemfile.lock'`;
  const fix = i.fixed.length
    ? `v rozsahu známých hlášení vyhovuje ${i.fixed[0]}`
    : i.partial
      ? `verze ${i.partial} řeší jen část, společná oprava není ověřená`
      : "zdroj neuvádí opravenou verzi";
  const how: Record<string, string> = {
    posoudit: `Najdi použití: ${usage}`,
    neovereno: `Neověřeno, ${i.why || "důvod neznáme"}. Zjisti, kdo ji přináší: ${tree}`,
    vetsi:
      i.fixed.length || i.partial
        ? `Běžná aktualizace nestačila. Ověř, která knihovna ji přináší, a zvaž změnu rodiče nebo cílený přepis verze. Ověř podporu Node.js a sestavení. ${tree}`
        : "Bez uvedené opravy zkontroluj použití v kódu a možnosti omezení dopadu. Nastav opakované posouzení.",
  };
  const title =
    !i.fixed.length && !i.partial
      ? "bez uvedené opravy"
      : ({ posoudit: "k posouzení", neovereno: "neověřeno", vetsi: "běžná aktualizace nestačila" }[i.group] ?? i.group);
  const more = i.open - i.alerts.length;
  return {
    title: `${i.package} · ${title}`,
    lines: [
      ...i.alerts.map((a) => `${a.id} (${SEVERITY_CS[a.severity] ?? a.severity}): ${a.summary}`),
      more > 0 ? `a další hlášení: ${more}` : "",
      `${i.installed.length ? `Máme ${i.installed.join(", ")}, ` : ""}${fix}${i.files.length ? ` (${i.files.join(", ")})` : ""}`,
      safeName(i.package) ? (how[i.group] ?? "") : "",
    ].filter(Boolean),
    ...(i.alerts[0]?.url.startsWith("https://") ? { link: i.alerts[0].url } : {}),
  };
}

/**
 * Stav je vždy `ok`: otevřená otázka není varování, jinak by svítila denně a souhrn by se přestal číst.
 * Počet ukazuje stránka u bezpečnosti a jeden řádek ranního souhrnu.
 */
export function reviewCheck(owner: string, repo: string, t: Triage): ReportCheck {
  const c = t.counts,
    open = OPEN_GROUPS.reduce((s, g) => s + c[g], 0),
    more = open - t.items.length;
  const parts = [
    c.posoudit && `k posouzení ${c.posoudit}`,
    c.neovereno && `neověřeno ${c.neovereno}`,
    c.vetsi && `běžná aktualizace nestačila u ${c.vetsi}`,
  ].filter(Boolean);
  const aside = [
    c.sledovat && `střední a nízká závažnost ${c.sledovat}`,
    c.sestaveni && `jen při sestavení ${c.sestaveni}`,
    c.vyvoj && `jen při vývoji ${c.vyvoj}`,
  ].filter(Boolean);
  const details: CheckDetail[] = open ? [HOW_TO, ...t.items.map(reviewDetail)] : [];
  if (open && more > 0)
    details.push({ title: `A další: ${libraries(more)}`, lines: ["Celý seznam je na GitHubu v Dependabotu."] });
  if (t.no_patch)
    details.push({
      title: "Bez uvedené opravené verze",
      lines: [
        `Z knihoven k posouzení je jich ${t.no_patch}. Ověř dopad, zvaž omezení dotčené funkce a ulož termín další kontroly.`,
      ],
    });
  if (c.hromadne) {
    details.push({
      title: `K hromadné aktualizaci · ${libraries(c.hromadne)}`,
      lines: [
        "Ve zkušebním zámku zmizely dotčené verze. V oddělené větvi vyzkoušej cílenou aktualizaci a ověř změny všech kopií.",
        ...new Set(
          t.bulk_files.length
            ? t.bulk_files.map((f) => tryUpdate(f, t.bulk))
            : ["Chybí podklady o zámcích. Ověř nové čtení v hlídači."],
        ),
        "U npm mohla zkouška zahrnovat i změny z npm audit fix. Zkontroluj rozsah změn, verzi Node.js, testy a sestavení. Nepoužívej --force ani --latest.",
      ],
    });
  }
  if (aside.length)
    details.push({ title: "Zatím není potřeba řešit", lines: [`Počty knihoven: ${aside.join(", ")}.`] });
  return {
    id: REVIEW_ID,
    area: "bezpečnost",
    state: "ok",
    value: open,
    unit: "k posouzení",
    link: `https://github.com/${owner}/${repo}/security/dependabot`,
    message: open ? `${libraries(open)}: ${parts.join(", ")}` : "nic k posouzení",
    details,
  };
}

/** Na co se čeká a co s tím. Stejný text má detail webu i ranní souhrn. */
export const waitingTitle = (w: WaitingFix) => `${w.package} → ${w.dependency} ${w.since} nebo novější`;
export function waitingState(w: WaitingFix): string {
  const found = w.latest
    ? `Nejnovější ${w.package} ${w.latest} ${w.copies.length ? `přináší ${w.dependency} ${w.copies.join(", ")}` : `už ${w.dependency} nepoužívá`}.`
    : "";
  const gap = w.checked
    ? ""
    : !w.known
      ? "Zatím se nepodařilo ověřit, zda oprava vyšla."
      : `Dnes to nešlo ověřit, platí poslední známý stav: ${w.ready ? "oprava vyšla" : "oprava nevyšla"}.`;
  return [found, gap].filter(Boolean).join(" ");
}
export const waitingAction = (w: WaitingFix) =>
  w.ready
    ? `Aktualizuj ${w.package}, ověř testy a nasaď. Pak smaž položku z cekame.yml v hlídači.`
    : w.due
      ? "Termín posouzení uplynul. Posuď riziko znovu a v cekame.yml nastav nový termín, nebo knihovnu nahraď."
      : "Nemusíš dělat nic, hlídač to denně kontroluje a hub dá vědět, až oprava vyjde.";

/**
 * Stav je vždy `ok`. Čekání není porucha a vyšlou opravu hlásí ranní souhrn, dokud položka ze seznamu nezmizí.
 */
export function waitingCheck(items: WaitingFix[]): ReportCheck {
  const ready = items.filter((w) => w.ready);
  const names = (rows: WaitingFix[]) => rows.map((w) => w.package).join(", ");
  const rest = items.filter((w) => !w.ready);
  return {
    id: WAITING_ID,
    area: "bezpečnost",
    state: "ok",
    value: ready.length,
    unit: "vyšlých oprav",
    message: [ready.length && `oprava vyšla: ${names(ready)}`, rest.length && `čekáme na opravu: ${names(rest)}`]
      .filter(Boolean)
      .join("; "),
    details: [...ready, ...rest].map((w) => ({
      title: waitingTitle(w),
      lines: [
        `Stav: ${w.ready ? "oprava vyšla" : w.due ? "čekáme na opravu, termín posouzení uplynul" : "čekáme na opravu"}`,
        waitingState(w),
        w.reason && `Proč: ${w.reason}`,
        !w.ready && w.until && `Znovu posoudit: ${Number(w.until.slice(8))}. ${Number(w.until.slice(5, 7))}. ${w.until.slice(0, 4)}`,
        `Co udělat: ${waitingAction(w)}`,
      ].filter((l): l is string => !!l),
      ...(w.url.startsWith("https://") ? { link: w.url } : {}),
    })),
  };
}

/** `previous` = dosavadní stav. Nepřečtené repo nesmí zavřít otevřený alert zprávou „zase v pořádku“. */
export function securityCheck(
  owner: string,
  repo: string,
  r: RepoSecurity | undefined,
  previous: CheckState | null,
  unconfirmed = 0,
): ReportCheck {
  const base = { id: CHECK_ID, area: "bezpečnost", link: `https://github.com/${owner}/${repo}/security/dependabot` };
  if (!r?.scanned || r.index === null) {
    const why =
      !r
        ? "security-watch toto repo nevidí"
        : !r.scanned
          ? (r.why ?? "alerty nejdou přečíst")
          : "neúplný seznam hlášení";
    return previous === "fail"
      ? { ...base, state: "fail", message: `${why}. Poslední známý stav byl k řešení hned.` }
      : { ...base, state: "unknown", message: why };
  }
  const items = r.items.map((i) => `${i.package} ${i.id}`).join(", ");
  const more = r.hned + r.tyden - r.items.length;
  const counts = [r.hned && `hned ${r.hned}`, r.tyden && `do týdne ${r.tyden}`].filter(Boolean).join(", ");
  const waiting = !unconfirmed
    ? ""
    : unconfirmed === 1
      ? "Na ověření opravy čeká 1 nález. "
      : unconfirmed < 5
        ? `Na ověření opravy čekají ${unconfirmed} nálezy. `
        : `Na ověření opravy čeká ${unconfirmed} nálezů. `;
  return {
    ...base,
    state: r.hned ? "fail" : r.tyden || unconfirmed ? "warn" : "ok",
    value: r.hned + r.tyden,
    unit: "k řešení",
    message:
      waiting +
      `${counts ? `${counts}: ${items}${more > 0 ? ` a další ${more}` : ""}` : unconfirmed ? "Bez dalších naléhavých hlášení" : "nic naléhavého"} (otevřených ${r.open})`,
    details: r.items.map(securityDetail),
  };
}

export async function runSecurityConnector(env: Env, now: Date): Promise<string> {
  const summary = await fetchSummary(env);
  // Starý výsledek nic nemění: poslední známé stavy platí dál a chybu ukáže úloha i denní souhrn.
  if (isStale(summary, now)) throw new Error(`security-watch neběží, poslední výsledek ${summary.generated_at}`);
  if (Date.parse(summary.generated_at) > now.getTime() + 300_000)
    throw new Error("security-watch má čas v budoucnosti");
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.repo, c.state,s.generated_at,s.repo as scanned_repo,h.last_sample_at FROM projects p
       LEFT JOIN sources h ON h.project_id=p.id AND h.source='hub-security'
       LEFT JOIN security_scans s ON s.project_id=p.id
       LEFT JOIN checks_current c ON c.project_id = p.id AND c.check_id = ?
       WHERE p.active = 1 AND p.repo IS NOT NULL`,
  )
    .bind(CHECK_ID)
    .all<{
      id: string;
      repo: string;
      state: CheckState | null;
      generated_at: string | null;
      scanned_repo: string | null;
      last_sample_at: string | null;
    }>();
  const owner = env.REGISTRY_REPO!.split("/")[0];
  // Kontrola času před jakýmkoliv zápisem, i před úklidem dřívějšího třídění.
  if (
    results.some(
      (p) =>
        (p.scanned_repo === p.repo && p.generated_at && p.generated_at > summary.generated_at) ||
        (p.last_sample_at && p.last_sample_at > summary.generated_at),
    )
  )
    throw new Error("security-watch vrátil starší přehled");
  await env.DB.prepare(
    "DELETE FROM checks_current WHERE check_id IN (?,?) AND project_id NOT IN (SELECT id FROM projects WHERE active=1 AND repo IS NOT NULL)",
  )
    .bind(REVIEW_ID, WAITING_ID)
    .run();
  await Promise.all(
    results.map(async (p) => {
      if (p.scanned_repo === p.repo && p.generated_at === summary.generated_at) return;
      const r = summary.repos.get(p.repo);
      const waiting = summary.waiting.filter((w) => w.repo === p.repo);
      // Při souběhu zopakujeme výpočet nad novým stavem. Už stažený přehled se nemění.
      for (let attempt = 0; ; attempt++) {
        const changes = await reconciliation(env.DB, p.id, p.repo, summary.generated_at, r?.index);
        if (!changes) return;
        const { before, unconfirmed } = changes;
        const indexed = before.length > 0;
        // Souhrn bez třídění nesmí ukázat starý počet jako dnešní, totéž platí pro vyřízené čekání.
        // Úklid patří do stejné transakce.
        const gone = [...(r?.triage ? [] : [REVIEW_ID]), ...(waiting.length ? [] : [WAITING_ID])];
        for (const id of gone)
          before.push(
            env.DB.prepare(
              `DELETE FROM checks_current WHERE project_id=? AND check_id=?
         AND EXISTS(SELECT 1 FROM projects x WHERE x.id=checks_current.project_id AND x.repo=? AND x.active=1)
         AND NOT EXISTS(SELECT 1 FROM sources h WHERE h.project_id=checks_current.project_id
           AND h.source='hub-security' AND h.last_sample_at>?)`,
            ).bind(p.id, id, p.repo, summary.generated_at),
          );
        const source = (p.generated_at || indexed) && !r?.index && r ? { ...r, index: null } : r;
        try {
          return await applyReport(
            env.DB,
            {
              schema: "ops-hub/report@1",
              project: p.id,
              source: SECURITY_SOURCE,
              checks: [
                securityCheck(owner, p.repo, source, p.state, unconfirmed),
                ...(r?.triage ? [reviewCheck(owner, p.repo, r.triage)] : []),
                ...(waiting.length ? [waitingCheck(waiting)] : []),
              ],
            },
            now,
            SECURITY_INTERVAL_MIN,
            {
              rewriteOnMessage: true,
              before,
              measuredAt: summary.generated_at,
              scope: { column: "repo", key: p.repo },
              error: !source?.scanned
                ? source?.why || "Repozitář v kontrole chybí"
                : source.index === null
                  ? "Neúplný index hlášení"
                  : "",
              missing: [
                !source?.index && "úplný seznam hlášení",
                !source?.triage && "třídění",
                source?.index && !source.index.revision && "verze kódu",
              ]
                .filter(Boolean)
                .join(", "),
            },
          );
        } catch (error) {
          if (attempt >= 3 || !(error instanceof Error) || !error.message.includes("security_scan_changed"))
            throw error;
        }
      }
    }),
  );
  return `${results.length} webů, výsledek z ${summary.generated_at}`;
}
