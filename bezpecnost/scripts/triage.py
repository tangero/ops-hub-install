"""Trychtýř: z otevřených hlášení vybere knihovny, které má smysl posuzovat jednotlivě.

Nic nezahazuje. Každé hlášení skončí v jedné skupině a skupina říká, co s ním.
Hypotézy, na kterých to stojí, a jejich ověření: evals/HYPOTEZY.md.
"""
import datetime as dt
import posixpath
import re

POSOUDIT = "posoudit"        # týká se nás to? jednotlivě
NEOVERENO = "neovereno"      # vážná, ale chybí zámek nebo zkouška aktualizace: neví se, že je klid
VETSI = "vetsi"              # vážná nepřímá závislost, běžná aktualizace nestačí, chce novou hlavní verzi rodiče (H4)
HROMADNE = "hromadne"        # vážná nepřímá závislost, zkouška potvrdila, že ji opraví běžná aktualizace zámku
SLEDOVAT = "sledovat"        # střední a nízká závažnost
SESTAVENI = "sestaveni"      # statický web nebo vyřazená složka, kód na serveru neběží
VYVOJ = "vyvoj"              # podle zámku se na produkci neinstaluje
VAZNE = ("critical", "high")


def build_only(alert, ctx, today=None):
    """Doložená role jedné knihovny v konkrétní verzi. Samotné jméno nástroje nebo peer vazba nestačí."""
    today = today or dt.datetime.now(dt.timezone.utc).date()
    releases = {v for v, dev in alert.get("copies", []) if not dev}
    for item in (ctx or {}).get("sestaveni") or []:
        if not isinstance(item, dict):
            continue
        try:
            end = dt.date.fromisoformat(str(item.get("plati_do")))
        except ValueError:
            continue
        evidence = item.get("dukaz")
        if (today < end and re.fullmatch(r"[a-f0-9]{40}", str(item.get("revize")))
                and item.get("revize") == alert.get("checked_revision") and item.get("ghsa") == alert.get("ghsa") and alert.get("ghsa")
                and item.get("soubor") == alert["manifest"] and item.get("knihovna") == alert["package"]
                and isinstance(item.get("verze"), str) and releases == {item["verze"]}
                and isinstance(evidence, str) and re.fullmatch(r"[\w./-]+:[1-9]\d{0,6}", evidence)
                and not evidence.startswith("/") and ".." not in evidence.split("/")):
            return True
    return False


def bucket(alert, ctx=None, dev_in_lock=None, left_after_bulk=None):
    """alert: scope, relationship, severity, manifest. ctx: blok `triage` z inventory.yml.

    dev_in_lock: True = podle zámku jen vývojová. Štítek GitHubu sám nestačí (H3).
    left_after_bulk: výsledek zkušební hromadné aktualizace, True = neopravila ji.
    None u obou znamená „neověřeno“ a nikdy se nebere jako dobrá zpráva.
    """
    if dev_in_lock:
        return VYVOJ
    if any(p and alert["manifest"].startswith(p) for p in (ctx or {}).get("jen_sestaveni") or []):
        return SESTAVENI
    if dev_in_lock is False and build_only(alert, ctx):
        return SESTAVENI
    if alert["severity"] not in VAZNE:
        return SLEDOVAT
    if alert["scope"] == "development" and dev_in_lock is None:
        return NEOVERENO
    # Neznámý vztah se posuzuje, neodkládá se potichu.
    if alert.get("relationship") != "transitive":
        return POSOUDIT
    return {None: NEOVERENO, True: VETSI, False: HROMADNE}[left_after_bulk]


def ver(text):
    """Klíč pro řazení podle SemVer: beta.10 > beta.7, předběžná verze < vydaná."""
    core, _, pre = text.partition("+")[0].partition("-")
    nums = [int(x) for x in core.split(".")]
    parts = [(0, int(x), "") if x.isdigit() else (1, 0, x) for x in pre.split(".")] if pre else []
    return nums + [0] * (3 - len(nums)), not pre, parts


