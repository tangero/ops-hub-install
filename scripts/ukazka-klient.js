"use strict";
// Funguje jen na místním serveru s ukázkovými daty.
(() => {
  const panel = document.querySelector("#demo");
  const controls = Array.from(panel.querySelectorAll("button"));
  const result = panel.querySelector("[role=status]");
  const message = {
    unknown: "Výsledek chybí. Výpadek obchodu zůstává otevřený, dokud nepřijde potvrzení.",
    ok: "Obchod odpověděl HTTP 200. Otevři Změny a ověř, kdy výpadek skončil.",
    fail: "Obchod odpověděl HTTP 503. Otevři Dostupnost webu a prohlédni si historii.",
  };
  $("#access").disabled = true;
  $("#token").disabled = true;
  const say = (state, active) => {
    for (const b of controls) b.setAttribute("aria-pressed", String(b.dataset.result === state));
    result.textContent =
      state === "unknown" && !active
        ? "Chybí měření obchodu. Předchozí kontrola žádný otevřený výpadek nezanechala."
        : message[state];
  };
  controls.forEach((b) => (b.disabled = true));
  api("/v1/ukazka")
    .then(({ state, active }) => {
      if (state !== "fail") say(state, active);
      controls.forEach((b) => (b.disabled = false));
    })
    .catch(() => {
      result.textContent = "Stav obchodu se nepodařilo načíst. Obnov stránku.";
    });
  controls.forEach(
    (b) =>
      (b.onclick = async () => {
        controls.forEach((x) => (x.disabled = true));
        try {
          const answer = await api("/v1/ukazka/" + b.dataset.result, {});
          await load();
          say(answer.state, answer.active);
        } catch {
          result.textContent = "Místní ukázka neodpovídá. Zkontroluj, zda běží v terminálu.";
        } finally {
          controls.forEach((x) => (x.disabled = false));
        }
      }),
  );
  // Zástupné odkazy vedou mimo tuto ukázku. Nepouštíme ani návštěvy smyšlených webů.
  const limit = () => {
    document.querySelectorAll("a[href]").forEach((a) => {
      if (a instanceof HTMLAnchorElement && a.origin !== location.origin) {
        a.removeAttribute("href");
        a.title = "V místní ukázce je odkaz vypnutý.";
      }
    });
  };
  new MutationObserver(limit).observe(document.body, { childList: true, subtree: true });
  limit();
})();
