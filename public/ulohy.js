// Pravidelné úlohy: záloha nebo cron na konci zavolá tajnou adresu. Hub ji ukáže jen jednou, potom zná pouze její otisk.
const JOB_STATE = { ok: "hlásí se včas", unknown: "čeká na první ohlášení", fail: "neozvala se včas" };

/** @param {{ message?: string, error?: string }} [note] */
async function showJobs(note = {}) {
  const shownPanel = showPanel("Pravidelné úlohy", paragraph("Načítám úlohy…"));
  let state;
  try {
    state = await api("/v1/jobs");
  } catch (e) {
    if (shownPanel === requestId)
      showPanel("Pravidelné úlohy", el("p", { class: "err", role: "alert" }, "Úlohy se nepodařilo načíst. " + e.message), button("Zkusit znovu", () => showJobs()));
    return;
  }
  if (shownPanel === requestId) renderJobs(state, note);
}

/** @param {{ items: any[] }} state @param {{ message?: string, error?: string }} [note] */
function renderJobs(state, note = {}) {
  const row = (j) => {
    const li = el("li", {});
    const change = async (body, done) => {
      const mine = requestId;
      for (const b of li.querySelectorAll("button")) b.disabled = true;
      try {
        done(await api("/v1/jobs", body), mine === requestId);
      } catch (e) {
        if (mine === requestId) showJobs({ error: e.message });
        else siteResult(e.message, true);
      }
    };
    /** Obojí zneplatní adresu, kterou úloha právě volá, proto druhé potvrzení. */
    const twice = (label, sureLabel, run) => {
      const ask = button(label, () => {
        const sure = button(sureLabel, run);
        ask.replaceWith(sure);
        sure.focus();
      });
      ask.setAttribute("aria-label", label + ", " + j.name);
      return ask;
    };
    li.append(
      el(
        "span",
        { class: "jobInfo" },
        el("strong", {}, j.name),
        " · " + j.site,
        el("span", { class: "hint" }, dot(j.state), JOB_STATE[j.state] + " · " + j.every + " · " + (j.last_seen_at ? "naposledy " + when(j.last_seen_at) : "zatím se neozvala")),
        j.valid ? "" : el("span", { class: "err" }, "Adresa po obnově databáze neplatí. Vyměň ji a novou vlož do úlohy."),
      ),
      el(
        "span",
        { class: "actions" },
        twice("Vyměnit adresu", "Opravdu vyměnit? Stará přestane platit", () => change({ rotate: j.id }, (r) => showAddress(r, "Nová adresa, " + j.name, r.items.find((x) => x.id === r.id)?.last_seen_at))),
        twice("Zrušit", "Opravdu zrušit hlídání?", () =>
          change({ remove: j.id }, (r, open) => {
            const message = "Úlohu " + j.name + " už nehlídám. Volání adresy z ní můžeš odstranit.";
            if (open) renderJobs(r, { message });
            else siteResult(message);
            load();
          }),
        ),
      ),
    );
    return li;
  };
  const create = button("Přidat úlohu", () => showNewJob(), "primary");
  create.id = "newJob";
  showPanel(
    "Pravidelné úlohy",
    el("p", { class: "saved", role: "status" }, note.message ?? ""),
    note.error ? el("p", { class: "err", role: "alert" }, note.error) : "",
    paragraph("Hub pohlídá zálohu nebo jinou naplánovanou úlohu, kterou zvenku není vidět. Úloha na konci zavolá svou adresu. Když se neozve dvojnásobek nastaveného intervalu, přijde upozornění."),
    create,
    state.items.length ? el("ul", { class: "siteRows", id: "jobList" }, state.items.map(row)) : paragraph("Zatím žádná úloha."),
  );
}

