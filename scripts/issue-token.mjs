#!/usr/bin/env node
import { randomBytes, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { wranglerArgs } from "./konfigurace.mjs";

function stop(message) {
  console.error(message);
  process.exit(1);
}
const [id, ...flags] = process.argv.slice(2);
if (
  !id ||
  !/^[a-z0-9][a-z0-9._:-]{0,79}$/.test(id) ||
  id.startsWith("account:") ||
  new Set(flags).size !== flags.length ||
  flags.some((f) => !["--remote", "--obnovit"].includes(f))
)
  stop("Použití node scripts/issue-token.mjs <id-webu> [--remote] [--obnovit]");
const renew = flags.includes("--obnovit");
const token = randomBytes(32).toString("base64url");
const hash = createHash("sha256").update(token).digest("hex");
const now = new Date().toISOString();
const active = `EXISTS (SELECT 1 FROM projects WHERE id='${id}' AND active=1 AND scope='web')`;
// Výběr i zápis jsou jediný příkaz, takže dvě souběžná první vydání se nepřepíšou.
const sql = renew
  ? `UPDATE push_tokens SET token_sha256='${hash}',rotated_at='${now}' WHERE project_id='${id}' AND ${active} RETURNING project_id`
  : `INSERT INTO push_tokens (project_id,token_sha256,created_at) SELECT '${id}','${hash}','${now}' WHERE ${active}
    ON CONFLICT(project_id) DO NOTHING RETURNING project_id`;
const dir = ".wrangler";
if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
if (!lstatSync(dir).isDirectory()) stop("Zkontroluj místní adresář .wrangler. Nesmí to být odkaz.");
const target = mkdtempSync(join(dir, "predani-"));
const file = join(target, "OPS_HUB_TOKEN.txt");
// Nedostatek místa nesmí zneplatnit přístup, který dosud fungoval.
writeFileSync(file, token + "\n", { flag: "wx", mode: 0o600 });
const scope = flags.includes("--remote") ? "--remote" : "--local";
const child = spawnSync(process.execPath, wranglerArgs(["d1", "execute", "DB", scope, "--json", "--command", sql]), {
  stdio: ["ignore", "pipe", "pipe"],
  encoding: "utf8",
});
let reply;
if (child.status === 0)
  try {
    const output = child.stdout;
    [reply] = JSON.parse(output.slice(output.search(/^\[/m)));
  } catch {
    /* Výsledek nemusí být potvrzený, ačkoli zápis proběhl. */
  }
if (!reply?.success || !Array.isArray(reply.results))
  stop(`Neznám výsledek zápisu do D1. Zkontroluj přístup k databázi, případný klíč je v ${file}.`);
if (!reply.results.length) {
  rmSync(target, { recursive: true });
  stop(
    renew
      ? "Chybí aktivní web nebo dosavadní klíč. Zkontroluj ID a databázi."
      : "Web musí být v hubu aktivní. Existující klíč můžeš vyměnit pomocí --obnovit, původní přestane fungovat.",
  );
}
if (reply.results.length !== 1 || reply.results[0].project_id !== id)
  stop(`Neočekávaná odpověď D1. Zkontroluj přístup. Případný klíč je v ${file}.`);
console.log(`Klíč pro ${id} (${scope === "--remote" ? "účet Cloudflare" : "místní D1"}) je v ${file}
Ulož obsah do secrets webu jako OPS_HUB_TOKEN a po předání soubor smaž.`);
