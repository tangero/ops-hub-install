"use strict";
const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k === "class" ? (e.className = v) : e.setAttribute(k, v);
  for (const k of kids.flat()) e.append(k instanceof Node ? k : document.createTextNode(String(k ?? "")));
  return e;
};
const STATE = {
  review: "k posouzení",
  unresolved: "otevřená hlášení",
  ok: "v pořádku",
  warn: "varování",
  fail: "problém",
  unknown: "nezjištěno",
};
const CHECK = {
  "security.alerts": "Zranitelnosti v závislostech",
  "security.triage": "Zranitelnosti k posouzení",
  "traffic.visits": "Návštěvnost",
  "web.uptime": "Dostupnost webu",
  "hub.web.text": "Očekávaný text na stránce",
  "hub.web.speed": "Pomalá odezva webu",
  "web.health": "Kontrola zdraví webu",
  "roboti.provoz": "Provoz robotů",
  "ai.roboti": "AI roboti",
  "guard.policy": "Strážce robotů",
  "domain.expires": "Konec registrace domény",
  "billing.actions": "Útrata za GitHub Actions",
  "hub.billing.cloudflare": "Útrata za Cloudflare",
  "hub.billing.vercel": "Útrata za Vercel",
  "billing.railway": "Spotřeba Railway",
  "gsc.search": "Vyhledávání Google",
  "ambersight.summary": "Nálezy v Ambersightu",
  "roboti.hlidac": "Hlídač robotů",
};
const checkName = (id) => id.startsWith("hub-job-") ? "Pravidelná úloha" : id.startsWith("hub:missing:") ? "Chybí měření " + id.slice(12) : CHECK[id] || (id.endsWith(":silent") ? "Ozývá se zdroj " + id.slice(0, -7) + "?" : id);
const dot = (state) => el("span", { class: "dot " + state, title: STATE[state] || state });

// Rozbalené vysvětlení pod řádkem webu; area null = všechno, co není v pořádku.
let openExplanation = null;
// Poslední načtený přehled, ze kterého se doplňují podrobnosti pod řádkem.
let shown = [],
  siteGroups = [];
