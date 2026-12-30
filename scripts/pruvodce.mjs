// Průvodce klíči pro volitelné služby. Klíče zadává uživatel přímo Wrangleru, tenhle soubor je nevidí.
// Výjimkou je soubor servisního účtu Google: přečte se, zkontroluje a rovnou předá Wrangleru.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { parseSites } from "../src/registry.ts";
import { cloudflareLink } from "./pristupy.mjs";

export const GUIDES = [
  {
    id: "email",
    name: "Upozornění e-mailem",
    gives: "Když web spadne, přijde e-mail. Každé ráno souhrn.",
    needs: "doménu s DNS u Cloudflare, zdarma, asi 5 minut",
    steps: [
      "Zadáš e-mail, kam mají upozornění chodit, a svoji doménu u Cloudflare.",
      "Cloudflare ti pošle zprávu, ve které adresu potvrdíš.",
      "Hub pošle zkušební zprávu.",
    ],
    cloudflareEmail: true,
    after: "Každý den po osmé ráno přijde souhrn. Když nepřijde, něco je špatně.",
  },
  {
    id: "chat",
    name: "Upozornění do Telegramu, Discordu nebo Slacku",
    gives: "Zpráva o výpadku rovnou do chatu, doménu nepotřebuješ.",
    needs: "účet v jedné z těch služeb, asi 5 minut",
    steps: [
      "Telegram: napiš účtu @BotFather příkaz /newbot, dostaneš token. Novému botovi pak pošli libovolnou zprávu. Číslo chatu ti napíše účet @userinfobot.",
      "Discord: v nastavení kanálu otevři Integrace → Webhooky a vytvoř nový. Zkopíruj jeho adresu.",
      "Slack: na https://api.slack.com/apps založ aplikaci, zapni Incoming Webhooks, přidej webhook do kanálu a zkopíruj jeho adresu.",
    ],
    choice: [
      [
        "Telegram",
        [
          ["TELEGRAM_BOT_TOKEN", "token od @BotFather, vypadá jako 123456:ABC…"],
          ["TELEGRAM_CHAT_ID", "číslo chatu od @userinfobot"],
        ],
      ],
      ["Discord", [["DISCORD_WEBHOOK", "adresa webhooku, začíná https://discord.com/api/webhooks/"]]],
      ["Slack", [["SLACK_WEBHOOK", "adresa webhooku, začíná https://hooks.slack.com/services/"]]],
    ],
    test: true,
  },
  {
    id: "resend",
    name: "E-maily přes Resend",
    gives: "Stejné e-maily pro toho, kdo nemá doménu u Cloudflare.",
    needs: "účet na resend.com a vlastní doménu, asi 10 minut",
    link: "https://resend.com/domains",
    steps: [
      "Založ si účet na resend.com.",
      "V části Domains přidej svoji doménu a doplň DNS záznamy, které Resend ukáže. Počkej na stav Verified.",
      "V části API Keys vytvoř klíč s oprávněním Sending access.",
    ],
    secrets: [
      ["RESEND_API_KEY", "klíč z Resendu, začíná re_"],
      ["ALERT_EMAIL_FROM", "odesílatel na ověřené doméně, například hub@tvojedomena.cz"],
      ["ALERT_EMAIL_TO", "kam mají e-maily chodit, víc adres odděl čárkou"],
    ],
    test: true,
    after: "Každý den po osmé ráno přijde souhrn. Když nepřijde, něco je špatně.",
  },
  {
    id: "ai",
    name: "AI roboti na webech za Cloudflare",
    gives: "Kteří AI roboti na web chodí a proč.",
    needs: "web vedený přes Cloudflare, asi 3 minuty",
    link: cloudflareLink(),
    steps: [
      "Odkaz otevře nový klíč s předvyplněnými oprávněními.",
      "V části Zone policy změň Resource type z All zones na Specific zone a vyber svoji doménu. Další přidej přes Add more.",
      "Zvol Continue to summary a ověř, že u domén vidíš jen Zone Read a Analytics Read.",
      "Vytvoř klíč a zkopíruj ho. Cloudflare ho ukáže jen jednou.",
    ],
    secrets: [["CF_ANALYTICS_TOKEN", "klíč z Cloudflare"]],
  },
  {
    id: "bezpecnost",
    name: "Zranitelnosti v knihovnách",
    gives: "Z hlášení GitHubu vybere ta, která spěchají.",
    needs: "weby na osobním účtu GitHubu a program GitHub CLI, asi 10 minut",
    steps: [
      "V každém repozitáři zapni Settings → Advanced Security → Dependabot alerts.",
      "Nainstaluj GitHub CLI z https://cli.github.com a přihlas se příkazem gh auth login.",
      "Do weby.yml doplň k webům pole repo, jen název repozitáře bez účtu.",
      "Spusť npm run bezpecnost, provede tě oběma klíči. Potom npm run vydat.",
    ],
  },
  {
    id: "navstevnost",
    name: "Návštěvnost z Google Analytics",
    gives: "Návštěvy, jejich zdroje včetně AI asistentů a upozornění na propad.",
    needs: "web měřený v Google Analytics, asi 15 minut",
    link: "https://console.cloud.google.com/apis/library/analyticsdata.googleapis.com",
    steps: [
      "Odkaz otevře Google Analytics Data API. Vyber nebo založ projekt a API zapni.",
      "V části IAM & Admin → Service Accounts založ servisní účet. Žádnou roli nepotřebuje.",
      "U účtu otevři Keys → Add key → Create new key → JSON. Soubor se stáhne do počítače.",
    ],
    google: true,
  },
  {
    id: "hlidani",
    name: "Hlídání samotného hubu",
    gives: "Když přestane běžet hub, dozvíš se to odjinud.",
    needs: "účet na healthchecks.io, asi 3 minuty",
    link: "https://healthchecks.io/",
    steps: ["Založ kontrolu s periodou 15 minut a tolerancí 30 minut.", "Zkopíruj její adresu (Ping URL)."],
    secrets: [["HEARTBEAT_URL", "adresa kontroly, začíná https://hc-ping.com/"]],
  },
];

