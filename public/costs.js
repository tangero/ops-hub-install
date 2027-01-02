"use strict";

const costSetup = {
  Cloudflare:
    "Pro čtení cen nastav CF_BILLING_ACCOUNT a samostatný klíč CF_BILLING_TOKEN s právem Billing Read. Rozhraní je dostupné jen pro některé účty. Pro odhad podle vlastních cen lze použít měření účtu Cloudflare.",
  Vercel: "Nastav ID týmu VERCEL_BILLING_TEAM a klíč VERCEL_BILLING_TOKEN s přístupem k vyúčtování tohoto týmu.",
  GitHub:
    "Nastav GITHUB_BILLING_ACCOUNT ve tvaru user/jmeno nebo org/jmeno a čtecí klíč GITHUB_BILLING_TOKEN. Pro osobní účet stačí Plan, pro organizaci Administration.",
};
const costStates = {
  off: "Nepřipojeno",
  setup: "Chybí nastavení",
  waiting: "Čeká na data",
  partial: "Jen část výpisu",
  stale: "Starší údaje",
  error: "Chyba čtení",
};
const costDate = (value) =>
  new Date(value).toLocaleDateString("cs-CZ", { timeZone: "UTC", day: "numeric", month: "numeric" });
const costMoney = new Intl.NumberFormat("cs-CZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function costValue(value) {
  if (value == null) return "—";
  if (value && Math.abs(value) < 0.005) return value > 0 ? "< 0,01" : "> −0,01";
  return costMoney.format(value);
}
const COST_COLUMNS = ["Dosud", "Odhad za měsíc", "Minulý měsíc"];
/** Růst zvýrazníme od jednoho dolaru a pětiny, menší výkyvy jsou běžné. */
const costGrows = (entry) => entry.change >= 1 && entry.change >= 0.2 * (entry.projected - entry.change);
function costChange(entry) {
  if (entry.change == null || Math.abs(entry.change) < 0.005) return "";
  const grows = costGrows(entry);
  return el(
    "span",
    { class: grows ? "costChange costRise" : "costChange", title: "Odhad proti minulému měsíci v USD" },
    (entry.change > 0 ? "+" : "−") + costValue(Math.abs(entry.change)),
  );
}
const COST_PROJECTS = { GitHub: "Podle repozitářů", Vercel: "Podle projektů" };
function costList(provider, title, parts) {
  if (!parts?.length) return [];
  return [
    el("h3", {}, title),
    el("ul", { "aria-label": title + " · " + provider }, parts.map((part) => costRow(part, false))),
  ];
}
/** Nejdřív to, co roste. Produkty jen tam, kde projekty nejde srovnat, jinak by se tatáž útrata objevila dvakrát. */
function costGrowth(providers) {
  const rising = providers
    .flatMap((p) => ((p.projects?.some((x) => x.change != null) ? p.projects : p.items) ?? []).filter(costGrows).map((part) => ({ ...part, provider: p.name })))
    .sort((a, b) => b.change - a.change)
    .slice(0, 5);
  if (!rising.length) return "";
  return el(
    "div",
    { class: "costGrowth" },
    el("strong", {}, "Nejvíc roste"),
    el("span", { class: "muted" }, " odhad za měsíc proti minulému, USD"),
    el("ul", {}, rising.map((part) => el("li", {}, part.provider + " · " + part.name + " ", costChange(part)))),
  );
}
/** Odhad, skutečnost a minulý měsíc se nesčítají dohromady. Bez odhadu platí vyšší částka, začátkem měsíce tedy minulá. */
const UNWATCHED_KINDS = ["odhad za měsíc", "dosud tento měsíc", "minulý měsíc"];
function unwatchedCost({ amount, projected, previous }) {
  if (projected != null) return { kind: 0, value: projected };
  return (previous ?? 0) > (amount ?? 0) ? { kind: 2, value: previous } : { kind: 1, value: amount ?? 0 };
}
/** Útrata za něco, co v seznamu webů není, se jinak snadno přehlédne. */
function costUnwatched(providers) {
  const paid = providers
    .flatMap((p) => (p.projects ?? []).filter((part) => part.site === null).map((part) => ({ name: p.name + " · " + part.name, ...unwatchedCost(part) })))
    .filter((part) => part.value >= 0.005)
    .sort((a, b) => b.value - a.value);
  if (!paid.length) return "";
  const sums = UNWATCHED_KINDS.map((label, kind) => ({ label, value: paid.reduce((s, part) => s + (part.kind === kind ? part.value : 0), 0) })).filter((s) => s.value);
  const listed = paid.filter((part) => part.value >= 1).slice(0, 10);
  const rest = paid.length - listed.length;
  return el(
    "div",
    { class: "costGrowth", id: "costUnwatched" },
    el("strong", {}, "Placené projekty, které v hubu nejsou"),
    el("span", { class: "muted" }, " " + sums.map((s) => s.label + " " + costValue(s.value) + " USD").join(" · ")),
    el(
      "ul",
      {},
      listed.map((part) =>
        el(
          "li",
          {},
          part.name + " ",
          el("span", { class: "costChange costRise" }, costValue(part.value)),
          sums.length > 1 ? el("span", { class: "muted" }, " " + UNWATCHED_KINDS[part.kind]) : "",
        ),
      ),
      rest ? el("li", { class: "muted" }, (listed.length ? "a další " : "drobné projekty: ") + rest) : "",
    ),
    el("p", { class: "muted" }, "Ověř, zda je ještě potřebuješ. Nepoužívaný repozitář archivuj nebo v něm vypni Actions, používaný web přidej do hubu. Web přidaný jen doménou hub podle jména projektu poznat nemusí, pak nemusíš dělat nic."),
  );
}
function costRow(entry, summary) {
  const values = [entry.amount, entry.projected, (summary ? entry.previous?.amount : entry.previous) ?? null];
  const cells = values.map((value, i) =>
    el(
      "span",
      { class: "costNumber" },
      el("span", { class: "costLabel" }, COST_COLUMNS[i]),
      costValue(value),
      i === 1 ? costChange(entry) : "",
    ),
  );
  if (!summary)
    return el(
      "li",
      { class: "costGrid" },
      el(
        "span",
        {},
        entry.name,
        entry.site === null ? el("span", { class: "costTag costUnwatched" }, "Není v hubu") : "",
        entry.site && entry.site !== entry.name ? el("span", { class: "muted" }, " · " + entry.site) : "",
      ),
      cells,
    );
  const known = entry.amount != null;
  const stamp = known ? "K " + costDate(entry.asOf || entry.measuredAt) : costStates[entry.state];
  const warning = ["stale", "partial", "error", "setup"].includes(entry.state);
  const status = known && warning ? costStates[entry.state] + " · " + stamp : stamp;
  const title = el(
    "span",
    { class: "costName" },
    el("strong", {}, entry.name),
    entry.model ? el("span", { class: "costTag" }, "Vlastní ceny") : "",
    el("span", { class: warning ? "costWarning" : "muted" }, status),
  );
  const body = el("div", { class: "costDetail" });
  if (entry.state === "stale" || entry.state === "error") {
    const button = el("button", { type: "button", class: "link" }, "Otevřít Měření");
    button.addEventListener("click", () => view("health"));
    body.append(
      el(
        "p",
        { class: "costWarning" },
        known ? "Chybí čerstvé údaje. Zobrazená částka pochází z předchozího čtení. " : "Cenu se nepodařilo načíst. ",
        button,
      ),
    );
  }
  if (known) {
    if (entry.charges) {
      const { gross, discount } = entry.charges;
      const line = (label, value) =>
        el("div", {}, el("dt", {}, label), el("dd", {}, costValue(value).replace(/^-/, "−") + " USD"));
      body.append(
        el(
          "dl",
          { class: "costCharges", "aria-label": "Vyúčtování GitHubu za dosavadní část měsíce" },
          line("Hrubá částka", gross),
          line("Slevy", discount ? -discount : 0),
          line("K účtování", entry.amount),
        ),
      );
    } else if (entry.name === "GitHub") {
      body.append(el("p", { class: "muted" }, "Rozpis hrubé částky a slev není dostupný."));
    }
    body.append(
      el("p", {}, entry.basis),
      el(
        "p",
        { class: "muted" },
        "Načteno " +
          new Date(entry.measuredAt).toLocaleString("cs-CZ", { dateStyle: "short", timeStyle: "short" }) +
          " · konec měsíce " +
          costDate(entry.through) +
          (entry.projected == null && !warning && entry.name !== "GitHub" ? " · na odhad potřebujeme aspoň jeden den dat." : ""),
      ),
    );
  } else if (entry.state === "waiting") {
    body.append(
      el(
        "p",
        {},
        "Zatím nemáme pro tento měsíc vykázané položky. Nemusíš nic dělat, hub je načte při dalším denním čtení.",
      ),
    );
  } else {
    body.append(
      el("p", {}, costSetup[entry.name]),
      el(
        "p",
        { class: "muted" },
        "Klíč patří do tajných hodnot Workeru. Postup najdeš v instalačním návodu v části Náklady na služby.",
      ),
    );
  }
  body.append(
    ...costList(entry.name, COST_PROJECTS[entry.name], entry.projects),
    ...costList(entry.name, "Podle produktů", entry.items),
  );
  if (known && !entry.model && entry.name === "Cloudflare")
    body.append(el("p", { class: "muted" }, "Cloudflare ve výpisu neuvádí, který Worker útratu způsobil."));
  return el("details", { "data-provider": entry.name }, el("summary", { class: "costGrid" }, title, cells), body);
}