const keyOf = (id, area) => id + "|" + (area ?? "");
function why(p, area, state, text = STATE[state]) {
  const b = el(
    "button",
    { class: "why", type: "button", "data-key": keyOf(p.id, area), "aria-expanded": "false" },
    dot(state),
    text ? el("span", { class: "word" }, text) : "",
  );
  if (!text) {
    b.setAttribute("aria-label", area + ", " + STATE[state] + ", ukázat podrobnosti");
    b.append(el("span", { class: "shortState" }, STATE[state]));
  }
  b.addEventListener("click", () => {
    openExplanation =
      openExplanation && keyOf(openExplanation.id, openExplanation.area) === b.dataset.key ? null : { id: p.id, area };
    explain(true);
  });
  return b;
}
/** Druhé tlačítko ke stejnému vysvětlení, bez tečky stavu. */
function whyLink(p, area, text) {
  const b = why(p, area, "ok", text);
  b.querySelector(".dot").remove();
  return b;
}
// Úspěšné načtení hlášení a posouzení dopadu jsou dvě různé informace.
function pending(p) {
  return p?.to_review ? "review" : p?.open_advisories ? "unresolved" : "";
}
function displayedState(c, context) {
  return c.state === "ok" && c.source === "hub-security" ? pending(context) || c.state : c.state;
}
function displayedValue(c, d) {
  if (c.source === "hub-security") {
    if (c.check_id === REVIEW) return d.to_review + " k posouzení";
    if (c.state === "ok" && d.open_advisories) return "Otevřená hlášení (" + d.open_advisories + ")";
  }
  return c.value == null ? "" : c.value + (c.unit ? " " + c.unit : "");
}
function securityAction(d) {
  return d.open_advisories
    ? button(
        "Otevřít bezpečnostní nálezy webu (" + d.open_advisories + ")",
        () => securityFor(d.project),
        "securityAction",
      )
    : "";
}
function problem(c, context = undefined) {
  const state = displayedState(c, context);
  return el(
    "div",
    { class: "problem" },
    el(
      "p",
      {},
      dot(state),
      el("strong", {}, c.title || checkName(c.check_id)),
      c.check_id === REVIEW
        ? " · při čtení hlídačem"
        : " · " + STATE[state] + (state === c.state ? " už " + ago(c.changed_at) : ""),
    ),
    el("p", {}, c.message || "Zdroj k tomu neposlal žádné vysvětlení."),
    helpFor(c.guidance),
    el(
      "div",
      { class: c.area === TRAFFIC || c.area === AI ? "columns" : "" },
      ...c.details.map((d) =>
        el(
          "div",
          { class: "item" },
          el("p", {}, el("strong", {}, safeLink(d.link, d.title))),
          ...d.lines.map((l) => el("p", {}, l)),
        ),
      ),
    ),
    c.link ? el("p", {}, safeLink(c.link, "otevřít zdroj")) : "",
  );
}
async function explain(reveal = false) {
  document.querySelectorAll("tr.explain").forEach((r) => r.remove());
  document.querySelectorAll("tr.open").forEach((r) => r.classList.remove("open"));
  document.querySelectorAll("button.why").forEach((b) => b.setAttribute("aria-expanded", "false"));
  if (!openExplanation) return;
  const now = openExplanation,
    buttons = document.querySelectorAll(`button.why[data-key="${CSS.escape(keyOf(now.id, now.area))}"]`),
    btn = buttons[0];
  // Web mohl mezitím přejít do sbalené skupiny, vysvětlení by pak viselo pod cizím řádkem.
  if (!btn || btn.closest("tr").hidden) return void (openExplanation = null);
  buttons.forEach((b) => b.setAttribute("aria-expanded", "true"));
  const row = btn.closest("tr"),
    box = el("div", { class: "in", role: "status" }, "načítám…");
  row.classList.add("open");
  row.after(el("tr", { class: "explain" }, el("td", { colspan: row.children.length }, box)));
  try {
    const d = await api("/v1/projects/" + encodeURIComponent(now.id));
    const list = d.checks
      .filter((c) => (now.area ? c.area === now.area : c.state !== "ok"))
      .sort((a, b) => RANK.indexOf(a.state) - RANK.indexOf(b.state));
    const sources = now.area === TRAFFIC && d.traffic_sources ? [sourcesTable(d.traffic_sources)] : [];
    if (now.area === AI && d.ai) sources.push(aiTable(d.ai, d.traffic_sources));
    if (now.area === SECURITY && d.open_advisories) sources.push(securityAction(d));
    const site = shown.find((p) => p.id === now.id);
    const facts = site ? rowFacts(site, now.area).filter(Boolean) : [];
    box.replaceChildren(
      facts.length ? el("p", { class: "rowFacts" }, facts.join(" · ")) : "",
      ...sources,
      ...(list.length
        ? list.map((c) => problem(c, d))
        : facts.length
          ? []
          : [now.area ? "Tato kontrola nemá aktuální výsledek." : "Přehled už neuvádí žádné aktivní varování."]),
    );
    if (reveal && box.isConnected && box.getBoundingClientRect().top > innerHeight - 140) {
      box.scrollIntoView({ block: "start" });
    }
  } catch (e) {
    box.textContent = "Vysvětlení se nepodařilo načíst: " + e.message;
  }
}
/** Na úzké obrazovce je název sloupce vidět přímo u jeho hodnoty. */
function labelColumns(table) {
  const headers = Array.from(table.querySelectorAll(":scope > thead th"), (c) => c.textContent);
  for (const row of table.querySelectorAll(":scope > tbody > tr")) {
    [...row.cells].forEach((cell, i) => {
      if (!i || !headers[i]) return;
      if ((!cell.textContent.trim() && !cell.childElementCount) || cell.textContent === "-")
        cell.classList.add("emptyCell");
      cell.dataset.label = headers[i];
      cell.replaceChildren(el("div", { class: "cellValue" }, ...cell.childNodes));
    });
  }
}
const RANK = ["fail", "warn", "unknown", "ok"];
const alertCount = (n) =>
  n
    ? el(
        "strong",
        { class: "alerts", title: "Otevřená upozornění na závažné problémy, včetně odložených" },
        n + (n === 1 ? " poplach" : n < 5 ? " poplachy" : " poplachů"),
      )
    : "";