/** E-mail účtu z klíče servisního účtu. Chyba nikdy neobsahuje obsah souboru. */
export function serviceAccount(text) {
  let key;
  try {
    key = JSON.parse(text);
  } catch {
    throw new Error("Soubor není JSON. Vyber klíč servisního účtu stažený z Google Cloudu.");
  }
  if (
    key?.type !== "service_account" ||
    !/^[a-z0-9-]+@[a-z0-9.-]+\.gserviceaccount\.com$/.test(key.client_email ?? "") ||
    typeof key.private_key !== "string"
  )
    throw new Error("Soubor není klíč servisního účtu Google.");
  return key.client_email;
}

/** Doplní ID služby GA4 a zachová komentáře i ostatní pole. */
export function withProperty(text, id, property) {
  if (!/^\d{6,12}$/.test(property))
    throw new Error("ID služby je jen číslo, například 123456789. Není to G-… ani ID streamu.");
  const index = parseSites(text).findIndex((s) => s.id === id);
  if (index < 0) throw new Error("Web v seznamu není.");
  const doc = parseDocument(text);
  doc.setIn(["weby", index, "ga4_property"], property);
  const next = doc.toString({ lineWidth: 0 });
  parseSites(next);
  return next;
}

function open(url) {
  const [cmd, ...args] =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["rundll32", "url.dll,FileProtocolHandler", url]
        : ["xdg-open", url];
  spawnSync(cmd, args, { stdio: "ignore", timeout: 10000 });
}

/**
 * `ui` dodává instalátor: question, yes, putSecret(name), pipeSecret(name, value), hasSecret, readSites, writeSites,
 * cloudflareEmail() a testMessage(). S `only` projde jedinou službu a skončí.
 * Vrátí, zda se něco nastavilo a zda je potřeba hub znovu vydat.
 */
