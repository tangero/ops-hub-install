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
  const cell = shown.find((p) => p.id === id)?.cells.web;
  siteResult(
    cell
      ? name + " hlídám. První výsledek: " + STATE[cell.state] + "."
      : name + " je přidaný. Výsledek měření se ukáže do 15 minut.",
    cell?.state === "fail",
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

async function showAddSites() {
  const status = el("p", { role: "status", id: "findStatus" }, "Hledám weby ve tvých účtech…"),
    found = el("ul", { id: "foundSites" }),
    notes = el("div", {}),
    error = el("p", { class: "err", role: "alert" }),
    input = el("textarea", {
      id: "newSites", rows: "3", placeholder: "example.com", autocomplete: "off", autocapitalize: "none", spellcheck: "false",
      "aria-describedby": "newSitesHint",
    }),
    submit = el("button", { class: "primary" }, "Přidat");
  const typed = () => [...new Set(input.value.split(/[,;]?\s+|[,;]$/).filter(Boolean))];
  /** @type {{ url: string, box: HTMLInputElement, note: HTMLElement, trial: boolean, touched: boolean }[]} */
  const rows = [];
  let saving = false;
  const recount = () => {
    const n = rows.filter((r) => r.box.checked).length + typed().length;
    submit.textContent = n > 1 ? "Přidat vybrané (" + n + ")" : "Přidat";
    submit.disabled = saving || !n;
  };
  const form = el(
    "form",
    { class: "edit", id: "addSites" },
    status, found, notes,
    el("label", { for: "newSites" }, "Další adresy"),
    input,
    el("span", { class: "hint", id: "newSitesHint" }, "Každou na nový řádek. Hodí se pro weby, které běží jinde nebo je seznam neukázal."),
    error, submit,
  );
  input.oninput = recount;
  recount();
  const mine = showPanel("Přidat web nebo službu", form);
  const open = () => mine === requestId;

  form.onsubmit = async (e) => {
    e.preventDefault();
    const add = [...rows.filter((r) => r.box.checked).map((r) => r.url), ...typed()];
    saving = true;
    recount();
    error.textContent = "";
    try {
      const { id, ids, skipped = [], active } = await changeSites({ add: add.length === 1 ? add[0] : add });
      if (open()) panel.close();
      if (!ids || ids.length === 1) return await firstResult(id, active);
      siteResult(
        "Přidané weby: " + ids.length + ". První výsledky se ukážou do 15 minut." +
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
    offer = await api("/v1/sites/find", {});
  } catch (err) {
    if (open()) status.textContent = err.status ? err.message : "Seznam webů se nepodařilo načíst. Vlož adresy ručně, nebo to zkus znovu.";
    return;
  }
  if (!open()) return;
  notes.replaceChildren(
    ...offer.problems.map((p) => el("p", { class: "err" }, p)),
    hiddenText(offer.hidden) ? el("p", { class: "hint" }, hiddenText(offer.hidden)) : "",
    offer.missing.length ? el("p", { class: "hint" }, offer.missing.join(" a ") + " zatím není připojený. Postup je v návodu, oddíl Hledání webů.") : "",
  );
  if (!offer.items.length) {
    status.textContent = offer.problems.length ? "Žádný další web jsem nenašel, seznam ale není úplný." : "Žádný další web jsem nenašel.";
    return;
  }
  for (const item of offer.items) {
    const box = /** @type {HTMLInputElement} */ (el("input", { type: "checkbox" })),
      note = el("span", { class: "hint" }, "zkouším…");
    const row = { url: item.url, box, note, trial: item.trial, touched: false };
    box.onchange = () => {
      row.touched = true;
      recount();
    };
    rows.push(row);
    found.append(
      el("li", {}, el("label", {}, box, el("span", {}, el("strong", {}, item.name), " ", muted(FROM[item.from] + (item.trial ? " · zkušební adresa" : ""))), note)),
    );
  }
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