function stateCell(p) {
  const alerts = alertCount(p.open_alerts);
  const cell = (...content) => el("td", { class: "state" }, el("div", { class: "line" }, content, alerts));
  if (!p.reporting) return cell(el("span", {}, dot("unknown"), "nic neposílá"));
  if (p.state === "ok" && pending(p)) return cell(why(p, SECURITY, pending(p)));
  if (p.state === "ok") return cell(el("span", {}, dot("ok"), STATE.ok));
  return cell(
    why(p, null, p.state),
    el(
      "span",
      { class: "reason" },
      [...new Set(p.problems.map((c) => (c.area === "web" ? "dostupnost" : c.area)))].join(", "),
    ),
  );
}
function areaCell(p, area) {
  const state = p.cells[area]?.state;
  const waiting = area === SECURITY && pending(p);
  const title = p.to_review ? "k posouzení " + p.to_review : "otevřená hlášení (" + p.open_advisories + ")";
  if (waiting && (!state || state === "ok")) return el("td", {}, why(p, area, waiting, title));
  return el(
    "td",
    // Na telefonu stačí celkový stav, úspěšná kontrola tam nezabírá místo.
    { class: !waiting && (!state || state === "ok") ? "idle" : "" },
    state ? why(p, area, state, state === "ok" ? "" : undefined) : el("span", { class: "muted" }, "-"),
    waiting ? el("div", {}, whyLink(p, area, title)) : "",
  );
}
/** Skupina webů: jeden řádek s nejhorším stavem uvnitř. Rozbalené skupiny přežijí obnovu dat. */
const openGroups = new Set();
const CONDITION = ["fail", "warn", "unknown", "silent", "review", "unresolved", "ok"];
const worst = (states) => CONDITION.find((s) => states.includes(s));
const siteCondition = (p) => (!p.reporting ? "silent" : p.state === "ok" ? pending(p) || "ok" : p.state);
function areaCondition(p, area) {
  const state = p.cells[area]?.state;
  return (area === SECURITY && (!state || state === "ok") && pending(p)) || state;
}
function toggleGroup(id, open) {
  open ? openGroups.add(id) : openGroups.delete(id);
  for (const r of document.querySelectorAll(`#matrix tr[data-member="${CSS.escape(id)}"]`))
    /** @type {HTMLElement} */ (r).hidden = !open;
  $(`#matrix button[data-group="${CSS.escape(id)}"]`)?.setAttribute("aria-expanded", String(open));
  // Vysvětlení nesmí zůstat viset pod řádkem, který už není vidět.
  if (!open && shown.some((p) => p.id === openExplanation?.id && p.group === id)) {
    openExplanation = null;
    explain();
  }
}
function groupHeadCell(g, sites) {
  const b = el(
    "button",
    { type: "button", class: "groupToggle", "data-group": g.id, "aria-expanded": String(openGroups.has(g.id)), title: g.name },
    el("span", { class: "groupName" }, g.name),
    " ",
    el("span", { class: "groupCount" }, siteNumber(sites.length)),
  );
  b.addEventListener("click", () => toggleGroup(g.id, !openGroups.has(g.id)));
  return el("td", {}, b);
}
function groupStateCell(sites) {
  const state = worst(sites.map(siteCondition));
  const names = state === "ok" ? [] : sites.filter((p) => siteCondition(p) === state).map((p) => p.name);
  return el(
    "td",
    { class: names.length ? "state named" : "state" },
    el(
      "div",
      { class: "line" },
      state === "silent" ? el("span", {}, dot("unknown"), "nic neposílá") : el("span", {}, dot(state), STATE[state]),
      names.length
        ? el("span", { class: "reason", title: names.join(", ") }, names[0] + (names.length > 1 ? " a další\u00a0" + (names.length - 1) : ""))
        : "",
      alertCount(sites.reduce((sum, p) => sum + p.open_alerts, 0)),
    ),
  );
}
function groupAreaCell(sites, area) {
  const state = worst(sites.map((p) => areaCondition(p, area)));
  if (!state) return el("td", {}, el("span", { class: "muted" }, "-"));
  const mark = dot(state);
  if (state !== "ok") return el("td", {}, el("span", {}, mark, STATE[state]));
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", STATE.ok);
  return el("td", { class: "idle" }, mark);
}
/** Součet by u webů jedné domény počítal stejné lidi víckrát, proto jen odkáže na jednotlivé weby. */
function groupMetricCell(measured) {
  return measured
    ? el("td", { class: "muted idle", title: "Za skupinu se nesčítá. Rozbal ji a uvidíš hodnoty jednotlivých webů." }, "u webů")
    : notMeasured();
}
function groupMoreCell(sites, areas) {
  const states = areas
    .map((area) => ({ area, state: worst(sites.map((p) => areaCondition(p, area))) }))
    .filter((x) => x.state);
  if (!states.length) return el("td", {}, el("span", { class: "muted" }, "-"));
  const bad = states.filter((x) => x.state !== "ok").sort((a, b) => RANK.indexOf(a.state) - RANK.indexOf(b.state));
  if (!bad.length) return el("td", { class: "moreAreas idle" }, el("span", { class: "muted" }, states.length + " v pořádku"));
  return el(
    "td",
    { class: "moreAreas", title: bad.map((x) => areaName(x.area) + " · " + STATE[x.state]).join(", ") },
    el("span", {}, dot(bad[0].state), areaName(bad[0].area) + " · " + STATE[bad[0].state]),
    bad.length > 1 ? el("span", { class: "muted" }, " a další\u00a0" + (bad.length - 1)) : "",
  );
}
const areaName = (area) => (area === "web" ? "Dostupnost" : area.charAt(0).toLocaleUpperCase("cs") + area.slice(1));

// V jednom přehledu bývají také oblasti, které se týkají jen účtu nebo jediného webu.
// Každá zůstává samostatně rozbalitelná a varování jsou nad úspěšnými kontrolami.
function moreAreasCell(p, areas, expanded) {
  const available = areas.filter((a) => p.cells[a]?.state);
  if (!available.length) return el("td", {}, el("span", { class: "muted" }, "-"));
  available.sort((a, b) => RANK.indexOf(p.cells[a].state) - RANK.indexOf(p.cells[b].state));
  const ok = available.filter((a) => p.cells[a].state === "ok");
  const buttonFor = (area) => {
    const state = p.cells[area].state;
    return why(p, area, state, areaName(area) + " · " + STATE[state]);
  };
  if (ok.length < 2) return el("td", { class: "moreAreas" }, available.map(buttonFor));

  const details = el(
    "details",
    { "data-project": p.id },
    el("summary", {}, ok.length + " v pořádku"),
    ok.map(buttonFor),
  );
  details.open = expanded || (openExplanation?.id === p.id && ok.includes(openExplanation.area));
  details.addEventListener("toggle", () => {
    if (!details.open && details.isConnected && details.querySelector('[aria-expanded="true"]')) {
      openExplanation = null;
      explain();
    }
  });
  const open = available.filter((a) => p.cells[a].state !== "ok");
  return el("td", { class: "moreAreas" + (open.length ? "" : " idle") }, open.map(buttonFor), details);
}