function showNewJob() {
  const sites = groupableSites();
  const site = el("select", { id: "jobSite" }, sites.map((p) => el("option", { value: p.id }, p.name)));
  const name = el("input", { id: "jobName", required: "", maxlength: "60", autocomplete: "off", placeholder: "Noční záloha databáze" });
  const count = el("input", { id: "jobCount", type: "number", required: "", min: "1", max: "527040", step: "1", value: "1" });
  const unit = el("select", { id: "jobUnit", "aria-label": "Jednotka intervalu" },
    [["1440", "dní"], ["60", "hodin"], ["1", "minut"]].map(([value, text]) => el("option", { value }, text)));
  const error = el("p", { class: "err", role: "alert" }),
    submit = el("button", { class: "primary" }, "Vytvořit adresu");
  const form = el(
    "form",
    { class: "edit", id: "jobForm" },
    el("label", { for: "jobSite" }, "Ke kterému webu úloha patří"),
    site,
    el("label", { for: "jobName" }, "Název úlohy"),
    name,
    el("label", { for: "jobCount" }, "Jak často běží: jednou za"),
    el("div", { class: "jobEvery" }, count, unit),
    el("span", { class: "hint" }, "Nejméně 15 minut. U úlohy, která běží jednou denně, přijde upozornění po dvou dnech bez ohlášení."),
    error,
    submit,
  );
  const mine = showPanel("Přidat pravidelnou úlohu", button("Zpět na úlohy", () => showJobs(), "link"), form);
  name.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    submit.disabled = true;
    error.textContent = "";
    try {
      const result = await api("/v1/jobs", { add: name.value, project: site.value, interval_min: Number(count.value) * Number(unit.value) });
      if (mine === requestId) showAddress(result, "Adresa úlohy " + name.value.trim());
      // Zavřené okno adresu už neukáže, správce ji musí vytvořit znovu.
      else siteResult("Úloha " + name.value.trim() + " je založená. Adresu získáš v Pravidelných úlohách volbou Vyměnit adresu.");
      load();
    } catch (err) {
      if (mine === requestId) error.textContent = err.message;
      else siteResult(err.message, true);
    } finally {
      submit.disabled = false;
    }
  };
}

/** Adresa zmizí ze stránky se zavřením okna. `before` je poslední ohlášení v okamžiku výměny, novou adresu nedokládá. */
function showAddress(result, title, before = null) {
  const status = el("p", { role: "status" });
  const check = button("Ověřit, že se ohlásila", async () => {
    check.disabled = true;
    try {
      const { items } = await api("/v1/jobs");
      const seen = items.find((j) => j.id === result.id)?.last_seen_at;
      const arrived = seen && seen !== before;
      status.className = arrived ? "saved" : "";
      status.textContent = arrived
        ? "Úloha se ohlásila " + when(seen) + "."
        : before
          ? "Nové ohlášení tu zatím není. Hub zapisuje nejvýš jedno za 5 minut, spusť příkaz a zkus to za chvíli znovu."
          : "Hub zatím žádné ohlášení nemá. Spusť příkaz a zkus to znovu.";
    } catch (e) {
      status.className = "err";
      status.textContent = e.message;
    } finally {
      check.disabled = false;
    }
  });
  const command = `curl -fsS -m 20 --retry 3 -o /dev/null -X POST '${result.address}'`;
  showPanel(
    title,
    el("p", { class: "agentWarning" }, "Adresu teď zkopíruj, znovu ji hub neukáže. Kdo ji zná, může ohlásit doběhnutí úlohy, nic jiného s ní nejde. Neposílej ji do chatu ani do veřejného repozitáře."),
    result.access
      ? el("p", { class: "agentWarning" }, "Hub chrání Cloudflare Access. Ohlášení projde, až bude bez přihlášení dostupná cesta /v1/ping/*. Pokud výjimku už máš, nemusíš dělat nic.")
      : "",
    copyBox("Adresa", result.address),
    copyBox("Příkaz na konec úlohy", command),
    paragraph("V cronu ho připoj za úlohu přes &&, aby se ohlásil jen úspěšný běh: ", el("code", {}, "0 3 * * * /cesta/zaloha.sh && curl …")),
    paragraph("Jednou příkaz spusť ručně. Ověříš tím, že adresa funguje, a hub přestane čekat na první ohlášení."),
    el("div", { class: "actions" }, check, button("Zpět na úlohy", () => showJobs())),
    status,
  );
}
$("#editJobs").onclick = () => showJobs();
