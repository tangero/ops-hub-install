// Souhlas s připojením agenta. Všechny údaje o aplikaci jsou cizí text, na stránku jdou jen přes textContent.
export {};
const $ = (s) => /** @type {any} */ (document.querySelector(s));
const query = location.search.slice(1);
let key = "";

async function send(path, body) {
  const r = await fetch("/v1/agents/" + path, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { "content-type": "application/json", "X-Ops-Hub": "1", ...(key ? { Authorization: "Bearer " + key } : {}) },
    body: JSON.stringify({ query, ...body }),
    signal: AbortSignal.timeout(20000),
  }).catch(() => {
    throw new Error("Nepodařilo se spojit s hubem. Obnov stránku a zkus to znovu.");
  });
  const answer = await r.json().catch(() => null);
  if (r.status === 401) {
    signIn(answer);
    return null;
  }
  if (!r.ok || !answer) throw new Error(answer?.error || "Hub odpověděl chybou (HTTP " + r.status + ").");
  return answer;
}
function fail(e) {
  $("#error").textContent = e?.message || "Něco se nepovedlo.";
}

function signIn(answer) {
  const known = answer?.passkey || answer?.key;
  $("#consent").hidden = true;
  $("#signin").hidden = !known;
  $("#passkey").hidden = !answer?.passkey;
  $("#keyForm").hidden = !answer?.key;
  $("#status").textContent = known
    ? "Nejdřív se přihlas jako správce hubu. Kdo o připojení žádá, uvidíš potom."
    : "Tohle přihlášení nepatří správci hubu, agenta proto připojit nemůže.";
  if (key) fail(new Error("Klíč neplatí."));
  key = "";
}

function choice(box, { id, title }, name, checked, disabled = false, note = "") {
  const label = document.createElement("label"),
    input = document.createElement("input");
  Object.assign(input, { type: "checkbox", name, value: id, checked, disabled });
  label.append(input, " " + title);
  if (note) {
    const hint = document.createElement("span");
    hint.className = "hint";
    hint.textContent = note;
    label.append(hint);
  }
  box.append(label);
}

async function show() {
  $("#error").textContent = "";
  const r = await send("request", {});
  if (!r) return;
  $("#status").textContent = "";
  $("#signin").hidden = true;
  $("#name").textContent = "„" + r.name + "“";
  $("#host").textContent = r.local ? "tento počítač (" + r.host + ")" : r.host;
  $("#client").textContent = r.client ? "popis zveřejněný na " + r.client : "neověřená, název si zvolila sama";
  $("#local").hidden = !r.local;
  $("#days").textContent = r.days;
  for (const old of document.querySelectorAll("#scopes label, #sites label")) old.remove();
  for (const s of r.scopes)
    choice($("#scopes"), s, "scope", s.checked, s.required, s.asked && !s.checked ? "Aplikace o to žádá. Povol to, jen když to potřebuješ." : "");
  for (const p of r.sites) choice($("#sites"), { id: p.id, title: p.name }, "site", false);
  $("#consent").hidden = false;
}

async function finish(body) {
  $("#error").textContent = "";
  $("#approve").disabled = $("#deny").disabled = true;
  try {
    const r = await send("approve", body);
    if (!r) return;
    $("#consent").hidden = true;
    $("#status").textContent = "Hotovo, vracím tě do aplikace. Když se nic nestane, vrať se do ní sám.";
    location.replace(r.redirect);
  } catch (e) {
    fail(e);
  } finally {
    $("#approve").disabled = $("#deny").disabled = false;
  }
}

const picked = (name) => [...document.querySelectorAll(`input[name=${name}]:checked`)].map((i) => /** @type {any} */ (i).value);
for (const radio of document.querySelectorAll("input[name=sites]"))
  radio.addEventListener("change", () => ($("#sites").hidden = picked("sites")[0] !== "some"));
$("#consent").addEventListener("submit", (e) => {
  e.preventDefault();
  finish({ scopes: picked("scope"), projects: picked("sites")[0] === "some" ? picked("site") : "*" });
});
$("#deny").addEventListener("click", () => finish({ deny: true }));
$("#passkey").addEventListener("click", async () => {
  if (await passkeyStep($("#passkey"), $("#error"), usePasskey)) show().catch(fail);
  $("#error").hidden = false;
});
$("#keyForm").addEventListener("submit", (e) => {
  e.preventDefault();
  key = $("#key").value.trim();
  $("#key").value = "";
  show().catch(fail);
});

if (query) show().catch((e) => {
  $("#status").textContent = "Agenta teď připojit nejde.";
  fail(e);
});
else $("#status").textContent = "Připojení začíná v agentovi. Vlož do jeho nastavení adresu MCP z hubu, sem tě pak pošle sám.";
