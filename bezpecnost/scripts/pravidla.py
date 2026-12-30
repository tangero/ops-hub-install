"""Společná pravidla „týká se mě to?“: načtení, kontrola tvaru a prohledání kódu bez AI. Formát popisuje pravidla/README.md.

Výsledek prohledání je vodítko, ne verdikt. Co se nenašlo, je „nenalezeno“, nikdy důkaz, že se chyba projektu netýká.
Vzory jsou prostý text, ne regulární výrazy: pravidla píšou cizí lidé a výraz by mohl zahltit stroj.
"""
import re
from pathlib import Path

import yaml

DIR = Path(__file__).resolve().parent.parent / "pravidla"
ANO, NE, NENALEZENO, VYCHOZI = "ano", "ne", "nenalezeno", "výchozí"
# Pojmenované důvody z OpenVEX 0.2.0 (justification).
DUVODY = ("vulnerable_code_not_present", "vulnerable_code_not_in_execute_path",
          "vulnerable_code_cannot_be_controlled_by_adversary", "inline_mitigations_already_exist")
MAX_ZNAKU = 12_000


class StrictLoader(yaml.SafeLoader):
    def compose_node(self, parent, index):
        if self.check_event(yaml.AliasEvent):
            raise ValueError("Odkazy na jiné části dat nejsou v pravidle povolené.")
        return super().compose_node(parent, index)

    def construct_mapping(self, node, deep=False):
        result = super().construct_mapping(node, deep)
        if len(result) != len(node.value):
            raise ValueError("V pravidle je opakovaný klíč.")
        return result


def decode(text):
    if len(text) > MAX_ZNAKU:
        raise ValueError("Příliš dlouhé pravidlo.")
    try:
        return yaml.load(text, Loader=StrictLoader)
    except (RecursionError, yaml.YAMLError) as exc:
        raise ValueError("Nečitelná data pravidla.") from exc


def squash(text):
    """Bez mezer a uvozovek jednoho druhu, aby nezáleželo na formátování."""
    return re.sub(r"\s+", "", text).replace("'", '"').replace("`", '"')


def validate(rule, ghsa):
    """Vrátí seznam chyb. Neznámé pole je chyba: překlep by jinak podmínku tiše vypustil."""
    if not isinstance(rule, dict):
        return ["pravidlo musí být slovník"]
    errors = []
    def keys(where, got, need, may=()):
        if not isinstance(got, dict):
            errors.append(f"{where}: čekán slovník")
            return False
        errors.extend(f"{where}: chybí {k}" for k in need if not got.get(k))
        errors.extend(f"{where}: neznámé pole {k}" for k in got if k not in (*need, *may))
        return all(got.get(k) for k in need)
    texts = lambda v: isinstance(v, list) and bool(v) and all(isinstance(x, str) and squash(x) for x in v)

    if not keys("pravidlo", rule, ("ghsa", "knihovna", "souhrn", "podminky", "priklady"), ("neuklidni",)):
        return errors
    if (not isinstance(rule["knihovna"], str) or not re.fullmatch(r"[@a-zA-Z0-9._/-]{1,200}", rule["knihovna"])
            or not isinstance(rule["souhrn"], str) or not rule["souhrn"].strip()):
        return errors+["Neplatná knihovna nebo souhrn."]
    if not isinstance(ghsa, str) or rule["ghsa"] != ghsa or not re.fullmatch(r"GHSA(-[0-9a-z]{4}){3}", ghsa):
        errors.append("ghsa nesouhlasí s názvem souboru")
    if "neuklidni" in rule and not texts(rule["neuklidni"]):
        errors.append("neuklidni: čekán seznam textů")
    ids = []
    for n, p in enumerate(rule["podminky"] if isinstance(rule["podminky"], list) else []):
        if not keys(f"podmínka {n + 1}", p, ("id", "text", "kdyz_neplati"), ("hledej", "vyvraci", "vychozi", "mimo_kod")):
            continue
        if (not isinstance(p["id"], str) or not re.fullmatch(r"[a-z0-9_-]{1,60}", p["id"])
                or not isinstance(p["text"], str) or not p["text"].strip()):
            errors.append("Neplatné id nebo text podmínky.")
            continue
        ids.append(p["id"])
        if p["kdyz_neplati"] not in DUVODY:
            errors.append(f"podmínka {p['id']}: neznámý důvod {p['kdyz_neplati']}")
        errors.extend(f"podmínka {p['id']}: {k} musí být seznam textů" for k in ("hledej", "vyvraci") if k in p and not texts(p[k]))
        errors.extend(f"podmínka {p['id']}: {k} musí být true" for k in ("vychozi", "mimo_kod") if k in p and p[k] is not True)
        if not (p.get("hledej") or p.get("vychozi") or p.get("mimo_kod")):
            errors.append(f"podmínka {p['id']}: chybí hledej, vychozi nebo mimo_kod")
    if not ids or len(ids) != len(set(ids)):
        errors.append("podminky: čekán seznam s různými id")
    examples = rule["priklady"] if isinstance(rule["priklady"], list) else []
    for n, e in enumerate(examples):
        if not keys(f"příklad {n + 1}", e, ("popis", "vysledek", "soubory"), ("neplati",)):
            continue
        if (not isinstance(e["popis"], str) or e["vysledek"] not in ("tyka_se", "netyka_se")
                or (e["vysledek"] == "tyka_se" and "neplati" in e)
                or (e["vysledek"] == "netyka_se" and e.get("neplati") not in ids)):
            errors.append(f"příklad {n + 1}: netyka_se potřebuje neplati s id podmínky, tyka_se ho mít nesmí")
        if not isinstance(e["soubory"], dict) or not all(
                isinstance(t, str) and isinstance(f, str) and re.fullmatch(r"[\w./@ ()-]{1,250}", f)
                and all(part not in ("", ".", "..") for part in f.split("/")) for f, t in e["soubory"].items()):
            errors.append(f"příklad {n + 1}: soubory jsou cesta: text")
    results = {e.get("vysledek") for e in examples if isinstance(e, dict) and isinstance(e.get("vysledek"), str)}
    if not {"tyka_se", "netyka_se"} <= results:
        errors.append("priklady: potřebuje aspoň jeden pro tyka_se i netyka_se")
    return errors


