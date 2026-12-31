// Kopie z tlačítka a instalace z terminálu sdílejí package.json, liší se jen místním wrangler.toml.
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unstable_readConfig as readConfig } from "wrangler";
import { ACCOUNT_CRON } from "../src/cf/auto";

let dir: string;
const path = (...names: string[]) => join(dir, ...names);
const run = (...args: string[]) => {
  rmSync(path("calls.log"), { force: true });
  const { status } = spawnSync(process.execPath, ["scripts/wrangler.mjs", ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH },
    timeout: 10000,
  });
  return { status, calls: readFileSync(path("calls.log"), "utf8").trim().split("\n") };
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ops-wrangler-"));
  mkdirSync(path("scripts"));
  for (const f of ["wrangler.mjs", "konfigurace.mjs"]) copyFileSync(join("scripts", f), path("scripts", f));
  mkdirSync(path("node_modules/wrangler/bin"), { recursive: true });
  writeFileSync(
    path("node_modules/wrangler/bin/wrangler.js"),
    `const fs=require("node:fs");
fs.appendFileSync("calls.log",process.argv.slice(2).join(" ")+"\\n");
if(process.argv[2]==="d1"&&fs.existsSync("chyba"))process.exit(3);`,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("kopie z tlačítka před každým nasazením spustí migrace přes vazbu a po jejich chybě nenasadí", () => {
  const migrations = "d1 migrations apply DB --remote";
  for (let i = 0; i < 2; i++) expect(run("deploy")).toEqual({ status: 0, calls: [migrations, "deploy"] });
  for (const flag of ["--dry-run", "--dry-run=true", "--help", "--env=staging", "--config=staging.jsonc"])
    expect(run("deploy", flag).calls).toEqual(["deploy " + flag]);
  writeFileSync(path("chyba"), "");
  expect(run("deploy")).toEqual({ status: 3, calls: [migrations] });
});
it("adresu kopie na GitHubu předá hubu bez přihlašovacích údajů", () => {
  const git = (...args: string[]) => spawnSync("git", args, { cwd: dir });
  git("init", "-q");
  git("remote", "add", "origin", "https://pristup@github.com/nekdo/muj-hub.git");
  expect(run("deploy").calls[1]).toBe("deploy --var COPY_REPO:nekdo/muj-hub --var COPY_UPDATES:0");
  mkdirSync(path(".github/workflows"), { recursive: true });
  writeFileSync(path(".github/workflows/aktualizace.yml"), "");
  expect(run("deploy").calls[1]).toBe("deploy --var COPY_REPO:nekdo/muj-hub --var COPY_UPDATES:1");
  git("remote", "set-url", "origin", "https://gitlab.com/nekdo/muj-hub.git");
  expect(run("deploy").calls[1]).toBe("deploy");
});
it("s místním wrangler.toml se jen nasadí a každý příkaz dostane toto nastavení", () => {
  writeFileSync(path("wrangler.toml"), "");
  expect(run("deploy").calls).toEqual(["deploy --config wrangler.toml"]);
  expect(run("secret", "put", "KLIC").calls).toEqual(["secret put KLIC --config wrangler.toml"]);
  expect(run("dev", "--config", "jiny.toml").calls).toEqual(["dev --config jiny.toml"]);
});
// V kopii z tlačítka Cloudflare šablonu přepíše (jméno, ID databáze), shodu hlídá jen zdrojový repozitář.
it.skipIf(!existsSync("instalace/wrangler.jsonc"))("šablona tlačítka se od instalace z terminálu liší jen vstupem a chybějícími proměnnými", () => {
  const button = readConfig({ config: "instalace/wrangler.jsonc" });
  const terminal = readConfig({ config: "instalace/wrangler.example.toml" });
  for (const key of ["name", "compatibility_date", "workers_dev", "preview_urls"] as const)
    expect(button[key], key).toEqual(terminal[key]);
  expect(button.triggers.crons).toEqual([...terminal.triggers.crons!, ACCOUNT_CRON]);
  expect(button.assets).toEqual(terminal.assets);
  expect(button.d1_databases).toEqual([
    { ...terminal.d1_databases[0], database_id: "00000000-0000-0000-0000-000000000000" },
  ]);
  expect(button.main).toMatch(/src[/\\]button\.ts$/);
  // Každá proměnná v šabloně by přidala pole do formuláře tlačítka.
  expect(button.vars).toEqual({});
  expect(button.keep_vars).toBe(true);
  // Bez bloku selže sestavení každého pull requestu s novou verzí. Vazby na ostrá data v něm být nesmí.
  expect(button.previews).toEqual({});
});
