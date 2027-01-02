// Přidání webů: nabídka z Cloudflare a Vercelu a vlastní seznam adres. Ve všech druzích hubu stejné. Ukládá až tlačítko Přidat.
const PROBE_BATCH = 5; // stejně jako src/cf/discover.ts
const FROM = { Workers: "Worker", Pages: "Pages", Vercel: "Vercel", doména: "doména v Cloudflare" };

/** Počká na první měření jediného přidaného webu a ohlásí ho. */
async function firstResult(id, active) {
  const name = siteList.items.find((s) => s.id === id)?.name ?? id;
  if (!active) return siteResult(name + " je uložený, hlídat se začne do 15 minut.");
  siteResult(name + " je přidaný, měřím ho…");
  // Měření běží na serveru až po odpovědi a trvá nejvýš dvakrát 10 sekund.
  for (let i = 0; i < 9; i++) {
    await load();
    // Web mohl správce během měření zase odebrat, jeho potvrzení nepřepisujeme.
    if (!siteList?.items.some((s) => s.id === id)) return;
    if (shown.find((p) => p.id === id)?.cells.web) break;
    await new Promise((done) => setTimeout(done, 2500));
  }
  const cell = shown.find((p) => p.id === id)?.cells.web,
    site = siteList?.items.find((s) => s.id === id);
  siteResult(
    cell
      ? name + " hlídám. První výsledek: " + STATE[cell.state] + "."
      : name + " je přidaný. Výsledek měření se ukáže do 15 minut.",
    cell?.state === "fail",
    site ? button("Nastavit, co dalšího hlídat", () => showSiteRules(site)) : null,
  );
}

function hiddenText({ watched, paused, retired }) {
  const parts = [
    watched && "už hlídané: " + watched,
    paused && "pozastavené: " + paused + " (obnovíš je ve Správě webů)",
    retired && "trvale odebrané: " + retired + " (chceš-li je zpět, napiš adresu ručně)",
  ].filter(Boolean);
  return parts.length ? "Nenabízím " + parts.join(", ") + "." : "";
}

// Stejný odkaz jako v návodu, shodu hlídá test.
const CF_KEY_LINK =
  "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22account_analytics%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22page%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22analytics%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22ssl_and_certificates%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=Ops%20hub";
