import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { summary } from "./summary-fixture";
import { handleScheduled } from "../src/index";
import { netChanges } from "../src/digest";
import { pendingNotifications } from "../src/alerts";
import { parseSummary, reviewDetail, runSecurityConnector, securityDetail, waitingState } from "../src/security";
import { overview, projectDetail } from "../src/api";
import { parseInventory, syncRegistry } from "../src/registry";
import type { Env } from "../src/types";

const INV =
  "tier1:\n  - { name: a.cz, repo: web-a }\n  - { name: b.cz, repo: web-b }\n  - { name: c.cz, repo: web-c }\n  - { name: bez-repa.cz }\n";
const T0 = new Date("2026-12-27T05:45:00Z"); // 6:45 v Praze
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const repo = (hned: number, tyden: number, items: unknown[] = []) => ({ scanned: true, hned, tyden, open: 9, items });
const vite = { package: "vite", id: "CVE-1", verdict: "do týdne" };

let env: Env;
let file: unknown;
let mails: { subject: string; html: string }[];
let resendStatus: number;
beforeEach(() => {
  env = { DB: makeDb(), REGISTRY_REPO: "o/security-watch", REGISTRY_PATH: "inventory.yml" };
  file = summary({
    generated_at: T0.toISOString(),
    repos: { "web-a": repo(1, 2, [vite]), "web-b": repo(0, 1, [vite]), "web-c": repo(0, 0) },
  });
  mails = [];
  resendStatus = 200;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (u: string, i?: RequestInit) => {
      if (u.endsWith("state/summary.json")) return file ? Response.json(file) : new Response("", { status: 404 });
      if (u.includes("api.github.com")) return new Response(INV);
      if (u.includes("resend")) {
        if (resendStatus === 200) mails.push(JSON.parse(i!.body as string));
        return Response.json({id:"mail"}, { status: resendStatus });
      }
      return new Response("ok");
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const states = async () =>
  Object.fromEntries(
    (
      await env.DB.prepare(
        "SELECT project_id, state, message FROM checks_current WHERE check_id = 'security.alerts'",
      ).all<{ project_id: string; state: string; message: string }>()
    ).results.map((r) => [r.project_id, r]),
  );
const withRegistry = () => syncRegistry(env.DB, parseInventory(INV), T0);

describe("security", () => {
  it("hned je fail, do týdne warn, čisté repo ok; web bez repa vynechá", async () => {
    await withRegistry();
    await runSecurityConnector(env, T0);
    const s = await states();
    expect(Object.keys(s)).toEqual(["a", "b", "c"]);
    expect(s.a).toMatchObject({ state: "fail", message: "hned 1, do týdne 2: vite CVE-1 a další 2 (otevřených 9)" });
    expect(s.b).toMatchObject({ state: "warn", message: "do týdne 1: vite CVE-1 (otevřených 9)" });
    expect(s.c).toMatchObject({ state: "ok", message: "nic naléhavého (otevřených 9)" });
  });
  it("přehled řekne důvod a detail webu vysvětlí každou zranitelnost", async () => {
    await withRegistry();
    await runSecurityConnector(env, T0);
    const o = await overview(env.DB, T0);
    expect(o.projects.find((p) => p.id === "b")!.problems).toEqual([
      {
        check_id: "security.alerts",
        area: "bezpečnost",
        state: "warn",
        message: "do týdne 1: vite CVE-1 (otevřených 9)",
      },
    ]);
    expect(o.projects.find((p) => p.id === "c")!.problems).toEqual([]);

    // Popis se doplní hned, i když se zpráva ani stav nezměnily.
    const full = {
      ...vite,
      severity: "critical",
      summary: "Vite: RCE",
      reason: "zneužívá se",
      fixed: ["6.4.6"],
      files: ["package-lock.json"],
      url: "https://github.com/x",
    };
    file = summary({ generated_at: T0.toISOString(), repos: { "web-b": repo(0, 1, [full]) } });
    await runSecurityConnector(env, at(60));
    const d = await projectDetail(env.DB, "b", T0);
    expect(d!.checks.find((c) => c.check_id === "security.alerts")!.details).toEqual([
      {
        title: "vite · CVE-1",
        link: "https://github.com/x",
        lines: [
          "Co to je: Vite: RCE",
          "Naléhavost: do týdne, závažnost kritická",
          "Proč: zneužívá se",
          "Co udělat: aktualizovat vite aspoň na 6.4.6 (package-lock.json)",
        ],
      },
    ]);
  });
  it("chybějící oprava není totéž co neznámá a odkaz je jen https", () => {
    const item = parseSummary(JSON.stringify(summary({ repos: { a: repo(0, 1, [vite]) } }))).repos.get("a")!.items[0];
    expect(securityDetail(item)).toEqual({ title: "vite · CVE-1", lines: ["Naléhavost: do týdne"] });
    expect(securityDetail({ ...item, fixed: [], url: "javascript:alert(1)" })).toEqual({
      title: "vite · CVE-1",
      lines: ["Naléhavost: do týdne", "Co udělat: zdroj neuvádí opravenou verzi"],
    });
    expect(securityDetail({ ...item, fixed: ["5.4.1", "6.4.6"] }).lines.at(-1)).toContain("své řady: 5.4.1, 6.4.6");
  });
  it("nová položka při stejném stavu změní zprávu hned, ne až po 6 hodinách", async () => {
    await withRegistry();
    await runSecurityConnector(env, T0);
    file = summary({ generated_at: T0.toISOString(), repos: { "web-b": repo(0, 2, [vite]) } });
    await runSecurityConnector(env, at(60));
    expect((await states()).b.message).toContain("do týdne 2");
  });
  it("nepřečtené repo není v pořádku a nezavře otevřený alert", async () => {
    await withRegistry();
    await runSecurityConnector(env, T0);
    file = summary({
      generated_at: T0.toISOString(),
      repos: { "web-a": { scanned: false, why: "alerty nejdou přečíst" } },
    });
    await runSecurityConnector(env, at(60));
    const s = await states();
    expect([s.a.state, s.b.state, s.c.state]).toEqual(["fail", "unknown", "unknown"]);
    expect((await pendingNotifications(env.DB, at(60))).map((n) => n.kind)).toEqual(["open"]);
  });
  it("vysvětlí výpadek přístupu i se zachovanými čísly výskytů", async () => {
    await withRegistry();
    await runSecurityConnector(env, T0);
    const why = "klíč nevidí aktivní repozitář";
    file = summary({
      generated_at: T0.toISOString(),
      repos: { "web-a": { scanned: false, why, index: { complete: false, tracked: [1, 3, 5] } } },
    });
    await runSecurityConnector(env, at(60));
    expect((await states()).a.message).toContain(why);
    expect((await states()).a.state).toBe("fail");
    expect((await pendingNotifications(env.DB, at(60))).map((n) => n.kind)).toEqual(["open"]);
  });
  it("starý výsledek je chyba úlohy a stavy nechá být", async () => {
    await withRegistry();
    await runSecurityConnector(env, T0);
    await expect(runSecurityConnector(env, at(37 * 60))).rejects.toThrow("security-watch neběží");
    expect((await states()).a.state).toBe("fail");
  });
  it("cizí nebo rozbitý tvar odmítne, nevydává ho za nulu", () => {
    for (const bad of [
      {},
      summary({ schema: "x" }),
      summary({ repos: [] }),
      summary({ repos: { a: { scanned: true } } }),
      summary({ generated_at: "x" }),
    ])
      expect(() => parseSummary(JSON.stringify(bad))).toThrow("summary.json");
  });
});

const COUNTS = { posoudit: 0, neovereno: 0, vetsi: 0, hromadne: 0, sledovat: 0, sestaveni: 0, vyvoj: 0 };
const lib = (over = {}) => ({
  package: "hono",
  group: "posoudit",
  open: 1,
  installed: ["4.1.0"],
  fixed: ["4.2.0"],
  files: ["app/package-lock.json"],
  direct: true,
  why: "",
  alerts: [{ id: "CVE-9", severity: "high", summary: "Hono: CORS", url: "https://github.com/a" }],
  ...over,
});
const sorted = (counts: object, items: unknown[] = [], bulk_files: string[] = []) => ({
  ...repo(0, 0),
  triage: { counts: { ...COUNTS, ...counts }, items, bulk_files },
});
const review = async (id: string) =>
  (await projectDetail(env.DB, id, T0))!.checks.find((c) => c.check_id === "security.triage");

describe("třídění zranitelností", () => {
  it("knihovny k posouzení mají postup, příkaz a počet, ale nejsou varování", async () => {
    await withRegistry();
    file = summary({
      generated_at: T0.toISOString(),
      repos: {
        "web-a": sorted(
          { posoudit: 2, neovereno: 1, hromadne: 5, vyvoj: 3 },
          [lib()],
          ["app/package-lock.json", "pnpm-lock.yaml"],
        ),
        "web-b": sorted({ sledovat: 1 }),
      },
    });
    await runSecurityConnector(env, T0);
    const c = (await review("a"))!;
    expect(c).toMatchObject({ state: "ok", value: 3, message: "3 knihovny: k posouzení 2, neověřeno 1" });
    expect(c.details.map((d) => d.title)).toEqual([
      "Jak posoudit, jestli se nás chyba týká",
      "hono · k posouzení",
      "A další: 2 knihovny",
      "K hromadné aktualizaci · 5 knihoven",
      "Zatím není potřeba řešit",
    ]);
    expect(c.details[1]).toMatchObject({
      link: "https://github.com/a",
      lines: [
        "CVE-9 (vysoká): Hono: CORS",
        "Máme 4.1.0, v rozsahu známých hlášení vyhovuje 4.2.0 (app/package-lock.json)",
        expect.stringContaining("git grep -nF 'hono'"),
      ],
    });
    expect(c.details[3].lines.join(" ")).toContain("Podrobnosti zkoušky chybí");
    expect(c.details[3].lines.join(" ")).not.toContain("pnpm update");
    expect(await review("b")).toMatchObject({
      value: 0,
      message: "nic k posouzení",
      details: [{ title: "Zatím není potřeba řešit" }],
    });
    const o = await overview(env.DB, T0);
    expect(
      o.projects
        .map((p) => [p.id, p.to_review, p.problems.filter((x) => x.check_id === "security.triage").length])
        .slice(0, 2),
    ).toEqual([
      ["a", 3, 0],
      ["b", 0, 0],
    ]);
  });
  it("když třídění chybí, starý počet nezůstane", async () => {
    await withRegistry();
    file = summary({ generated_at: T0.toISOString(), repos: { "web-a": sorted({ posoudit: 1 }, [lib()]) } });
    await runSecurityConnector(env, T0);
    const before = file;
    file = summary({ generated_at: T0.toISOString(), repos: { "web-a": repo(0, 0) } });
    await runSecurityConnector(env, at(60));
    expect(await review("a")).toBeUndefined();
    file = before;
    await runSecurityConnector(env, at(120));
    expect(await review("a")).toBeDefined();
    await env.DB.prepare("UPDATE projects SET repo = NULL WHERE id = 'a'").run();
    await runSecurityConnector(env, at(180));
    expect(await review("a")).toBeUndefined();
  });
  it("příkaz podle druhu zámku; podivné jméno se do příkazu nedostane", () => {
    const last = (over: object) => reviewDetail(lib(over) as Parameters<typeof reviewDetail>[0]).lines.at(-1);
    expect(last({ group: "vetsi" })).toContain("(cd app && npm ls hono --all --package-lock-only)");
    expect(last({ group: "neovereno", why: "zámek nejde přečíst", files: ["pnpm-lock.yaml"] })).toBe(
      "Neověřeno, zámek nejde přečíst. Zjisti, kdo ji přináší: pnpm why hono",
    );
    expect(last({ group: "vetsi", files: ["$(id)/package-lock.json"] })).not.toContain("cd ");
    expect(last({ group: "neovereno", files: ["package.json"] })).not.toContain("npm install");
    expect(reviewDetail(lib({ fixed: [], partial: "4.1.9" }) as Parameters<typeof reviewDetail>[0]).lines[1]).toContain(
      "verze 4.1.9 řeší jen část, společná oprava není ověřená",
    );
    expect(last({ package: "x'; rm -rf ~" })).not.toContain("git grep");
  });
  it("příkaz pro pnpm vyžaduje názvy a rekurzi zapne jen pro workspace", async () => {
    await withRegistry();
    const web = sorted(
      { hromadne: 5, posoudit: 1 },
      [lib({ fixed: [] })],
      ["pnpm-lock.yaml", "docs/pnpm-lock.yaml", "app/package-lock.json", "../pnpm-lock.yaml", "evil/pnpm-lock.yaml"],
    );
    Object.assign(web.triage, {
      no_patch: 1,
      bulk: [
        { file: "pnpm-lock.yaml", packages: ["@scope/pkg", "widget"], workspace: true },
        { file: "docs/pnpm-lock.yaml", packages: ["widget"], workspace: false },
        { file: "app/package-lock.json", packages: ["a"], workspace: false },
        { file: "../pnpm-lock.yaml", packages: ["lib"], workspace: false },
        { file: "evil/pnpm-lock.yaml", packages: ["--bad"], workspace: false },
      ],
    });
    file = summary({ generated_at: T0.toISOString(), repos: { "web-a": web } });
    await runSecurityConnector(env, T0);
    const detail = (await review("a"))!.details;
    expect(detail[1].title).toContain("bez uvedené opravy");
    const text = detail.at(-1)!.lines.join("\n");
    expect(text).toContain("pnpm update -r --lockfile-only --ignore-scripts --depth Infinity @scope/pkg widget");
    expect(text).toContain("(cd docs && pnpm update --lockfile-only --ignore-scripts --depth Infinity widget)");
    expect(text).toContain("(cd app && npm update --package-lock-only --ignore-scripts --no-audit a)");
    expect(text).not.toMatch(/--bad|cd \.\.|cd evil/);
    expect(reviewDetail(lib({ fixed: [], group: "vetsi" })).lines.join(" ")).not.toMatch(
      /povýšit|aktualizace nestačila/,
    );
  });
  it("rozbité třídění je chyba, ne nula", () => {
    for (const triage of [[], {}, { counts: { posoudit: 1 } }])
      expect(() => parseSummary(JSON.stringify(summary({ repos: { a: { ...repo(0, 0), triage } } })))).toThrow(
        "triage",
      );
  });
});

const fix = (over: Record<string, unknown> = {}) => ({
  balicek: "cheerio", zavislost: "domutils", opraveno_od: "4.1.0", repo: "web-a", url: "https://github.com/o/web-a/security/dependabot/1",
  duvod: "CVE-1, rozhodnutí v docs", verze: "1.2.0", kopie: ["3.2.2"], hotovo: false, naposledy: false, znovu: "2027-01-30", ...over,
});
const withWaiting = (min: number, waiting: unknown, over = {}) =>
  summary({
    generated_at: at(min).toISOString(),
    repos: { "web-a": repo(0, 0), "web-b": repo(0, 0), "web-c": repo(0, 0) },
    ...(waiting === undefined ? {} : { waiting }),
    ...over,
  });

describe("čekání na opravu", () => {
  const shown = async (id: string, min: number) =>
    (await projectDetail(env.DB, id, at(min)))!.checks.find((c) => c.check_id === "security.waiting");

  it("detail webu řekne, na co se čeká; po vydání opravy co udělat; po smazání položky zmizí", async () => {
    await withRegistry();
    file = withWaiting(0, [fix()]);
    await runSecurityConnector(env, at(0));
    expect(await shown("a", 0)).toMatchObject({
      state: "ok",
      message: "čekáme na opravu: cheerio",
      details: [{
        title: "cheerio → domutils 4.1.0 nebo novější",
        link: "https://github.com/o/web-a/security/dependabot/1",
        lines: [
          "Stav: čekáme na opravu",
          "Nejnovější cheerio 1.2.0 přináší domutils 3.2.2.",
          "Proč: CVE-1, rozhodnutí v docs",
          "Znovu posoudit: 30. 1. 2027",
          "Co udělat: Nemusíš dělat nic, hlídač to denně kontroluje a hub dá vědět, až oprava vyjde.",
        ],
      }],
    });
    expect(await shown("b", 0)).toBeUndefined();

    file = withWaiting(10, [fix({ verze: "1.3.0", kopie: ["4.1.2"], hotovo: true })]);
    await runSecurityConnector(env, at(10));
    const ready = await shown("a", 10);
    expect(ready).toMatchObject({ state: "ok", value: 1, message: "oprava vyšla: cheerio" });
    expect(ready!.details[0].lines.at(-1)).toContain("Aktualizuj cheerio");

    // Starší hlídač ani hlídač bez seznamu pole neposílá, staré čekání nesmí zůstat.
    file = withWaiting(20, undefined);
    await runSecurityConnector(env, at(20));
    expect(await shown("a", 20)).toBeUndefined();
  });
  it("výpadek npm nemění poslední ověřený výsledek a přizná se", async () => {
    const unknown = { verze: null, kopie: [], hotovo: null };
    const [no, yes] = parseSummary(JSON.stringify(withWaiting(0, [fix(unknown), fix({ ...unknown, naposledy: true })]))).waiting;
    expect([no.ready, yes.ready]).toEqual([false, true]);
    expect(waitingState(no)).toBe("Dnes to nešlo ověřit, platí poslední známý stav: oprava nevyšla.");
    expect(waitingState(yes)).toContain("oprava vyšla");
    // Nová položka, kterou se ještě nikdy nepodařilo ověřit, nesmí tvrdit, že oprava nevyšla.
    const [never] = parseSummary(JSON.stringify(withWaiting(0, [fix({ ...unknown, naposledy: null })]))).waiting;
    expect(waitingState(never)).toBe("Zatím se nepodařilo ověřit, zda oprava vyšla.");
  });
  it("vadný záznam se ohlásí, platné zůstanou a bezpečnost se načte", () => {
    const s = parseSummary(JSON.stringify(withWaiting(0, [fix(), null, { balicek: "x" }])));
    expect(s.waiting.length).toBe(1);
    expect(s.errors).toEqual(["Čekání na opravu: 2× neplatný záznam, zkontroluj cekame.yml"]);
    expect(parseSummary(JSON.stringify(withWaiting(0, "x"))).errors.length).toBe(1);
    expect(parseSummary(JSON.stringify(withWaiting(0, undefined)))).toMatchObject({ waiting: [], errors: [] });
  });
});

describe("denní souhrn", () => {
  const digests = () => mails.filter((m) => /^ops-hub \d/.test(m.subject));
  beforeEach(() =>
    Object.assign(env, {
      RESEND_API_KEY: "k",
      ALERT_EMAIL_FROM: "h@e.cz",
      ALERT_EMAIL_TO: "a@e.cz",
      HUB_URL: "https://hub/",
    }),
  );

  it("rozhodnutí čekající na člověka vidí i v předmětu", async () => {
    file = summary({
      generated_at: T0.toISOString(),
      repos: { "web-a": sorted({ posoudit: 2 }, [lib()]), "web-b": sorted({ neovereno: 1 }), "web-c": repo(0, 0) },
    });
    await handleScheduled(env, at(75));
    expect(digests()[0].subject).toBe("ops-hub 27. 12.: čeká na posouzení");
    expect(digests()[0].html).toContain("a.cz 2, b.cz 1. Postup je v hubu");
  });
  it("jednou denně od 8:00 v Praze, s čerstvou bezpečností", async () => {
    (file as { generated_at: string }).generated_at = at(-24 * 60).toISOString();
    await handleScheduled(env, at(60 - 24 * 60)); // včera 7:45, a.cz má problém
    await handleScheduled(env, at(60)); // 7:45
    expect(digests()).toEqual([]);
    file = summary({
      generated_at: at(70).toISOString(),
      repos: { "web-a": repo(0, 0), "web-b": repo(0, 1, [vite]), "web-c": repo(0, 0) },
    });
    for (const m of [75, 90, 600]) await handleScheduled(env, at(m));
    expect(digests().map((m) => m.subject)).toEqual(["ops-hub 27. 12.: 1 varování"]);
    expect(digests()[0].html).toContain("<b>a.cz</b> · security.alerts: problém → v pořádku");
    await handleScheduled(env, at(75 + 24 * 60));
    expect(digests().length).toBe(2);
  });
  it("čekání je mezi věcmi, u kterých není co dělat, a vyšlou opravu hlásí každý den", async () => {
    file = withWaiting(70, [fix({ duvod: "<img>" })]);
    await handleScheduled(env, at(75));
    expect(digests()[0].subject).toBe("ops-hub 27. 12.: kontroly bez hlášených problémů");
    expect(digests()[0].html).toMatch(/Teď není co dělat.*Čekáme na opravu: <a [^>]*>cheerio → domutils 4\.1\.0 nebo novější<\/a> · web-a/);
    expect(digests()[0].html).not.toContain("Vyšla oprava");
    for (const day of [1, 2]) {
      // Repozitář mimo registr webů by jinak nebylo kde uvidět.
      file = withWaiting(70 + day * 1440, [fix({ repo: "<mimo>", url: "javascript:x", verze: "1.3.0", kopie: ["4.1.2"], hotovo: true })]);
      await handleScheduled(env, at(75 + day * 1440));
      const { subject, html } = digests()[day];
      expect(subject).toContain("vyšla oprava");
      expect(html).toContain("Vyšla oprava, na kterou čekáme");
      expect(html).toContain("Nejnovější cheerio 1.3.0 přináší domutils 4.1.2. Aktualizuj cheerio");
      expect(html).toContain("&lt;mimo&gt;");
      expect(html).not.toContain("javascript:");
    }
  });
  it("po uplynutí termínu patří čekání k posouzení, ne mezi věci bez práce", async () => {
    file = withWaiting(70, [fix({ znovu: "2026-12-27" })]);
    await handleScheduled(env, at(75));
    const { subject, html } = digests()[0];
    expect(subject).toContain("čeká na posouzení");
    expect(html).toContain("K posouzení");
    expect(html).toContain("Termín posouzení uplynul.");
    expect(html).not.toContain("Teď není co dělat");
  });
  it("stručný e-mail nese jen počty čekajících a vyšlých oprav", async () => {
    env.DIGEST_COMPACT = "1";
    file = withWaiting(70, [fix(), fix({ balicek: "jina", hotovo: true })]);
    await handleScheduled(env, at(75));
    expect(mails[0].html).toContain("Vyšla oprava, na kterou čekáme · <b>1</b>");
    expect(mails[0].html).toContain("Čekáme na opravu · <b>1</b>");
    expect(mails[0].html).not.toContain("cheerio");
  });
  it("neúspěšné odeslání zopakuje v dalším běhu", async () => {
    resendStatus = 500;
    expect(await handleScheduled(env, at(75))).toBe(false);
    resendStatus = 200;
    await handleScheduled(env, at(90));
    expect(digests().length).toBe(1);
  });
  it("odejde i bez výsledku bezpečnosti a řekne to", async () => {
    file = null;
    await handleScheduled(env, at(75));
    expect(digests()[0].subject).toBe("ops-hub 27. 12.: hlídání má mezery");
    expect(digests()[0].html).toContain("GitHub 404");
  });
  it("ukáže jen nové karty Zero Wire a cizí text escapuje", async () => {
    const card = (title: string, first_seen: Date, verdict = "hned") => ({
      title,
      url: "javascript:x",
      verdict,
      affected: ["web-a"],
      why: "<img>",
      action: "",
      first_seen: first_seen.toISOString(),
    });
    file = summary({
      generated_at: T0.toISOString(),
      repos: { "web-a": repo(0, 0), "web-b": repo(0, 0), "web-c": repo(0, 0) },
      zero_wire: [card("nová <b>", T0), card("stará", at(-3 * 1440)), card("cizí", T0, "netýká se")],
    });
    await handleScheduled(env, at(75));
    const { subject, html } = digests()[0];
    expect(subject).toBe("ops-hub 27. 12.: kontroly bez hlášených problémů");
    expect(html).toContain("nová &lt;b&gt;");
    expect(html).toContain("Netýká se nás: 1");
    for (const bad of ["stará", "cizí", "<img>", "javascript:"]) expect(html).not.toContain(bad);
  });
  it("výpadek, který se sám vrátil, se jako změna neukáže", () => {
    const e = (check_id: string, from_state: "ok" | "warn" | "fail" | null, to_state: "ok" | "warn" | "fail") => ({
      name: "a",
      check_id,
      from_state,
      to_state,
    });
    expect(
      netChanges([
        e("x", "ok", "fail"),
        e("y", null, "ok"),
        e("z", "ok", "fail"),
        e("x", "fail", "ok"),
        e("z", "fail", "warn"),
      ]),
    ).toEqual([e("z", "ok", "warn")]);
  });
});
