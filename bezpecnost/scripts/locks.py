"""Podklady pro třídění (triage.py): zámky npm a pnpm z GitHubu a zkušební hromadná aktualizace.

Zkouška mění jen zámek v dočasné složce: --package-lock-only a --lockfile-only nic neinstalují, --ignore-scripts nic
nespouští a npm ani pnpm nedostane z prostředí žádné klíče. Co se nepodaří zjistit, je None, tedy „neověřeno“, ne dobrá zpráva.
"""
import json
import os
import re
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath
from urllib.error import HTTPError

import yaml

from triage import SESTAVENI, VAZNE, VYVOJ, bucket, dev_only, lock_copies, pnpm_copies, pnpm_importers, still_vulnerable

LOCK, PNPM_LOCK, WORKSPACE = "package-lock.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"
NPM_FLAGS = ["--package-lock-only", "--ignore-scripts", "--no-fund"]


def package_names(names):
    """Argument příkazu je přesné jméno z registru, nikdy cesta, volba, alias nebo URL."""
    return all(isinstance(n, str) and len(n) <= 214 and re.fullmatch(
        r"(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*/)?[a-zA-Z0-9][a-zA-Z0-9._-]*", n) for n in names)


def trial_update(package_json, lock, npmrc="", packages=(), run=subprocess.run):
    """Zámek po `npm audit fix` bez --force a `npm update` zranitelných knihoven, nebo None, když zkouška nedoběhla.

    Samotný audit fix nechává i knihovny, které jde povýšit v povoleném rozsahu (picomatch 2.3.1 → 2.3.2).

    Z .npmrc se bere jen legacy-peer-deps, bez něj se některé weby nesestaví. Ostatní řádky mohou nést tokeny.
    """
    if not package_names(packages):
        return None
    legacy = re.search(r"^\s*legacy-peer-deps\s*=\s*true\s*$", npmrc, re.M)
    with tempfile.TemporaryDirectory() as d:
        Path(d, "package.json").write_text(package_json, encoding="utf-8")
        Path(d, LOCK).write_text(lock, encoding="utf-8")
        env = {"PATH": os.environ.get("PATH", ""), "HOME": d, "npm_config_update_notifier": "false"}
        try:
            for cmd in (["audit", "fix"], ["update", *packages, "--no-audit"])[:1 + bool(packages)]:
                r = run(["npm", *cmd, *NPM_FLAGS, *["--legacy-peer-deps"] * bool(legacy)], cwd=d, env=env, capture_output=True, text=True, timeout=180)
                # U audit fix kód 1 znamená i „něco zbylo“, skutečnou chybu poznáme jen podle výpisu.
                if r.returncode not in ((0, 1) if cmd[0] == "audit" else (0,)) or "npm error" in r.stderr or "npm ERR!" in r.stderr:
                    return None
            return json.loads(Path(d, LOCK).read_text(encoding="utf-8"))
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return None


def trial_pnpm(files, packages, run=subprocess.run):
    """Zámek po `pnpm update` zranitelných knihoven, nebo None. files: cesta → text, včetně zámku.

    Verzi pnpm určuje packageManager, jiná by mohla zámek přepsat po svém.
    """
    try:
        if not packages or not package_names(packages):
            return None
        found = re.match(r"pnpm@(\d+\.\d+\.\d+)(\+|$)", json.loads(files["package.json"]).get("packageManager") or "")
        if not found:
            return None
        with tempfile.TemporaryDirectory() as d:
            for name, text in files.items():
                path = Path(d, name)
                if not path.resolve().is_relative_to(Path(d).resolve()):
                    return None
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text, encoding="utf-8")
            env = {"PATH": os.environ.get("PATH", ""), "HOME": d, "npm_config_update_notifier": "false", "CI": "1"}
            # S -r pnpm samostatný projekt mlčky přeskočí, bez -r zase ve workspace aktualizuje jen kořen.
            every = ["-r"] if WORKSPACE in files else []
            r = run(["npx", "-y", f"pnpm@{found[1]}", "update", *every, "--lockfile-only", "--ignore-scripts", "--depth", "Infinity", *packages],
                    cwd=d, env=env, capture_output=True, text=True, timeout=180)
            return load_yaml(Path(d, PNPM_LOCK).read_text(encoding="utf-8")) if r.returncode == 0 else None
    except (OSError, ValueError, KeyError, AttributeError, yaml.YAMLError, subprocess.TimeoutExpired):
        return None


