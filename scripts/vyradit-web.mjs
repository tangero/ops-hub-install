#!/usr/bin/env node
// Trvalé vyřazení pro weby.yml nebo soukromý inventář. Samotné odebrání ze souboru je pauza.
import { spawnSync } from "node:child_process";
import { wranglerArgs } from "./konfigurace.mjs";

function stop(message) {
  console.error(message);
  process.exit(1);
}
const [id, ...flags] = process.argv.slice(2);
if (!id || !/^[a-z0-9][a-z0-9._:-]{0,79}$/.test(id) || id.startsWith("account:") ||
    flags.length !== new Set(flags).size || flags.some(f => f !== "--remote" && f !== "--potvrdit=" + id))
  stop("Použití node scripts/vyradit-web.mjs <id-webu> [--remote] [--potvrdit=<id-webu>]");
const scope = flags.includes("--remote") ? "--remote" : "--local";
const done = flags.includes("--potvrdit=" + id);
// Jediný databázový příkaz. Opakované ověření vylučuje záměnu webu, který už je znovu aktivní.
const filter = `FROM projects WHERE id='${id}' AND active=0 AND scope='web'
  AND NOT EXISTS(SELECT 1 FROM retired_projects WHERE project_id=projects.id)
  AND NOT EXISTS(SELECT 1 FROM site_list,json_each(site_list.body,'$.paused') w WHERE w.value->>'id'=projects.id)`;
const command = done
  ? `INSERT INTO retired_projects(project_id,retired_at)
     SELECT id,'${new Date().toISOString()}' ${filter} RETURNING project_id`
  : `SELECT id AS project_id, EXISTS(SELECT 1 FROM push_tokens WHERE project_id=projects.id) AS issued ${filter}`;
const result = spawnSync(process.execPath, wranglerArgs(["d1", "execute", "DB", scope, "--json", "--command", command]),
  { encoding:"utf8", stdio:["ignore","pipe","pipe"] });
let out;
if (!result.status && !result.error) {
  try { [out] = JSON.parse(result.stdout.slice(result.stdout.search(/^\[/m))); } catch { /* Bez důkazu změnu nepotvrdíme. */ }
}
if (!out?.success || !Array.isArray(out.results)) stop("Výsledek neznám. Ověř databázi, migrace a stav webu před dalším pokusem.");
if (out.results.length !== 1 || out.results[0].project_id !== id)
  stop("Očekávám pozastavený web ze souboru. Vyčkej na změnu registru. Web přidaný na stránce odeber ve Správě webů.");
const where = scope === "--remote" ? "Cloudflare" : "místní D1";
if (done) console.log(`Vyřazeno (${where}) · ${id}. Původní klíč už neplatí. Historie zůstává pod původním ID.`);
else console.log(`Náhled (${where}) · ${id}. ${out.results[0].issued ? "Platí uložený klíč, po potvrzení ho odvoláš." : "Bez klíče."}
Historie zůstane oddělená, při návratu budeš potřebovat nové ID. Pro potvrzení přidej --potvrdit=${id}.`);
