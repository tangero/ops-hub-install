// Nová verze hubu: co přináší a jak ji nainstalovat. Hub sám nic nemění, změnu potvrzuje uživatel na GitHubu.
// Stejný obsah jako aktualizace-kopie.yml, shodu hlídá test.
const WORKFLOW = `# Pro hub nainstalovaný tlačítkem Deploy to Cloudflare. Hub ti ho nabídne vložit do tvého repozitáře
# jako .github/workflows/aktualizace.yml, Cloudflare tam soubory workflow zapsat nesmí.
name: Nová verze ops-hubu
on:
  schedule:
    - cron: "17 5 * * *"
  workflow_dispatch:
  # Po vložení souboru se spustí hned.
  push:
    paths: [".github/workflows/aktualizace.yml"]
permissions:
  contents: write
  pull-requests: write
concurrency: aktualizace
jobs:
  nabidnout:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce
        with: { node-version: 22 }
      - run: node scripts/aktualizace-kopie.mjs
        env:
          GH_TOKEN: \${{ github.token }}
`;
let release = null;

function showRelease(next) {
  release = next;
  const first = release?.waiting[0];
  const setup = release?.prepared === false;
  $("#release").hidden = !(first || setup) || !writable;
  $("#releaseTitle").textContent = first ? "Je tu nová verze" : "Zapni přípravu aktualizací";
  $("#releaseName").textContent = first ? first.nazev : "Bez ní ti hub novou verzi ohlásí, ale nebude co potvrdit. Stačí jednou.";
  $("#openRelease").textContent = first ? "Co je nového" : "Jak na to";
  $("#version").hidden = !release;
  $("#checkRelease").hidden = !writable;
  if (release)
    $("#versionText").textContent = first
      ? `Máš verzi ${release.current}, k dispozici je ${first.verze}. `
      : `Máš verzi ${release.current}${release.checked_at ? `, novější není (zjištěno ${when(release.checked_at)})` : ""}. `;
}

const releaseNotes = (r, withTodo = true) => {
  const part = (title, items, cls = "") => (items.length ? el("div", { class: cls }, el("h4", {}, title), el("ul", {}, items.map((t) => el("li", {}, t)))) : "");
  return el(
    "section",
    { class: "release" },
    el("h3", {}, `${r.verze} · ${r.nazev}`),
    part("Nově", r.novinky),
    part("Opraveno", r.opravy),
    withTodo ? part("Co po aktualizaci udělat", r.udelej, "todo") : "",
  );
};
/** Úkoly ze všech přeskočených vydání na jednom místě, v pořadí, v jakém vznikly. */
const todo = (list) => {
  const items = [...new Set([...list].reverse().flatMap((r) => r.udelej))];
  return items.length
    ? el("div", { class: "release" }, el("div", { class: "todo" }, el("h4", {}, "Co po aktualizaci udělat"), el("ul", {}, items.map((t) => el("li", {}, t)))))
    : "";
};
const outside = (href, label, cls = "") => el("a", { href, target: "_blank", rel: "noreferrer", class: cls }, label);

