"use strict";
const PHASE = {
  new: "Nově zjištěno",
  review: "K posouzení",
  deferred: "Odloženo",
  prepared: "Oprava připravena",
  deployed: "Nasazeno, čeká na ověření",
  verified: "Ověřeno a vyřešeno",
  returned: "Problém se vrátil",
};
const IMPACT = { unknown: "Nevíme", affected: "Týká se", unaffected: "Netýká se" };
const PRIORITY = { fail: "Řešit hned", warn: "Varování", review: "Posoudit", watch: "Sledovat" };
const EVENT = {
  ...PHASE,
  assessed: "Dopad posouzen",
  note: "Poznámka",
  gap: "Chybí měření",
  unconfirmed: "Oprava nepotvrzena",
  resumed: "Měření obnoveno",
  still_present: "Problém trvá",
  reassess: "Změnily se podklady",
  worse: "Zhoršení",
  changed: "Změna stavu",
  due: "Znovu posoudit",
  archived: "Hlídání ukončeno",
  proposed: "Přijat podklad k posouzení",
  accepted: "Potvrzen návrh",
  rejected: "Odmítnut návrh",
  dismissed: "Uzavřeno na GitHubu",
};
const HEALTH = {
  ok: "Funguje",
  off: "Vypnuto",
  partial: "Část dat chybí",
  waiting: "Čeká na první běh",
  error: "Chyba čtení",
  expiring: "Končí platnost",
  expired: "Klíč vypršel",
  empty: "Bez měření",
  late: "Zpoždění",
};
const siteNumber = (n) => n + (n === 1 ? " web" : n >= 2 && n <= 4 ? " weby" : " webů");
const when = (t) =>
  t
    ? new Date(t).toLocaleString("cs-CZ", {
        day: "numeric",
        month: "numeric",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";
const button = (label, fn, cls = "") => {
  const b = el("button", { type: "button", class: cls }, label);
  b.addEventListener("click", fn);
  return b;
};
const muted = (...kids) => el("span", { class: "hint" }, ...kids);
const paragraph = (...kids) => el("p", {}, ...kids);
const heading = (t) => el("h3", {}, t);
const blank = (title, msg) => el("div", { class: "empty" }, el("strong", {}, title), paragraph(msg));
const readCursor = () => {
  try {
    const v = localStorage.getItem("opsHubCursor");
    return v !== null && /^\d{1,15}$/.test(v) ? Number(v) : null;
  } catch {
    return null;
  }
};
let cursor = readCursor(),
  more = false,
  feed = [],
  groups = [],
  writable = false,
  siteList = null,
  channelList = null,
  scope = "active",
  onlySite = null;
// Odkaz ze souhrnu obsahuje jen číselné id. Až po přihlášení vybereme aktuální skupinu.
// Po uzavření nálezu zůstává dostupná historie konkrétního případu.
const findingRoute = () => /^#nalezy\/([1-9]\d{0,14})$/.exec(location.hash)?.[1];
function openFromDigest() {
  const match = findingRoute();
  if (!match || $("#workspace").hidden || panel.open) return;
  const id = Number(match);
  view("tasks");
  const list = groups.find((g) => g.some((f) => f.id === id));
  const active = list?.filter((x) => !x.revisit_at);
  if (active?.length > 1 && active.some((x) => x.id === id)) showGroup(active);
  else showFinding(id, list?.length > 1 ? list : undefined);
}

let currentView = findingRoute() ? "tasks" : "sites",
  healthIssues = 0,
  projectCount = 0,
  requestId = 0;
const panel = $("#inspector"),
  content = $("#content");
function view(id, keepAddress = false) {
  currentView = id;
  if (id === "costs" && $("#costRows").hidden && !$("#costs").hasAttribute("aria-busy")) void showCosts();
  $("#banner").hidden = id === "health" || !healthIssues;
  showSilent();
  for (const s of document.querySelectorAll(".view")) s.toggleAttribute("hidden", s.id !== id);
  for (const b of document.querySelectorAll("[data-view]")) {
    if (b.getAttribute("data-view") === id) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  if (!keepAddress && id !== "sites" && location.hash) {
    history.replaceState(null, "", location.pathname);
    $("#detail").hidden = true;
  }
}
function helpFor(g) {
  if (!g) return "";
  return el(
    "details",
    { class: "help" },
    el("summary", {}, "Co to znamená"),
    paragraph(g.meaning),
    heading("Co udělat"),
    paragraph(g.action),
    heading("Jak ověřit výsledek"),
    paragraph(g.verify),
  );
}
function label(f) {
  return f.kind === "advisory" ? f.title : f.guidance.title === "Hlášení webu" ? f.check_id : f.guidance.title;
}
const missingPatch = (f) =>
  f.kind === "advisory" && (f.evidence.unpatched || (Array.isArray(f.evidence.fixed) && !f.evidence.fixed.length));
function findingStatus(f) {
  if (!f.revisit_at && missingPatch(f) && ["new", "review", "returned"].includes(f.phase)) return "Bez uvedené opravy";
  if (f.closed_at && f.event === "dismissed") return "Uzavřeno na GitHubu";
  return f.revisit_at ? "Odloženo do " + when(f.revisit_at) : PHASE[f.phase];
}
function urgent(f) {
  return el("span", { class: "priority p-" + f.severity }, PRIORITY[f.severity]);
}
// Při vyhledávání se musí všechny části dotazu týkat jednoho konkrétního webu a hlášení.
const byIssue = (list) => {
  const issues = new Map();
  for (const row of list) {
    const key = row.evidence.ghsa || row.check_id;
    if (!issues.has(key)) issues.set(key, []);
    issues.get(key).push(row);
  }
  return [...issues.values()];
};
const siteNames = (list) => [...new Map(list.map((row) => [row.project_id, row.name])).values()];
const groupTitle = (list, n = byIssue(list).length) =>
  n > 1 ? list[0].evidence.package + " · " + n + " hlášení" : label(list[0]);
const orderOf = (f) => ["fail", "warn", "review", "watch"].indexOf(f.severity);
const nextStep = (list) => {
  const f = list[0];
  if (list.some((x) => x.gap_since)) return "Část měření chybí. Ověř aktuální stav u zdroje.";
  if (list.every((x) => x.phase === "deployed")) return "Porovnej nasazenou verzi s výsledkem následné kontroly.";
  if (list.every((x) => x.phase === "prepared"))
    return "Po nasazení ulož ověřenou revizi. Hub bude čekat na výsledek kontroly.";
  if (list.every(missingPatch))
    return "Zkontroluj použití v kódu. Ověř možnosti omezení dopadu a ulož termín dalšího posouzení.";
  if (list.some(missingPatch)) return "Pro část hlášení chybí opravená verze. Zkontroluj každé zvlášť.";
  if (f.kind === "advisory") return "Porovnej podmínky hlášení s použitím v projektu. Dolož závěr souborem a řádkem.";
  return f.guidance.action;
};
function securityFor(project) {
  onlySite = { id: project.id, name: project.name };
  scope = "security";
  $("#search").value = "";
  view("tasks");
  renderFindings();
  $("#tasks").scrollIntoView({ block: "start" });
  $("#siteFilter").focus({ preventScroll: true });
}
function renderFindings() {
  $("#siteFilter").hidden = !onlySite;
  $("#siteFilter").textContent = onlySite ? "Pouze " + onlySite.name + " · Zrušit omezení na web" : "";
  const words = $("#search").value.toLocaleLowerCase("cs").trim().split(/\s+/).filter(Boolean);
  const shown = groups.map((group) =>
    group.filter((f) => {
      if (onlySite && f.project_id !== onlySite.id) return false;
      const text = [f.name, label(f), f.check_id, f.project_id, f.evidence.id, f.evidence.ghsa]
        .join(" ")
        .toLocaleLowerCase("cs");
      return words.every((w) => text.includes(w));
    }),
  );
  /** @type {Array<[string,string,(f:{revisit_at?:string,source:string})=>boolean]>} */
  const filters = [
    ["active", "Aktivní", (f) => !f.revisit_at],
    ["security", "Bezpečnost", (f) => !f.revisit_at && f.source === "hub-security"],
    ["ops", "Provoz", (f) => !f.revisit_at && f.source !== "hub-security"],
    ["later", "Odložené", (f) => !!f.revisit_at],
  ];
  if (scope === "unpatched" || groups.some((g) => g.some(missingPatch)))
    filters.push(["unpatched", "Bez uvedené opravy", missingPatch]);
  $("#filters").replaceChildren(
    ...filters.map(([id, text, test]) => {
      const n = shown.filter((g) => g.some(test)).length;
      const b = button([text, el("span", {}, " " + n)], () => {
        scope = id;
        renderFindings();
        $("#filters [aria-pressed=true]").focus();
      });
      b.setAttribute("aria-pressed", String(id === scope));
      return b;
    }),
  );
  const selected = filters.find(([id]) => id === scope)[2];
  const rows = shown
    .map((g) => g.filter(selected).sort((a, b) => orderOf(a) - orderOf(b)))
    .filter((g) => g.length)
    .sort((a, b) => orderOf(a[0]) - orderOf(b[0]));
  const box = $("#findings");
  box.replaceChildren();
  if (!rows.length) {
    if (words.length || scope !== "active" || onlySite)
      box.append(blank("Tomuto výběru neodpovídá žádný nález.", "Změň filtr nebo hledaný výraz."));
    else if (!projectCount)
      box.append(blank("Čekáme na weby.", "Po načtení seznamu se tu zobrazí výsledky prvních kontrol."));
    else
      box.append(
        blank(
          "Žádné aktivní nálezy.",
          healthIssues
            ? "Část kontrol nedodala úplné údaje. Podívej se na Měření."
            : "Stav jednotlivých kontrol najdeš v přehledu Weby.",
        ),
      );
    return;
  }
  box.append(
    el(
      "div",
      { class: "listhead" },
      ...["Priorita", "Problém a další krok", "Týká se", "Stav"].map((x) => el("span", {}, x)),
    ),
  );
  for (const list of rows) {
    const f = list[0],
      many = list.length > 1;
    const names = siteNames(list),
      count = byIssue(list).length;
    const text = nextStep(list);
    const websites = names.slice(0, 3).join(", ") + (names.length > 3 ? " a další " + (names.length - 3) : "");
    const title = groupTitle(list, count);
    const value = !many && f.kind === "check" && f.evidence.message ? f.evidence.message : "";
    const link = button(
      [
        urgent(f),
        el(
          "span",
          { class: "topic" },
          el("strong", {}, title),
          value ? el("span", { class: "outcome" }, value) : "",
          muted(text),
        ),
        el("span", { class: "webnames" }, websites),
        el(
          "span",
          { class: "progress" },
          many ? (count > 1 ? "Vybrat hlášení" : "Vybrat web") : findingStatus(f),
          muted(many ? siteNumber(names.length) : "Od " + when(f.opened_at)),
        ),
      ],
      () => (many ? showGroup(list) : showFinding(f.id)),
      "finding",
    );
    box.append(link);
  }
}
function showPanel(title, ...children) {
  requestId++;
  $("#inspectorTitle").textContent = title;
  content.replaceChildren(...children);
  if (!panel.open) panel.showModal();
  panel.scrollTop = 0;
  $("#close").focus({ preventScroll: true });
  return requestId;
}
function showGroup(list) {
  const issues = byIssue(list);
  const multiple = issues.length > 1;
  const site = (row) =>
    button(
      [el("strong", {}, row.name), muted(row.gap_since ? "Měření má mezeru" : findingStatus(row)), urgent(row)],
      () => showFinding(row.id, list),
      "groupSite",
    );
  showPanel(
    groupTitle(list, issues.length),
    paragraph(
      multiple
        ? "Každé hlášení posuzuj pro konkrétní web. Rozhodnutí na jednom webu se nepřenáší na ostatní."
        : list[0].guidance.meaning,
    ),
    heading("Společný postup"),
    paragraph(nextStep(list)),
    ...(multiple
      ? issues.map((rows) => {
          const { ghsa, id } = rows[0].evidence;
          return el(
            "section",
            { class: "advisoryList" },
            heading(ghsa + (id && id !== ghsa ? " · " + id : "")),
            ...rows.map(site),
          );
        })
      : [heading("Jednotlivé weby"), ...list.map(site)]),
  );
}
function renderActivity() {
  const target = $("#activity");
  $("#changeCount").textContent = feed.length ? feed.length + (more ? "+" : "") : "";
  $("#acknowledge").disabled = !feed.length || more;
  target.replaceChildren(
    ...feed.map((e) =>
      button(
        [
          muted(when(e.at)),
          el("b", {}, EVENT[e.event] || e.event),
          el("span", {}, e.name + " · " + checkName(e.title)),
        ],
        () => showFinding(e.finding_id),
        "activity",
      ),
    ),
  );
  if (!feed.length)
    target.append(blank("Zatím žádné další změny.", "Nové události tu zůstanou, dokud je neoznačíš jako přečtené."));
  if (more)
    target.append(
      button("Načíst další změny", async (e) => {
        const start = cursor,
          retry = e.currentTarget;
        retry.disabled = true;
        try {
          setDelta(await api("/v1/changes?since=" + start), start);
        } catch (err) {
          retry.disabled = false;
          if (retry.isConnected) retry.textContent = err.message + " Zkusit znovu";
        }
      }),
    );
}
function saveCursor(n) {
  try {
    localStorage.setItem("opsHubCursor", String(n));
  } catch {
    $("#readState").textContent = "Prohlížeč nepovolil uložení. Přečtené změny si pamatuji jen do zavření stránky.";
    $("#readState").hidden = false;
  }
}
function setDelta(delta, start) {
  // Současné načítání další stránky a obnova mohou začít se stejnou pozicí.
  if (start !== cursor) return;
  if (delta.reset) {
    feed = [];
    saveCursor(0);
  }
  cursor = delta.cursor;
  more = delta.more;
  if (start === null) saveCursor(cursor);
  feed.push(...delta.events);
  renderActivity();
}
window.addEventListener("storage", (e) => {
  if (e.key !== "opsHubCursor" || cursor === null) return;
  const seen = readCursor();
  if (seen === null) return;
  feed = feed.filter((item) => item.id > seen);
  if (seen > cursor) {
    cursor = seen;
    more = false;
  }
  renderActivity();
});
function stateText(s, label = HEALTH[s] || s) {
  const state = ["expired", "late", "error"].includes(s)
    ? "fail"
    : ["partial", "expiring"].includes(s)
      ? "warn"
      : s === "ok"
        ? "ok"
        : "unknown";
  return el("span", { class: "state" }, dot(state), label);
}
function connection(c, bySite = false) {
  const info = el(
    "details",
    { class: "connection", "data-source": bySite ? JSON.stringify([c.source, c.project_id]) : c.id },
    el(
      "summary",
      {},
      el("strong", {}, bySite ? c.name : c.label),
      stateText(c.state, c.state === "waiting" && (c.id || c.source)?.endsWith("-billing") ? "Čeká na údaje" : undefined),
      muted(
        c.state === "off"
          ? ""
          : c.last_ok_at
            ? (bySite || c.measured ? "Poslední data " : "Poslední úspěšný běh ") + when(c.last_ok_at)
            : "Bez potvrzeného čtení",
      ),
    ),
  );
  if (c.state === "off") {
    info.append(paragraph("Funkce není zapnutá. " + c.action));
    return info;
  }
  const missing = bySite ? c.missing : c.missing.join(", ");
  info.append(
    el(
      "dl",
      { class: "facts" },
      ...facts([
        ["První čtení", when(c.first_attempt_at) + " · " + (HEALTH[c.first_result] || "bez výsledku")],
        ["Poslední pokus", when(c.last_seen_at || c.last_attempt_at)],
        [
          "Čas měření",
          bySite && c.last_sample_at && c.last_sample_at !== c.last_seen_at ? when(c.last_sample_at) : null,
        ],
        ["Úplná data", bySite ? when(c.last_complete_at) : null],
        ["Chyby za sebou", c.failures ? String(c.failures) : null],
        ["Úplné údaje", !bySite && c.measured ? `${c.measured - c.partial} z ${c.measured}` : null],
        ["Platnost do", c.expires_at ? when(c.expires_at) + (c.key_state ? " · " + HEALTH[c.key_state] : "") : null],
        ["Chybí", !bySite && c.id === "ai" ? null : missing],
        // U AI robotů by zpráva jen zopakovala seznam webů, který je níž i s vysvětlením.
        ["Podrobnosti", c.last_error || (c.id === "ai" && c.state !== "error" ? null : c.message)],
      ]),
    ),
    ...whatToDo(c, bySite),
  );
  return info;
}
/** Které weby se problém týká, proč a co s ním. V pořádku je i odpověď „nic“, mlčet se nesmí. */
function whatToDo(c, bySite) {
  const out = [];
  const gaps = bySite ? [] : c.gaps || [];
  if (gaps.length)
    out.push(
      heading("Čeho se to týká"),
      el(
        "ul",
        {},
        gaps.map((g) => el("li", {}, el("strong", {}, g.name), " · " + HEALTH[g.state] + (g.reason ? ": " + g.reason : ""))),
      ),
    );
  if (c.state !== "ok") {
    // Obecný návod ke službě patří jen k problému celé služby nebo k webu, který vůbec nehlásí.
    const own = c.state === "partial" && gaps.length && !(c.id !== "ai" && c.missing.length);
    const same = new Set(gaps.map((g) => g.action)).size === 1;
    out.push(
      heading("Co s tím"),
      ...(!own
        ? [paragraph(c.action)]
        : same
          ? [paragraph(gaps[0].action)]
          : gaps.map((g) => paragraph(el("strong", {}, g.name), ": " + g.action))),
    );
  }
  if (!bySite && c.id === "ai" && c.missing.length)
    out.push(
      heading("Weby bez tohoto měření"),
      paragraph(c.missing.join(", ")),
      paragraph(
        "Hub u nich v Cloudflare nenašel žádný provoz, na měření ostatních webů to nemá vliv. Pokud web přes Cloudflare neběží nebo je nový a zatím bez návštěv, je to v pořádku. Pokud přes Cloudflare běží a návštěvy má, ověř, že klíč pro čtení Cloudflare smí číst i jeho doménu.",
      ),
    );
  return out;
}
function renderHealth(h) {
  const expanded = new Set(
    [...document.querySelectorAll("#coverage details[open]")].map((d) => d.getAttribute("data-source")),
  );
  const focused = document.activeElement?.closest("#coverage details")?.getAttribute("data-source");
  const restored = (c, bySite = false) => {
    const row = connection(c, bySite);
    if (expanded.has(row.dataset.source)) row.open = true;
    return row;
  };
  const issues = h.items.filter((c) => ["partial", "late", "expired", "expiring", "error", "empty"].includes(c.state));
  const push = h.sources.filter((c) => !c.source.startsWith("hub-"));
  const broken = push.filter((c) => ["late", "error", "partial"].includes(c.state));
  healthIssues = issues.length + broken.length;
  $("#gapCount").textContent = healthIssues || "";
  const banner = $("#banner");
  banner.hidden = !healthIssues || currentView === "health";
  banner.replaceChildren(
    el("strong", {}, "Hlídání má mezery"),
    el("span", {}, [...issues.map((i) => i.label), ...broken.map((i) => i.name + " · " + i.source)].join(", ")),
    button(
      "Prověřit měření",
      () => {
        view("health");
        const key = issues[0]?.id || (broken.length && JSON.stringify([broken[0].source, broken[0].project_id]));
        const target = [...document.querySelectorAll("#coverage details")].find(
          (d) => d.getAttribute("data-source") === key,
        );
        if (target instanceof HTMLDetailsElement) {
          target.open = true;
          target.querySelector("summary").focus();
        }
      },
      "link",
    ),
  );
  const rows = h.items
    .slice()
    .sort(
      (a, b) =>
        Number(a.state === "off") - Number(b.state === "off") ||
        Number(issues.includes(b)) - Number(issues.includes(a)),
    );
  $("#coverage").replaceChildren(
    ...rows.map((c) => {
      const row = restored(c);
      if (c.state !== "off")
        row.append(...h.sources.filter((s) => s.source === "hub-" + c.id).map((s) => restored(s, true)));
      return row;
    }),
  );
  if (push.length)
    $("#coverage").append(
      heading("Zprávy přímo z webů"),
      ...push.map((s) => restored({ ...s, name: s.name + " · " + s.source }, true)),
    );
  if (focused)
    [...document.querySelectorAll("#coverage details")]
      .find((d) => d.getAttribute("data-source") === focused)
      ?.querySelector("summary")
      ?.focus({ preventScroll: true });
}
function facts(pairs) {
  return pairs
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]);
}
async function refreshWork(overview, sequence) {
  projectCount = overview.projects.filter((p) => p.scope !== "account").length;
  $("#siteCount").textContent = projectCount;
  const error = $("#loadError");
  const start = cursor;
  const results = await Promise.allSettled([
    api("/v1/findings?view=tasks" + (start !== null ? "&since=" + start : "")),
    api("/v1/monitoring"),
  ]);
  if (sequence !== loadSequence) return;
  showMailbox(results[1].status === "fulfilled" && results[1].value.feedbackAdmin === true);
  if (results[1].status === "fulfilled") renderHealth(results[1].value);
  if (results[0].status === "fulfilled") {
    const data = results[0].value;
    writable = data.writable;
    groups = data.groups;
    if (data.guides) for (const g of groups) for (const item of g) item.guidance = data.guides[item.guide];
    $("#access").textContent = writable ? "Režim správce" : "Jen čtení";
    $("#activeCount").textContent = groups.filter((g) => g.some((x) => !x.revisit_at)).length;
    renderFindings();
    setDelta(data.delta, start);
    openFromDigest();
  }
  if (results[1].status === "fulfilled") {
    siteList = results[1].value.sites ?? null;
    const next = results[1].value.channels ?? null;
    // Výsledek zkoušky patří k nastavení, se kterým proběhla.
    if (JSON.stringify(next) !== JSON.stringify(channelList)) $("#testResult").replaceChildren();
    channelList = next;
    showRelease(results[1].value.release ?? null);
  }
  showSiteTools();
  if (results.every((r) => r.status === "fulfilled")) welcome();
  const unavailable = ["nálezy a změny", "měření"].filter((_, i) => results[i].status === "rejected");
  error.hidden = unavailable.length === 0;
  if (results[0].status === "rejected") {
    writable = false;
    $("#access").textContent = "Ověřit přístup";
    showSiteTools();
  }
  if (unavailable.length) {
    error.textContent = "Nepodařilo se obnovit " + unavailable.join(" ani ") + ". Zobrazené údaje mohou být starší.";
    error.hidden = false;
  }
}

function factList(pairs) {
  const values = facts(pairs);
  return values.length ? el("dl", { class: "facts" }, values) : "";
}
function journal(events, id) {
  const timeline = el("ol", { class: "history" });
  const append = (entries) => {
    for (const e of entries) {
      const d = e.data;
      timeline.append(
        el(
          "li",
          {},
          el("strong", {}, EVENT[e.event] || e.event),
          " ",
          muted(when(e.at) + " · " + e.actor),
          e.note ? paragraph(e.note) : "",
          factList([
            [
              "Místní návrh",
              d.navrh?.suggestion && (d.navrh.suggestion === "affected" ? "Prověř možné použití knihovny" : "Nevíme"),
            ],
            ["Podmínka návrhu", d.navrh?.condition],
            ["Citace návrhu", d.navrh?.citation],
            ["Dopad", e.impact !== "unknown" ? IMPACT[e.impact] : null],
            ["Důvod", d.důvod],
            ["Důkaz", d.doklad],
            ["Do", d.do && when(d.do)],
            ["Podmínka", d.podmínka],
            ["Testy", d.testy],
            ["Verze", d.nasazení],
            ["Změna", d.pr && safeLink(d.pr, "Otevřít PR")],
            ["Měření", d.message || d.zdroj?.message],
          ]),
        ),
      );
    }
    if (entries.length === 50) {
      const older = button("Starší události", async () => {
        older.disabled = true;
        try {
          const r = await api("/v1/findings/" + id + "?before=" + entries.at(-1).revision);
          older.remove();
          append(r.history);
        } catch (err) {
          older.textContent = err.message;
          older.disabled = false;
        }
      });
      timeline.append(older);
    }
  };
  append(events);
  return timeline;
}
function preview(brief) {
  const box = el("details", { class: "preview" });
  const text = el("textarea", { readonly: "", rows: "12", "aria-label": "Náhled zadání" }, brief);
  const msg = el("span", { role: "status" });
  const copy = button(
    "Kopírovat zadání",
    async () => {
      try {
        await navigator.clipboard.writeText(text.value);
        msg.textContent = "Zkopírováno do schránky.";
      } catch {
        text.focus();
        text.select();
        msg.textContent = "Zkopíruj označený text zkratkou ⌘C nebo Ctrl+C.";
      }
    },
    "primary",
  );
  box.append(
    el("summary", {}, "Zadání pro AI asistenta"),
    paragraph(
      "Před kopírováním si text zkontroluj. Zadání neobsahuje tvoje poznámky, adresy ani názvy webů. Hub ho nikam neposílá.",
    ),
    text,
    el("div", { class: "actions" }, copy, msg),
  );
  return box;
}
// Nabídka je vodítko podle hlášení. Skutečné soubory kontroluje šablona ve zvolené revizi.
function repairFolders(files) {
  const folders = new Set();
  for (const file of files ?? []) {
    if (typeof file !== "string") continue;
    const parts = file.split("/");
    if (!["package.json", "package-lock.json"].includes(parts.pop())) continue;
    const name = parts.join("/");
    if (
      name.length <= 240 &&
      parts.every(
        (p) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(p) && !p.endsWith(".") && !/^(?:node_modules|dist)$/i.test(p),
      )
    )
      folders.add(name || ".");
  }
  return [...folders].sort();
}
function repairGuide(f, owner) {
  const e = f.evidence;
  const folders = repairFolders(e.files);
  if (
    !e.revision ||
    !folders.length ||
    !e.fixed?.length ||
    !/^[a-zA-Z0-9-]+$/.test(owner || "") ||
    !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(f.repo || "") ||
    !/^(?:@[a-z0-9_.-]+\/)?[a-z0-9][a-z0-9_.-]*$/.test(e.package || "")
  )
    return "";
  const versions = e.fixed.filter((v) => /^\d+\.\d+\.\d+$/.test(v));
  if (!versions.length) return "";
  return el(
    "details",
    { class: "localProposal repair" },
    el("summary", {}, "Prověřit změnu v GitHub Actions"),
    paragraph(
      "Potřebuješ předem připojenou šablonu ops-oprava.yml v repozitáři webu. Ověř, která opravená verze odpovídá tvé větvi.",
    ),
    factList([
      ["Balíček", e.package],
      [folders.length === 1 ? "Složka webu" : "Složky webů", folders.join(", ")],
      ["Opravené verze", versions.join(", ")],
      ["Hlášení", e.ghsa],
      ["Commit", e.revision],
    ]),
    paragraph(
      (folders.length > 1 ? "Každý samostatný web prověř zvlášť. " : "") +
        (folders.includes(".") ? "Tečka označuje kořen repozitáře. " : "") +
        "Ve vybrané složce musí mít web vlastní package-lock.json, testy a sestavení. Sdílené závislosti ověř ručně.",
    ),
    safeLink(
      "https://github.com/" + owner + "/" + f.repo + "/actions/workflows/ops-oprava.yml",
      "Otevřít ruční spuštění na GitHubu",
    ),
    paragraph(
      "AI revize a vytvoření návrhu PR vyžadují souhlas při spuštění. Výsledky a odkaz ulož níže v přípravě opravy.",
    ),
  );
}
function sourceCitation(citation, href) {
  if (!citation) return "";
  return href ? safeLink(href, citation + " · otevřít na GitHubu") : el("code", {}, citation);
}
function localProposal(f, list, citationLink) {
  const e = f.evidence;
  if (f.proposal) {
    const p = f.proposal;
    return el(
      "div",
      { class: "advice" },
      heading("Místní návrh k ověření"),
      paragraph(
        el("strong", {}, p.suggestion === "affected" ? "Prověř možné použití knihovny" : "Dopad zůstává neznámý"),
        " · člověk zatím nerozhodl.",
      ),
      p.support
        ? muted(
            (p.support === 1 ? "Návrh vychází z jednoho čtení. " : "Ke stejnému návrhu dospěla dvě čtení. ") +
              "Přesná citace sama o sobě nedokazuje dopad.",
          )
        : "",
      paragraph(p.rule ? "Podmínka z nedůvěryhodného pravidla" : "Veřejné hlášení ke kontrole bez společného pravidla"),
      paragraph(p.condition),
      p.citation
        ? paragraph("Ověř v kontrolované verzi kódu ", sourceCitation(p.citation, citationLink), ".")
        : paragraph("Podklady k rozhodnutí nestačí. Doplň vlastní posouzení."),
      muted("Importovaný soubor není důkaz pravdivosti. Rozhodnutí ulož samostatně níže."),
    );
  }
  if (
    !writable ||
    f.gap_since ||
    f.revisit_at ||
    f.impact !== "unknown" ||
    !e.revision ||
    !e.package ||
    !f.repo ||
    !e.summary
  )
    return "";
  const assignment = {
    schema: "ops-hub/zadani@1",
    finding: f.id,
    version: f.revision,
    repository: f.repo,
    commit: e.revision,
    ghsa: e.ghsa,
    package: e.package,
    summary: e.summary,
  };
  const download = button("Uložit podklady do počítače", () => {
    const uri = URL.createObjectURL(new Blob([JSON.stringify(assignment, null, 2)], { type: "application/json" }));
    el("a", { href: uri, download: "zadani-" + f.id + ".json" }).click();
    setTimeout(() => URL.revokeObjectURL(uri), 30000);
  });
  const pick = el("input", { type: "file", accept: ".json,application/json", "aria-label": "Načíst místní posudek" });
  const output = el("div", { "aria-live": "polite" });
  pick.onchange = async () => {
    output.replaceChildren();
    const file = pick.files[0];
    if (!file) return;
    try {
      if (file.size > 10000) throw Error();
      const raw = JSON.parse(await file.text());
      const allowed = [
        "schema",
        "finding",
        "version",
        "commit",
        "repository",
        "ghsa",
        "package",
        "condition",
        "support",
        "suggestion",
        "rule",
        "citation",
      ];
      if (
        !raw ||
        typeof raw !== "object" ||
        Object.keys(raw).length !== allowed.length ||
        allowed.some((k) => !Object.hasOwn(raw, k)) ||
        raw.schema !== "ops-hub/posudek@1" ||
        !["unknown", "affected"].includes(raw.suggestion) ||
        ["finding", "version", "repository", "commit", "ghsa", "package"].some((k) => raw[k] !== assignment[k])
      )
        throw Error();
      const msg = el("p", { role: "alert" });
      const submit = button(
        "Uložit návrh bez rozhodnutí",
        async () => {
          const current = requestId;
          submit.disabled = true;
          try {
            await api("/v1/findings/" + f.id, { revision: f.revision, action: "propose", proposal: raw });
            if (panel.open && current === requestId) await showFinding(f.id, list, true);
            await load();
          } catch (e) {
            submit.disabled = e.status === 409;
            msg.textContent = e.message;
            if (e.status === 409)
              msg.append(
                " ",
                button("Načíst aktuální verzi", () => showFinding(f.id, list), "link"),
              );
          }
        },
        "primary",
      );
      output.replaceChildren(
        paragraph("Zkontroluj celý soubor. Do vlastní databáze hubu ho předáš až tlačítkem."),
        el("pre", { class: "payload" }, JSON.stringify(raw, null, 2)),
        submit,
        msg,
      );
    } catch {
      output.replaceChildren(paragraph("Tento soubor nelze použít. Ověř verzi nálezu, soubor a verzi kódu."));
    }
  };
  return el(
    "details",
    { class: "localProposal" },
    el("summary", {}, "Posouzení na tvém počítači"),
    paragraph("Podklady obsahují název repozitáře, commit a veřejné hlášení. Ulož si je soukromě."),
    download,
    paragraph(
      "V čisté instalaci spusť podle návodu bezpecnost/scripts/posouzeni.py. Výsledek ve formátu JSON vyber zde.",
    ),
    pick,
    output,
  );
}

// Pět dní na zpracování u registru, nejpozději ale den před koncem registrace. Po něm by ticho skrylo výpadek.
function paidUntil(f) {
  const end = Date.parse(/datum konce (\d{4}-\d\d-\d\d)/.exec(f.evidence?.message)?.[1]);
  const limit = Number.isFinite(end) ? end - 86400_000 : Infinity;
  return new Date(Math.max(Date.now() + 86400_000, Math.min(Date.now() + 5 * 86400_000, limit))).toISOString();
}

function writeForm(f, list) {
  const form = el("form", { class: "edit" });
  const actions = [
    ["note", "Zapsat poznámku"],
    ...(f.proposal?.suggestion === "affected" && !f.gap_since ? [["accept", "Potvrdit návrh po ověření citace"]] : []),
    ...(f.proposal ? [["reject", "Odmítnout návrh"]] : []),
    ...(f.kind === "advisory" ? [["assess", "Posoudit dopad"]] : []),
    ...(f.check_id === "domain.expires" ? [["paid", "Zaplaceno, čekám na registr"]] : []),
    ...(!["deployed", "prepared"].includes(f.phase) ? [["defer", "Odložit"]] : []),
    ["prepare", "Zaznamenat přípravu opravy"],
    ["deploy", "Zaznamenat nasazení"],
    ["review", "Vrátit k posouzení"],
  ];
  const choice = el(
    "select",
    { name: "action" },
    ...actions.map(([key, title]) => el("option", { value: key }, title)),
  );
  const area = el("div", { class: "fields" });
  const alert = el("p", { role: "alert", class: "err" });
  const submit = el("button", { type: "submit", class: "primary" }, "Uložit do hubu");
  function field(label, name, type = "text", optional = false, placeholder = "") {
    const input =
      type === "textarea"
        ? el("textarea", { name, rows: 3, maxlength: 1000 })
        : el("input", { name, type, placeholder });
    input.required = !optional;
    area.append(el("label", {}, label, input));
    return input;
  }
  function draw() {
    area.replaceChildren();
    alert.textContent = "";
    const action = choice.value;
    if (action === "assess") {
      const impact = el(
        "select",
        { name: "impact" },
        ...Object.entries(IMPACT).map(([v, t]) => el("option", { value: v }, t)),
      );
      area.append(el("label", {}, "Týká se tento problém webu?", impact));
      const citation = field("Důkaz v kódu", "citation", "text", true, "src/app.ts:42");
      const until = field("Kdy znovu posoudit", "until", "datetime-local", true);
      function update() {
        citation.required = impact.value !== "unknown";
        until.required = impact.value === "unaffected";
        until.parentElement.hidden = !until.required;
      }
      impact.onchange = update;
      update();
    }
    if (action === "defer") {
      field("Připomenout dne", "until", "datetime-local");
      field("Co má vyvolat nové posouzení", "condition", "text", false, "Například vydání opravené verze");
    }
    if (action === "paid") {
      area.append(muted(`Připomínky do ${when(paidUntil(f))} ztichnou. Když registr ukáže nové datum, nález se uzavře sám. Jinak se připomene.`));
      return;
    }
    if (action === "prepare") {
      field("Odkaz na PR na GitHubu (volitelné)", "pr", "url", true);
      field("Co jsi otestoval a s jakým výsledkem", "tests", "textarea");
    }
    if (action === "deploy") field("Otisk nasazeného commitu (40 znaků)", "sha");
    field(
      {
        note: "Poznámka",
        accept: "Jak jsi ověřil podmínku a citaci",
        reject: "Proč návrh nesedí",
        defer: "Důvod odložení",
        assess: "Zdůvodnění dopadu",
        deploy: "Kde jsi ověřil nasazenou verzi",
        prepare: "Popis změny",
        review: "Důvod (volitelné)",
      }[action],
      "note",
      "textarea",
      action === "review",
    );
  }
  choice.onchange = draw;
  draw();
  form.append(
    el("label", {}, "Změnit záznam", choice),
    area,
    muted("Ukládá se pouze v této instalaci. Nevkládej klíče a osobní údaje."),
    alert,
    submit,
  );
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    submit.disabled = true;
    const data = Object.fromEntries(new FormData(form));
    data.revision = f.revision;
    // Krátký odklad stačí. Registr se čte průběžně a zapomenutá platba se musí vrátit včas.
    if (data.action === "paid")
      Object.assign(data, {
        action: "defer",
        until: paidUntil(f),
        condition: "Registr do té doby neukáže nové datum konce",
        note: "Zaplaceno, čekám na registr",
      });
    const current = requestId;
    try {
      if (typeof data.until === "string" && data.until) {
        const when = new Date(data.until);
        if (!Number.isFinite(when.getTime())) throw new Error("Zkontroluj datum a čas připomenutí.");
        data.until = when.toISOString();
      }
      await api("/v1/findings/" + f.id, data);
      if (panel.open && current === requestId) await showFinding(f.id, list, true);
      await load();
    } catch (e) {
      alert.textContent = e.message;
      submit.disabled = e.status === 409;
      if (e.status === 409) {
        // Návrh zůstane jen v této kartě. Rozhodnutí vyžaduje novou volbu nad aktuální revizí.
        const reload = button(
          "Načíst aktuální verzi",
          () => {
            const draft = [["Původní volba", choice.selectedOptions[0].textContent]];
            for (const input of area.querySelectorAll("input,textarea,select")) {
              if (!input.value || input.parentElement.hidden) continue;
              const value = input.tagName === "SELECT" ? input.selectedOptions[0].textContent : input.value;
              draft.push([input.parentElement.firstChild.textContent, value]);
            }
            showFinding(f.id, list, false, draft);
          },
          "link",
        );
        alert.append(" ", reload);
        reload.focus();
      }
    }
  };
  return form;
}

