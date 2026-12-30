# Prověřit aktualizaci jedné knihovny

Tahle volitelná šablona patří do **repozitáře webu**. Hub ji sám nespouští. Vezmi jako výchozí podklad nález, u kterého GitHub uvádí opravenou verzi. Ověř v hlášení, že míříš na správnou větev vydání. Číselné porovnání verzí samo nedokazuje odstranění chyby.

## Kdy se hodí

- Statický web s `package.json` a `package-lock.json` v2 či v3 v kořeni nebo samostatné složce, veřejné balíčky z npm s ověřitelným otiskem, běžné verze ve tvaru `1.2.3`. Přímá závislost smí mít `^` nebo `~`. U nepřímé se provede cílený `npm update` v mezích nadřazených závislostí.
- `npm ci --ignore-scripts`, `npm test` a `npm run build` fungují bez produkčních údajů. Stránky vzniknou v `dist` a vystačí s místními zdroji.
- Pro soukromé registry, sdílené pracovní prostory (workspaces), vlastní přepisy verzí, git závislosti, servery běžící za požadavku, pnpm a sestavení vyžadující síť udělej změnu ručně. Výsledek ručního ověření lze do hubu také zapsat.

## Připojení

V adresáři s tímto návodem spusť `node pripojit.mjs /cesta/k/repozitari/webu`. Přibude ručně spouštěný postup `.github/workflows/ops-oprava.yml` a pomocné soubory v `.github/ops-oprava`. Příkaz nic neodesílá a cizí soubory nepřepíše. Zkontroluj změny v Gitu, připrav z nich vlastní PR a po revizi zařaď do výchozí větve. Povol jen úlohy na dočasných běžcích GitHubu.

Když je web pod kořenem, uveď i jeho složku. Například `node pripojit.mjs /cesta/k/repozitari weby/poradna`. Šablona se ukládá vždy pod `.github` kořene. V jednom repozitáři ji stačí připojit jednou. Při spuštění vyplň **folder** relativní cestou ke složce ve stejné revizi. Tečka znamená kořen. Nepoužívej úvodní ani koncové lomítko. Složka musí mít vlastní manifest, zámek i skripty a fungovat samostatně. Šablona odmítne odkazy, vnořené repozitáře, sdílené pracovní prostory a souběh více druhů zámků.

V detailu nálezu v hubu otevři **Prověřit změnu v GitHub Actions**. Vlož veřejný název balíčku, vybranou opravenou verzi, označení GHSA a úplný otisk kontrolované revize. U více složek ověř pro každou zvlášť, která verze opravuje konkrétní výskyt. Mezi schválenými změnami si vyžádej nový výsledek hlídače pro aktuální commit. Vyber až deset různých místních cest oddělených čárkami (třeba `/,/clanky/,/kontakt/`). Pro pouhé porovnání ponech všechny přepínače vypnuté. Běh spotřebovává minuty Actions.

Volbu **override** zapni, pokud chceš po nedostatečné běžné aktualizaci prověřit i vynucení verze nepřímé knihovny. Podmínkou je jediná starší verze ve všech kopiích a žádné dřívější `overrides`. Chyba npm postup zastaví. Návrh ukáže nový přepis v `package.json`. Ověř kompatibilitu rodiče a naplánuj odebrání přepisu po aktualizaci rodiče. Samostatná volba **PR** je stále potřeba.

1. Na výchozí větvi se ověří commit. Změnu smí dostat jen manifest a zámek vybraného webu. Při kontrole se porovnají všechny kopie závislosti v jeho zámku a spočítají další změny. Výsledek platí pro tuto složku a vybrané stránky.
2. Pro každou verzi stáhne samostatný kontejner závislosti nad manifesty bez instalačních skriptů. Aktualizaci i instalaci na Node.js 22 kontroluje npm s volbou `--engine-strict`. Pokud používáš jinou verzi, ověř ji také ve svém prostředí. Testy a sestavení běží v dalším kontejneru bez sítě, klíčů běžce, `.git` a souborů prostředí. Do vlastního webu nikdy neukládej tajné údaje ve zdrojovém kódu.
3. Prohlížeč porovná zvolené stránky v šířkách 390 a 1 366 bodů. Blokuje externí požadavky. Chyba skriptu, prázdná stránka, chybějící zdroj, rozdíl rozměrů nebo změna nad 0,1 % pixelů při rozdílu některé složky RGB nad 16 postup zastaví. V soukromém repozitáři najdeš snímky v artefaktu `porovnani` po pět dní. Zkontroluj také chování formulářů a dalších interaktivních prvků.
4. Jen když vybereš **AI**, samostatná úloha přes OpenRouter pošle veřejný název balíčku, GHSA, verze a číselný souhrn změn a kontrol vybranému modelu. Nastav v repozitáři tajemství `REPAIR_AI_KEY` a proměnnou `REPAIR_MODEL` ve tvaru `poskytovatel/model`. Volání může být placené. AI nedostane soubory, názvy projektů, commit, adresy stránek ani snímky. Posuzuje rozsah změny, ne správnost kódu. Nejasný výsledek nebo odmítnutí zabrání vytvoření PR.
5. Jen když vybereš také **PR**, další úloha porovná výsledky s manifesty a aktuální výchozí větví a požádá GitHub o založení konceptu. Vyžaduje oprávnění Actions vytvářet PR a zápis do větve návrhu. Vytvoření větve a PR jsou oddělené kroky, při chybě může zůstat větev k ruční kontrole. Otestuj změny i ve vlastním CI, ověř stav hlášení a sám rozhodni o sloučení a nasazení.

Do hubu zapiš změnu, výsledek testů a odkaz na PR. Po nasazení doplň skutečnou revizi. Teprve nový úplný výsledek hlídače se shodnou revizí a potvrzením opravy všech výskytů dovolí vyřešení.

## Zkouška bez zásahu do webu

Po instalaci závislostí hubu spusť `node zkouska.mjs` s dostupným Chrome nebo Chromium. Případně nastav `CHROME_PATH`. Zkouška si v dočasné složce sestaví vlastní malý projekt, použije veřejné npm, ověří přímou změnu, přepis nepřímé verze, shodu snímků i zachycení změny. Na závěr zkontroluje odmítnutí nepodporované verze Node.js. V Linuxu s Dockerem můžeš zvolit `node zkouska.mjs --docker`. Tato volba navíc spustí připojenou šablonu pro web v kořeni i pro web ve vlastní složce. Pro oba projde dvě stránky od sestavení až po přípravu návrhu. Ověří, že návrh změní jen soubory vybraného webu. Uvnitř kontejneru ověří nepřítomnost sítě, údajů běžce i souborů prostředí. Odpovědi OpenRouteru a GitHubu nahradí místní data. Žádné volání AI ani vytvoření PR tato zkouška neprovádí.

Obraz Node.js pro obě verze webu určuje otisk v `nastroje/build.mjs`. Když vyjde oprava Node.js, ověř nový otisk obrazu a spusť zkoušku s Dockerem před výměnou souboru v projektu.
