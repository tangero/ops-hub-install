import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const WRANGLER = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const LOCAL = "wrangler.toml";
/** Nastavení instalace z terminálu. Kopie založená tlačítkem ho nemá a používá wrangler.jsonc. */
export const hasLocalConfig = () => existsSync(LOCAL);
/** Wrangler dává wrangler.jsonc přednost před wrangler.toml, místní nastavení proto dostane výslovně. */
export const wranglerArgs = (argv) => [
  WRANGLER,
  ...argv,
  ...(hasLocalConfig() && !argv.some((a) => /^(?:-c|--config)(?:=|$)/.test(a)) ? ["--config", LOCAL] : []),
];