def load_yaml(text):
    """Zámek má desítky tisíc řádků, čistě pythoní čtení trvá mnohonásobně déle."""
    lock = yaml.load(text, Loader=getattr(yaml, "CSafeLoader", yaml.SafeLoader))
    if not isinstance(lock, dict):
        raise ValueError("zámek není slovník")
    return lock


def attempt(fn, *args):
    """Verze mimo SemVer nebo nečitelný rozsah = neví se."""
    try:
        return fn(*args)
    except (ValueError, KeyError, TypeError, AttributeError):
        return None


def sort_alerts(alerts, contexts, fetch, errors, trial=trial_update, pnpm_trial=trial_pnpm, *, trial_repos=None):
    """Doplní hlášením `group`, `copies` a u nejasných `unclear`. fetch(repo, cesta) vrací text souboru."""
    by_lock = {}
    for a in alerts:
        by_lock.setdefault((a["repo"], a["manifest"]), []).append(a)

    def one(key):
        (repo, manifest), rows = key, by_lock[key]
        ctx, lock, text, after, problem = contexts.get(repo), None, None, None, []
        name = PurePosixPath(manifest).name
        known, pnpm = name in (LOCK, PNPM_LOCK), name == PNPM_LOCK
        copies_of = pnpm_copies if pnpm else lock_copies
        near = lambda name: fetch(repo, str(PurePosixPath(manifest).parent / name))
        if known:
            try:
                text = fetch(repo, manifest)
                lock = load_yaml(text) if pnpm else json.loads(text)
            except (HTTPError, OSError, ValueError, yaml.YAMLError) as e:
                if isinstance(e, HTTPError):
                    e.close()
                problem.append(f"Třídění {repo}: {manifest} nejde přečíst ({getattr(e, 'code', None) or type(e).__name__})")
        if lock and pnpm and attempt(pnpm_copies, lock, "") is None:
            lock = None
        for a in rows:
            a["copies"] = (attempt(copies_of, lock, a["package"]) or []) if lock else []
            a["dev"] = attempt(dev_only, a["range"], a["copies"])
        # Zkouška stojí desítky vteřin, proto jen kde rozhoduje.
        todo = [a for a in rows if a["severity"] in VAZNE and a["relationship"] == "transitive"
                and bucket(a, ctx, a["dev"]) not in (SESTAVENI, VYVOJ)]
        workspace = False
        approved = trial_repos is None or repo in trial_repos
        if lock and todo and approved:
            try:
                def optional(name):
                    try:
                        return near(name)
                    except HTTPError as e:
                        if e.code != 404:
                            raise
                        e.close()
                        return ""
                names = sorted({a["package"] for a in todo})
                if pnpm and lock.get("pnpmfileChecksum"):
                    after = None  # .pnpmfile.cjs mění závislosti a cizí skript kvůli zkoušce nespouštíme
                elif pnpm:
                    files = {str(PurePosixPath(i, "package.json")): None for i in pnpm_importers(lock)}
                    files = {f: near(f) for f in files} | {PNPM_LOCK: text}
                    space = optional(WORKSPACE)
                    workspace = bool(space)
                    after = pnpm_trial(files | ({WORKSPACE: space} if space else {}), names)
                else:
                    after = trial(near("package.json"), text, optional(".npmrc"), names)
            except (HTTPError, OSError, KeyError) as e:
                if isinstance(e, HTTPError):
                    e.close()
                after = None
        for a in rows:
            # Bez nalezené zranitelné kopie zkouška nic nedokazuje: prázdný seznam by vypadal jako opraveno.
            left = attempt(lambda: still_vulnerable(a["range"], copies_of(after, a["package"]))) if after and a["dev"] is not None else None
            a["group"] = bucket(a, ctx, a["dev"], left)
            a["workspace"] = workspace
            a["unclear"] = ("zatím umíme číst jen package-lock.json a pnpm-lock.yaml" if not known
                            else "zámek nejde přečíst" if not lock
                            else "v zámku není zranitelná verze" if a["dev"] is None
                            else "síťová zkouška aktualizace je vypnutá" if not approved
                            else "zkušební aktualizace nedoběhla")
        return problem

    with ThreadPoolExecutor(4) as pool:
        for problem in pool.map(one, sorted(by_lock)):
            errors += problem
    return alerts