const safeLink = (href, text) =>
  /^https:\/\//.test(href || "") ? el("a", { href, target: "_blank", rel: "noopener noreferrer" }, text) : text;
const ago = (iso) => {
  if (!iso) return "nikdy";
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 60 ? m + " min" : m < 2880 ? Math.round(m / 60) + " h" : Math.round(m / 1440) + " d";
};

const REVIEW = "security.triage",
  SECURITY = "bezpečnost";
const TRAFFIC = "návštěvnost",
  BOTS = "roboti",
  AI = "AI roboti";
const czDay = (d) => Number(d.slice(8)) + ". " + Number(d.slice(5, 7)) + ".";
const num = (n) => n.toLocaleString("cs-CZ");
// Osa odpovídá kalendáři. Chybějící den neroztáhne dřívější část grafu ani nespojí dvě měření.
function spark(days, what = "Návštěvy", span = 0) {
  const NS = "http://www.w3.org/2000/svg",
    W = 120,
    H = 22;
  const end = Date.parse(days.at(-1).day);
  const age = (d) => (end - Date.parse(d.day)) / 86400000;
  const rows = span ? days.filter((d) => age(d) < span) : days;
  const length = age(rows[0]) + 1;
  const n = Math.max(span, length, 2),
    top = Math.max(...rows.map((d) => d.value)),
    max = Math.max(1, top);
  const svg = document.createElementNS(NS, "svg");
  const label =
    what +
    " po dnech, " +
    czDay(rows[0].day) +
    " až " +
    czDay(rows.at(-1).day) +
    ", maximum " +
    num(top) +
    (length > rows.length ? ", chybějící dny " + (length - rows.length) : "");
  for (const [k, v] of Object.entries({
    class: "spark",
    width: W,
    height: H,
    viewBox: `0 0 ${W} ${H}`,
    role: "img",
    "aria-label": label,
  }))
    svg.setAttribute(k, String(v));
  const title = document.createElementNS(NS, "title");
  title.textContent = label;
  svg.append(title);
  const parts = [];
  for (const [i, d] of rows.entries()) {
    if (!i || age(rows[i - 1]) - age(d) !== 1) parts.push([]);
    parts
      .at(-1)
      .push([((1 - age(d) / (n - 1)) * (W - 2) + 1).toFixed(1), (H - 2 - (d.value / max) * (H - 4)).toFixed(1)]);
  }
  for (const part of parts) {
    const single = part.length === 1;
    const mark = document.createElementNS(NS, single ? "circle" : "polyline");
    const attrs = single
      ? { cx: part[0][0], cy: part[0][1], r: 1.3, fill: "currentColor" }
      : {
          points: part.map((point) => point.join(",")).join(" "),
          fill: "none",
          stroke: "currentColor",
          "stroke-width": 1.5,
        };
    for (const [k, v] of Object.entries(attrs)) mark.setAttribute(k, String(v));
    svg.append(mark);
  }
  return svg;
}
const visitsUnit = (count) => (count === 1 ? "návštěva" : count >= 2 && count <= 4 ? "návštěvy" : "návštěv");
function partOfWeek(s, list) {
  // Návštěvy přivedené AI nejsou součástí žádostí robotů.
  if (s.share === null) return "";
  const total = list.reduce((sum, item) => sum + (item.share === null ? 0 : item.last7), 0);
  if (!total) return "—";
  const value = (s.last7 / total) * 100;
  if (value > 0 && value < 0.1) return "< 0,1 %";
  if (value > 99.9 && value < 100) return "> 99,9 %";
  return num(Math.round(value * 10) / 10) + " %";
}
// Vyhledávače a odkazy vždy, ostatní skupiny až po kliknutí.
const mainSources = (list) =>
  list
    .filter((s) => s.group === "search" || s.group === "referral")
    .map((s) => (s.group === "search" ? "vyhledávače " : "odkazy ") + partOfWeek(s, list))
    .join(" · ");