/** Jednorázové zapnutí. Cloudflare soubory workflow do kopie zapsat nesmí, hub do ní nemá přístup vůbec. */
function setupSteps() {
  const base = "https://github.com/" + release.repo;
  const file = base + "/new/main?filename=.github/workflows/aktualizace.yml&value=" + encodeURIComponent(WORKFLOW);
  return el(
    "ol",
    {},
    el(
      "li",
      {},
      "V ",
      outside(base + "/settings/actions", "nastavení Actions"),
      " zapni dole Allow GitHub Actions to create and approve pull requests a ulož. Když volba nejde zapnout, zakazuje ji organizace. Povol ji v nastavení organizace, nebo tenhle krok přeskoč.",
    ),
    el("li", {}, outside(file, "Vlož připravený soubor"), " a potvrď Commit changes."),
    el(
      "li",
      {},
      "Do dvou minut skončí příprava v ",
      outside(base + "/actions", "záložce Actions"),
      ". Když máš poslední verzi, nic dalšího se nestane. Jinak najdeš změnu v Pull requests. Bez povolení z prvního kroku příprava skončí chybou a v ní je odkaz, kterým změnu založíš sám.",
    ),
  );
}
/** Kopie z tlačítka: potvrzení připravené změny na GitHubu, poprvé i zapnutí její přípravy. */
function updateSteps() {
  if (release.install === "terminal")
    return [el("h3", {}, "Jak aktualizovat"), el("p", {}, "Ve složce hubu spusť ", el("code", {}, "npm run aktualizace"), ".")];
  if (!release.repo)
    return [
      el("h3", {}, "Jak aktualizovat"),
      el("p", {}, "Otevři na GitHubu svůj repozitář s hubem a v záložce Pull requests potvrď „Nová verze ops-hubu“. Když tam není, postupuj podle souboru NAVOD.md, části Nová verze po instalaci tlačítkem."),
    ];
  if (release.prepared === false)
    return [el("h3", {}, "Nejdřív zapni přípravu aktualizací"), el("p", {}, "Udělá se to jednou, pak se nové verze připravují samy."), setupSteps()];
  const base = "https://github.com/" + release.repo;
  return [
    outside(base + "/pulls", "Aktualizovat na GitHubu", "updateLink"),
    el("p", {}, "Otevři „Nová verze ops-hubu“ a zvol Merge pull request. Cloudflare ji do pár minut nasadí. Weby, klíče i historie zůstanou. Po deseti minutách obnov tuto stránku. Když pořád vidíš starou verzi, otevři v Cloudflare svůj Worker a záložku Deployments, chyba sestavení je tam. Hub zatím běží dál."),
    el(
      "details",
      {},
      el("summary", {}, "Žádná změna tam nečeká"),
      el(
        "p",
        {},
        "Příprava běží jednou denně. Když ji už máš zapnutou, spusť ji hned: otevři ",
        outside(base + "/actions/workflows/aktualizace.yml", "přípravu aktualizací"),
        " a zvol Run workflow. Re-run u staršího běhu nepoužívej.",
      ),
      el(
        "p",
        {},
        "Skončila chybou, že GitHub nedovolil založit pull request? Otevři ",
        outside(base + "/branches/all?query=ops-hub-", "připravené větve"),
        " a u nejnovější zvol New pull request.",
      ),
      el("p", {}, "Poprvé je potřeba ji zapnout, pak už běží sama:"),
      setupSteps(),
    ),
  ];
}
$("#openRelease").onclick = () => {
  if (!release.waiting.length)
    return showPanel(
      "Příprava aktualizací",
      el("p", {}, "Hub sám sebe nemění. Novou verzi ti připraví GitHub v tvém repozitáři a ty ji jen potvrdíš. Tuhle přípravu je potřeba jednou zapnout."),
      setupSteps(),
      el("p", {}, "Upozornění zmizí samo, až Cloudflare hub po vložení souboru znovu nasadí, obvykle do pěti minut."),
    );
  showPanel(
    "Nová verze",
    el(
      "p",
      {},
      `Přejdeš z verze ${release.current} na ${release.waiting[0].verze}` +
        (release.waiting.length > 1 ? `, tedy přes ${release.waiting.length} vydání. Tohle všechno se změní.` : ".") +
        " Nic se nestane, dokud aktualizaci nepotvrdíš.",
    ),
    ...release.waiting.map((r) => releaseNotes(r, false)),
    todo(release.waiting),
    ...updateSteps(),
  );
};
$("#openHistory").onclick = () => {
  if (release.waiting.length && writable) $("#openRelease").click();
  else showPanel("Co je nového", ...release.history.map((r) => releaseNotes(r)));
};
$("#checkRelease").onclick = async () => {
  const b = $("#checkRelease"),
    out = $("#releaseResult");
  b.disabled = true;
  out.className = "";
  out.textContent = "Kontroluji…";
  try {
    showRelease((await api("/v1/release", {})).release);
    out.textContent = "";
    if (release.waiting.length) $("#openRelease").click();
  } catch (err) {
    out.className = "err";
    out.textContent = err.status ? err.message : "Kontrola se nepodařila. Zkus to znovu.";
  } finally {
    b.disabled = false;
  }
};