export async function guide(ui, only) {
  let changed = false,
    publish = false;
  for (let round = 0; ; round++) {
    if (only && round) return { changed, publish };
    let g = GUIDES.find((x) => x.id === only);
    if (!g) {
      console.log("\nCo chceš zapnout? Všechno je nepovinné.");
      for (const [i, x] of GUIDES.entries())
        console.log(`  ${i + 1}. ${x.name}\n     ${x.gives} Potřebuješ: ${x.needs}.`);
      const answer = ui.question("\nČíslo, nebo Enter pro konec: ").trim();
      if (!answer) return { changed, publish };
      g = /^\d$/.test(answer) ? GUIDES[Number(answer) - 1] : undefined;
    }
    if (!g) {
      console.log("Napiš číslo z nabídky.");
      continue;
    }
    console.log(`\n${g.name}\n`);
    for (const [i, step] of g.steps.entries()) console.log(`  ${i + 1}. ${step}`);
    if (g.link) {
      console.log(`\nOdkaz: ${g.link}`);
      if (ui.yes("Otevřít ho v prohlížeči?", true)) open(g.link);
    }
    if (g.cloudflareEmail) {
      if (!(await ui.cloudflareEmail())) continue;
      changed = true;
    }
    let secrets = g.secrets ?? [];
    if (g.choice) {
      const list = g.choice.map(([name], i) => `${i + 1} = ${name}`).join(", ");
      const picked = g.choice[Number(ui.question(`\nKterou službu nastavit? ${list}, Enter = zpět: `).trim()) - 1];
      if (!picked) continue;
      secrets = picked[1];
    }
    if (secrets.length) {
      if (!ui.yes("\nMáš hodnoty připravené a chceš je teď uložit?", true)) continue;
      for (const [name, hint] of secrets) {
        if (ui.hasSecret(name) && !ui.yes(`${name} už je nastavený. Nahradit ho?`, false)) continue;
        console.log(`\n${name}: ${hint}`);
        ui.putSecret(name);
        changed = true;
      }
      if (g.test) await ui.testMessage();
    }
    if (g.google) {
      // Nový klíč by hned nahradil ten, kterým se čtou ostatní weby i Search Console.
      const keep =
        ui.hasSecret("GOOGLE_SA_JSON") &&
        !ui.yes("\nHub už klíč Google má a stačí pro všechny weby. Opravdu ho nahradit jiným?", false);
      let file;
      if (keep) console.log("\nStávající servisní účet přidej v Google Analytics jako čtenáře i u dalších služeb.");
      else {
        file = ui
          .question("\nCesta ke staženému souboru JSON (můžeš ho sem přetáhnout), Enter = zpět: ")
          .trim()
          .replace(/^(['"])(.*)\1$/, "$2")
          .replace(process.platform === "win32" ? /$^/ : /\\(.)/g, "$1");
        if (!file) continue;
        let text, email;
        try {
          text = readFileSync(file, "utf8");
          email = serviceAccount(text);
        } catch (e) {
          console.log(
            e.code
              ? "Soubor se nepodařilo přečíst. Zkontroluj cestu, nebo ho přesuň do složky bez háčků a čárek v názvu."
              : e.message,
          );
          continue;
        }
        ui.pipeSecret("GOOGLE_SA_JSON", text);
        changed = true;
        console.log(
          `\nV Google Analytics otevři Správce → Správa přístupu ke službě a jako čtenáře přidej:\n  ${email}`,
        );
      }
      console.log("\nTeď ID služby pro každý web: Správce → Podrobnosti o službě, číslo vpravo nahoře.");
      console.log("Není to ID měření (G-…) ani ID streamu.");
      for (const site of parseSites(ui.readSites())) {
        if (site.matomo_site_id) continue;
        for (;;) {
          const now = site.ga4_property ? `, teď ${site.ga4_property}` : "";
          const id = ui.question(`  ${site.name} (Enter = přeskočit${now}): `).trim();
          if (!id) break;
          try {
            ui.writeSites(withProperty(ui.readSites(), site.id, id));
            publish = true;
            break;
          } catch (e) {
            console.log("  " + e.message);
          }
        }
      }
      if (file) console.log(`\nStažený soubor s klíčem teď smaž, hub má vlastní kopii:\n  ${file}`);
    }
    if (g.after) console.log("\n" + g.after);
  }
}