const coverage = (s) => (s.days_covered < 7 ? s.days_covered + " ze 7 dní" : "7 dní");
function sourcesTable(list, first = "Odkud", what = "Návštěvy", period = "") {
  const head = [first, "7 dní", "Podíl", "Změna", "30 dní"];
  return el(
    "div",
    { class: "problem sources" },
    el(
      "div",
      { class: "muted period" },
      period || "Návštěvy do " + czDay(list[0].day || list[0].days.at(-1).day) + " v časovém pásmu měření.",
    ),
    el(
      "table",
      {},
      el("thead", {}, el("tr", {}, ...head.map((h) => el("th", {}, h)))),
      el(
        "tbody",
        {},
        ...list.map((s) =>
          el(
            "tr",
            {},
            el("td", {}, s.name),
            el(
              "td",
              { class: "num", "data-days": coverage(s) },
              num(s.last7),
              s.days_covered < 7 ? el("div", { class: "muted shortPeriod" }, coverage(s)) : "",
            ),
            el("td", { class: "num" }, partOfWeek(s, list)),
            el(
              "td",
              { class: "num" },
              s.change_pct === null ? "" : (s.change_pct > 0 ? "+" : "") + s.change_pct + " %",
            ),
            el("td", {}, s.days.length > 1 ? spark(s.days, what + ", " + s.name, 30) : ""),
          ),
        ),
      ),
    ),
  );
}
/** Co si AI roboti berou, a pod tím kolik návštěv AI přivedla. Analytika bývá o den pozadu, proto datum. */
function aiTable(ai, sources) {
  const people = (sources || []).find((s) => s.group === "ai");
  return sourcesTable(
    [
      ...ai.purposes,
      ...(people
        ? [
            {
              ...people,
              name: "návštěvy z AI" + (people.days.length ? " (do " + czDay(people.days.at(-1).day) + ")" : ""),
              share: null,
            },
          ]
        : []),
    ],
    "Účel požadavků",
    "Počet",
    "Odpovědi robotům do " +
      czDay(ai.day) +
      " v UTC." +
      (people ? " Návštěvy mají vlastní období podle měření webu." : ""),
  );
}
const notMeasured = () => el("td", { class: "muted idle", title: "Neměří se" }, el("span", {}, "–"));
const percent = (n) => (n > 0 ? "+" : n < 0 ? "−" : "") + Math.abs(n) + " %";
/** Jeden řádek: číslo otevře podrobnosti, tečka se ukáže jen u stavu, který není v pořádku. */
function metricCell(p, area, value, ...rest) {
  const state = p.cells[area]?.state ?? "ok";
  const b = state === "ok" ? whyLink(p, area, value) : why(p, area, state, value);
  b.setAttribute("aria-label", areaName(area) + ": " + value + ", " + STATE[state] + ", ukázat podrobnosti");
  return el("td", { class: "metric num" }, el("div", { class: "line" }, b, rest));
}
// Barva hodnotí jen návštěvnost. U robotů není růst sám o sobě dobře ani špatně.
const change = (pct, rated = false) =>
  pct === null
    ? ""
    : el("span", { class: "changePercent" + (rated && pct ? (pct > 0 ? " up" : " down") : "") }, percent(pct));
function aiCell(p) {
  const cell = p.cells[AI];
  if (!cell) return notMeasured();
  if (!p.ai) return metricCell(p, AI, "bez dat");
  return metricCell(p, AI, num(p.ai.last7), change(p.ai.change_pct));
}
function trafficCell(p) {
  const t = p.traffic;
  if (!t) return notMeasured();
  if (!t.summary) return metricCell(p, TRAFFIC, "bez dat");
  const s = t.summary;
  return metricCell(
    p,
    TRAFFIC,
    num(s.last7),
    s.days_covered < 7 ? el("span", { class: "muted" }, coverage(s)) : "",
    change(s.change_pct, true),
    t.days.length > 1 ? spark(t.days, "Návštěvy", 30) : "",
  );
}
/** Údaje, které se nevejdou do jednoho řádku přehledu. Ukážou se nad vysvětlením kontroly. */
function rowFacts(p, area) {
  if (area === TRAFFIC && p.traffic?.summary) {
    const { summary: s, sources, provider } = p.traffic;
    return [
      czDay(s.day) + ": " + num(s.last_day) + " " + visitsUnit(s.last_day) + " · " + provider,
      sources ? mainSources(sources) : "",
    ];
  }
  if (area === AI && p.ai) {
    const people = p.traffic?.sources?.find((x) => x.group === "ai");
    return [
      num(p.ai.last7) + " odpovědí 2xx za 7 dní do " + czDay(p.ai.day) + " UTC",
      p.ai.blocked7 ? "odmítnuto " + num(p.ai.blocked7) : "",
      people
        ? "z AI " +
          num(people.last7) +
          " " +
          visitsUnit(people.last7) +
          (people.days_covered < 7 ? " (" + coverage(people) + ")" : "") +
          (people.day ? " do " + czDay(people.day) : "")
        : "",
    ];
  }
  if (area === BOTS && p.bots) {
    const { d, partial } = lastBotDay(p.bots.days);
    return [
      "Hlídač " + MODE[p.bots.mode],
      czDay(d.day) +
        (partial ? " (neúplný)" : "") +
        ": " +
        num(d.unwanted) +
        " z " +
        num(d.readers + d.useful + d.unwanted) +
        " požadavků od nežádoucích robotů",
    ];
  }
  return [];
}

