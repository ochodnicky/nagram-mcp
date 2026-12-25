# nagram-mcp

**🇨🇿 Česky** · [🇬🇧 English](README.en.md)

Self-hosted [MCP](https://modelcontextprotocol.io) server, který propojí AI agenta s vaším jídelníčkem na **[NaGram](https://nagram.cz)**.

Řeknete *„snědl jsem 3 vejce a banán“* — agent vyhledá jídlo v české databázi, zvolí správnou jednotku a zapíše záznamy do vašeho skutečného jídelníčku. Oficiální aplikace zůstává zdrojem pravdy, takže vše ostatní (grafy, synchronizace z hodinek, jídelníčky) funguje dál.

Vyvinuto a otestováno s **Claude** (desktop, mobil i web přes vlastní konektor), ale mluví standardním MCP přes HTTPS s OAuth 2.1, takže se připojí jakýkoli agent s podporou vzdálených MCP serverů — například Claude Code, Codex nebo ChatGPT. Server umí protokol **2026-07-28** (bezstavové požadavky, `server/discover`) a odpovídá i klientům, kteří stále posílají `initialize` postaru (2025-11-25 a starší).

Architektura a bezpečnostní model vycházejí z [kt-mcp](https://github.com/ochodnicky/kt-mcp), stejného serveru pro kaloricketabulky.cz; klient pro NaGram a nástroje jsou napsané na míru API NaGramu.

> ## Neoficiální a bez vazby na NaGram Nutrition s.r.o.
>
> nagram.cz provozuje **NaGram Nutrition s.r.o.**, která se na tomto projektu
> nepodílí a nijak ho nepodporuje. Veřejné API neexistuje; použité endpointy jsou
> přečtené z webové aplikace (`https://nagram.cz/api`) a mohou se bez varování
> změnit nebo přestat fungovat.
>
> Software je určený k automatizaci přístupu k **vašemu vlastnímu účtu** s
> **vlastními přihlašovacími údaji**. Provozovat ho jako placenou nebo
> vícenájemnickou službu, případně šířit data z databáze, je jiná věc a je na vás
> — nejdřív si přečtěte podmínky NaGramu. Databáze potravin a receptů patří NaGramu.
>
> Držte tempo požadavků lidské (web povoluje 60 požadavků za minutu na účet a
> tento server zůstává pod limitem). Nestavte na tom konkurenční klient.

> **Účet potřebuje heslo.** Server se přihlašuje e-mailem a heslem. Účet vytvořený přes *Google* nebo *Apple* heslo nemá, dokud si ho nenastavíte: na nagram.cz zvolte u svého e-mailu „Zapomenuté heslo“. Přihlášení přes Google/Apple vám pak funguje dál vedle něj.

## Co s tím zvládnete

- **Zapisovat řečí.** „K snídani jsem měl dvě vejce a krajíc chleba.“ Agent vyhledá, přečte u každého jídla jednotku (g, ml nebo kus), výchozí porci a porce po kusech, plátcích či odměrkách a zapíše ho pod správné jídlo dne.
- **Zapisovat oblíbené.** „Přidej moje obvyklé ovesné vločky k snídani.“ `list_my_foods` je najde mezi oblíbenými nebo naposledy zapsanými, i s množstvím z minule.
- **Jídla, která v databázi nejsou.** „Řízek s bramborem v restauraci, asi 900 kcal a 40 g bílkovin.“ Agent vytvoří vlastní potravinu a zapíše ji; příště se použije stejná.
- **Zapisovat recepty.** NaGram má tisíce receptů. „Najdi večeři do 500 kcal na porci s aspoň 35 g bílkovin“ → `search_recipes`, pak `log_recipe` s porcemi, které jste snědli.
- **Zopakovat včerejšek.** „Zkopíruj včerejší oběd na dnešek.“ (Kopie celého dne na webu cílový den přepíše, proto ji server nad dnem se záznamy odmítne, dokud nepotvrdíte.)
- **Zeptat se, jak vám den jde.** „Kolik bílkovin mi dnes zbývá?“ — `get_day` vrátí součty proti cílům dne, co zbývá, vypitou vodu i aktivity z hodinek.
- **Zjistit, co vám dává nejvíc.** „Odkud mám nejvíc bílkovin?“ Server sčítá živiny za každou potravinu přesně (jazykový model by se spletl) a neznámé hodnoty nikdy nepočítá jako nulu.
- **Podívat se na trendy.** „Jaký byl můj poslední měsíc?“ — jeden levný dotaz do vlastních statistik webu, plus historie váhy a tělesných měření.
- **Opravit a doplnit.** „Ten tvaroh měl 250 g, ne 200.“ „Smaž dnešní odpolední svačinu.“ „Přesuň jablko ke svačině.“ „Zapiš obvod pasu 94 cm.“
- **Doladit cíle.** Agent přečte vaše cíle, navrhne čísla a zapíše je **až po vašem souhlasu**.
- **Dostat data do tabulky.** „Exportuj posledních 30 dní jako CSV.“

## Nástroje

Nástroje, které **mění jídelníček**, jsou označené ✏️. Agent je má volat až po vašem potvrzení, kdykoli je cokoli nejasné; zápisy se nikdy neopakují naslepo.

### Hledání a zápis jídla

| Nástroj | K čemu |
|---|---|
| `search_food` | Hledá jídla podle českého názvu (diakritika a velikost písmen nevadí) nebo 13místného čárového kódu EAN. Každý nález říká, v čem se měří (`g`, `ml` nebo `piece`), k čemu se vztahují živiny (100 g, 100 ml nebo 1 kus) a jeho výchozí porci s živinami té porce a pojmenované porce, které web u jídla má (`slice` plátek, `piece` kus, `scoop` odměrka, `glass` sklenice, `portion` porce…) s velikostí jedné. Vrací `food_id`, který ostatní nástroje potřebují. |
| `get_food` | Jedno jídlo podle `food_id`. |
| `find_food_by_barcode` | Balený výrobek podle EAN. |
| `list_my_foods` | Oblíbené (`source: "favorites"`, výchozí), naposledy zapsané s množstvím z minule (`"recent"`) nebo vlastní potraviny (`"own"`); volitelně filtr podle názvu. |
| `set_favorite_food` ✏️ | Označí / odznačí oblíbené. |
| `create_own_food` ✏️ | Přidá potravinu, kterou databáze nemá, s živinami na 100 g / 100 ml / 1 kus. Uloží se na webu jen pro váš účet (stav „Pending“); shodná se znovu použije, nezduplikuje. |
| `log_food` ✏️ | Zapíše záznam: `amount` s `unit` přesně tak, jak se jídlo měří (`3` + `piece` u vajec), `serving` s `count` (`slice` + `2`), nebo `portions` výchozí porce. Do jídelníčku se ukládá jen výsledné množství v g, ml nebo kusech. Jednotka, která jídlu neodpovídá, se **odmítne** místo špatného zápisu. Vytvoří slot jídla, pokud ho den nemá; nápoj dostane i záznam o pití, stejně jako v aplikaci. |
| `log_custom_food` ✏️ | `create_own_food` a `log_food` v jednom kroku — pro restaurační jídlo nebo hodnotu z etikety. |
| `log_recipe` ✏️ | Zapíše recept z katalogu nebo vlastní, buď v porcích, nebo v **gramech** hotového jídla (`grams`, ne obojí). Web zná jen porce, proto se gramy přepočtou váhou jedné porce hotového jídla a celé gramy zůstanou u řádku jako popisek. |
| `list_my_meals` / `log_my_meal` ✏️ | Vaše uložená jídla („moje jídla“) se součty; zapíše jedno do dne jako nový blok jídla. |
| `create_my_meal` ✏️ | Vytvoří uložené jídlo ze surovin a množství (nejblíž vlastnímu receptu); textový `description` může nést postup. Staví se na pomocném dni, který se zase smaže; do jídelníčku se nic nezapíše. Surovinu lze zadat i po porcích (`serving` + `count`). |
| `save_meal_from_diary` ✏️ | Uloží jídlo, které už v jídelníčku je, pod názvem. |
| `delete_my_meal` ✏️ | Smaže uložené jídlo (přijme jen uložená jídla, nikdy jídlo dne). |

### Co jsem jedl (čtení)

| Nástroj | K čemu |
|---|---|
| `get_day` | Jeden den: jídla s každým řádkem (`entry_id`, množství, živiny), součty, cíle s tím, co zbývá, vypitá voda, aktivity a energetické údaje z webu, poznámka a váha. Prázdný den vrátí výchozí cíle, z nichž nové dny vycházejí. |
| `get_diary_range` | Totéž pro až **14** dní (`detail: "brief"` pro přehled). Každý den je hlášen jako vyplněný, prázdný, nebo se nepodařilo načíst. |
| `get_nutrient_ranking` | Seřadí potraviny podle součtu jedné živiny (energie, bílkoviny, sacharidy, tuky, vláknina, cukry, nasycené tuky, sůl) za až **31** dní. |
| `get_stats_range` | Vlastní denní součty webu (energie, makra, voda) za až **90** dní jedním dotazem, s průměry přes zapsané dny. Vyžaduje **NaGram Premium**. |
| `get_body_history` | Váha a tělesná měření (svaly, tělesný tuk %, pas, boky, hrudník, stehno, paže) až za rok. |
| `export_diary_csv` | Všechny řádky za až **31** dní jako CSV (desetinná tečka, neznámá hodnota = prázdná buňka). |

### Změny v jídelníčku

| Nástroj | K čemu |
|---|---|
| `update_diary_entry` ✏️ | Změní množství jednoho řádku (a drží krok se záznamem o pití; u receptu v porcích nebo `grams`) a/nebo ho přesune k jinému jídlu téhož dne. U potraviny lze množství zadat i jako `serving` + `count`. |
| `delete_diary_entry` ✏️ | Smaže jeden řádek s jeho záznamem o pití; jídlo zmizí, pokud to byl poslední řádek. Den znovu načte a ověří. |
| `copy_meal` ✏️ | Zkopíruje jídlo na jiný den či slot, jako další blok — nebo s `replace` přes jídlo téhož slotu v cílovém dni. Není idempotentní. |
| `copy_day` ✏️ | Zkopíruje celý den. Web **přepíše jídla** cílového dne (poznámka a samostatné záznamy vody zůstanou), proto se cíl se záznamy odmítne, pokud není `replace: true`. |
| `delete_day` ✏️ | Smaže den se vším, co obsahuje, včetně samostatných záznamů vody. Web odmítne den s aktivitami synchronizovanými z hodinek či telefonu; pak mažte záznamy po jednom. |
| `set_day_note` ✏️ | Nastaví (nebo smaže) poznámku dne. |
| `log_water` ✏️ / `delete_water_log` ✏️ / `set_water_goal` ✏️ | Voda, která není záznamem jídla, a cíl pití. |
| `log_body_measurements` ✏️ | Váha a tělesná měření pro den; mění se jen zadané hodnoty. |

### Cíle a recepty

| Nástroj | K čemu |
|---|---|
| `get_goals` | Cíle dne, výchozí cíle pro nové dny, typ cíle, úroveň aktivity, tarif. Osobní údaje (e-mail, adresa, datum narození) se nikdy nevrací. |
| `update_goals` ✏️ | Změní cíle tak, jak to dělá formulář aplikace: pro jeden den nebo od něj dál, a — je-li to dnešek — i výchozí cíle účtu. kcal a kJ drží v souladu; mění se jen zadané hodnoty; výsledek ukáže před a po. |
| `search_recipes` / `get_recipe` | Hledání ve veřejném katalogu receptů (živiny **na porci**, čas, obtížnost) podle názvu a/nebo filtrů webu (jídlo, dieta, vegan/vegetarián, kalorie, čas, obtížnost, za tepla/za studena, řazení podle bílkovin/kalorií/…, suroviny, které mají nebo nemají být); jeden recept se surovinami a postupem a **váhou hotového jídla** (gramy porce a celku, živiny na 100 g). |
| `list_recipe_filters` / `save_recipe_filter` ✏️ / `delete_recipe_filter` ✏️ | Filtry receptů uložené na webu („Filtry“): výpis, uložení nového nebo nahrazení stávajícího, smazání. `search_recipes` umí použít uložený filtr podle názvu. |
| `list_modified_recipes` | Katalogové recepty, ke kterým jste si uložili vlastní úpravu („Modifikované recepty“), i s originálem. Jen čtení. |
| `reorder_my_meals` ✏️ | Změní pořadí uložených jídel („moje jídla“). |
| `list_favorite_recipes` / `set_favorite_recipe` ✏️ | Oblíbené recepty. |
| `list_my_recipes` | Recepty, které jste sami vytvořili („Mnou vytvořené“), od nejnovějších, s váhou hotového jídla a živinami na 100 g. |
| `create_my_recipe` ✏️ | Vytvoří vlastní recept („Vytvořit recept“): název, porce, čas, suroviny (potraviny s množstvím na **celý** recept v jednotce dané potraviny) a kroky postupu; volitelně `finished_weight_g` (váha celého hotového jídla na váze), obtížnost, za tepla/za studena, jídla a odpočinek. Použitelný hned přes `log_recipe`; vidí ho jen váš účet (stav Pending). Surovinu lze zadat i jako `serving` + `count`. |
| `update_my_recipe` ✏️ / `delete_my_recipe` ✏️ | Změní nebo smaže vlastní recept (katalogové se odmítnou). Suroviny a porce se mění spolu. Je-li recept už v deníku, web změnu uloží jako nový recept (nové `recipe_id` a `slug`). Záznamy už zapsané ze smazaného receptu v jídelníčku zůstanou. |

Aktivity (z hodinek nebo telefonu) ukazuje `get_day`; webová aplikace nemá způsob, jak je přidat, takže na to nástroj není.

### Prompty

| Prompt | Co dělá |
|---|---|
| `weekly_review` (`from`, `to` volitelně) | Týdenní přehled (výchozí: posledních 7 dní): energie a makra proti cílům, hlavní zdroje bílkovin, trend váhy. |
| `log_favorite` (`food`, `amount`, `meal`, `date`) | Najde oblíbené jídlo a před zápisem požádá o potvrzení. |
| `plan_next_meal` (`meal`, `wishes` volitelně) | Podívá se, co zbývá z dnešních cílů, a navrhne vhodné recepty z katalogu. |

### Příklady: co řeknete a co agent zavolá

| Řeknete | Agent použije |
|---|---|
| „Zapiš k snídani 3 vejce a 150 g skyru.“ | `search_food` → `log_food` ×2 |
| „Přidej moje obvyklé vločky k snídani.“ | `list_my_foods` → `log_food` (nebo prompt `log_favorite`) |
| „Co jsem dnes jedl a kolik mi zbývá bílkovin?“ | `get_day` |
| „Co jsem jedl minulý týden?“ | `get_diary_range` (po nejvýš 14 dnech) |
| „Které potraviny mi tento měsíc daly nejvíc bílkovin?“ | `get_nutrient_ranking` |
| „Jaký byl můj poslední měsíc v energii a váze?“ | `get_stats_range` + `get_body_history` |
| „Ten tvaroh měl 250 g.“ | `get_day` → `update_diary_entry` |
| „Přesuň jablko k odpolední svačině.“ | `get_day` → `update_diary_entry` (`meal_type`) |
| „Smaž dnešní odpolední svačinu.“ | `get_day` → `delete_diary_entry` po řádcích (po potvrzení) |
| „Zkopíruj včerejší oběd na dnešek.“ | `copy_meal` |
| „Zkopíruj celý včerejšek na zítřek.“ | `copy_day` (nad neprázdným dnem se odmítne, dokud nepotvrdíte `replace`) |
| „Řízek s bramborem v restauraci, asi 900 kcal.“ | `log_custom_food` |
| „Najdi večeři do 500 kcal s 35 g bílkovin a zapiš jednu porci.“ | `search_recipes` → `log_recipe` |
| „Jak se ten recept dělá?“ | `get_recipe` |
| „Snědl jsem 220 g domácí pizzy k večeři.“ | `log_recipe` (`grams`) |
| „Zapiš moje uložené jídlo ‚Rohlík s šunkou‘ ke svačině.“ | `list_my_meals` → `log_my_meal` |
| „Zapiš váhu 81,7 kg.“ | `log_body_measurements` |
| „Nastav bílkoviny na 170 g.“ | `get_goals` → `update_goals` (po vašem souhlasu) |
| „Vypil jsem 300 ml vody.“ | `log_water` |
| „Exportuj posledních 30 dní jako CSV.“ | `export_diary_csv` |
| „Udělej mi týdenní přehled.“ | prompt `weekly_review` |
| „Co bych si dnes dal k večeři?“ | prompt `plan_next_meal` |

### Jak jsou zápisy hlídané

- Nástroje, které řádek mění nebo mažou, **den nejdřív znovu načtou** a ověří, že `entry_id` na něm opravdu je. Jedno volání změní nebo smaže jeden řádek.
- `log_food` porovná jednotku jídla s vaší **před** zápisem, takže se z „2 vajec“ nikdy nestanou „2 g“. Jídlo dohledá podle id, takže neznámé id je chyba, ne prázdný záznam.
- `delete_diary_entry` po smazání den znovu načte a hlasitě selže, pokud tam řádek stále je.
- `copy_day` odmítne cíl, který už záznamy má (web by je tiše smazal), pokud není `replace: true`; výsledek řekne, kolik řádků bylo nahrazeno.
- Pitný režim: webová aplikace zapisuje u každého nápoje záznam o pití, API ne. Tento server to dělá také (a drží ho v souladu při úpravě, smazání i kopírování). Selže-li jen tento záznam, řádek jídelníčku zůstane a výsledek nese varování.
- Každé datum se před odesláním ověří jako skutečný den v kalendáři. „Dnes“ je datum v Europe/Prague.
- `log_food`, `log_recipe`, `copy_meal` a `log_my_meal` jsou označené jako neidempotentní a popisy to říkají. Po vypršení času chyba zápisu uvádí, že se mohl provést, a vyžaduje kontrolu přes `get_day`.

### Recepty v gramech

Web nemá volání, které by u receptu přijalo gramy. Řádek receptu se ukládá jako počet **porcí** (`portion_size`, nejvýš 4 desetinná místa) a jen ten určuje živiny; `in_cooked_grams` je pouze celočíselný popisek, který deník zobrazuje. Proto `log_recipe` / `update_diary_entry` s `grams` přepočítají: `porce = gramy / gramy jedné porce hotového jídla` a odešlou porce spolu se zaokrouhlenými gramy jako popiskem. Váha jedné porce je v tomto pořadí:

1. váha, kterou autor nastavil u receptu („Recept v gramech“; u vlastních receptů `finished_weight_g`), přesná;
2. jinak odhad ze surovin tak, jak ho počítá dialog deníku na webu (každá surovina krát koeficient vaření její kategorie, jen u receptů „za tepla“). Web počítá suroviny v kusech a lžičkách tak, jak jsou, takže odhad může být dost vedle; odpověď to uvede a `finished_weight_g` to opraví.

Recept, který nemá ani jedno, se pro gramy odmítne. Další omezení webu: porce se zaokrouhlují na 4 místa (u 220 g z porce 150 g chyba kolem 0,01 %); web drží jeden recept v jednom jídle jen jednou (druhý `log_recipe` téhož receptu ve stejném jídle se odmítne, použijte `update_diary_entry`); a recept, který už je v deníku, se při změně uloží jako nový (nové `recipe_id` a `slug`), starý zůstane u starých řádků.

### Limity, rate limit a cache

Web odmítne víc než **60 požadavků za minutu** na účet (HTTP 429). Server si sám dovolí nejvýš 52 požadavků za libovolnou minutu, vše posílá jednou frontou a když i tak dostane 429, počká, jak dlouho web žádá (až kolem minuty), než skončí srozumitelnou chybou.

| Nástroj | Nejdelší rozsah |
|---|---|
| `get_diary_range` | 14 dní |
| `export_diary_csv`, `get_nutrient_ranking` | 31 dní |
| `get_stats_range` | 90 dní (jeden dotaz) |
| `get_body_history` | 366 dní |

Načítají se jen dny, ve kterých je něco zapsané (zjistí se z měsíčního výpisu), takže rozsah převážně prázdných dnů je levný. Dny, které skončily, se **drží v paměti 5 minut**; dnešek a budoucnost se nikdy nekešují, každý zápis cache vyprázdní a čtení, která zápis ověřují, ji obcházejí. Změna provedená mimo tento server (v aplikaci) se v minulých dnech může projevit až za 5 minut.

Každý požadavek má limit 20 s; nástroj jen pro čtení se zastaví i při zrušení volání agentem. Zápisy se nikdy nepřerušují v půli.

### Smoke test

Tvar odpovědí webu je odvozený z pozorování, ne z dokumentace, a web ho může změnit. `scripts/smoke.mjs` spustí klienta proti vašemu skutečnému účtu a ověří, že odpovědím stále rozumí:

```bash
npm run build
export NAGRAM_EMAIL='vy@example.com' NAGRAM_PASSWORD='vase-heslo'
npm run smoke              # jen čtení
npm run smoke -- --write   # i zápisy, viz níže
```

S `--write` probíhá každý zápis na **dvou po sobě jdoucích prázdných dnech nejméně 30 dní dopředu** (skript je vybere a skončí, pokud je nenajde). Zapisuje, upravuje, přesouvá a maže jídla a recept, kontroluje, že záznam o pití drží krok u nápoje, kopíruje jídlo i den, vytvoří vlastní potravinu, nastaví poznámku a cíl pro ten den — a vše zase odstraní (testovací dny se smažou, testovací potravina se smaže). Jediné mimo testovací dny je poslední záznam váhy, který se znovu uloží se svou vlastní hodnotou. Končí kontrolou, že testovací dny jsou prázdné. Dnešek a dřívější dny se nikdy nemění. Kód 1 znamená, že některá kontrola selhala.

### Neimplementováno

Záměrně vynecháno: administrace, nákupní košík, platby a předplatné, okruhy a příspěvky, nastavení účtu a hesla, foto/AI analýza talíře (`analyze_image`), jídelníčky od nutričního terapeuta a jejich PDF export, úpravy receptů („modified recipes“) a úprava či mazání vlastních potravin (smazání by mohlo ovlivnit záznamy, které je používají). Aktivity nelze přidávat (webová aplikace na to nemá endpoint).

## Jak to funguje

nagram.cz je webová aplikace v Nuxtu, která mluví s JSON API na `https://nagram.cz/api` pomocí JWT tokenů (krátkodobý přístupový token a rotující refresh token). Oficiální ani dokumentované API neexistuje — endpointy byly zjištěny z JavaScriptu samotného webu. Mapu a chování, která musí klient napodobit (jídla jako kontejnery, zrcadlení vody, kopie dne, která přepisuje), najdete v `src/nagram/client.ts`.

```
Agent  ──OAuth 2.1──►  nagram-mcp  ──JWT──►  nagram.cz/api
       ──MCP/HTTPS─►
```

Dvě hesla s různou úlohou:

| Tajemství | Co chrání |
|---|---|
| `MCP_AUTH_PASSWORD` | Kdo smí tento server připojit k agentovi. Zadáte ho jednou v prohlížeči při souhlasu OAuth. |
| `NAGRAM_PASSWORD` | Účet nagram.cz, do kterého nástroje zapisují. Server ho neopouští. |

### Co se stane při připojení

Token nikdy nevytváříte ani nekopírujete ručně — udělá to OAuth:

1. Do prostředí serveru (`.env`) zadáte své **přihlášení k nagram.cz** (`NAGRAM_EMAIL` / `NAGRAM_PASSWORD`) a **vymyšlenou frázi** (`MCP_AUTH_PASSWORD`). Údaje k nagram.cz zůstávají na vašem serveru; agent je nikdy nevidí.
2. V agentovi přidáte adresu konektoru `https://<váš-host>/mcp`. Agent se vašemu serveru představí: buď adresou svého metadatového dokumentu (Client ID Metadata Document, používá Claude i Codex), nebo dynamickou registrací klienta u starších klientů.
3. Otevře se stránka v prohlížeči — souhlasová obrazovka vašeho serveru. Jednou zadáte `MCP_AUTH_PASSWORD`.
4. Server vydá unikátní náhodný přístupový token a předá ho agentovi, který ho uloží a sám obnovuje. Od té chvíle je každé volání nástroje ověřené tímto tokenem.

Každý si provozuje vlastní instanci, takže každý token patří jen jemu: váš server zná jen váš jídelníček a tokeny vydává jen tomu, kdo zná vaši frázi.

## Vývoj lokálně

```bash
npm install
cp .env.example .env      # doplňte své údaje
npm run build
npm test

set -a; source .env; set +a
PUBLIC_URL=https://localhost:8094 node dist/index.js
```

`GET /healthz` vrací vyřešenou veřejnou adresu MCP, což je nejrychlejší kontrola, že `PUBLIC_URL` je takové, jaké čekáte.

## Vlastní provoz

> ⚠️ Server má běžet nepřetržitě — na počítači, který usíná, selže naplánovaný zápis. Podrobnosti a doporučení v [HOSTING.md](HOSTING.md).

Referenční nasazení používá Docker, nginx a bezplatný Cloudflare Tunnel — žádný příchozí port se neotevírá na hostiteli ani na routeru. Funguje i jakýkoli jiný způsob, jak před kontejner postavit HTTPS hostname.

```
Cloudflare → cloudflared (host network) → 127.0.0.1:80 → nginx → nagram-mcp:8094
```

nginx publikuje jen na loopbacku hostitele a `cloudflared` volá ven. Konfigurace nginx (`deploy/nginx.conf.template`) vypíná proxy buffering, bez čehož by se Server-Sent Events držely až do uzavření streamu a volání nástrojů by váznula.

> Pokud na stejném hostiteli běží kt-mcp, pozor: stack váže `127.0.0.1:80` a používá pevná jména kontejnerů — port 80 může vlastnit jen jeden nginx, proto server blok přesuňte do sdíleného nginxu a službu nginx ze stacku odstraňte (viz komentář na začátku `deploy/nginx.conf.template`).

**1. Vytvořte tunel** (jednou), v Cloudflare Zero Trust → Networks → Tunnels: vytvořte tunel, zkopírujte **token tunelu**, přidejte veřejný hostname se službou **`HTTP`** → **`localhost:80`**.

**2. Sestavte image** z tohoto adresáře: `docker compose build`.

**3. Nasaďte stack.** `deploy/stack.yml` je běhový compose soubor (funguje samostatně i jako Portainer stack):

| Proměnná | Hodnota |
|---|---|
| `NAGRAM_EMAIL` / `NAGRAM_PASSWORD` | Vaše přihlášení k nagram.cz (s nastaveným heslem, viz výše) |
| `MCP_HOSTNAME` | `<váš-host>` — samotný hostname bez schématu |
| `MCP_AUTH_PASSWORD` | Dlouhá fráze, kterou si zvolíte (min. 12 znaků) |
| `PUBLIC_URL` | `https://<váš-host>` — musí přesně odpovídat hostname tunelu |
| `TUNNEL_TOKEN` | Z kroku 1 |

```bash
docker compose -p nagram-mcp --env-file ../.env -f stack.yml up -d     # z deploy/
```

**4. Zkontrolujte nasazení:** `./scripts/verify-deployment.sh https://<váš-host>`

**5. Připojte agenta.** V Claude: Nastavení → Konektory → Přidat vlastní konektor → `https://<váš-host>/mcp`; jednou zadáte `MCP_AUTH_PASSWORD`. Další klienti:

```bash
# Claude Code
claude mcp add --transport http nagram https://<váš-host>/mcp

# Codex: do ~/.codex/config.toml
#   [mcp_servers.nagram]
#   url = "https://<váš-host>/mcp"
codex mcp login nagram
```

Každý nástroj nese anotace `readOnlyHint` / `destructiveHint`, takže klient může čtení pouštět bez ptaní a zápisy potvrzovat.

## Autentizace

Server je vlastním autorizačním serverem OAuth 2.1 a implementuje, co MCP specifikace od chráněného zdroje vyžaduje:

- discovery `/.well-known/oauth-protected-resource/mcp` (RFC 9728) a `/.well-known/oauth-authorization-server` (RFC 8414)
- `/authorize`, `/token`, `/register`, `/revoke` — authorization code + PKCE (S256), rotace refresh tokenů, odvolání tokenů
- **Client ID Metadata Documents** s ochranou proti SSRF (jen https, jen veřejné adresy, žádné přesměrování, nejvýš 5 kB a 5 s); dynamická registrace klientů zůstává pro starší klienty, omezená na 50 uložených klientů.
- Autorizační odpověď nese `iss` (RFC 9207) a tokeny jsou vázané na zdroj `/mcp` (RFC 8707).

Přístupové tokeny platí 30 dní a ukládají se do `/data` na svazku, takže nové nasazení nevyžaduje opětovné připojení; stavový soubor drží jen jejich SHA-256 hashe. `MCP_AUTH_PASSWORD` je jediný způsob, jak token získat; hrubá síla na `/authorize` je omezena na 10 špatných hesel a 100 požadavků za 15 minut na IP klienta (nginx přepíše `X-Forwarded-For` ověřenou IP od Cloudflare a aplikace věří právě jednomu proxy skoku). `scripts/security-audit.sh` tyto vlastnosti ověří proti nasazení. Zbytková rizika: kdo drží frázi, má plný přístup, a tokeny nelze odvolat po jednom jinak než smazáním `/data/oauth-state.json`.

## Upozornění

- **Nedokumentovaný zdroj.** NaGram tu nic nezaručuje; refaktoring webové aplikace může tvar dat změnit bez varování. Klient cokoli neočekávaného bere jako chybějící (`null`), nehádá, a `npm run smoke` kontrakt znovu ověří.
- **Heslo zůstává na serveru.** Server se přihlašuje vaším e-mailem a heslem a krátkodobé tokeny drží jen v paměti; po restartu se přihlásí znovu.
- **Jeden účet na instanci.** Dva lidé, dva kontejnery.
- **Neznámé není nula.** Web u některých živin hodnotu nemá (potravina bez údaje o vláknině). Takové jsou `null`, součty hlásí známou část a vypisují neúplné živiny a žebříčky označují potraviny s neznámými řádky.
- **Vlastní potraviny jsou „Pending“.** NaGram potraviny od uživatelů kontroluje; ty vaše jsou použitelné ihned, ale vidí je jen váš účet.
- **Živiny receptu jsou na porci.** `nutrition_per_portion` platí pro jednu porci; zápis N porcí ji násobí N. `ideal_portions` je počet porcí, pro který byl recept napsán.
- **Seznam nápojů je opsaný z veřejné konfigurace webu.** Potraviny ve dvou „nápojových“ kategoriích dostanou záznam o pití; pokud NaGram kategorie změní, upravte `DRINK_CATEGORIES` v `src/nagram/client.ts`.
- **Zkopírovaný celý den přepíše jídla cíle** (chování webu), proto je `copy_day` hlídaný. Nápoj počítaný na *kusy* záznam o pití nedostane (nemá objem) a výsledek to uvede.
- **Ověřeno naživo a vratně.** Každá zapisovací cesta byla vyzkoušena na skutečném účtu na prázdných testovacích dnech a zase odstraněna. Nevyzkoušeno: zápis *úpravy* receptu, `bulk_update_goals` přes mnoho existujících budoucích dnů a cokoli na bezplatném (ne-Premium) účtu — `get_stats_range` a změna výchozích cílů vyžadují Premium a jinak vrátí srozumitelnou chybu.

## Licence

[MIT](LICENSE). Databáze potravin, recepty a služba nagram.cz patří NaGram Nutrition s.r.o. — tato licence se týká jen kódu v tomto repozitáři.
