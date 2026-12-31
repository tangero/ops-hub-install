#!/usr/bin/env node
// Wrangler se správným nastavením: `npm run wrangler -- secret put NAZEV`, `npm run dev`, `npm run deploy`.
// V kopii z tlačítka Deploy to Cloudflare spustí `deploy` nejdřív migrace, volá ho tam Workers Builds.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { hasLocalConfig, wranglerArgs } from "./konfigurace.mjs";

const argv = process.argv.slice(2);
let child;
process.on("SIGINT", () => {}); // Ctrl+C dostane Wrangler z terminálu sám, počkáme na jeho konec
process.on("SIGTERM", () => child?.kill("SIGTERM"));
const run = (args, stdin = "inherit") =>
  new Promise((resolve, reject) => {
    child = spawn(process.execPath, wranglerArgs(args), { stdio: [stdin, "inherit", "inherit"] });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });

const button = argv[0] === "deploy" && !hasLocalConfig();
// Přepínač může mířit na jinou databázi (--env, --config) nebo nic nenasazovat (--dry-run, --help).
if (button && argv.length > 1) console.log("S přepínači se migrace nespouštějí, případně je pusť sám.");
// Bez vstupu se Wrangler neptá. Po odmítnutí by skončil úspěchem a nasadil by se hub bez migrací.
const failed = button && argv.length === 1 ? await run(["d1", "migrations", "apply", "DB", "--remote"], "ignore") : 0;
/** Adresa kopie na GitHubu do odkazů na aktualizaci. V adrese může být přístupový klíč, bereme jen vlastníka a jméno. */
function copyRepo() {
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return /github\.com[/:]([\w-]+\/[\w.-]+?)(?:\.git)?\/?\s*$/.exec(url)?.[1] ?? null;
  } catch {
    return null;
  }
}
const repo = button && argv.length === 1 ? copyRepo() : null;
// Bez workflow by nová verze neměla na GitHubu co nabídnout. Jeho vložení spustí nové nasazení, takže se stav sám opraví.
const prepared = existsSync(".github/workflows/aktualizace.yml") ? 1 : 0;
process.exitCode = failed || (await run(repo ? [...argv, "--var", "COPY_REPO:" + repo, "--var", "COPY_UPDATES:" + prepared] : argv));