// Poslední celý den; dokud žádný není, ukáže se dnešek jako neúplný.
const pragueDay = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Prague" }).format(new Date());
function lastBotDay(days) {
  const full = days.filter((d) => d.day < pragueDay()).at(-1);
  return full ? { d: full, partial: false } : { d: days.at(-1), partial: true };
}
const share = (d) => {
  const all = d.readers + d.useful + d.unwanted;
  return all ? Math.round((100 * d.unwanted) / all) : 0;
};
const MODE = { monitor: "jen navrhuje", enforce: "omezuje" };
function botsCell(p) {
  const b = p.bots;
  if (!b) return p.cells[BOTS] ? metricCell(p, BOTS, "bez dat") : notMeasured();
  const full = b.days.filter((x) => x.day < pragueDay());
  return metricCell(
    p,
    BOTS,
    share(lastBotDay(b.days).d) + " %",
    full.length > 1
      ? spark(
          full.map((x) => ({ day: x.day, value: x.unwanted })),
          "Požadavky nežádoucích robotů",
        )
      : "",
  );
}
function botsDetail(b) {
  const head = [
    "Den",
    "Čtenáři",
    "Vyhledávače a užiteční",
    "Nežádoucí roboti",
    "Podíl nežádoucích",
    "Zablokoval web",
    "Návrhů hlídače",
  ];
  return [
    el("h2", {}, "Roboti"),
    el(
      "p",
      { class: "muted" },
      "Hlídač ",
      MODE[b.mode],
      ". Požadavky, které došly až na web; co zastavil firewall, v nich není. Odhad ze vzorku.",
    ),
    el(
      "table",
      {},
      el("thead", {}, el("tr", {}, ...head.map((h) => el("th", {}, h)))),
      el(
        "tbody",
        {},
        ...b.days
          .slice(-14)
          .reverse()
          .map((d) =>
            el(
              "tr",
              {},
              el("td", {}, czDay(d.day) + (d.day === pragueDay() ? " (dnes)" : "")),
              ...[num(d.readers), num(d.useful), num(d.unwanted), share(d) + " %", num(d.blocked), num(d.proposed)].map(
                (v) => el("td", { class: "num" }, v),
              ),
            ),
          ),
      ),
    ),
  ];
}

let accessKey = "",
  accessVersion = 0;
try {
  localStorage.removeItem("opsHubToken");
} catch {}
async function api(path, body) {
  const key = accessKey,
    version = accessVersion;
  const headers = { "X-Requested-With": "XMLHttpRequest" };
  if (accessKey) headers.Authorization = "Bearer " + accessKey;
  /** @type {RequestInit} */
  const init = { headers, credentials: "same-origin", cache: "no-store", redirect: "error" };
  if (body) {
    Object.assign(headers, { "content-type": "application/json", "X-Ops-Hub": "1" });
    init.method = "POST";
    init.body = JSON.stringify(body);
  }
  let r;
  try {
    r = await fetch(path, { ...init, signal: AbortSignal.timeout(20000) });
  } catch {
    throw new Error(
      body
        ? "Nepodařilo se potvrdit zápis. Před dalším pokusem obnov stránku a ověř, zda se změna neuložila."
        : "Nepodařilo se spojit s hubem. Ověř připojení a přihlášení.",
    );
  }
  if (key !== accessKey || version !== accessVersion) throw new Error("Mezitím se změnil přístup.");
  if (r.status === 401) {
    // I zamítnutí vedlejšího dotazu ukončí celý probíhající průchod. Původní přehled se nesmí znovu ukázat.
    loadSequence++;
    accessVersion++;
    localQuestions.clear();
    clearCosts();
    writable = false;
    accessKey = "";
    $("#meta").textContent = "Pro zobrazení dat se přihlas.";
    $("#login").style.display = "flex";
    $("#passkey").hidden = true;
    $("#workspace").hidden = true;
    $("#access").hidden = true;
    $("#connectAgent").hidden = true;
    showMailbox(false);
    if ($("#inspector").open) $("#inspector").close();
    const ended = accessVersion;
    const answer = await r.json().catch(() => null);
    if (ended === accessVersion) {
      if (answer?.passkey) offerPasskey(answer);
      if (answer?.hint) $("#meta").textContent = answer.hint;
    }
    throw new Error("Pro zobrazení dat se přihlas.");
  }
  if (!r.ok) {
    const answer = await r.json().catch(() => null);
    const fallback = body ? "Zápis se nezdařil" : "Čtení se nezdařilo";
    throw Object.assign(new Error(answer?.error || fallback + " (HTTP " + r.status + ")."), { status: r.status, answer });
  }
  const result = await r.json();
  if (key !== accessKey || version !== accessVersion) throw new Error("Mezitím se změnil přístup.");
  return result;
}

$("#login").addEventListener("submit", (e) => {
  e.preventDefault();
  accessVersion++;
  localQuestions.clear();
  clearCosts();
  showMailbox(false);
  accessKey = $("#token").value.trim();
  $("#token").value = "";
  load();
});

let loaded = false,
  loadSequence = 0;