const GUIDE_LINK = "https://github.com/tangero/ops-hub-install/blob/main/NAVOD.md#hledání-webů";
const newTab = (href, text) => el("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);

/** Postup připojení účtu. Klíče patří jen do nastavení Workeru, stránka je nepřijímá. */
function connectSteps(service, terminal, first, again) {
  const code = (text) => el("code", {}, text);
  const settings = () =>
    el("li", {}, "V Cloudflare otevři ", newTab("https://dash.cloudflare.com/?to=/:account/workers-and-pages", "Workers & Pages"),
      ", vyber svůj hub a jdi do Settings → Variables and Secrets.");
  const cloudflare = [
    el("li", {}, newTab(CF_KEY_LINK, "Vytvoř klíč jen pro čtení"), ". Oprávnění jsou předvyplněná. Máš-li víc účtů, vyber jen ten, na kterém běží hub."),
    settings(),
    el("li", {}, "Přidej hodnotu typu Secret se jménem ", code("CF_TOKEN"), ", vlož klíč a potvrď nasazení."),
  ];
  const vercel = [
    el("li", {}, "Ve Vercelu založ ", newTab("https://vercel.com/dashboard/integrations/console", "vlastní integraci"),
      ". Do Redirect URL zadej ", code(location.origin), " a dej jí jediné oprávnění: Project pro čtení."),
    el("li", {}, "Nainstaluj ji do svého týmu. Vercel pak otevře hub, z adresy toho okna si opiš ", code("configurationId"), " (začíná icfg_)."),
    settings(),
    el("li", {}, "Přidej ", code("VERCEL_CLIENT_ID"), " a ", code("VERCEL_INSTALLATION"), " (opsané icfg_…) jako text a ",
      code("VERCEL_CLIENT_SECRET"), " jako Secret. Potvrď nasazení."),
  ];
  const box = /** @type {HTMLDetailsElement} */ (
    el(
      "details",
      { class: "connectAccount" },
      el("summary", {}, "Připojit " + service),
      terminal
        ? paragraph("Hub máš nainstalovaný z terminálu. Klíče ulož příkazem podle návodu a změnu nasaď přes npm run vydat.")
        : el("ol", {}, service === "Cloudflare" ? cloudflare : vercel),
      el("p", { class: "hint" }, "Klíč nevkládej na tuhle stránku. ", newTab(GUIDE_LINK, "Podrobný postup v návodu")),
      button("Mám hotovo, hledat znovu", again),
    )
  );
  // Většina uživatelů začíná s weby v Cloudflare, nováček proto vidí postup rovnou.
  box.open = first && service === "Cloudflare";
  return box;
}

/** Bez jediného webu nabídne přidání sám, typicky po prvním přihlášení. Jen jednou za otevření stránky a nikdy přes jiné okno. */
let welcomed = false;
function welcome() {
  if (welcomed || !writable || !siteList || siteList.file || siteList.items.length || siteList.paused?.length || panel.open) return;
  welcomed = true;
  view("sites");
  showAddSites(true);
}

/** `kept` přenáší rozepsané adresy a ruční výběr do opakovaného hledání. */
async function showAddSites(first = false, /** @type {{ text: string, choice: Map<string, boolean> } | null} */ kept = null) {
  const status = el("p", { role: "status", id: "findStatus" }, first && !kept ? "Zjišťuji, které účty máš připojené…" : "Hledám weby ve tvých účtech…"),
    found = el("ul", { id: "foundSites" }),
    notes = el("div", {}),
    error = el("p", { class: "err", role: "alert" }),
    input = el("textarea", {
      id: "newSites", rows: "3", placeholder: "example.com", autocomplete: "off", autocapitalize: "none", spellcheck: "false",
      "aria-describedby": "newSitesHint",
    }),
    submit = el("button", { class: "primary" }, "Přidat");
  const typed = () => [...new Set(input.value.split(/[,;]?\s+|[,;]$/).filter(Boolean))];
  /** @type {{ url: string, send: unknown, box: HTMLInputElement, note: HTMLElement, trial: boolean, touched: boolean }[]} */
  const rows = [];
  const choice = new Map(kept?.choice);
  input.value = kept?.text ?? "";
  const again = () => showAddSites(first, { text: input.value, choice });
  let saving = false;
  const recount = () => {
    const n = rows.filter((r) => r.box.checked).length + typed().length;
    submit.textContent = n > 1 ? "Přidat vybrané (" + n + ")" : "Přidat";
    submit.disabled = saving || !n;
  };
  const form = el(
    "form",
    { class: "edit", id: "addSites" },
    // Okno zakrývá stránku, pokyn odebrat jednorázový kód proto nesmí zůstat jen pod ním.
    first && !$("#codeDone").hidden ? paragraph($("#codeDone").textContent) : "",
    first ? paragraph("Vyber weby, které má hub hlídat. Ověří, jestli odpovídají, a když některý přestane, ukáže to v přehledu.") : "",
    status, found, notes,
    el("label", { for: "newSites" }, "Další adresy"),
    input,
    el("span", { class: "hint", id: "newSitesHint" }, "Každou na nový řádek. Hodí se pro weby, které běží jinde nebo je seznam neukázal."),
    error, submit,
  );
  input.oninput = recount;
  recount();
  const mine = showPanel(first ? "Vítej, začneme tvými weby" : "Přidat web nebo službu", form);
  const open = () => mine === requestId;

  form.onsubmit = async (e) => {
    e.preventDefault();
    const add = [...rows.filter((r) => r.box.checked).map((r) => r.send), ...typed()];
    saving = true;
    recount();
    error.textContent = "";
    try {
      const { id, ids, skipped = [], active } = await changeSites({ add: add.length === 1 ? add[0] : add });
      if (open()) panel.close();
      if (!ids || ids.length === 1) return await firstResult(id, active);
      siteResult(
        "Přidané weby: " + ids.length + ". První výsledky se ukážou do 15 minut. Co dalšího u nich hlídat, nastavíš ve Správě webů." +
          (skipped.length ? " V hubu už byly: " + skipped.join(", ") + "." : ""),
      );
      await load();
    } catch (err) {
      if (open()) error.textContent = err.message;
      else siteResult(err.message, true);
      if (err.status === 409) load();
    } finally {
      saving = false;
      recount();
    }
  };

  let offer;
  try {
    // Okno otevřené samo do účtů nesahá, hledá se až po kliknutí.
    offer = await api("/v1/sites/find", first && !kept ? { check: true } : {});
  } catch (err) {
    if (!open()) return;
    status.textContent = err.status ? err.message : "Seznam webů se nepodařilo načíst. Vlož adresy ručně, nebo to zkus znovu.";
    notes.replaceChildren(
      button("Hledat znovu", again),
      ...(err.answer?.missing ?? []).map((service) => connectSteps(service, err.answer.terminal, first, again)),
    );
    return;
  }
  if (!open()) return;
  notes.replaceChildren(
    ...offer.problems.map((p) => el("p", { class: "err" }, p)),
    hiddenText(offer.hidden) ? el("p", { class: "hint" }, hiddenText(offer.hidden)) : "",
    ...offer.missing.map((service) => connectSteps(service, offer.terminal, first, again)),
  );
  if (offer.missing.length === 2) {
    status.textContent = "Zatím není připojený žádný účet, ve kterém bych weby hledal. Připoj ho podle postupu, nebo vlož adresy ručně.";
    return;
  }
  if (first && !kept) {
    status.textContent = "Weby umím najít v připojeném účtu, nebo vlož adresy ručně.";
    notes.prepend(button("Najít moje weby", again));
    return;
  }
  if (!offer.items.length) {
    status.textContent = offer.problems.length ? "Žádný další web jsem nenašel, seznam ale není úplný." : "Žádný další web jsem nenašel.";
    return;
  }
  for (const item of offer.items) {
    const box = /** @type {HTMLInputElement} */ (el("input", { type: "checkbox" })),
      note = el("span", { class: "hint" }, "zkouším…");
    // Projekt a repozitář zná jen Vercel, hub je uloží rovnou k webu.
    const { url, vercel_project, cost_repo } = item;
    const row = { url, send: vercel_project || cost_repo ? { url, vercel_project, cost_repo } : url, box, note, trial: item.trial, touched: false };
    if (choice.has(item.url)) {
      box.checked = choice.get(item.url) === true;
      row.touched = true;
    }
    box.onchange = () => {
      row.touched = true;
      choice.set(item.url, box.checked);
      recount();
    };
    rows.push(row);
    found.append(
      el("li", {}, el("label", {}, box, el("span", {}, el("strong", {}, item.name), " ", muted(FROM[item.from] + (item.vercel_project ? " · projekt " + item.vercel_project : "") + (item.trial ? " · zkušební adresa" : ""))), note)),
    );
  }
  recount();
  for (let i = 0; i < rows.length; i += PROBE_BATCH) {
    status.textContent = "Nalezené adresy: " + rows.length + ". Zkouším, které odpovídají (" + i + " hotovo)…";
    const batch = rows.slice(i, i + PROBE_BATCH);
    const results = await api("/v1/sites/probe", { urls: batch.map((r) => r.url) }).then((r) => r.results, () => []);
    if (!open()) return;
    for (const row of batch) {
      const r = results.find((x) => x.url === row.url);
      row.note.textContent = !r ? "nepodařilo se vyzkoušet" : r.state === "ok" ? "odpovídá" : r.message;
      if (r?.state === "ok" && !row.trial && !row.touched) row.box.checked = true;
    }
    recount();
  }
  status.textContent = "Nalezené adresy: " + rows.length + ". Zaškrtnuté odpovídají, zkušební jsem nechal na tobě. Vyber, co má hub hlídat.";
}
$("#openAdd").onclick = () => showAddSites();