function returnToGroup(list, f) {
  const active = new Map(groups.flat().map((item) => [item.id, item]));
  // Detail po zápisu může být novější než přehled, který se obnovuje zvlášť.
  if (f.closed_at || f.archived_at) active.delete(f.id);
  else if (active.has(f.id)) active.set(f.id, f);
  const updated = list.map((row) => active.get(row.id)).filter(Boolean);
  if (updated.length) showGroup(updated);
  else showPanel("Skupina nálezů", paragraph("V tomto výběru už žádný nález nečeká na řešení."));
}

async function showFinding(id, list, saved = false, draft = null) {
  const n = showPanel("Podrobnosti", paragraph("Načítám…"));
  try {
    const { finding: f, history: log, brief, repairOwner, citationLink } = await api("/v1/findings/" + id);
    if (requestId !== n || !panel.open) return;
    $("#inspectorTitle").textContent = label(f);
    const e = f.evidence,
      g = f.guidance;
    const advisory = f.kind === "advisory";
    const advice = el(
      "div",
      { class: "advice" },
      paragraph(g.meaning),
      heading("Co udělat"),
      paragraph(g.action),
      heading("Jak ověřit výsledek"),
      paragraph(g.verify),
    );
    content.replaceChildren(
      list
        ? button(
            byIssue(list).length > 1 ? "← Všechna hlášení" : "← Všechny dotčené weby",
            () => returnToGroup(list, f),
            "link",
          )
        : "",
      saved ? el("p", { role: "status", class: "saved" }, "Změna je uložená v hubu.") : "",
      draft
        ? el(
            "section",
            { class: "draft caution" },
            el("strong", {}, "Tvoje změna se neuložila"),
            paragraph("Porovnej rozepsané údaje s aktuálním stavem a historií. Pro nový zápis vyplň formulář znovu."),
            factList(draft),
          )
        : "",
      el("div", { class: "actions" }, urgent(f), el("strong", {}, f.name), findingStatus(f)),
      f.gap_since
        ? el(
            "p",
            { class: "caution" },
            "Od " + when(f.gap_since) + " chybí úplné potvrzení. Zobrazuji poslední známý stav.",
          )
        : "",
      advice,
      heading("Důkazy a stav"),
      factList([
        ["Kontrola", f.check_id],
        ["Poprvé", when(f.first_seen)],
        ["Od", when(f.opened_at)],
        ["Poslední výskyt", when(f.last_seen)],
        ["Výsledek", e.message],
        ["Hlášení", e.ghsa && safeLink(e.url, e.ghsa)],
        ["Znění od zdroje", e.summary],
        ["Důvod", e.reason],
        [
          "Třídění",
          advisory
            ? {
                posoudit: "K posouzení",
                neovereno: "Chybí podklady",
                vetsi: "Běžná aktualizace nestačila",
                hromadne: "K hromadné aktualizaci",
                sledovat: "Sledovat",
                sestaveni: "Jen při sestavení",
                vyvoj: "Vývojová závislost",
              }[e.group]
            : null,
        ],
        ["Výskyty při posledním nálezu", e.numbers?.map((n) => "#" + n).join(", ")],
        [
          "Dřívější výskyty k ověření",
          !f.closed_at &&
            e.tracked
              ?.filter((n) => !e.numbers.includes(n))
              .map((n) => "#" + n)
              .join(", "),
        ],
        ["Soubory", e.files?.join(", ")],
        ["Verze v projektu", e.installed?.join(", ")],
        ["Opravené verze", advisory ? e.fixed?.join(", ") || "Zdroj neuvádí opravenou verzi." : null],
        ["Kontrolovaná verze", e.revision],
        ["Dopad", advisory ? IMPACT[f.impact] : null],
        ["Zdůvodnění", f.rationale],
        ["Doklad", sourceCitation(f.citation, f.proposal ? null : citationLink)],
        ["Revize dokladu", f.citation && f.citation_sha && f.citation_sha !== e.revision
          ? f.citation_sha + " · Od posouzení se změnila revize. Ověř, zda doklad stále platí."
          : null],
        ["Připomenutí", f.revisit_at && when(f.revisit_at)],
        ["Podmínka", f.revisit_reason],
        ["Příprava", f.pr && safeLink(f.pr, "Otevřít PR")],
        ["Testy", f.tests],
        ["Nahlášená verze", f.deployed_sha],
        ["Nahlášeno", f.deployed_at && when(f.deployed_at)],
      ]),
      f.deploy ? paragraph(f.deploy) : "",
      preview(brief),
      advisory && !f.gap_since && !f.closed_at && !f.archived_at ? repairGuide(f, repairOwner) : "",
      advisory && !f.closed_at && !f.archived_at ? localQuestions.show(f) : "",
      advisory && !f.closed_at && !f.archived_at ? localProposal(f, list, citationLink) : "",
      !f.closed_at && !f.archived_at
        ? writable
          ? writeForm(f, list)
          : paragraph("Pro zápis je potřeba oprávnění správce.")
        : "",
      heading("Historie"),
      journal(log, id),
    );
  } catch (e) {
    if (requestId === n)
      content.replaceChildren(
        saved ? paragraph("Změna je uložená v hubu. Podrobnosti se nepodařilo znovu načíst.") : "",
        paragraph(e.message),
        button("Zkusit načíst znovu", () => showFinding(id, list, saved, draft), "link"),
      );
  }
}