async function load() {
  const sequence = ++loadSequence;
  let overviewLoaded = false;
  try {
    const o = await api("/v1/overview");
    if (sequence !== loadSequence) return;
    overviewLoaded = true;
    $("#login").style.display = "none";
    $("#passkey").hidden = true;
    $("#workspace").hidden = false;
    $("#access").hidden = false;
    // Pomalé čtení cen nesmí zdržet zobrazení webů a provozních výstrah.
    const costs = currentView === "costs" || o.costsEnabled ? showCosts(!!o.costsEnabled) : clearCosts();
    await refreshWork(o, sequence);
    if (sequence !== loadSequence) return;
    $("#meta").textContent =
      siteNumber(o.projects.filter((p) => p.scope !== "account").length) +
      " · " +
      new Date(o.generated_at).toLocaleString("cs-CZ");
    const areas = o.areas.filter((a) => a !== TRAFFIC && a !== BOTS && a !== AI);
    const others = areas.filter((a) => a !== "web" && a !== SECURITY);
    const grouped = others.length > 1 || others.some((a) => a.length > 16);
    const columns = [...areas.filter((a) => a === SECURITY), ...(grouped ? [] : others)];
    const uptime = areas.includes("web");
    // Problémy nahoru, jinak zůstává pořadí podle důležitosti webu.
    const urgency = (p) => (p.reporting ? ["fail", "warn"].indexOf(p.state) + 1 || 3 : 3);
    shown = [...o.projects].sort((a, b) => urgency(a) - urgency(b));
    const thead = $("#matrix thead"),
      tbody = $("#matrix tbody");
    thead.replaceChildren(
      el(
        "tr",
        {},
        el("th", {}, o.projects.some((p) => p.scope === "account") ? "Web nebo účet" : "Web"),
        el("th", {}, "Stav"),
        uptime ? el("th", {}, "Dostupnost") : [],
        el("th", { title: "Návštěvy za posledních 7 dní a změna proti předchozím 7 dnům" }, "Návštěvy"),
        el("th", { title: "Odpovědi 2xx pro AI roboty za 7 dní a změna proti předchozím 7 dnům" }, "AI roboti"),
        el("th", { title: "Podíl nežádoucích robotů na provozu webu za poslední celý den" }, "Roboti"),
        ...columns.map((a) => el("th", {}, areaName(a))),
        ...(grouped ? [el("th", {}, "Další kontroly")] : []),
        el("th", {}, "Admin"),
      ),
    );
    const expanded = new Set([...tbody.querySelectorAll(".moreAreas details[open]")].map((d) => d.dataset.project));
    siteGroups = o.groups;
    const siteRow = (p, member = false) =>
      el(
        "tr",
        {
          class: (p.reporting ? "row-" + p.state : "row-unknown") + (member ? " member" : ""),
          ...(member ? { "data-member": p.group, ...(openGroups.has(p.group) ? {} : { hidden: "" }) } : {}),
        },
        el("td", {}, detailLink(p)),
        stateCell(p),
        uptime ? areaCell(p, "web") : [],
        trafficCell(p),
        aiCell(p),
        botsCell(p),
        ...columns.map((a) => areaCell(p, a)),
        ...(grouped ? [moreAreasCell(p, others, expanded.has(p.id))] : []),
        el("td", {}, p.admin_url ? safeLink(p.admin_url, "otevřít") : el("span", { class: "muted" }, "-")),
      );
    const groupRow = (g, sites) => {
      const state = worst(sites.map(siteCondition));
      return el(
        "tr",
        { class: "group row-" + (state === "silent" ? "unknown" : state) },
        groupHeadCell(g, sites),
        groupStateCell(sites),
        uptime ? groupAreaCell(sites, "web") : [],
        groupMetricCell(sites.some((p) => p.traffic)),
        groupMetricCell(sites.some((p) => p.cells[AI])),
        groupMetricCell(sites.some((p) => p.bots || p.cells[BOTS])),
        ...columns.map((a) => groupAreaCell(sites, a)),
        ...(grouped ? [groupMoreCell(sites, others)] : []),
        el("td", {}, el("span", { class: "muted" }, "-")),
      );
    };
    // Skupina stojí tam, kde by byl její nejnaléhavější web.
    const byGroup = new Map(siteGroups.map((g) => [g.id, shown.filter((p) => p.group === g.id)]));
    const focused = document.activeElement?.closest("#matrix [data-group]")?.getAttribute("data-group");
    tbody.replaceChildren(
      ...shown.flatMap((p) => {
        const sites = byGroup.get(p.group);
        if (!sites) return [siteRow(p)];
        if (sites[0] !== p) return [];
        return [groupRow(siteGroups.find((g) => g.id === p.group), sites), ...sites.map((s) => siteRow(s, true))];
      }),
    );
    if (focused) $(`#matrix [data-group="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    $("#groupLegend").hidden = !siteGroups.length;
    labelColumns($("#matrix"));
    $("#matrix").hidden = !o.projects.length;
    if (!o.projects.length) $("#meta").textContent = siteList && !siteList.file ? "Zatím nehlídám žádný web." : "Zatím žádná data. Weby se načtou do 15 minut od nasazení.";
    explain();
    $("#jobs").replaceChildren(
      "Úlohy hubu: ",
      ...o.hub_jobs.map((j) =>
        el(
          "span",
          {},
          dot(j.last_ok ? "ok" : "fail"),
          j.job + " (" + ago(j.last_run_at) + (j.last_ok ? "" : ": " + j.last_message) + ")  ",
        ),
      ),
    );
    // Pravidelná obnova jen přepíše čísla, posouvá se jen při otevření stránky.
    if (location.hash.length > 1 && currentView === "sites" && !findingRoute())
      showDetail(location.hash.slice(1), !loaded);
    loaded = true;
    await costs;
  } catch (e) {
    if (sequence !== loadSequence) return;
    if ($("#workspace").hidden) $("#meta").textContent = e.message;
    else {
      if (!overviewLoaded) {
        if (e.status === 403) clearCosts();
        else failCostsRefresh();
      }
      $("#loadError").textContent = "Přehled se nepodařilo obnovit. Zobrazené údaje mohou být starší. " + e.message;
      $("#loadError").hidden = false;
    }
  }
}

function detailLink(p) {
  const level = p.scope === "account" ? "účet" : p.tier === "weby" ? "" : "úroveň " + p.level;
  // Dlouhé jméno se v tabulce zkrátí, celé zůstává v popisku.
  const a = el("a", { href: "#" + p.id, title: p.name + (level ? " · " + level : "") }, p.name);
  // Druhý klik na stejný web adresu nezmění, takže hashchange nepřijde.
  a.addEventListener("click", (e) => {
    if (!e.metaKey && !e.ctrlKey && !e.shiftKey && location.hash === "#" + p.id) showDetail(p.id, true);
  });
  return a;
}
/** Podrobnosti jsou až pod tabulkou, po kliknutí se k nim stránka musí posunout. */
function revealDetail(box) {
  box.hidden = false;
  box.scrollIntoView({ block: "start" });
  box.focus({ preventScroll: true });
}
async function showDetail(id, reveal) {
  const box = $("#detail");
  const back = button(
    "Zpět k přehledu webů",
    () => {
      history.replaceState(null, "", location.pathname + location.search);
      box.hidden = true;
      const group = shown.find((p) => p.id === id)?.group;
      if (group && !openGroups.has(group)) toggleGroup(group, true);
      const target =
        Array.from(document.querySelectorAll("#matrix a")).find((a) => a.getAttribute("href") === "#" + id) ||
        $("#matrix-wrap");
      target.scrollIntoView({ block: "center" });
      target.focus({ preventScroll: true });
    },
    "returnSite",
  );
  let d;
  try {
    d = await api("/v1/projects/" + encodeURIComponent(id));
  } catch (e) {
    if (reveal && location.hash.slice(1) === id) {
      box.replaceChildren(back, el("p", { class: "err" }, "Podrobnosti se nepodařilo načíst. " + e.message));
      revealDetail(box);
    }
    return;
  }
  if (location.hash.slice(1) !== id) return; // mezitím se klikl jiný web
  box.replaceChildren(
    back,
    el("h2", {}, d.project.name, " ", d.project.admin_url ? safeLink(d.project.admin_url, "→ admin webu") : ""),
    securityAction(d),
    el(
      "table",
      {},
      el(
        "thead",
        {},
        el("tr", {}, ...["Kontrola", "Stav", "Hodnota", "Zpráva", "Od změny"].map((h) => el("th", {}, h))),
      ),
      el(
        "tbody",
        {},
        ...d.checks.map((c) =>
          el(
            "tr",
            {},
            el(
              "td",
              {},
              safeLink(c.link, c.title || checkName(c.check_id)),
              c.defined === 0 ? el("div", { class: "muted" }, "Bez definice monitoru") : "",
              helpFor(c.guidance),
            ),
            el("td", {}, dot(displayedState(c, d)), STATE[displayedState(c, d)]),
            el("td", {}, displayedValue(c, d)),
            el("td", {}, c.check_id === REVIEW && c.message ? "Při čtení hlídačem · " + c.message : c.message || ""),
            el("td", {}, ago(c.changed_at)),
          ),
        ),
      ),
    ),
    ...d.checks
      .filter(
        (c) =>
          (c.check_id === "guard.policy" ||
            c.check_id === "ai.roboti" ||
            c.check_id.startsWith("cf.") ||
            c.check_id.startsWith("billing.") ||
            c.check_id === "gsc.search") &&
          c.details.length,
      )
      .map((c) => problem(c, d)),
    ...(d.bots ? botsDetail(d.bots) : []),
    el("h2", {}, "Zdroje"),
    el(
      "table",
      {},
      el("thead", {}, el("tr", {}, ...["Zdroj", "Četnost", "Poslední data"].map((h) => el("th", {}, h)))),
      el(
        "tbody",
        {},
        ...d.sources.map((s) =>
          el(
            "tr",
            {},
            el("td", {}, s.title || s.source),
            el("td", {}, "každých " + s.interval_min + " min"),
            el("td", {}, "měření " + ago(s.last_sample_at || s.last_seen_at)),
          ),
        ),
      ),
    ),
  );
  box.querySelectorAll(":scope > table").forEach(labelColumns);
  if (reveal) revealDetail(box);
  else box.hidden = false;
}

window.addEventListener("hashchange", () => {
  if (findingRoute()) {
    openFromDigest();
    return;
  }
  if (location.hash.length > 1) {
    view("sites");
    showDetail(location.hash.slice(1), true);
  } else $("#detail").hidden = true;
});