let costRequest = 0;
let costSnapshot = null;
function clearCosts() {
  costRequest++;
  costSnapshot = null;
  $("#costs").removeAttribute("aria-busy");
  $("#costStrip").replaceChildren();
  $("#costStrip").hidden = true;
  $("#costRows").replaceChildren();
  $("#costRows").hidden = true;
  $("#costStatus").textContent = "";
  $("#costTitle").textContent = "Náklady na služby";
}

const shortMoney = new Intl.NumberFormat("cs-CZ", { notation: "compact", maximumFractionDigits: 0 });
function stripValue(n) {
  if (n == null) return "—";
  if (Math.abs(n) >= 10_000)
    return shortMoney.format(n).replaceAll(/\s/g, "").replace("tis.", "k").replace("mil.", "M");
  if (Math.abs(n) >= 100) return n.toFixed(0);
  return costValue(n).replaceAll(" ", "").replace("−", "-");
}
/** Stejné měřítko v celém pásu. Šrafovaná část je přírůstek do konce měsíce.
 * Účty bez částky nesmí dostat ani nulový sloupec, ani odhad. */
function costStrip(providers) {
  const strip = document.createDocumentFragment();
  if (providers.every((p) => p.state === "off")) return strip;
  const amounts = providers.filter((p) => p.state === "ok" && p.amount != null && p.amount >= 0);
  const maximum = Math.max(0, ...amounts.flatMap((p) => [p.amount, p.projected ?? 0]));
  const mixed = providers.some((p) => p.period !== providers[0].period);
  const width = (v) => (maximum > 0 ? (Math.max(0, v) / maximum) * 100 + "%" : "0");
  const key = el("span", { class: "stripKey" }, "USD · dosud → odhad");
  strip.append(key);
  for (const [i, p] of providers.entries()) {
    const known = p.amount != null;
    const limited = p.state === "stale" || p.state === "partial";
    const amount = (p.model ? "≈ " : "") + costValue(p.amount);
    const forecast = costValue(p.projected);
    const description = known
      ? `${amount} USD k ${costDate(p.asOf || p.measuredAt)}${limited ? " " + costStates[p.state] + "." : ""}` +
        (p.projected == null ? " Odhad chybí." : ` Odhad na celý měsíc ${forecast} USD.`)
      : costStates[p.state];
    const label = p.name + " · " + p.period + ". " + description + " Otevřít rozpis.";
    // Při delších částkách použij i na počítači krátký zápis. V popisku a rozpisu zůstanou původní hodnoty.
    const long = amount.length + forecast.length > 16;
    const button = el(
      "button",
      { type: "button", "aria-label": label, title: label, "data-provider": p.name },
      el(
        "span",
        { class: "stripName" },
        p.name + (mixed ? " · " + Number(p.period.slice(-2)) + "." : ""),
        known ? el("span", { class: "stripUnit" }, " $") : "",
      ),
      known
        ? el(
            "span",
            { class: "stripAmount" + (limited ? " costWarning" : "") + (long ? " stripLong" : "") },
            limited ? (p.state === "partial" ? "Část " : "Starší ") : "",
            el(
              "span",
              { class: "stripFull" },
              amount,
              limited ? "" : el("span", { class: "stripForecast" }, " → " + forecast),
            ),
            el(
              "span",
              { class: "stripShort" },
              (p.model ? "≈" : "") + stripValue(p.amount),
              limited ? "" : el("span", { class: "stripForecast" }, "→" + stripValue(p.projected)),
            ),
          )
        : el(
            "span",
            { class: p.state === "error" || p.state === "setup" ? "costWarning" : "muted" },
            costStates[p.state],
          ),
    );
    if (known && !limited && p.amount >= 0 && maximum > 0) {
      const bar = el("span", { class: "stripBar", "aria-hidden": "true" });
      bar.style.setProperty("--spent", width(p.amount));
      bar.style.setProperty("--expected", width(Math.max(p.amount, p.projected ?? 0)));
      button.append(bar);
    }
    button.addEventListener("click", () => {
      view("costs");
      const row = $("#costRows").querySelectorAll("details")[i];
      row.open = true;
      row.querySelector("summary").focus();
    });
    strip.append(button);
  }
  return strip;
}

