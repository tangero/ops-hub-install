#!/usr/bin/env node
// Wrangler se správným nastavením: `npm run wrangler -- secret put NAZEV`, `npm run dev`, `npm run deploy`.
// V kopii z tlačítka Deploy to Cloudflare spustí `deploy` nejdřív migrace, volá ho tam Workers Builds.
import { spawn } from "node:child_process";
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
process.exitCode = failed || (await run(argv));
