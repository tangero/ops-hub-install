// Nakopíruje šablonu do místní kopie webu. Nikdy nezapisuje do GitHubu.
import { existsSync, readFileSync, writeFileSync, mkdirSync, realpathSync, lstatSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { applicationRoot, load } from "./nastroje/lock.mjs";
const root = process.argv[2] && realpathSync(process.argv[2]);
if (
  !root ||
  process.argv.length > 4 ||
  execFileSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim() !== root
)
  throw Error("Uveď kořen pracovního repozitáře a volitelně složku samostatného webu.");
load(applicationRoot(root, process.argv[3]));
const here = dirname(fileURLToPath(import.meta.url));
const files = [
  ["ops-oprava.yml", "workflows/ops-oprava.yml"],
  ...["package.json", "package-lock.json", "build.mjs", "compare.mjs", "review.mjs", "lock.mjs"].map((f) => [
    "nastroje/" + f,
    "ops-oprava/" + f,
  ]),
];
const changes = [];
for (const [source, target] of files) {
  const dest = resolve(root, ".github", target);
  for (const p of [join(root, ".github"), dirname(dest), dest])
    if (existsSync(p) && lstatSync(p).isSymbolicLink()) throw Error("Cíl nesmí být odkaz.");
  const data = readFileSync(join(here, source));
  if (existsSync(dest)) {
    if (!data.equals(readFileSync(dest))) throw Error("Cíl už obsahuje jinou verzi. Porovnej soubory v " + target);
  } else changes.push([dest, data]);
}
for (const [dest, data] of changes) {
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, data, { flag: "wx" });
}
console.log("Doplněno souborů " + changes.length + ". Zkontroluj změny v .github a zařaď je do vlastní revize.");