def vulnerable(version, rng):
    """Rozsah z hlášení, např. „>= 1.4.0-beta.18, < 1.7.7“."""
    ops = {"<": lambda a, b: a < b, "<=": lambda a, b: a <= b, ">": lambda a, b: a > b, ">=": lambda a, b: a >= b, "=": lambda a, b: a == b}
    return all(ops[op](ver(version), ver(v)) for op, v in (p.split() for p in rng.split(",")))


def lock_copies(lock, package):
    """Všechny kopie balíčku v package-lock.json jako [verze, jen vývojová]. Alias má skutečné jméno v poli name."""
    return sorted([e["version"], bool(e.get("dev"))] for path, e in lock.get("packages", {}).items()
                  if "node_modules/" in path and e.get("version") and (e.get("name") or path.rpartition("node_modules/")[2]) == package)


def pnpm_importers(lock):
    """Projekty v zámku. Samostatný projekt má ve verzi 6 závislosti přímo v kořeni."""
    return lock.get("importers") or {".": lock}


def pnpm_copies(lock, package):
    """Totéž pro pnpm-lock.yaml verze 6 a 9. Produkční je, k čemu vede cesta z dependencies nebo optionalDependencies.

    Příznak `dev` má jen verze 6, proto se cesta počítá vždy. Co nejde dohledat, je chyba, ne vývojová závislost.
    """
    major = str(lock.get("lockfileVersion")).split(".")[0]
    if major not in ("6", "9"):
        raise ValueError("neznámá verze pnpm zámku")
    info, importers = lock.get("packages") or {}, pnpm_importers(lock)
    table = info if major == "6" else lock.get("snapshots") or {}
    if info and not table:
        raise ValueError("pnpm zámek bez snapshots")  # verze 9 má závislosti jen tam

    def find(name, ref, home="."):
        ref = ref["version"] if isinstance(ref, dict) else ref
        if ref.startswith("link:"):
            # Vlastní balíček ve stejném repu má svůj záznam v importers. Cizí složku neumíme prověřit.
            if posixpath.normpath(posixpath.join(home, ref[5:])) not in importers:
                raise ValueError("odkaz mimo zámek")
            return None
        return next(k for k in (f"/{name}@{ref}", f"{name}@{ref}", ref, f"/{ref}") if k in table)

    def edges(entry, *kinds, home="."):
        return {find(n, r, home) for kind in kinds for n, r in (entry.get(kind) or {}).items()} - {None}

    def reach(kinds):
        seen, todo = set(), [k for home, i in importers.items() for k in edges(i, *kinds, home=home)]
        while todo:
            key = todo.pop()
            if key not in seen:
                seen.add(key)
                todo += edges(table[key] or {}, "dependencies", "optionalDependencies")
        return seen

    try:
        prod = reach(("dependencies", "optionalDependencies"))
        dev = reach(("devDependencies",))
    except StopIteration:
        raise ValueError("neúplný pnpm zámek") from None
    out = set()
    for key in prod | dev:
        base = key.partition("(")[0]
        entry = info.get(key) or info.get(base) or {}
        name, _, version = base.removeprefix("/").rpartition("@")
        if (entry.get("name") or name) == package:
            out.add((entry.get("version") or version, key not in prod))
    return sorted(map(list, out))


def dev_only(rng, copies):
    """Jsou všechny zranitelné kopie jen vývojové? None = žádná se nenašla, tedy neví se."""
    hit = [dev for version, dev in copies if vulnerable(version, rng)]
    return all(hit) if hit else None


def still_vulnerable(rng, copies):
    """Zůstala po aktualizaci zranitelná kopie, která jde na produkci?"""
    return any(vulnerable(version, rng) for version, dev in copies if not dev)


def merge_verdicts(answers):
    """Spojí nezávislá posouzení AI. Uklidnit smí jen shoda aspoň dvou, každé s důkazem, který v kódu opravdu je."""
    proven = lambda r: bool(r["dukazy"]) and all(d["overeno"] for d in r["dukazy"])
    if any(r["verdikt"] == "tyka_se" for r in answers):
        return "tyka_se"
    if len(answers) >= 2 and all(r["verdikt"] == "netyka_se" and proven(r) for r in answers):
        return "netyka_se"
    return "nevime"
