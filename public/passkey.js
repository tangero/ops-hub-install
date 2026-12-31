// Přihlášení přes passkey. Používá ho jen kopie z tlačítka, ostatní instalace mají klíč nebo Cloudflare Access.
/** Podle odpovědi hubu nabídne přihlášení, nebo první nastavení. */
function offerPasskey({ passkey, key }) {
  $("#passkey").hidden = false;
  $("#passkeyLogin").hidden = !passkey.ready;
  $("#passkeySetupPanel").hidden = passkey.ready;
  $("#passkeySetup").hidden = !passkey.setup;
  $("#otherDevice").hidden = false;
  $("#codeDone").hidden = true;
  $("#ownerCode").value = "";
  $("#passkeyTitle").textContent = passkey.recovery ? "Přístup z dalšího zařízení nebo obnova" : "Vytvoř si přihlášení";
  $("#codeLabel").textContent = passkey.recovery ? "Jednorázový kód pro obnovu" : "Jednorázový instalační kód";
  $("#codeName").textContent = passkey.recovery ? "RECOVERY_CODE" : "SETUP_CODE";
  $("#codeGuide").open = !passkey.setup;
  $("#setupGuide").hidden = !!passkey.recovery;
  $("#recoveryGuide").hidden = !passkey.recovery;
  $("#confirmRecovery").hidden = !passkey.recovery;
  $("#replaceDevices").required = !!passkey.recovery;
  $("#replaceDevices").checked = false;
  $("#login").style.display = key ? "flex" : "none";
  $("#meta").textContent = passkey.hint || (passkey.ready || key ? "Pro zobrazení dat se přihlas." : "Hub běží. Zbývá vytvořit přihlášení.");
}
function signedIn() {
  accessVersion++;
  accessKey = "";
  localQuestions.clear();
  clearCosts();
  load();
}
$("#usePasskey").addEventListener("click", async () => {
  if (await passkeyStep($("#usePasskey"), $("#passkeyResult"), usePasskey)) signedIn();
});
$("#otherDevice").addEventListener("click", () => {
  $("#passkeySetupPanel").hidden = false;
  $("#otherDevice").hidden = true;
  if (!$("#passkeySetup").hidden) $("#ownerCode").focus();
});
$("#passkeySetup").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#ownerCode");
  const recovery = $("#replaceDevices").required;
  if (recovery && !$("#replaceDevices").checked) return;
  const code = input.value.trim();
  input.value = "";
  if (!(await passkeyStep($("#passkeySetup .primary"), $("#passkeyResult"), () => createPasskey(code, recovery)))) return;
  $("#codeDone").textContent = "Přihlášení je ověřené. V nastavení Workeru v Cloudflare teď odeber použitý " +
    (recovery ? "RECOVERY_CODE." : "SETUP_CODE.");
  $("#codeDone").hidden = false;
  signedIn();
});

/** Seznam zařízení ve Správě přístupu. Kdo je přihlášený přes passkey, klíč nepotřebuje a `byKey` se skryje. */
async function showDevices(box, byKey) {
  const result = el("p", { class: "err", role: "alert", hidden: "" });
  const out = button("Odhlásit", async () => {
    if (await passkeyStep(out, result, () => passkeyApi("/logout", {}))) location.reload();
  });
  let state;
  try {
    state = await api("/v1/passkey");
  } catch (e) {
    // Ostatní instalace passkey nemají. Při jiné chybě musí jít aspoň odhlásit.
    if (e.status !== 404 && e.status !== 405)
      box.replaceChildren(el("p", { class: "err" }, "Zařízení se nepodařilo načíst. " + e.message), out, result);
    return;
  }
  byKey.hidden = state.session;
  if (!state.items) return;
  const day = (at) => new Date(at).toLocaleDateString("cs-CZ");
  const row = (p) => {
    const label = `${p.name}, přidáno ${day(p.created_at)}` + (p.last_used_at ? `, naposledy ${day(p.last_used_at)}` : "");
    if (p.current || state.items.length < 2) return el("li", {}, label + (p.current ? " (tohle přihlášení)" : ""));
    let sure = false;
    const remove = button("Odebrat", async () => {
      if (!sure) {
        sure = true;
        remove.textContent = "Opravdu odebrat?";
        return;
      }
      if (await passkeyStep(remove, result, () => passkeyApi("/remove", { id: p.id }))) showDevices(box, byKey);
    });
    return el("li", {}, label + " ", remove);
  };
  const add = button("Přidat passkey na tomhle zařízení", async () => {
    if (await passkeyStep(add, result, () => createPasskey())) showDevices(box, byKey);
  });
  const all = button("Odhlásit všechna zařízení", async () => {
    if (all.dataset.confirm !== "ano") {
      all.dataset.confirm = "ano";
      all.textContent = "Opravdu odhlásit všechna zařízení?";
      return;
    }
    if (await passkeyStep(all, result, () => passkeyApi("/logout-all", {}))) location.reload();
  });
  box.replaceChildren(
    el("h3", {}, "Passkey"),
    state.items.length ? el("ul", {}, state.items.map(row)) : el("p", {}, "Zatím žádná."),
    el("p", {}, add, " ", state.session ? out : "", " ", state.session ? all : ""),
    result,
  );
}