def search(rule, files):
    """Stav každé podmínky podle textu souborů. files: cesta → text."""
    code = [squash(t) for t in files.values()]
    hit = lambda patterns: any(squash(p) in t for p in patterns or [] for t in code)
    return {p["id"]: ANO if hit(p.get("hledej")) else NE if hit(p.get("vyvraci")) else VYCHOZI if p.get("vychozi") else NENALEZENO
            for p in rule["podminky"]}


def check_examples(rule):
    """Pravidlo musí na vlastních příkladech ukazovat správným směrem."""
    errors, outside = [], {p["id"] for p in rule["podminky"] if p.get("mimo_kod")}
    for e in rule["priklady"]:
        found = search(rule, e["soubory"])
        if e["vysledek"] == "tyka_se":
            errors += [f"{e['popis']}: podmínka {i} vyšla {s}" for i, s in found.items() if s not in (ANO, VYCHOZI) and not (i in outside and s == NENALEZENO)]
        elif found[e["neplati"]] in (ANO, VYCHOZI):
            errors.append(f"{e['popis']}: podmínka {e['neplati']} měla neplatit, vyšla {found[e['neplati']]}")
    return errors


def load(ghsa, folder=DIR):
    """Pravidlo, nebo None, když není. Vadné pravidlo je chyba, nesmí se tiše použít zčásti."""
    if not re.fullmatch(r"GHSA(-[0-9a-z]{4}){3}", ghsa):
        raise ValueError("Neplatný identifikátor.")
    path = Path(folder) / f"{ghsa}.yml"
    if path.is_symlink() or path.exists() and path.stat().st_size > MAX_ZNAKU*4:
        raise ValueError("Pravidlo musí být malý datový soubor.")
    if not path.exists():
        return None
    text = path.read_text(encoding="utf-8")
    if len(text) > MAX_ZNAKU:
        raise ValueError(f"{ghsa}: pravidlo je delší než {MAX_ZNAKU} znaků")
    rule = decode(text)
    errors = validate(rule, ghsa) or check_examples(rule)
    if errors:
        raise ValueError(f"{ghsa}: " + "; ".join(errors))
    return rule


def for_prompt(rule):
    """Část pravidla pro AI. Bez příkladů: ty jsou pro kontrolu pravidla a sváděly by k porovnávání s ukázkou."""
    return yaml.safe_dump({k: rule[k] for k in ("souhrn", "podminky", "neuklidni") if k in rule}, allow_unicode=True, sort_keys=False)
