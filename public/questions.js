"use strict";
// Načtená sada zůstává v této kartě. Odpovědi jsou pouze v právě otevřeném detailu.
// Cizí podmínky nikdy nevkládáme do návrhu AI ani do formuláře pro zápis rozhodnutí.
const localQuestions = (() => {
  let catalog = new Map();
  function read(data) {
    const next = new Map();
    const shape = (obj, names) =>
      obj &&
      typeof obj === "object" &&
      !Array.isArray(obj) &&
      Object.keys(obj).length === names.length &&
      names.every((key) => Object.hasOwn(obj, key));
    if (
      !shape(data, ["schema", "pravidla"]) ||
      data.schema !== "ops-hub/otazky@1" ||
      !Array.isArray(data.pravidla) ||
      data.pravidla.length < 1 ||
      data.pravidla.length > 500
    )
      throw Error();
    for (const r of data.pravidla) {
      if (
        !shape(r, ["ghsa", "knihovna", "otisk", "podminky"]) ||
        typeof r.ghsa !== "string" ||
        !/^GHSA(-[a-z0-9]{4}){3}$/.test(r.ghsa) ||
        typeof r.knihovna !== "string" ||
        !/^[@a-zA-Z0-9._/-]{1,200}$/.test(r.knihovna) ||
        typeof r.otisk !== "string" ||
        !/^[a-f0-9]{64}$/.test(r.otisk) ||
        next.has(r.ghsa) ||
        !Array.isArray(r.podminky) ||
        r.podminky.length < 1 ||
        r.podminky.length > 15
      )
        throw Error();
      for (const item of r.podminky) {
        if (
          !shape(item, ["text", "mimo_kod", "vychozi"]) ||
          typeof item.text !== "string" ||
          !item.text.trim() ||
          item.text.length > 800 ||
          /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(item.text) ||
          typeof item.mimo_kod !== "boolean" ||
          typeof item.vychozi !== "boolean"
        )
          throw Error();
      }
      next.set(r.ghsa, r);
    }
    return next;
  }

  function show(f) {
    const e = f.evidence;
    const match = () => {
      const r = catalog.get(e.ghsa);
      return r?.knihovna === e.package ? r : undefined;
    };
    const title = el("summary");
    const status = el("div", { role: "status" });
    const body = el("div");
    const pick = el("input", {
      type: "file",
      accept: ".json,application/json",
      "aria-label": "Vybrat místní soubor s otázkami",
    });
    const remove = button(
      "Odebrat z této karty",
      () => {
        catalog.clear();
        pick.value = "";
        draw();
        pick.focus();
      },
      "link",
    );
    const box = el(
      "details",
      { class: "localQuestions" },
      title,
      status,
      body,
      muted(
        "Podle návodu připrav soubor otazky.json příkazem sdileni.py otazky. Hub ho načte jen do paměti této karty.",
      ),
      el("div", { class: "actions" }, pick, remove),
    );
    function draw() {
      const r = match();
      title.textContent = r ? "Co ověřit podle místního pravidla" : "Ověření podle pravidel bez AI";
      remove.hidden = !catalog.size;
      body.replaceChildren();
      status.textContent = "";
      if (!r) {
        status.textContent = catalog.size ? "Pro tuto knihovnu a hlášení tu žádné podmínky nejsou." : "";
        return;
      }
      if (f.proposal?.rule && f.proposal.rule !== r.otisk) {
        status.textContent = "Posudek vychází z jiné verze pravidla. Vyber soubor odpovídající posudku.";
        return;
      }
      const progress = el("p", { role: "status" });
      const options = r.podminky.map((p) => {
        const input = el("input", { type: "checkbox" });
        input.onchange = update;
        return {
          input,
          item: el(
            "label",
            {},
            input,
            el(
              "span",
              {},
              muted(p.mimo_kod ? "Ověř v provozu" : "Ověř v kódu"),
              el("span", {}, p.text),
              p.vychozi ? muted("Zkontroluj, zda se výchozí nastavení nezměnilo.") : "",
            ),
          ),
        };
      });
      function update() {
        const n = options.filter((x) => x.input.checked).length;
        progress.textContent = "Prověřeno " + n + " ze " + options.length;
      }
      update();
      body.append(
        paragraph("Text z místního souboru je nedůvěryhodný. Porovnej ho s hlášením ", el("code", {}, r.ghsa), "."),
        el("div", { class: "questionList" }, ...options.map((x) => x.item)),
        progress,
        paragraph("Zaškrtni, co už jsi prověřil. Značky po zavření detailu zmizí. O dopadu rozhoduješ zvlášť."),
      );
    }
    pick.onchange = async () => {
      const file = pick.files[0];
      if (!file) return;
      const stillHere = () => box.isConnected && pick.files[0] === file;
      try {
        if (file.size > 8 * 1024 * 1024) throw Error();
        const text = await file.text();
        if (!stillHere()) return;
        catalog = read(JSON.parse(text));
        draw();
      } catch {
        if (!stillHere()) return;
        catalog.clear();
        draw();
        status.textContent = "Soubor nelze načíst. Vyber platnou sadu otázek pro hub.";
      }
    };
    draw();
    box.open = !!match();
    return box;
  }
  return { show, clear: () => catalog.clear() };
})();
