// Práce s passkey v prohlížeči. Používá ji hlavní stránka i souhlas s připojením agenta.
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
    headers: { "content-type": "application/json", "X-Ops-Hub": "1", ...(typeof accessKey === "string" && accessKey ? { Authorization: "Bearer " + accessKey } : {}) },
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
async function createPasskey(code, recovery = false) {
  needPasskeys();
  const { challenge, host, known, confirm } = await passkeyApi("/challenge", { purpose: "create", code, recovery });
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
  const proof = await assertion(host, confirm, made.rawId);
  await passkeyApi("/register", {
    code, recovery, confirm: proof,
    id: made.id,
    alg: r.getPublicKeyAlgorithm(),
    publicKey: toB64(publicKey),
    clientData: toB64(r.clientDataJSON),
    authData: toB64(r.getAuthenticatorData()),
    name: device,
  });
}

async function assertion(host, challenge, only) {
  const got = /** @type {PublicKeyCredential | null} */ (
    await navigator.credentials.get({
      publicKey: { challenge: fromB64(challenge), rpId: host, userVerification: "required", timeout: 120000,
        ...(only ? { allowCredentials: [{ type: "public-key", id: only }] } : {}) },
    })
  );
  if (!got) throw new Error("Přihlášení se nedokončilo.");
  const r = /** @type {AuthenticatorAssertionResponse} */ (got.response);
  return {
    id: got.id,
    clientData: toB64(r.clientDataJSON),
    authData: toB64(r.authenticatorData),
    signature: toB64(r.signature),
  };
}

async function usePasskey() {
  needPasskeys();
  const { challenge, host } = await passkeyApi("/challenge", { purpose: "login" });
  await passkeyApi("/login", await assertion(host, challenge, undefined));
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
