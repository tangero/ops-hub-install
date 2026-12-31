// Nové verze ops-hubu. Hub je jen zjistí a popíše, sám sebe nemění: klíč s právem zápisu nemá.
import own from "../verze.json";
import { announce, channels } from "./alerts";
import { readText } from "./http";
import { newer, parseReleases, type Release } from "./release-format";
import type { Env } from "./types";

// Cesta přes github.com přesměruje na obsah souboru. Žádný klíč ani údaj o hubu se neposílá.
const SOURCE = "https://github.com/tangero/ops-hub-install/raw/main/verze.json";
export const OWN = parseReleases(own);
export const VERSION = OWN[0].verze;

async function download() {
  const r = await fetch(SOURCE, { signal: AbortSignal.timeout(10_000), headers: { "User-Agent": "ops-hub" } });
  if (!r.ok) {
    await r.body?.cancel();
    throw new Error("HTTP " + r.status);
  }
  const text = await readText(r, 256 * 1024);
  if ("error" in text) throw new Error("příliš velký soubor");
  return parseReleases(JSON.parse(text.content));
}

/** Načte a uloží novější verze. Null znamená nedostupný popis, uložený pak zůstane. Zprávy neposílá. */
export async function refreshRelease(env: Env, now: Date, current = VERSION): Promise<Release[] | null> {
  let all: Release[];
  try {
    all = await download();
  } catch {
    return null;
  }
  const list = all.filter((x) => newer(x.verze, current));
  await env.DB.prepare(
    "INSERT INTO release_list(id,body,checked_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,checked_at=excluded.checked_at",
  )
    .bind(JSON.stringify(list), now.toISOString())
    .run();
  return list;
}

export async function checkRelease(env: Env, now: Date, current = VERSION): Promise<string> {
  const list = await refreshRelease(env, now, current);
  // Nedostupný GitHub není mezera v hlídání webů, zkusí se to za hodinu.
  if (!list) return "Popis nové verze se nepodařilo načíst, další pokus za hodinu";
  if (!list.length) return "poslední verze " + current;
  let failed = 0;
  for (const channel of channels(env)) {
    // Místo se zabere předem, souběžný běh tak stejnou zprávu nepošle podruhé.
    const claim = await env.DB.prepare("INSERT INTO release_sent(channel,version,sent_at) VALUES(?,?,?) ON CONFLICT DO NOTHING")
      .bind(channel, list[0].verze, now.toISOString())
      .run();
    if (!claim.meta.changes) continue;
    try {
      await announce(env, channel, list);
    } catch {
      failed++;
      await env.DB.prepare("DELETE FROM release_sent WHERE channel=? AND version=?").bind(channel, list[0].verze).run();
    }
  }
  if (failed) throw new Error("Zprávu o nové verzi se nepodařilo odeslat");
  return "nová verze " + list[0].verze;
}

/** Podklad pro stránku. Po aktualizaci uložený seznam ještě den nese i právě nainstalovanou verzi, proto se znovu filtruje. */
export async function releaseState(env: Env, button: boolean, current = VERSION) {
  const row = await env.DB.prepare("SELECT body,checked_at FROM release_list WHERE id=1").first<{ body: string; checked_at: string }>();
  const waiting = row ? (JSON.parse(row.body) as Release[]).filter((r) => newer(r.verze, current)) : [];
  const repo = env.COPY_REPO ?? "";
  const copy = button && /^[\w-]{1,39}\/[\w.-]{1,100}$/.test(repo) ? repo : null;
  return {
    current,
    checked_at: row?.checked_at ?? null,
    waiting,
    history: OWN,
    install: button ? "button" : "terminal",
    repo: copy,
    // Hub do repozitáře nevidí, stav zjistí nasazení. Bez údaje na nic neupozorňuje.
    prepared: copy && /^[01]$/.test(env.COPY_UPDATES ?? "") ? env.COPY_UPDATES === "1" : null,
  };
}