/** Seznam webů, skupiny i úlohy mění jen správce. Weby ze souboru stránka nemění, jen přidává další. */
function showSiteTools() {
  $("#connectAgent").hidden = !writable;
  // Skupiny a úlohy jsou v D1 u všech druhů hubu, i když je seznam webů jinde.
  const groupable = projectCount > 1;
  $("#settings").hidden = !writable || (!siteList && !projectCount);
  $("#settingsMenu").hidden = $("#settings").hidden;
  $("#openAdd").hidden = !siteList;
  $("#editGroups").hidden = !groupable;
  $("#editJobs").hidden = !projectCount;
  $("#editSites").hidden = !writable || !(siteList?.items.length || siteList?.paused?.length);
  showAlerts();
}
const CHANNEL = { email: "E-mail", telegram: "Telegram", discord: "Discord", slack: "Slack" };
const channelsOn = () => (channelList ?? []).filter((c) => c.state === "on");
function showSilent() {
  $("#silent").hidden = !channelList || !!channelsOn().length || currentView === "health";
}
function showAlerts() {
  showSilent();
  $("#alerts").hidden = !channelList;
  if (!channelList) return;
  const text = { on: "Zapnuto", off: "Vypnuto" };
  $("#channels").replaceChildren(
    ...channelList.map((c) =>
      el(
        "li",
        {},
        el("strong", {}, CHANNEL[c.id]),
        el(
          "span",
          { class: "state" },
          dot({ on: "ok", incomplete: "fail" }[c.state] ?? "unknown"),
          text[c.state] ??
            [
              c.missing.length && "Chybí " + c.missing.join(", "),
              c.invalid.length && "Chybný tvar " + c.invalid.join(", "),
            ]
              .filter(Boolean)
              .join(" · "),
        ),
      ),
    ),
  );
  // Neúplný Telegram zkoušku ukáže jako chybu, proto stačí cokoli rozpracovaného.
  $("#testAlerts").hidden = !writable || channelList.every((c) => c.state === "off");
}
function testAdvice(channel, error = "") {
  if (/E_DELIVERY_FAILED|E_SENDER|E_EMAIL_SENDING_NOT_READY/.test(error))
    return "Cloudflare doménu odesílatele ještě připravuje, nebo zprávu odmítl server příjemce. Zkus to za 15 minut.";
  if (/E_RECIPIENT/.test(error)) return "Cloudflare tomuto příjemci neposílá. Ověř, že adresu potvrdil.";
  if (/^Resend 4/.test(error)) return "Resend zprávu odmítl. Zkontroluj klíč a doménu odesílatele.";
  if (channel === "email") return "zpráva neodešla. Zkus to za chvíli znovu.";
  return "zpráva neodešla. Zkontroluj " + (channel === "telegram" ? "token a číslo chatu" : "adresu webhooku") + ".";
}
$("#openAlerts").onclick = () => {
  view("health");
  $("#alertSetup").open = true;
  $("#alertsTitle").focus();
};
$("#testAlerts").onclick = async () => {
  const b = $("#testAlerts"),
    out = $("#testResult");
  b.disabled = true;
  out.replaceChildren(paragraph("Posílám zkušební zprávu…"));
  try {
    const { results } = await api("/v1/notify-test", {});
    out.replaceChildren(
      ...results.map((r) =>
        el(
          "p",
          { class: r.ok ? "saved" : "err" },
          CHANNEL[r.channel] + ": " + (r.ok ? "odesláno, podívej se, jestli zpráva dorazila." : testAdvice(r.channel, r.error)),
        ),
      ),
      results.length ? "" : el("p", { class: "err" }, "Žádný kanál není kompletně nastavený."),
    );
  } catch (err) {
    out.replaceChildren(
      el("p", { class: "err" }, err.status ? err.message : "Nevím, jestli zpráva odešla. Podívej se do svých kanálů."),
    );
  } finally {
    b.disabled = false;
  }
};
function siteResult(text, failed = false, /** @type {HTMLElement | null} */ action = null) {
  const p = $("#siteResult");
  p.hidden = !text;
  p.className = failed ? "err" : "saved";
  p.textContent = text;
  if (action) p.append(" ", action);
}
async function changeSites(change) {
  const result = await api("/v1/sites", { revision: siteList.revision, ...change });
  siteList = result.sites;
  return result;
}
function showSiteList(error = "") {
  const row = (s, paused) => {
    const li = el("li", {}, s.name + (paused ? " · pozastaveno" : ""));
    const apply = async (change, message) => {
      for (const b of li.querySelectorAll("button")) b.disabled = true;
      try {
        const { active } = await changeSites(change);
        showSiteList();
        siteResult(s.name + " " + message + (active ? "" : " Měření se aktualizuje v dalším běhu."));
        load();
      } catch (err) {
        showSiteList(err.message);
        if (err.status === 409) load();
      }
    };
    const pause = paused
      ? button("Obnovit hlídání", () => apply({ resume: s.id }, "znovu hlídám."))
      : button("Pozastavit", () => apply({ remove: s.id }, "teď nehlídám."));
    const ask = button("Odebrat", () => {
      const sure = button("Opravdu odebrat " + s.name,
        () => apply({ remove: s.id, retire: true }, "už nehlídám. Původní klíč je odvolaný."));
      ask.replaceWith(sure);
      sure.focus();
    });
    if (!paused) {
      const rules = button("Nastavení", () => showSiteRules(s));
      rules.setAttribute("aria-label", "Nastavení, " + s.name);
      li.append(rules);
    }
    li.append(pause, ask);
    return li;
  };
  const rows = [
    ...(siteList?.items ?? []).map(s => row(s, false)),
    ...(siteList?.paused ?? []).map(s => row(s, true)),
  ];
  showPanel(
    "Správa webů",
    error ? el("p", { class: "err", role: "alert" }, error) : "",
    paragraph("Pozastavený web můžeš obnovit se stejnou historií a klíčem."),
    paragraph("Odebrání je trvalé a zruší klíč webu. Historie zůstane oddělená. Nové přidání začne s prázdným přehledem."),
    siteList?.file ? paragraph("Tady jsou jen weby přidané na stránce. Ostatní upravíš v souboru se seznamem webů.") : "",
    rows.length ? el("ul", { id: "siteList" }, rows) : paragraph("Seznam je prázdný."),
  );
}
$("#editSites").onclick = () => showSiteList();
const settingsMenu = $("#settingsMenu");
settingsMenu.addEventListener("beforetoggle", () => {
  const place = $("#settings").getBoundingClientRect();
  settingsMenu.style.top = place.bottom + scrollY + 6 + "px";
  // Na úzkém displeji tlačítko stojí vlevo, nabídka nesmí přetéct přes okraj.
  settingsMenu.style.right = Math.max(8, Math.min(document.documentElement.clientWidth - place.right, document.documentElement.clientWidth - 248)) + "px";
});
// Nabídku zavři dřív, než se otevře okno. Fokus se pak po jeho zavření vrátí na Nastavení. Výsledek se vypíše u přehledu webů.
settingsMenu.addEventListener(
  "click",
  (e) => {
    if (!(e.target instanceof HTMLButtonElement)) return;
    settingsMenu.hidePopover?.();
    if (currentView !== "sites") view("sites");
  },
  true,
);