/** Stav čtenáře zachytíme až při dokončení dotazu. Během čekání mohl přepnout účet. */
function renderCosts(providers) {
  const box = $("#costRows"),
    strip = $("#costStrip");
  const open = new Set(Array.from(box.querySelectorAll("details[open]"), (row) => row.getAttribute("data-provider")));
  const focus = document.activeElement;
  const provider = focus?.closest("[data-provider]")?.getAttribute("data-provider");
  const inStrip = strip.contains(focus),
    inRows = box.contains(focus);
  const period = providers[0].period;
  const same = providers.every((p) => p.period === period);
  const header = el(
    "div",
    { class: "costGrid costHead", "aria-hidden": "true" },
    el("span", {}, "Účet"),
    ...COST_COLUMNS.map((name) => el("span", {}, name)),
  );
  const rows = providers.map((p) => {
    const row = costRow(p, true);
    if (!same) row.querySelector("strong").append(" · " + p.period);
    row.open = open.has(p.name);
    return row;
  });
  const buttons = costStrip(providers);
  $("#costTitle").textContent = same
    ? "Náklady za " +
      new Date(period + "-01").toLocaleDateString("cs-CZ", { month: "long", year: "numeric", timeZone: "UTC" })
    : "Náklady na služby";
  box.replaceChildren(costUnwatched(providers), costGrowth(providers), header, ...rows);
  box.hidden = false;
  strip.replaceChildren(buttons);
  strip.hidden = !strip.childElementCount;
  if (provider && (inRows || inStrip)) {
    const index = providers.findIndex((p) => p.name === provider);
    const row = rows[index];
    const target = inStrip
      ? strip.querySelectorAll("button")[index]
      : (focus.tagName === "BUTTON" && row?.querySelector("button")) || row?.querySelector("summary");
    target?.focus({ preventScroll: true });
  }
}

