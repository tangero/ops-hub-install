// Sdílený seznam pro vydání i pro soukromý repozitář hlídače.
// Místní model, stažená pravidla, pracovní soubory a klíče se nesbírají.
import { lstatSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export const WATCH = ["watch", "triage", "locks", "pravidla", "posouzeni", "local_ai", "sdileni"].map(
  (name) => `scripts/${name}.py`,
);
export const WATCH_FILES = ["README.md", ".github/workflows/watch.yml", ".github/workflows/sdileni.yml", ...WATCH];

function check(file, directory, required) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat && !required) return;
  if (!stat || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1))
    throw new Error("Chybí soubor hlídače, je odkazem nebo má nečekaný typ. Zkontroluj " + file);
}
function paths(root, files, required) {
  check(root, true, true);
  for (const file of files) {
    // Každá součást cesty se posuzuje zvlášť. Odkaz v nadřazené složce
    // by jinak prošel i pro obyčejný koncový soubor.
    let dir = root;
    for (const part of file.split("/").slice(0, -1)) {
      dir = join(dir, part);
      check(dir, true, required);
    }
    check(join(root, file), false, required);
  }
}
export function watcherFiles(root = "bezpecnost") {
  paths(root, WATCH_FILES, true);
  return new Map(WATCH_FILES.map((file) => [file, readFileSync(join(root, file))]));
}

export function prepareWatcher(dir, bundle, id, inventory, empty) {
  const mark = ".ops-hub-bezpecnost";
  const sign = `Soubory spravuje ops-hub (npm run bezpecnost), hub ${id}\n`;
  const files = [...WATCH_FILES, mark, "inventory.yml"];
  paths(dir, files, false);
  if (!empty) {
    const path = join(dir, mark);
    if (!lstatSync(path, { throwIfNoEntry: false }) || readFileSync(path, "utf8") !== sign)
      throw new Error("Repozitář už patří jinému hubu nebo obsahuje něco jiného. Zvol jiný název přes --repo=.");
  }
  for (const name of WATCH_FILES) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bundle.get(name));
  }
  writeFileSync(join(dir, mark), sign);
  writeFileSync(join(dir, "inventory.yml"), `# Vytvořeno z weby.yml\n${JSON.stringify(inventory, null, 2)}\n`);
  return files;
}