/** Co hub u webu hlídá a co chybí. Bez toho uživatel po přidání nepozná, že jde zapnout víc. */
function siteCoverage(s) {
  const rows = [
    ["Dostupnost a rychlost", true, ""],
    ["Text na stránce", !!s.expected_text, "pozná, když web odpovídá, ale ukazuje chybu"],
    ["Kontrola zdraví", !!s.health_url, "aplikace sama řekne, že jí třeba nejde databáze"],
    ["Přiřazení nákladů", !!(s.cost_repo || s.vercel_project), "bez projektu nebo repozitáře hub nemusí poznat, čí je útrata"],
  ];
  return el(
    "ul",
    { id: "siteCoverage" },
    rows.map(([name, on, why]) => el("li", {}, el("strong", {}, name), on ? " · nastaveno" : " · chybí: " + why)),
  );
}
/** Nastavení jednoho webu. */
function showSiteRules(/** @type {any} */ s) {
  const text = el("input", {
    id: "expectedText", maxlength: "100", autocomplete: "off", value: s.expected_text ?? "", "aria-describedby": "expectedTextHint",
  });
  const slow = el("input", {
    id: "slowSeconds", type: "number", min: "1", max: "9", step: "0.1", placeholder: "5", value: s.slow_seconds ?? "", "aria-describedby": "slowSecondsHint",
  });
  const field = (id, value, hint) => el("input", { id, autocomplete: "off", autocapitalize: "none", spellcheck: "false", value: value ?? "", "aria-describedby": hint });
  const health = field("healthUrl", s.health_url, "healthUrlHint"),
    repo = field("siteRepo", s.cost_repo, "siteRepoHint"),
    project = field("vercelProject", s.vercel_project, "vercelProjectHint"),
    healthStatus = el("p", { class: "hint", role: "status", id: "healthStatus" });
  const find = button("Najít za mě", async () => {
    find.disabled = true;
    healthStatus.textContent = "Zkouším obvyklé adresy…";
    try {
      const { health_url: url, tried } = await api("/v1/sites/health", { url: s.url });
      if (url) health.value = url;
      healthStatus.textContent = url
        ? "Našel jsem " + url + ". Začnu ji hlídat, až nastavení uložíš."
        : "Nic jsem nenašel na " + tried.map((t) => new URL(t).pathname).join(", ") + ". Když aplikace kontrolu zdraví nemá, nech pole prázdné.";
    } catch (err) {
      healthStatus.textContent = err.status ? err.message : "Hledání se nepodařilo. Zkus to znovu.";
    } finally {
      find.disabled = false;
    }
  });
  const error = el("p", { class: "err", role: "alert" }),
    submit = el("button", { class: "primary" }, "Uložit");
  const form = el(
    "form",
    { class: "edit", id: "siteRules" },
    siteCoverage(s),
    el("label", { for: "expectedText" }, "Text, který na stránce nesmí chybět"),
    text,
    el("span", { class: "hint", id: "expectedTextHint" },
      "Nepovinné. Opiš kousek textu, který vidí každý návštěvník, třeba nadpis. Na velikosti písmen nezáleží. Hub hledá v prvních 64 KB stránky a text, který doplní až skript v prohlížeči, nenajde. Když text zmizí, přijde upozornění."),
    el("label", { for: "slowSeconds" }, "Pomalá odpověď je delší než (sekund)"),
    slow,
    el("span", { class: "hint", id: "slowSecondsHint" },
      "1 až 9 sekund, prázdné pole znamená 5. Dvě pomalé odpovědi po sobě jsou varování, po hodině přijde upozornění."),
    el("label", { for: "healthUrl" }, "Adresa kontroly zdraví"),
    health,
    find,
    healthStatus,
    el("span", { class: "hint", id: "healthUrlHint" }, "Nepovinné. Adresa, kde aplikace vrací JSON s polem status, třeba {\"status\":\"ok\"}."),
    el("label", { for: "siteRepo" }, "Repozitář na GitHubu"),
    repo,
    el("span", { class: "hint", id: "siteRepoHint" }, "Nepovinné, třeba muj-ucet/muj-web. Podle něj hub k webu přiřadí útratu za GitHub, když má zapnuté čtení nákladů."),
    el("label", { for: "vercelProject" }, "Projekt na Vercelu"),
    project,
    el("span", { class: "hint", id: "vercelProjectHint" }, "Nepovinné. U webu přidaného z nabídky Vercelu je vyplněný. Podle něj hub přiřadí útratu za Vercel, když má zapnuté čtení nákladů."),
    error,
    submit,
  );
  const mine = showPanel("Nastavení · " + s.name, button("Zpět na správu webů", () => showSiteList(), "link"), form);
  text.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    submit.disabled = true;
    error.textContent = "";
    const wanted = text.value.trim();
    try {
      const { active } = await changeSites({ set: s.id, expected_text: wanted, slow_seconds: slow.value ? Number(slow.value) : null, health_url: health.value.trim(), cost_repo: repo.value.trim(), vercel_project: project.value.trim() });
      if (mine === requestId) panel.close();
      siteResult(s.name + ": nastavení je uložené.");
      // Beze změny textu by se ukázal výsledek staršího měření.
      if (wanted && active && wanted !== s.expected_text) await textResult(s, wanted);
      load();
    } catch (err) {
      if (mine === requestId) error.textContent = err.message;
      else siteResult(err.message, true);
      if (err.status === 409) load();
    } finally {
      submit.disabled = false;
    }
  };
}
/** Měření běží na serveru až po odpovědi. Správce se hned dozví, jestli text opsal správně. */
async function textResult(s, wanted) {
  siteResult(s.name + ": nastavení je uložené, hledám text na stránce…");
  for (let i = 0; i < 9; i++) {
    await new Promise((done) => setTimeout(done, i ? 2500 : 700));
    const detail = await api("/v1/projects/" + encodeURIComponent(s.id)).catch(() => null);
    // Mezitím uložená jiná změna má vlastní hlášení.
    if (siteList?.items.find((x) => x.id === s.id)?.expected_text !== wanted) return;
    const state = detail?.checks.find((c) => c.check_id === "hub.web.text")?.state;
    if (state === "ok") return siteResult(s.name + ": text na stránce je, hlídám ho.");
    if (state === "fail")
      return siteResult(s.name + ": tenhle text na stránce není. Oprav ho ve Správě webů, jinak přijde upozornění.", true);
  }
  siteResult(s.name + ": text se zatím nepodařilo ověřit, stránka nejspíš neodpovídá. Zkusím to znovu do 15 minut.", true);
}

