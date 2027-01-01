// Skupiny webů: přejmenování, přesun, vyjmutí a založení. Mění jen podobu přehledu, ne weby ani jejich měření.
const groupName = (id) => siteGroups.find((g) => g.id === id)?.name;
const groupableSites = () =>
  shown.filter((p) => p.scope !== "account").sort((a, b) => a.name.localeCompare(b.name, "cs"));

async function changeGroups(change) {
  const result = await api("/v1/groups", change);
  siteGroups = result.groups;
  for (const s of result.sites) Object.assign(shown.find((p) => p.id === s.id) ?? {}, s);
  load();
}

function showGroups(message = "") {
  const row = (p) => {
    const move = button("Přesunout", () => showMove(p));
    move.setAttribute("aria-label", "Přesunout " + p.name);
    return el("li", {}, p.name, move);
  };
  const sites = groupableSites();
  const list = (id) => el("ul", { class: "siteRows" }, sites.filter((p) => p.group === id).map(row));
  const create = button("Nová skupina", () => showNewGroup());
  create.id = "newGroup";
  const alone = sites.some((p) => !p.group);
  showPanel(
    "Skupiny webů",
    el("p", { class: "saved", role: "status" }, message),
    paragraph("Weby jedné skupiny jsou v přehledu pod sebou a mají stejnou barvu. Upozornění chodí dál za každý web zvlášť."),
    create,
    ...siteGroups.flatMap((g) => {
      const rename = button("Přejmenovat", () => showRename(g));
      rename.setAttribute("aria-label", "Přejmenovat " + g.name);
      return [el("div", { class: "groupHead" }, heading(g.name), rename), list(g.id)];
    }),
    ...(alone ? [el("div", { class: "groupHead" }, heading("Samostatné weby")), list(null)] : []),
  );
}

/** Formulář jedné změny. `change` vrací tělo zápisu, nebo null, když se nic nemění. */
function groupForm(title, fields, label, change, done) {
  const error = el("p", { class: "err", role: "alert" }),
    submit = el("button", { class: "primary" }, label);
  const form = el("form", { class: "edit" }, fields, error, submit);
  const mine = showPanel(title, button("Zpět na skupiny", () => showGroups(), "link"), form);
  form.querySelector("input, select").focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const body = change();
    if (!body) return showGroups();
    submit.disabled = true;
    error.textContent = "";
    try {
      await changeGroups(body);
      if (mine === requestId) showGroups(done());
    } catch (err) {
      error.textContent = err.message;
      if (err.status === 404) load();
    } finally {
      submit.disabled = false;
    }
  };
}
const nameInput = (value = "") =>
  el("input", { id: "groupName", required: "", maxlength: "60", autocomplete: "off", value });

function showRename(g) {
  const input = nameInput(g.name);
  groupForm(
    "Přejmenovat skupinu",
    [el("label", { for: "groupName" }, "Jméno skupiny"), input],
    "Uložit",
    () => (input.value.trim() === g.name ? null : { rename: g.id, name: input.value }),
    () => "Skupina se teď jmenuje " + groupName(g.id) + ".",
  );
}

function showMove(p) {
  const option = (value, text) => el("option", { value }, text);
  const select = el(
    "select",
    { id: "moveTo" },
    option("", "Samostatně, bez skupiny"),
    siteGroups.map((g) => option("g:" + g.id, "Skupina " + g.name)),
    // Návrat k automatice má smysl jen po ruční změně.
    p.group_manual ? option("auto", "Automaticky podle hlavní domény") : [],
  );
  const from = p.group,
    fromName = groupName(from),
    now = from ? "g:" + from : "";
  select.value = now;
  groupForm(
    "Přesunout " + p.name,
    [
      el("label", { for: "moveTo" }, "Kam web patří"),
      select,
      button("Založit s ním novou skupinu", () => showNewGroup(p.id), "link"),
    ],
    "Uložit",
    // „Samostatně“ se ukládá vždy. Zařazení, které teď není vidět, by web po návratu druhého zase spojilo.
    () =>
      now && select.value === now ? null : select.value === "auto" ? { auto: p.id } : { move: p.id, to: select.value.slice(2) || null },
    () => {
      const to = groupName(shown.find((x) => x.id === p.id)?.group);
      return (
        p.name + (to ? " patří do skupiny " + to + "." : " je samostatně.") +
        (fromName && !groupName(from) ? " Skupina " + fromName + " se už neukazuje, zbyl v ní jediný web." : "")
      );
    },
  );
}

function showNewGroup(first = "") {
  const input = nameInput();
  const rows = groupableSites().map((p) => {
    const box = /** @type {HTMLInputElement} */ (el("input", { type: "checkbox", value: p.id }));
    box.checked = p.id === first;
    const now = groupName(p.group);
    return { box, li: el("li", {}, el("label", {}, box, el("span", {}, p.name, now ? muted("teď ve skupině " + now) : ""))) };
  });
  groupForm(
    "Nová skupina",
    [
      el("label", { for: "groupName" }, "Jméno skupiny"),
      input,
      el("fieldset", {}, el("legend", {}, "Vyber aspoň dva weby"), el("ul", { id: "groupSites" }, rows.map((r) => r.li))),
    ],
    "Založit skupinu",
    () => ({ create: input.value, projects: rows.filter((r) => r.box.checked).map((r) => r.box.value) }),
    () => "Skupina " + input.value.trim() + " je založená.",
  );
}
$("#editGroups").onclick = () => showGroups();
