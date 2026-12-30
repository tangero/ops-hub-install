# ops-hub

Hlídá tvoje weby a řekne ti, co se pokazilo a čemu se věnovat. Na jedné stránce vidíš, jestli weby běží, a podle toho, co zapneš, i návštěvnost, AI roboty a zranitelnosti v knihovnách.

Hub běží na tvém účtu Cloudflare. Autorům nic neposílá.

## Nainstaluj tlačítkem

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/tangero/ops-hub-install)

Potřebuješ účet [Cloudflare](https://dash.cloudflare.com/sign-up) a [GitHub](https://github.com/signup). Terminál ne.

1. Ve správci hesel vygeneruj náhodný klíč o aspoň 32 znacích a ulož si ho. Budeš se jím přihlašovat.
2. Zvol tlačítko a propoj Cloudflare s GitHubem. Klíč vlož do pole `WRITE_TOKEN`, ostatní pole můžeš nechat.
3. Po nasazení otevři adresu hubu, přihlas se klíčem a na kartě **Weby** přidej první web.
4. Na kartě **Měření** zapni upozornění a pošli zkušební zprávu.
5. [Zapni nabízení nových verzí](NAVOD.md#nová-verze-po-instalaci-tlačítkem), zabere to pár minut.

Zatím tak nejdou zapnout zranitelnosti v knihovnách a e-maily přes Cloudflare. Kvůli nim zvol instalaci z terminálu.

## Vyzkoušej bez účtu

Potřebuješ [Node.js 22.19 nebo novější](https://nodejs.org) a [Git](https://git-scm.com). 

```bash
git clone https://github.com/tangero/ops-hub-install ops-hub
cd ops-hub
npm ci
npm run ukazka
```

Otevři adresu, kterou příkaz vypíše. Uvidíš hub se třemi smyšlenými weby. Ukončíš ho přes Ctrl+C a nic po něm nezůstane.

## Nainstaluj z terminálu

Potřebuješ [účet Cloudflare](https://dash.cloudflare.com/sign-up). Weby samotné můžou běžet kdekoli.

```bash
npm run instalace
```

Průvodce se zeptá, které weby hlídat, přihlásí tě ke Cloudflare, založí databázi a hub nasadí. Pak nastaví upozornění a pošle zkušební zprávu. E-mail je zdarma, potřebuje doménu s DNS u Cloudflare. Bez ní zvol Telegram, Discord nebo Slack.

1. Otevři vypsanou adresu.
2. V souboru `.dev.vars` ve složce hubu najdi řádek `WRITE_TOKEN` a hodnotu za `=` vlož do pole **Přístupový klíč**.
3. Zálohuj si soubory `weby.yml`, `wrangler.toml` a `.dev.vars`. Poslední patří do správce hesel.

Když se instalace přeruší, spusť stejný příkaz znovu. Hotové kroky přeskočí.

**Cena:** počítej s tarifem [Workers Paid od 5 USD měsíčně](https://developers.cloudflare.com/workers/platform/pricing/). Na tarifu zdarma jsme hub zatím neověřili. Instalátor ti řekne, když by tvoje weby překročily jeho limit požadavků.

## Zapni, co potřebuješ

```bash
npm run pruvodce
```

Vybereš službu a průvodce ti ukáže, kde vytvořit klíč, jaká oprávnění mu dát a kam ho vložit.

| Služba | Co získáš | Potřebuješ |
|---|---|---|
| E-maily | upozornění na výpadek a ranní souhrn | doménu s DNS u Cloudflare, nebo účet Resend a vlastní doménu |
| AI roboti | kteří roboti na web chodí a proč | web vedený přes Cloudflare |
| Zranitelnosti | která hlášení GitHubu spěchají | weby na osobním účtu GitHubu |
| Návštěvnost | návštěvy, jejich zdroje včetně AI asistentů, propady | Google Analytics |
| Hlídání hubu | zpráva, když přestane běžet sám hub | healthchecks.io |
| Telegram, Discord, Slack | upozornění do chatu | účet v dané službě |

Začni e-maily nebo chatem. Bez nich se o výpadku dozvíš, až když hub otevřeš.

## Běžné úkony

Platí pro instalaci z terminálu. Po instalaci tlačítkem spravuješ weby na stránce hubu.

| Chci | Příkaz |
|---|---|
| Přidat nebo odebrat web | uprav `weby.yml` a spusť `npm run vydat` |
| Zjistit, proč něco neměří | `npm run kontrola -- --nacist` |
| Nainstalovat novou verzi | `npm run aktualizace` |
| Vyměnit uniklý klíč | `npm run vydat -- --obnovit-klic=WRITE_TOKEN` |
| Hub odstranit | postup v části [Odinstalace](NAVOD.md#odinstalace) |

Podrobnosti ke všem službám, přihlášení přes Cloudflare Access i řešení potíží najdeš v [návodu](NAVOD.md).