$("#siteFilter").onclick = () => {
  onlySite = null;
  renderFindings();
  $("#filters [aria-pressed=true]").focus();
};
$("#search").oninput = renderFindings;
$("#close").onclick = () => panel.close();
panel.addEventListener("close", () => {
  requestId++;
  content.replaceChildren();
});
/** Agenti připojení přes MCP. Název si volí sám agent, proto je v uvozovkách a vedle něj adresa. */
$("#access").onclick = () => {
  const input = el("input", { type: "password", autocomplete: "off", required: "" });
  const form = el(
    "form",
    { class: "edit" },
    el("label", {}, "Přístupový klíč", input),
    el("button", { class: "primary" }, "Použít klíč"),
  );
  form.onsubmit = (ev) => {
    ev.preventDefault();
    accessVersion++;
    localQuestions.clear();
    clearCosts();
    writable = false;
    accessKey = input.value.trim();
    panel.close();
    load();
  };
  const devices = el("div", { id: "devices" });
  const byKey = el("div", {}, paragraph("Klíč zůstane v paměti této stránky do jejího zavření nebo obnovení."), form);
  const agents = el("div", { class: "agents" });
  showDevices(devices, byKey);
  if (writable) showAgents(agents);
  showPanel(
    "Přístup k hubu",
    paragraph(writable ? "Můžeš zapisovat změny nálezů ve vlastní databázi." : "Používáš přístup jen pro čtení."),
    devices,
    agents,
    byKey,
    accessKey
      ? button("Zapomenout klíč", () => {
          accessKey = "";
          location.reload();
        })
      : "",
  );
};
$("#acknowledge").onclick = () => {
  if (cursor === null || more || !feed.length) return;
  feed = [];
  saveCursor(cursor);
  renderActivity();
};
$("#refresh").onclick = async () => {
  const b = $("#refresh");
  b.disabled = true;
  await load();
  b.disabled = false;
};
for (const b of document.querySelectorAll("[data-view]"))
  b.addEventListener("click", () => view(b.getAttribute("data-view")));
view(currentView, true);
load();
setInterval(load, 300000);