/** Bez připojených účtů se stránka zeptá až po otevření záložky. */
async function showCosts(expectStrip = !$("#costStrip").hidden) {
  const strip = $("#costStrip"),
    status = $("#costStatus");
  if (!expectStrip && costSnapshot?.some((p) => p.state !== "off")) clearCosts();
  const request = ++costRequest;
  $("#costs").setAttribute("aria-busy", "true");
  if (!costSnapshot) status.textContent = "Načítám náklady…";
  if (expectStrip && strip.hidden) {
    strip.replaceChildren(el("span", { class: "stripMessage muted" }, "Načítám náklady…"));
    strip.hidden = false;
  }
  try {
    const { providers } = await api("/v1/costs");
    if (request !== costRequest) return;
    renderCosts(providers);
    costSnapshot = providers;
    status.textContent = providers.every((p) => p.state === "off")
      ? "Vyber účet a podívej se, jak ho připojit. Ceny se po připojení zobrazí v USD."
      : "Částky v USD za služby vykázané poskytovatelem nebo oceněné podle vlastních sazeb.";
  } catch (error) {
    if (request !== costRequest) return;
    if (error.status === 403) clearCosts();
    failCostsRefresh(expectStrip && error.status !== 403);
  } finally {
    if (request === costRequest) $("#costs").removeAttribute("aria-busy");
  }
}

// Selhat může i hlavní přehled, dřív než se hub zeptá na ceny.
// Pozdní odpověď předchozího čtení pak nesmí znovu ukázat odhad.
function failCostsRefresh(expectStrip = !$("#costStrip").hidden) {
  const strip = $("#costStrip"),
    status = $("#costStatus");
  costRequest++;
  $("#costs").removeAttribute("aria-busy");
  status.textContent = "Náklady se nepodařilo načíst. Zkus přehled obnovit.";
  if (costSnapshot) {
    renderCosts(
      costSnapshot.map((p) =>
        p.amount == null
          ? p
          : {
              ...p,
              state: "stale",
              projected: null,
              change: undefined,
              items: p.items?.map((item) => ({ ...item, projected: null, change: undefined })),
              projects: p.projects?.map((item) => ({ ...item, projected: null, change: undefined })),
            },
      ),
    );
  } else if (expectStrip) {
    strip.replaceChildren(el("span", { class: "stripMessage costWarning" }, "Čtení nákladů selhalo."));
    strip.hidden = false;
  }
}
