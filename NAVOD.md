# Návod k ops-hubu

Podrobnosti ke všemu, co hub umí. Instalaci krok za krokem má [README](README.md). Klíče k většině služeb pomůže nastavit `npm run pruvodce`.

## Co vyzkoušet v ukázce

Ukázku spustíš přes `npm run ukazka`, postup má [README](README.md#vyzkoušej-bez-účtu).

1. Na kartě **K řešení** otevři nález **Dostupnost webu** a zapiš vlastní zkušební poznámku. Nezadávej skutečné údaje.
2. V horním pruhu přepni na **Bez měření**. Nález zůstane otevřený. Po volbě **V pořádku** ho uvidíš mezi **Změnami**. Zkus výpadek zopakovat.
3. Ve **Webech** se u magazínu podívej na podíl vyhledávačů a na tlačítko **kdo a proč** ve sloupci AI roboti.

Ukázka pracuje se třemi smyšlenými weby. Po spuštění má vlastní dočasnou místní databázi, vypnuté externí odkazy a žádné spojení se sledovanými službami. Ctrl+C ukázku ukončí a zkušební data zmizí. Můžeš ji vyzkoušet i později, vlastní instalaci tím nezměníš.

## Než začneš

- **Účet Cloudflare.** Počítej s [Workers Paid od 5 USD měsíčně za účet](https://developers.cloudflare.com/workers/platform/pricing/). Na skutečném účtu Free jsme instalaci neověřili. Jeden běh tam má [10 ms výpočtu a limit 50 požadavků](https://developers.cloudflare.com/workers/platform/limits/). Každý web i každé `health_url` se počítá samostatně. Při chybě serveru nebo spojení hub pokus jednou zopakuje. Instalátor ukáže skutečný počet požadavků včetně přesměrování a odhad pro případ opakování všech kontrol. U přesměrovaných adres vypíše ID webu a název pole. Zvaž v nich rovnou cílové adresy, ušetříš jeden nebo dva požadavky na pokus. Další služby a práce s databází mají vlastní režii.
- **Node.js 22.19 nebo novější** a git.
- Weby můžou běžet kdekoli. Jen sloupec „AI roboti“ funguje pouze u webů, které jdou přes Cloudflare.

## Instalace

Po stažení a `npm ci` spusť `npm run instalace`. Při prvním spuštění se příkaz zeptá na domény a v prohlížeči tě přihlásí ke Cloudflare. Máš-li víc účtů, vybereš si. Volbu uloží jako `account_id` do `wrangler.toml`. Nový účet bez adresy `workers.dev` si ji zvolí v dotazu Wrangleru, který je anglicky. Potom instalátor

1. zkontroluje `weby.yml` a zkusí, jestli weby odpovídají,
2. založí databázi a nasadí hub na tvůj účet,
3. vytvoří oddělené klíče pro čtení a správu v souboru `.dev.vars`,
4. vypíše adresu hubu.

Bez otázek, například ze skriptu, zadej weby rovnou přes `npm run instalace -- --weby=mujweb.cz,eshop.cz`. Přihlášení pak vyřeš předem přes `npx wrangler login` a účet proměnnou `CLOUDFLARE_ACCOUNT_ID`. Všechna pole, která web může mít, ukazuje `weby.example.yml`.

Adresu otevři v prohlížeči. Klíč `WRITE_TOKEN` dovolí čtení i správu nálezů, `READ_TOKEN` jen čtení. Prohlížeč oba klíče drží jen do obnovení stránky. Do databáze můžeš uložit zdůvodnění dopadu, odklad, poznámku, výsledky testů a verzi nasazeného kódu. Hub nemění stav hlášení na GitHubu.

V záložce *Weby* vyber stav kontroly, zobrazí se podrobnosti. Když připojíš více služeb, sloupec *Další kontroly* vypíše problémy a chybějící údaje. Kliknutím na počet úspěšných kontrol si rozbalíš i jejich názvy.

V záložce *Změny* uvidíš nové události od první návštěvy. Najdeš tu i výpadek, který mezitím skončil. Po přečtení celého seznamu zvol *Označit jako přečtené*. Hub uloží do tohoto prohlížeče pouze pořadové číslo. Tím se historie nálezu v hubu nezmění.

Instalátor doplní do `weby.yml` stálá ID. Při změně názvu nebo domény ponech původní ID. Na adrese `workers.dev` zkusí instalátor načíst nastavené zdroje, bez rozeslání upozornění. Výsledek uvidíš v části **Měření**. Při potížích spusť `npm run kontrola -- --nacist`, další pokus můžeš udělat po minutě. Na vlastní doméně nebo za Access použij přehled v hubu. Pravidelná kontrola běží každých 15 minut.

U klíčů pro GitHub a Cloudflare se v části *Měření* zobrazuje konec platnosti, pokud ho služba sdělila. Čtrnáct dní před termínem uvidíš varování i v ranním souhrnu. Během posledních 72 hodin dostaneš také běžné upozornění do zapnutých kanálů. Vytvoř náhradní klíč se stejnými právy ke čtení, ulož ho přes `npm run wrangler -- secret put NAZEV_KLICE` a ověř čtení. Pokud dříve známý termín v odpovědi chybí, hub počká na nový termín nebo na úspěšné čtení po původním termínu.

Pro místní zkoušku použij `npm run instalace -- --mistni` a pak `npm run dev`. Databáze je místní, kontrola adres načítá zadané weby. Pro případný přechod z místního pokusu na účet Cloudflare slouží `npm run instalace -- --nasadit`. Vznikne nová databáze, místní data se nepřenášejí. Samostatný test `npm run test:ui` spustí Chrome nad ukázkovými daty v dočasné databázi. Proměnnou `CHROME_PATH` můžeš zadat umístění prohlížeče.

Soubory `weby.yml`, `wrangler.toml` a `.dev.vars` jsou jen na tvém počítači. Zálohuj si je, `.dev.vars` patří do správce hesel. Soubor `wrangler.jsonc` neupravuj, je to šablona pro tlačítko a tvoje instalace ho nepoužívá. Příkazy Wrangleru proto spouštěj přes `npm run wrangler --`, vezmou si tvůj `wrangler.toml`.

## Změna webů

Uprav `weby.yml` a spusť:

```bash
npm run vydat
```

Chybu v zápisu uvidíš hned a nic se nenasadí. Samotnou kontrolu pustíš přes `npm run kontrola`. I při výpadku webu lze hub nainstalovat nebo vydat. Příkaz `kontrola` vypíše web a název nefunkčního pole a skončí s chybou.

Do `url` uveď veřejnou stránku přes HTTPS. Hub přijme přesměrování mezi variantami s `www.` a bez něj nebo doplnění či odebrání koncového lomítka. Z kořene webu bez parametrů ověří i jazykovou variantu téhož hostitele, například `/cs/`. U jiného přesměrování nastav přímo cílovou adresu. Například návštěva přihlašovací stránky nepotvrdí návrat webu do provozu.

Volitelná adresa `health_url` má vracet JSON do 64 KiB. Vyzkoušej třeba `{"status":"healthy","issues":[]}`. Úspěch značí `ok`, `healthy` nebo `up`, varování `warn`, `warning` nebo `degraded` a problém `fail`, `error`, `unhealthy` nebo `down`. Otevřené potíže může aplikace popsat v seznamu `alerts` nebo `issues`. Neprázdný seznam u úspěšného stavu vyvolá varování. Přihlašovací údaje, jména lidí ani klíče do adres a odpovědí nepatří.

## Co jde zapnout navíc

Nic z toho není povinné. Hodnotu vždy zadej až na výzvu příkazu, ne přímo do příkazové řádky.
`npm run vydat` na konci vypíše, co je zapnuté.

### Upozornění do chatu

Příkazy `npm run wrangler -- secret put SLACK_WEBHOOK` a `npm run wrangler -- secret put DISCORD_WEBHOOK` uloží adresu pro příslušnou službu. Pro Telegram nastav stejně `TELEGRAM_BOT_TOKEN` i `TELEGRAM_CHAT_ID`. Příjemce dostane stručné označení webu a problému, bez těla odpovědi nebo poznámek. Hub zkouší každou službu zvlášť. Delší seznam rozdělí na zprávy, potvrzuje je jednotlivě a po chybě zopakuje nepotvrzenou část. Pokud služba zprávu přijme a ztratí se její odpověď, může se zpráva v chatu objevit dvakrát. Ranní souhrn chodí e-mailem. Ani do e-mailu se nepřenášejí volné texty chyb z hlášení webů a z kontroly zdraví. Odkaz u problému po přihlášení otevře příslušnou skupinu nebo konkrétní nález. Obsahuje pouze číselné označení nálezu. Jedna knihovna může mít více hlášení, pro každý web je ověř zvlášť.

### E-maily

Nejjednodušší je `npm run pruvodce` a volba **Upozornění e-mailem**. Hub pak posílá přes [Cloudflare Email Service](https://developers.cloudflare.com/email-service/). Na adresy, které jejich majitel potvrdil, je to zdarma i na tarifu Workers Free. Potřebuješ doménu s DNS u Cloudflare.

Průvodce zapne odesílání ze subdomény `ops-hub.tvojedomena.cz` a Cloudflare pod ni přidá DNS záznamy. Ostatní pošta domény se nezmění. Do `wrangler.toml` přibude vazba `send_email` a hub nakonec pošle zkušební zprávu. Když Cloudflare doménu teprve připravuje, počkej až 15 minut a zkoušku zopakuj. Pokud Cloudflare zprávu přijme a ztratí se jeho odpověď, může e-mail přijít dvakrát.

#### Přes Resend

Kdo nemá doménu u Cloudflare, může použít Resend. Je-li nastavený jeho klíč, má před Cloudflare přednost.

1. Založ si účet na [resend.com](https://resend.com) a vytvoř klíč s oprávněním *Sending access*.
2. Ověř v Resendu svoji doménu, z ní budou e-maily chodit.

```bash
npm run wrangler -- secret put RESEND_API_KEY
npm run wrangler -- secret put ALERT_EMAIL_FROM    # například hub@tvojedomena.cz
npm run wrangler -- secret put ALERT_EMAIL_TO      # více příjemců odděl čárkou
```

Souhrn chodí po osmé ráno pražského času, i když je vše v pořádku. Když nepřijde, něco je špatně.

### AI roboti

Spusť `npm run pristupy -- --ai`. [Šablona Cloudflare](https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/) předvyplní *Zone → Zone → Read* a *Zone → Analytics → Read*.

**Pozor na rozsah klíče.** Cloudflare může i při uvedení zóny předvolit všechny zóny všech účtů. V části *Zone policy* otevři úpravy. V poli *Resource type* změň *All zones* na *Specific zone*. Vyber doménu. Další přidej přes *Add more*. V náhledu *Continue to summary* ověř vybrané domény a oprávnění **Read** u obou položek. Klíč vytvoř až po kontrole souhrnu.

```bash
npm run wrangler -- secret put CF_ANALYTICS_TOKEN
```

Uvidíš odhad odpovědí 2xx na dotazy lidí přes AI, na AI vyhledávání a na sběr dat pro trénování. Počítají se i soubory a opakované požadavky. Jméno robota nemusí být pravé. Cloudflare provoz vzorkuje.

Údaj „shoda adres 90/100 (90 %)“ znamená, že z rozpisu stovky úspěšných odpovědí jich 90 připadlo na adresy ze seznamu provozovatele. Rozpis a součet podle jména se mohou lišit kvůli vzorkování. Samotná neshoda nedokazuje podvrh. Hub porovnává adresy v paměti, do databáze si uloží jen součty. Veřejný seznam stahuje od provozovatele bez údajů o tvých webech. Při chybějícím přístupu k rozpisu uvidíš počty a vysvětlení v **Měření**.

Pro srovnání otevři *AI Crawl Control*, vyber stejných sedm dokončených dní UTC a srovnej stav 2xx nebo všechny stavy s řádky v detailu webu před odečtením skenerů. V obou pohledech se vynechává `/robots.txt`. Běžné vyhledávače jsou oddělené. Hub do vlastního součtu AI zahrnuje i další jména. U sdílené domény sečti všechny její projekty a zkontroluj, zda Cloudflare navíc neměří jinou subdoménu. Při změně definice se původní řada oddělí. Pokud se starší týden nepodaří znovu načíst, procentní srovnání počká na souvislá data.

### Zranitelnosti v závislostech

GitHub ti u knihoven hlásí desítky zranitelností. Hlídání z nich každé ráno vybere ty, které spěchají, a u zbytku řekne,
kde zkusit hromadnou aktualizaci a co máš posoudit sám. Filtr **Bez uvedené opravy** ukazuje i odložená hlášení, u kterých GitHub neuvedl opravenou verzi. Samotné chybějící číslo verze nevylučuje jiný postup.
Hub nikdy netvrdí, že jsi v bezpečí. Co se nepodařilo ověřit, ukáže jako neověřené.

Běží v GitHub Actions ve tvém vlastním soukromém repozitáři. Hub k hlášením přístup nemá, čte jen výsledek.

1. Zapni v každém repozitáři *Settings → Advanced Security → Dependabot alerts*.
2. Nainstaluj [GitHub CLI](https://cli.github.com) a přihlas se: `gh auth login`.
3. Ve `weby.yml` doplň k webům `repo`, jen název bez účtu.
4. Spusť:

```bash
npm run bezpecnost
npm run vydat
```

První příkaz založí repozitář `ops-hub-bezpecnost`, provede tě vytvořením dvou klíčů jen pro čtení a spustí první běh. Do výchozí větve vloží stručný návod, dva postupy GitHub Actions, sedm skriptů hlídače, značku své databáze a výběr názvů webů, repozitářů a případných podkladů pro třídění. Místní pravidla, pracovní soubory i přístupové klíče zůstávají mimo tento commit. Při dalším spuštění příkaz zachová naměřené výsledky.
Pusť ho znovu, kdykoli ve `weby.yml` změníš `repo`, a po každé aktualizaci hubu.
Instalátor nabídne dva předvyplněné odkazy. U prvního vyber hlídané repozitáře a čtení Contents a Dependabot alerts. U druhého vyber jen soukromý repozitář se souhrnem a čtení Contents. GitHub u obou přidává Metadata. Před vytvořením zkontroluj rozsah a termín platnosti.

Podmínku chyby a důkaz potvrzuje člověk pro každý web samostatně. Pokud označíš dopad „netýká se“, uveď řádek kódu a budoucí termín posouzení. Při změně podkladů hub závěr znovu otevře. Po nasazení uveď celý otisk commitu a kde jsi nasazení ověřil. Kontrola musí začít až potom, vidět shodnou revizi a potvrdit opravu všech dřívějších výskytů. Samotné uzavření hlášení na GitHubu nestačí.

Hlídají se jen repozitáře z `weby.yml`. Když přidáš další, přidej ho na GitHubu i do prvního klíče.

Umí repozitáře osobního účtu, ne organizace. Přesně třídí projekty s `package-lock.json` a `pnpm-lock.yaml`,
u ostatních ukáže hlášení, ale víc jich nechá jako neověřené.

#### Volitelná zkouška hromadné aktualizace

Ve výchozím stavu čte hlídač zámky přímo z GitHubu. Pokud chceš zkusit aktualizaci bez změny webu, v soukromém repozitáři hlídače otevři *Settings → Secrets and variables → Actions → Variables*. Do proměnné `OVERIT_ZAMKY` zapiš přesné názvy vybraných repozitářů oddělené čárkou. Bez hvězdiček a názvu účtu. Odstraněním proměnné zkoušku vypneš.

Povol ji jen pro projekty s veřejnými balíčky. npm a pnpm se při zkoušce obracejí na registr. Mohou mu předat seznam závislostí a jejich verze. Hlídač použije dočasnou složku bez přihlašovacích údajů a vypne instalační skripty. Ověření sestavení, testů a skutečné verze na webu probíhá zvlášť.

#### Knihovna používaná výhradně při sestavení

Pokud jsi použití ověřil pro všechny weby v repozitáři, můžeš do `weby.yml` doplnit podklady. Do `dukaz` dej cestu a číslo řádku, do `revize` celý otisk ověřeného commitu. Pro všechny weby se stejným `repo` použij shodné údaje.

```yaml
weby:
  - name: example.org
    repo: ukazka
    sestaveni:
      - soubor: package-lock.json
        knihovna: demo-lib
        ghsa: GHSA-2345-6789-9876
        verze: "1.1.0"
        dukaz: src/compile.ts:16
        revize: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
        plati_do: "2027-02-01"
```

Spusť znovu `npm run bezpecnost`. Záznam změní zařazení do skupiny pouze u doložené revize, knihovny a hlášení. Při další produkční verzi v témže zámku, změně revize či od začátku dne `plati_do` v UTC přestane platit. Naléhavost a otevřený stav hlášení tím neměníš. Zvlášť zvaž riziko při samotném sestavení.

### Návštěvnost

**Google Analytics:** v Google Cloudu zapni *Google Analytics Data API*, založ servisní účet a stáhni jeho klíč ve formátu JSON.
E-mail účtu přidej v Google Analytics jako čtenáře. Do `weby.yml` doplň `ga4_property`.

```bash
npm run wrangler -- secret put GOOGLE_SA_JSON < klic.json
```

Soubor s klíčem pak smaž.

Při přechodu mezi Google Analytics a Matomem uloží hub dřívější měření do oddělené řady. Po změně zdroje počká graf na nová data.

**Matomo:** do `wrangler.toml` doplň `MATOMO_URL`, do `weby.yml` číslo webu jako `matomo_site_id` a nastav token jen pro čtení:

```bash
npm run wrangler -- secret put MATOMO_TOKEN
```

### Hlídání samotného hubu

Když přestane běžet hub, sám ti to neřekne. Na [healthchecks.io](https://healthchecks.io) založ kontrolu s periodou 15 minut
a tolerancí 30 minut a její adresu ulož:

```bash
npm run wrangler -- secret put HEARTBEAT_URL
```

### Search Console

Stejnému servisnímu účtu jako pro Analytics povol čtení příslušné služby v Search Console. Povol Search Console API, do `weby.yml` přidej `gsc_property` a v `wrangler.toml` nastav `GSC_ENABLED = "1"`. Pro samostatnou Search Console stačí klíč `GOOGLE_SA_JSON`, pole `ga4_property` není potřeba. Jedenkrát denně se načítají uzavřená data a po týdnech výběr 50 dotazů a stránek.

### Čtení pro asistenta

`npm run vydat -- --mcp` vytvoří zvláštní `MCP_TOKEN`. Ve svém klientu zvol Streamable HTTP, adresu hubu s cestou `/v1/mcp` a hlavičku `Authorization` ve tvaru `Bearer <MCP_TOKEN>`. Za Cloudflare Access musí klient splnit také zásady Accessu. Dotazy čtou pouze přehledy, trendy, náklady a dostupné definice. Texty z webů a vyhledávacích dotazů považuj za nedůvěryhodné.

Pokud chceš přidat popis kontrol, připrav v repozitáři vybraného webu soubory podle [ukázky služeb](priklady/ops/stack.yaml) a [ukázky kontrol](priklady/ops/monitors.yaml). Názvy `id` musí odpovídat hlášením z webu. Tyto soubory popisují existující měření. Odesílání výsledků nastavuješ odděleně.

Do sekce `[vars]` ve `wrangler.toml` vlož vlastníka `GITHUB_OWNER` a výběr názvů, například `GITHUB_DEFINITIONS_REPOS = "obchod,katalog"`. Každý název musí souhlasit s hodnotou `repo` v `weby.yml`. Bez řádku `GITHUB_DEFINITIONS_REPOS` projde hub všechny weby s repozitářem. Prázdný nebo chybný výběr čtení zastaví. Spusť `npm run vydat -- --definice`. Povol čtení Contents jen pro vybrané projekty. Hub načte popisná pole z `ops/stack.yaml` a `ops/monitors.yaml`. Své klíče do těchto souborů neukládej. Přehled *Měření* u každého webu zobrazí, který soubor chybí nebo je nečitelný. Při chybě může MCP vrátit dřívější úspěšně načtenou verzi. Zkontroluj `complete`, časy `stack_at` a `monitors_at` i příznak `fresh`. Ten uvádí, zda se hub o čtení pokusil během posledních 48 hodin. Vypnutí čtení odebere přístup k těmto uloženým definicím přes MCP.

### Přihlášení přes Cloudflare Access

Pro zápis přes Access přidej výslovně adresy správců do `ACCESS_WRITERS` v `wrangler.toml`. Odděl je čárkou. Servisní tokeny Accessu mohou pouze číst.


Token stačí na začátek. Bezpečnější je pustit k hubu jen svůj e-mail přes Cloudflare Access:

1. Zero Trust → Access controls → Applications, nová aplikace typu *Self-hosted* na adresu hubu.
2. Pravidlo *Allow*: do *Include* dej svůj e-mail. Další podmínky patří do *Require*, položky v *Include* platí jako „nebo“.
3. V *Public path overrides* přidej přesně `/v1/report`, jinak weby nebudou moct posílat vlastní stav.
4. Ulož jméno týmu (`neco.cloudflareaccess.com`, bez `https://`) a značku aplikace *AUD*:

```bash
npm run wrangler -- secret put ACCESS_TEAM_DOMAIN
npm run wrangler -- secret put ACCESS_AUD
```

U starší instalace zkontroluj také `preview_urls = false` v horní části `wrangler.toml` před sekcemi. Nové instalace mají [náhledy verzí](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/) vypnuté. Ověř v anonymním okně, že přehled i rozhraní vyžadují přihlášení.

## Web posílá vlastní stav

Hub umí hlídat i to, co zvenku není vidět, třeba jestli proběhla noční záloha.

1. V `weby.yml` přidej webu zdroj a spusť `npm run vydat`:

   ```yaml
     - name: example.com
       sources:
         - { id: zaloha, interval_min: 1440 }   # má se ozvat aspoň jednou denně
   ```
2. Po prvním načtení webu v hubu spusť `node scripts/issue-token.mjs <id> --remote`. ID každého webu vypíše `npm run kontrola`. Příkaz vypíše cestu k souboru v `.wrangler/`. Jeho obsah přenes do tajné hodnoty `OPS_HUB_TOKEN` na webu a soubor smaž. Při výměně přidej `--obnovit` a hodnotu na webu hned nahraď. Původní přestane platit už vydáním nové. Pro místní D1 vynech `--remote`.
3. Posílej stav podle vzoru `scripts/send-report.sh` pro Bash a curl. `OPS_HUB_URL` je adresa hubu s HTTPS bez cesty a `OPS_HUB_PROJECT` je ID webu. Do `OPS_HUB_MESSAGE` vlož stručný popis bez citlivých údajů. Kontrole dej vlastní jméno, třeba `zaloha.hotova`. Jména jako `web.build` a `security-headers` jsou v pořádku. Nepoužívej příponu `:silent`, předpony `hub:`, `hub.`, `cf.` a `finding:` ani přímo `web.uptime`, `web.health`, `security.alerts`, `security.triage`, `traffic.visits`, `ai.roboti`, `ambersight.summary`, `gsc.search`, `domain.expires`, `guard.policy`, `billing.actions` a `billing.railway`. Pro zdroj vynech `hub` a předpony `hub-`, `hub.` a `hub:`. Do `OPS_HUB_SOURCE` patří id zdroje z `weby.yml`. Když se zdroj odmlčí na dvojnásobek intervalu, hub to ohlásí.
4. U každé zprávy přidej čas odeslání `sent_at` včetně pásma, například `2026-12-29T10:00:00Z`. Při opakování přenosu ho zachovej. Dvě různé kontroly mohou mít shodný čas. Ke stejnému času zdroje pošli všechny denní metriky v první zprávě. Jednotlivé kontroly mohou mít vlastní `observed_at` s časem měření. Zdroj dostane potvrzení `202` i při opakovaném doručení. Starší zpráva nezruší pozdější výpadek. Samostatně běžícím úlohám dej různá id zdrojů.

## Aktualizace

Platí pro instalaci z terminálu. Pro hub z tlačítka je [postup níže](#nová-verze-po-instalaci-tlačítkem).

```bash
npm run aktualizace
```

Používej kopii staženou Gitem z důvěryhodného zdroje. Příkaz načte sledovanou větev a ověří seznam souborů. Pak v dočasné kopii bez tvých nastavení nainstaluje závislosti, zkontroluje typy a spustí testy. Dočasná kopie potřebuje místo pro další instalaci závislostí. Kód stále běží pod tvým účtem. Při chybě těchto kontrol zůstane místní větev i původní instalace zachovaná.

Po úspěšných testech příkaz znovu porovná větev, soubory i nastavení. Při souběžné změně se zastaví. Jinak převezme ověřenou verzi a obnoví její závislosti v tvojí složce. Selhání až při obnově závislostí, migraci nebo vydání už může zanechat nový kód v místní kopii. Zkontroluj výpis, oprav příčinu a spusť stejný příkaz znovu.

- V místní instalaci bez vyplněného `database_id` spustí jen místní migrace a zkušební sestavení.
- V nasazené instalaci po úspěšných kontrolách aktualizuje také připojený soukromý hlídač a vydá hub. Pokud chceš jen místní zkoušku, použij `npm run aktualizace -- --mistni`. Zkontroluješ tak kód proti vlastní místní databázi, vzdálené služby se neaktualizují.

### Nová verze po instalaci tlačítkem

Hub se jednou denně podívá, jestli vyšla nová verze. Když ano, ukáže na stránce, co přináší, a jednou ti o ní napíše do zapnutých kanálů. Sám nic nemění. Tlačítko **Co je nového** tě dovede k aktualizaci.

Poprvé je potřeba přípravu aktualizací zapnout, Cloudflare nesmí zapisovat soubory workflow:

1. Ve svém repozitáři na GitHubu v *Settings → Actions → General* zapni *Allow GitHub Actions to create and approve pull requests* a ulož.
2. V hubu v okně **Co je nového** otevři *Žádná změna tam nečeká → Vlož připravený soubor* a potvrď *Commit changes*. Ručně jde totéž přes *Add file → Create new file*: název `.github/workflows/aktualizace.yml`, obsah ze souboru `aktualizace-kopie.yml`.

Od té chvíle se nové verze připravují každý den samy jako pull request s popisem změn.

Novou verzi nainstaluješ sloučením pull requestu. Cloudflare pak spustí migrace databáze a hub nasadí. Seznam webů, klíče ani databáze se nezmění. Dokud pull request nesloučíš, běží dál původní verze.

Když sis kód upravil a nová verze mění stejný soubor, workflow skončí chybou a vypíše, o které soubory jde. GitHub ti o chybě pošle e-mail. Soubory `.ops-hub-export` a `wrangler.jsonc` neupravuj, podle prvního se pozná tvoje verze.

## Odinstalace

```bash
npm run wrangler -- delete
npm run wrangler -- d1 delete DB
```

Spouštěj je ve složce hubu, jméno si berou z `wrangler.toml`. Samotné `npx wrangler` by použilo `wrangler.jsonc`, šablonu pro tlačítko Deploy to Cloudflare. Repozitář `ops-hub-bezpecnost` smaž na GitHubu. Druhý příkaz nevratně smaže historii. Pak zruš klíče, které jsi pro hub vytvořil.

## Když něco nejde

| Co vidíš | Co s tím |
|---|---|
| „Databáze ops-hub už na účtu je“ | Instaluješ podruhé: `npm run instalace -- --obnovit`. Jiný hub: `npm run instalace -- --nazev=muj-hub` |
| Hub míří na jiný účet Cloudflare | Instalátor používá `account_id` z `wrangler.toml`. U `npm run wrangler` má přednost proměnná `CLOUDFLARE_ACCOUNT_ID`, zruš ji. Přihlášení ověříš přes `npx wrangler whoami` |
| Adresa hubu po instalaci neodpovídá | Nová adresa `workers.dev` může začít fungovat až po několika minutách |
| Stránka je prázdná i po 15 minutách | `npm run wrangler -- tail` a počkej na další čtvrthodinu, chyba se vypíše |
| Token nefunguje nebo unikl | Spusť `npm run vydat -- --obnovit-klic=READ_TOKEN`. Pro správu nebo MCP nahraď název klíče |
| Dole na stránce svítí červeně některá úloha | Vedle jména je důvod, nejčastěji chybějící oprávnění klíče |

Přehled převzatého kódu a jeho licencí je v souboru `THIRD-PARTY.md` v kořeni repozitáře.

## Hlídání účtu Cloudflare

**Po instalaci tlačítkem** stačí jediný klíč `CF_TOKEN` a nic dalšího nenastavuješ. Hub podle něj najde účet a domény hlídaných webů. Čte spotřebu účtu, AI roboty, DNS a certifikáty. Když klíč chybí nebo vypršel, [vytvoř nový](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22account_analytics%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22page%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22analytics%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22ssl_and_certificates%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=Ops%20hub) a ve svém Workeru ho ulož v *Settings → Variables and Secrets* jako *Secret* se jménem `CF_TOKEN`. Máš-li víc účtů, vyber při vytváření klíče jen ten, na kterém běží hub.

Zbytek této části platí pro instalaci z terminálu, kde si rozsah vybíráš sám.

Konektor je volitelný. Při větším počtu prostředků potřebuje placený tarif Workers. Spotřebu i úlohy načítá v hodinovém intervalu, konfiguraci jednou denně. Provozní data zůstávají u tebe. Pro vlastní instalaci vyber pouze čtení.

1. Zkopíruj `cloudflare.example.json` do `cloudflare.json`. Uprav `account` podle ID účtu. Odstraň všechny ukázkové položky, které nebudeš měřit. Pro čtení počtu požadavků Workers stačí položka `account`. Každé `project` odkazuje na stálé `id` z `weby.yml`. Soubor nepatří do Gitu.
2. Spusť `npm run pristupy -- --ucet`. Podle souboru se připraví ID účtu a potřebné čtení včetně Pages při práci s Pages nebo DNS a Bot Management pro `bots`. Před vytvořením klíče ověř účet. U zón použij *Zone policy → Specific zone* podle postupu pro AI roboty výše. V souhrnu ověř jejich seznam i to, že každé oprávnění má úroveň *Read*.
3. Spusť `npm run vydat -- --ucet`. Příkaz nejdřív prověří soubor, uloží jej jako `CF_CONFIG` a při prvním použití si vyžádá `CF_USAGE_TOKEN`. Stejný příkaz použij při změně výběru. Na záložce Měření zkontroluj zvlášť účet a nastavení. Chybný přístup nebo chybějící údaje nevytvářejí důkaz o nápravě.

| Volba | Význam |
|---|---|
| `meters` | Může obsahovat `requests`, `cpuMs`, `rowsRead`, `rowsWritten`, `r2Requests`, `queueOperations`. Pro každou metriku nastav volitelný denní limit `day` a minimální nárůst `floor`. Vše v UTC. Upozornění od 80 %, problém od 100 %. Skok se porovnává s mediánem alespoň sedmi předchozích srovnatelných hodin. Potřebuje pětinásobek i absolutní nárůst. |
| `monthlyBase`, `monthlyBudget` | Paušál a rozpočet v USD. U účtovaných metrik doplň počet měsíčních jednotek v ceně `included` a cenu za milion dalších `perMillion`. Lineární odhad vyžaduje souvislá hodinová data od začátku měsíce. Platí jen pro uvedené položky a sazby. Odhad ze vzorků se může lišit od faktury. |
| `workers` | Položky `name` a `project`, případně název testovacího Workeru `staging`, očekávané výrazy `crons` v čase UTC a `resultCheck`. Při změně cronu změň výslovný seznam. Prázdný seznam dovolí úmyslné odstranění dříve pozorované úlohy. `resultCheck` musí ověřovat výsledek práce a po spuštění poslat aktuální údaj. Běžné `web.health` potvrzuje jen to, co web v tomto rozhraní skutečně kontroluje. |
| `ignoreBindings` | Volitelný seznam názvů uvnitř položky Workeru pro záměrné rozdíly či odebrané vazby. Ukládají se jen typ a název. Nové hodnoty klíčů hub neposuzuje. |
| `access` | Zapni pomocí `true` pro porovnání vedlejších adres s nastavením Access. Při neúplných pravidlech, cestách nebo chybějícím přístupu není ochrana potvrzena. Fyzickou dostupnost ověř samostatně. |
| `pages`, `buckets` | Seznamy dvojic `name` a `project` pro Pages a R2. |
| `zones` | Každá položka obsahuje `id` zóny, `host` a `project`. Zapni `dns` pro odkazy CNAME na Workers a Pages, `certificates` pro aktivní certifikáty v Cloudflare nebo `bots` pro čtení voleb AI robotů. U poslední volby se po pozorované změně porovnává týden před ní a po ní, jsou-li dostupná data. |
| `databases`, `queues` | Seznamy dvojic `id` a `project` pro D1 a fronty. Hub sleduje poměr přečtených a vrácených řádků za databázi, růst front a výsledky zpracování zpráv. Text dotazů nestahuje. |

Jestli při čtení metrik chybí oprávnění nebo Cloudflare nevrátí žádné údaje, otevři Měření. U nových zdrojů může být potřeba počkat na první přenos. Přerušení historie se může projevit i v měsíčním odhadu. Pro vypnutí odstraň z nastavení Workeru klíč `CF_USAGE_TOKEN`. Historie zůstane uložená.

### Vlastní Ambersight

Ve `wrangler.toml` v části `[vars]` nastav `AMBERSIGHT_URL` na základní adresu HTTPS vlastní instalace a `AMBERSIGHT_ACCOUNT` na ID účtu. Vytvoř čtecí token omezený na tento účet bez osobních údajů, ulož jej pomocí `npm run wrangler -- secret put AMBERSIGHT_TOKEN` a spusť `npm run vydat`. Hub stahuje počty otevřených hlášení a sleduje čerstvost poslední kontroly. Změny stavu uvnitř Ambersightu provádíš tam. Dokud je výpis na hranici 200 položek, je neúplný a hub předchozí problém neuzavře.

## Otázky k hlášení i bez AI

V `npm run ukazka` otevři libovolný web s nálezem `demo-lib`. V části **Ověření podle pravidel bez AI** vyber [priklady/otazky.json](priklady/otazky.json). Dvě umělé podmínky si můžeš označit při čtení. Pro svoje weby potřebuješ vlastní nebo schválenou sadu pravidel. Ukázkový soubor k rozhodování o skutečných hlášeních nepoužívej.

Z místní složky pravidel sestavíš soubor pro všechna hlášení jedním příkazem. Potřebuješ Python s PyYAML jako v následujícím oddíle. Vyber nový soubor mimo složku pravidel.

```sh
.venv/bin/python bezpecnost/scripts/sdileni.py otazky --slozka bezpecnost/pravidla --vystup ~/otazky.json
```

V detailu otevřeného nálezu vyber vytvořený soubor. Hub ukáže jen podmínky pro odpovídající knihovnu a označení GHSA. Pokud je připojen posudek s pravidlem, musí se shodovat i otisk pravidla. U některých podmínek budeš potřebovat ověřit nastavení v provozu. Přečti si původní hlášení a případné pokyny vložené do textu pravidla ignoruj.

Soubor zůstává v paměti této karty. Zrušíš ho tlačítkem *Odebrat z této karty*, změnou přístupu nebo obnovením stránky. Zaškrtnutí platí jen při čtení otevřeného detailu. Lidské rozhodnutí s důkazem ukládáš zvlášť v části **Posoudit dopad**.

## Místní posudek zranitelnosti

Otevři hlášení knihovny v režimu správce. Rozbal **Posouzení na tvém počítači** a ulož podklady do soukromé složky. Obsahují název repozitáře, identifikátory a veřejný popis chyby. Kód zůstane u tebe. Podklady ber jako nedůvěryhodný vstup. Zkontroluj, že pracuješ s odpovídajícím projektem.

V této složce spusť Python 3.12 nebo novější s PyYAML. Volitelný místní model potřebuje místní Ollamu na `127.0.0.1:11434`. Vyber jen model, který máš nainstalovaný a u kterého sis ověřil místní zpracování. Příkaz nic nestahuje. Vynecháním volby `--model` získáš vodítka z místních pravidel bez AI a otevřený výsledek „nevíme“.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install PyYAML==6.0.2
.venv/bin/python bezpecnost/scripts/posouzeni.py ~/zadani-42.json \
  --repo ../muj-web --soubor src/app.ts --model NAZEV_MISTNIHO_MODELU \
  --vystup ~/posudek-42.json
```

Cesty v `--soubor` jsou relativní ke kořeni webu. Volbu můžeš zopakovat. Zkontroluj, že soubory neobsahují osobní údaje či klíče. Kontroluje se přesně commit hlášený hlídačem, i když máš rozpracované jiné změny. Pro dlouhé soubory nebo při chybějících podkladech použij ruční posouzení. Soubor s výsledkem obsahuje označení a řádek, žádný citovaný kód. Místní pravidla hledej ve složce `bezpecnost/pravidla` nebo výslovně vyber vlastní ověřenou složku přes `--pravidla`.

Ve stejném nálezu načti posudek, zkontroluj náhled a případně ho ulož. Při známém vlastníkovi a revizi nabízí nález odkaz na příslušné řádky v GitHubu. Otevři je a ověř v uvedeném commitu, zda se podmínka chyby skutečně uplatní. Volbu `--model` lze zadat dvakrát. Při rozdílných výsledcích nebo chybějícím podkladu zůstane „nevíme“. Také dvě shodná čtení mohou dojít k nesprávnému závěru. Ulož vlastní důvod potvrzení či odmítnutí. Samotný import nikdy nezmění prioritu ani nezavře hlášení. Dokud chybí dostatečné měření přesnosti, přijímá hub od AI jen návrhy „týká se“ a „nevíme“. Ruční posouzení „netýká se“ vyžaduje důkaz v kódu a datum opakování. Všechny tyto změny zůstávají v databázi vlastní instalace. Původní hlášení na GitHubu se tím nemění.

## Sdílení podmínek

Zkušební funkce je vypnutá. Není zapotřebí pro sledování webů. Z této verze se nestáhne žádná veřejná sada ani se nepředá žádný návrh bez samostatného rozhodnutí provozovatele a tvého souhlasu.

- Pro vlastní přehled použij `.venv/bin/python bezpecnost/scripts/sdileni.py chybi cesta/ke/state/summary.json`. Čte místní soubor soukromého hlídače. Ukáže chybějící pravidla pro dvojice knihovny a hlášení a počet neúplných repozitářů. Nic nestahuje. Starší souhrn bez úplného seznamu není dokladem pokrytí.
- Pokud dostaneš s ověřenou instalací soubor `pravidla.lock.json`, příkaz `.venv/bin/python bezpecnost/scripts/sdileni.py stahnout pravidla.lock.json` uloží připnutá data. Kontroluje otisk i příklady. Používá konkrétní commit. K načtení nepotřebuješ AI. Vyžaduje prázdnou složku nebo původní nepozměněnou sadu ze stejného zdroje. Celá ověřená sada starou nahradí, odebraná pravidla se dál nepoužívají. Pro vlastní pravidla zvol odlišnou složku, například `--slozka moje-pravidla` při stažení a `--pravidla moje-pravidla` při hodnocení.
- Pro chybějící pravidlo můžeš místně použít `sdileni.py navrh --ghsa GHSA-… --knihovna balicek --zdroj vlastnik/knihovna@PLNY_COMMIT:cesta --model NAZEV --vystup navrh.json`. Zdroj musí být veřejná knihovna odkazovaná z veřejného hlášení. Stahují se jen tato veřejná data, bez přihlašovacích údajů. Model nedostane tvůj projekt. Návrh vždy zkontroluj.
- Prošli-li jste pilotem a je-li příjem otevřený, nastav v soukromém repozitáři hlídače v Actions proměnnou `RULE_INBOX` na schválenou adresu HTTPS končící `/v1/pravidla`. Zkontroluj jejího vlastníka. Do `shoda` můžeš napsat `ano`, `ne` nebo `nezjisteno` podle užitečnosti pravidla. Neuveď, zda se chyba týká tebe. V případě úprav spusť `sdileni.py normalizovat navrh.json > ke-kontrole.json`. Vždy použij jiný soubor pro výstup.
- Příkaz `sdileni.py soukromy-pr ke-kontrole.json --repo ucet/ops-hub-bezpecnost` vloží tento soubor do PR u tebe. Zkontroluj předmět *Sdílet pravidlo GHSA-…?*, celý obsah v záložce *Files changed* a adresu příjemce. Pokud změníš název větve, předmět nebo jméno souboru, hlídač návrh nepředá. **Sloučením jako vlastník schvaluješ odeslání přesně tohoto souboru.** Zavření bez sloučení nic nepředá. Odstranění proměnné `RULE_INBOX` sdílení vypne. Příjem je oddělený od sledování. Selhání odeslání neovlivní hlídání.

## Prověření opravy

Pro statický web s npm je připravená [šablona kontroly aktualizace](opravy/README.md). Po ručním spuštění v GitHub Actions porovná testy, sestavení a stránky před změnou a po ní. O předání číselného souhrnu s veřejným názvem knihovny a označením chyby k AI revizi a založení konceptu PR rozhoduješ zvlášť. Výsledek a následné nasazení zapíšeš u nálezu.

## Registrace domén a náklady

Volitelné části fungují nezávisle. Údaje zadávej ve `wrangler.toml` v sekci `[vars]`, vždy jako text v uvozovkách. Tajné klíče vkládej až po výzvě při instalaci. Při další změně nastavení použij `npm run vydat` a `npm run kontrola -- --nacist`.

- **Registrace** se zapnou přes `npm run instalace -- --domeny` nebo hodnotou `DOMAINS_ENABLED = "1"`. Hub vyhledá registr podle [seznamu IANA](https://www.iana.org/assignments/rdap-dns/rdap-dns.xhtml) a předá mu pouze registrovatelnou doménu. Na týž název se ptá jednou i pro více webů. Termín kontroluje týdně, od 30 zbývajících dní denně. Varuje při 30 dnech, při 14 dnech hlásí problém. Při prvním spuštění může zbytek webů počkat ve frontě. Po 15 minutách hub zkusí další čtyři domény na stejném registru a respektuje dobu čekání požadovanou registrem. U sdíleného hostingu a registrů bez ověřitelného data se podívej do administrace poskytovatele.
- **GitHub Actions** vyžaduje `GITHUB_BILLING_ACCOUNT = "user/jmeno"` pro osobní účet nebo `"org/jmeno"` pro organizaci. `npm run pristupy -- --actions` (případně s `--organizace`) nabídne zvláštní [čtecí oprávnění k vyúčtování](https://docs.github.com/en/rest/billing/usage). Zkontroluj Plan u uživatele či Administration u organizace. Neuděluj čtení kódu. `npm run instalace -- --actions` požádá o `GITHUB_BILLING_TOKEN`. Hub ukazuje minuty běhů před slevami a čistou částku za Actions včetně případných dalších účtovaných položek. Souhrnné API GitHubu se ještě může měnit.
- **Railway** potřebuje ID prostoru v `RAILWAY_WORKSPACE`. Přes `npm run instalace -- --railway` zadej do `RAILWAY_VIEW_TOKEN` přístup jen pro čtení vybraného prostoru, například přes [OAuth](https://docs.railway.com/integrations/oauth) s `workspace:viewer`. Pokud tato role neukáže spotřebu, ponech měření vypnuté. Nepředávej hubu osobní klíč k celému účtu. Při expiraci použij `npm run wrangler -- secret put RAILWAY_VIEW_TOKEN`. Hub čte jedinou částku `currentUsage` a začátek a konec zúčtovacího období. Výsledek porovnej s [přehledem Railway](https://docs.railway.com/cli/usage) pro stejné období.

U obou účtů se částka načte denně. Pro upozornění na překročení rozpočtu nastav `GITHUB_BUDGET_USD` a případně `RAILWAY_BUDGET_USD` na kladnou částku s desetinnou tečkou. Odhad po prvním dni předpokládá stejné tempo výdajů, změnu slev, paušálů a budoucích cen nezná. Náklady v MCP vyhledávej podle měsíce, ve kterém období začalo. Při výpadku zkontroluj čas posledního měření.

## Rozdělení webů na jedné doméně

U dvou samostatných projektů na téže doméně nastav v `weby.yml` každému vlastní cestu. Například `https://example.org/` dostane provoz celého webu kromě `/kurzy` a jeho podstránek, pokud druhá položka má `url: https://example.org/kurzy/`. Samostatnou doménu s `www.` a bez něj považuje hub za tentýž web. Pro `url` tedy zvol kořen webu, konkrétní kontrolu zdraví vlož do `health_url`.

Hub začne po změně rozsahu počítat novou časovou řadu. Údaje z předchozího rozsahu uloží odděleně, stejně jako při výměně zdroje návštěvnosti nebo služby Search Console. Srovnání týdnů se objeví po získání souvislých údajů.

Pro samostatnou kontrolu použij `npm run srovnat-roboty -- RRRR-MM-DD` s přihlášeným Wranglerem a čtecím `CF_ANALYTICS_TOKEN` v prostředí terminálu. Den udává konec sedmidenního období v UTC. Uveď už uzavřený den se všemi sedmi dny v D1. Příkaz čte data přes [rozhraní AI Crawl Control](https://developers.cloudflare.com/ai-crawl-control/reference/graphql-api/) a vypíše součty a rozdíly v pořadí podle id projektu, bez domén a IP adres. Kód 0 znamená shodu, 2 odchylku nebo chybějící údaje a 1 chybu měření. Statistiky jsou vzorkované odhady, při odchylce měření zopakuj těsně po čerstvém načtení obou sad.
