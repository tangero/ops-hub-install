// Přihlášení přes passkey. Používá ho jen kopie z tlačítka, ostatní instalace mají klíč nebo Cloudflare Access.
const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const toB64 = (buffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function passkeyApi(path, body) {
  const r = await fetch("/v1/passkey" + path, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { "content-type": "application/json", "X-Ops-Hub": "1", ...(accessKey ? { Authorization: "Bearer " + accessKey } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  }).catch(() => {
    throw new Error("Nepodařilo se spojit s hubem. Ověř připojení a zkus to znovu.");
  });
  const answer = await r.json().catch(() => null);
  if (!r.ok) throw new Error(answer?.error || "Hub odpověděl chybou (HTTP " + r.status + ").");
  return answer;
}

/** Chyby prohlížeče jsou anglicky a zrušení uživatelem od vypršení času rozlišit nejde. */
function passkeyError(e) {
  if (e?.name === "NotAllowedError") return "Potvrzení se nedokončilo. Zkus to znovu.";
  if (e?.name === "InvalidStateError") return "Tohle zařízení už passkey k hubu má. Přihlas se s ní.";
  if (e?.name === "SecurityError") return "Passkey na téhle adrese vytvořit nejde. Otevři hub přes https://.";
  if (e?.name === "NotSupportedError") return "Tohle zařízení neumí vytvořit passkey.";
  return e?.message || "Přihlášení se nezdařilo.";
}
const needPasskeys = () => {
  if (!window.PublicKeyCredential) throw new Error("Tenhle prohlížeč passkey neumí. Otevři hub v aktuálním Chromu, Safari, Edge nebo Firefoxu.");
};

/** Bez kódu přidá další zařízení ten, kdo už je přihlášený. */
async function createPasskey(code) {
  needPasskeys();
  const { challenge, host, known } = await passkeyApi("/challenge", { purpose: "create", code });
  const made = /** @type {PublicKeyCredential | null} */ (
    await navigator.credentials.create({
      publicKey: {
        challenge: fromB64(challenge),
        rp: { id: host, name: "Ops hub" },
        user: { id: new TextEncoder().encode("ops-hub"), name: "Ops hub", displayName: "Ops hub" },
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
        ],
        excludeCredentials: known.map((id) => ({ type: "public-key", id: fromB64(id) })),
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        timeout: 120000,
      },
    })
  );
  const r = /** @type {AuthenticatorAttestationResponse} */ (made?.response);
  const publicKey = r?.getPublicKey?.();
  if (!made || !publicKey) throw new Error("Prohlížeč passkey nevytvořil. Zkus jiný.");
  const device = /iPhone|iPad|Android|Windows|Mac|Linux/.exec(navigator.userAgent)?.[0] ?? "Zařízení";
  await passkeyApi("/register", {
    code,
    id: made.id,
    alg: r.getPublicKeyAlgorithm(),
    publicKey: toB64(publicKey),
    clientData: toB64(r.clientDataJSON),
    authData: toB64(r.getAuthenticatorData()),
    name: device,
  });
}

async function usePasskey() {
  needPasskeys();
  const { challenge, host } = await passkeyApi("/challenge", { purpose: "login" });
  const got = /** @type {PublicKeyCredential | null} */ (
    await navigator.credentials.get({
      publicKey: { challenge: fromB64(challenge), rpId: host, userVerification: "required", timeout: 120000 },
    })
  );
  if (!got) throw new Error("Přihlášení se nedokončilo.");
  const r = /** @type {AuthenticatorAssertionResponse} */ (got.response);
  await passkeyApi("/login", {
    id: got.id,
    clientData: toB64(r.clientDataJSON),
    authData: toB64(r.authenticatorData),
    signature: toB64(r.signature),
  });
}

/** Spustí krok, během něj zamkne tlačítko a výsledek ukáže v `result`. */
async function passkeyStep(b, result, step) {
  b.disabled = true;
  result.hidden = true;
  try {
    await step();
    return true;
  } catch (e) {
    result.textContent = passkeyError(e);
    result.hidden = false;
    return false;
  } finally {
    b.disabled = false;
  }
}

/** Podle odpovědi hubu nabídne přihlášení, nebo první nastavení. */
function offerPasskey({ passkey, key }) {
  $("#passkey").hidden = !passkey.ready && !passkey.setup;
  $("#passkeyLogin").hidden = !passkey.ready;
  $("#passkeySetup").hidden = passkey.ready;
  $("#otherDevice").hidden = !passkey.setup;
  $("#login").style.display = key ? "flex" : "none";
  $("#meta").textContent = passkey.hint || (passkey.ready || key ? "Pro zobrazení dat se přihlas." : "Hub běží. Zbývá vytvořit přihlášení.");
}
function signedIn() {
  accessVersion++;
  accessKey = "";
  localQuestions.clear();
  load();
}
$("#usePasskey").addEventListener("click", async () => {
  if (await passkeyStep($("#usePasskey"), $("#passkeyResult"), usePasskey)) signedIn();
});
$("#otherDevice").addEventListener("click", () => {
  $("#passkeySetup").hidden = false;
  $("#otherDevice").hidden = true;
  $("#ownerCode").focus();
});
$("#passkeySetup").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#ownerCode");
  if (!(await passkeyStep($("#passkeySetup .primary"), $("#passkeyResult"), () => createPasskey(input.value.trim())))) return;
  input.value = "";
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
  box.replaceChildren(
    el("h3", {}, "Passkey"),
    state.items.length ? el("ul", {}, state.items.map(row)) : el("p", {}, "Zatím žádná."),
    el("p", {}, add, " ", state.session ? out : ""),
    result,
  );
}
