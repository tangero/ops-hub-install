#!/usr/bin/env node
// Server používá jen soubory ukázky, dočasnou D1 a místní runtime bez odchozí sítě.
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { buildSync } from "esbuild";
import { Miniflare, convertV4MiniflareOptions, Response as Reply } from "miniflare";
import { unstable_splitSqlQuery as split } from "wrangler";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFileSync(join(root, file), "utf8");
const intro = `<section id="demo" aria-label="Místní ukázka">
   <div><strong>Místní ukázka</strong> · Tři smyšlené weby. Po ukončení serveru se změny ztratí. Nezadávej soukromé údaje.</div>
   <div class="sim"><b>Odezva obchodu</b>
   <div role="group" aria-label="Vyzkoušet výsledek kontroly">
     <button type="button" data-result="fail" aria-pressed="true">Výpadek</button>
     <button type="button" data-result="unknown" aria-pressed="false">Bez měření</button>
     <button type="button" data-result="ok" aria-pressed="false">V pořádku</button>
   </div></div>
   <div role="status">Na kartě K řešení začni nálezem Dostupnost webu. Pak vyzkoušej, co se stane při chybějícím měření a po opravě.</div>
 </section>`;
const css = `
#access,#connectAgent,#settings,#settingsMenu,#login {display:none!important}
#demo {margin:16px 0 0;padding:14px 18px;background:#eef7f7;border:1px solid #b5d5d4;border-radius:10px;color:#234654;font-size:14px}
#demo strong {color:#06545c}
#demo .sim,#demo [role=group]{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
#demo .sim {margin:10px 0;gap:14px}
#demo button {font-size:14px;min-height:36px}
#demo button[aria-pressed=true]{background:#07595f;color:white;border-color:#07595f}
#demo button[data-result=fail][aria-pressed=true]{background:#a42f26;border-color:#a42f26}
#demo button[data-result=unknown][aria-pressed=true]{background:#465c69;border-color:#465c69}
@media (max-width:560px) {
  #demo {padding:12px;font-size:13px}
  #demo .sim {gap:5px}
  #demo [role=group]{width:100%;gap:4px}
  #demo button{flex:1;padding:5px 3px;min-height:44px;font-size:13px;line-height:1.2}
}`;
function assets() {
  const index = read("public/index.html")
    .replace('data-feedback="hub"', 'data-feedback="demo"')
    .replace("<title>Ops hub", "<title>Místní ukázka · Ops hub")
    .replace("</head>", '<script defer src="/ukazka.js"></script></head>')
    .replace('<div id="workspace" hidden>', '<div id="workspace" hidden>' + intro);
  const files = new Map([
    ["/", ["text/html", index]],
    ["/feedback.css", ["text/css", read("public/feedback.css")]],
    ["/feedback.js", ["text/javascript", read("public/feedback.js")]],
    ["/schranka.js", ["text/javascript", read("public/schranka.js")]],
    ["/hub.css", ["text/css", read("public/hub.css") + css]],
    ["/app.js", ["text/javascript", read("public/app.js")]],
    ["/questions.js", ["text/javascript", read("public/questions.js")]],
    ["/passkey-zarizeni.js", ["text/javascript", read("public/passkey-zarizeni.js")]],
    ["/passkey.js", ["text/javascript", read("public/passkey.js")]],
    ["/releases.js", ["text/javascript", read("public/releases.js")]],
    ["/pridat.js", ["text/javascript", read("public/pridat.js")]],
    ["/skupiny.js", ["text/javascript", read("public/skupiny.js")]],
    ["/ulohy.js", ["text/javascript", read("public/ulohy.js")]],
    ["/costs.js", ["text/javascript", read("public/costs.js")]],
    ["/work.js", ["text/javascript", read("public/work.js")]],
    ["/agenti.js", ["text/javascript", read("public/agenti.js")]],
    ["/ukazka.js", ["text/javascript", read("scripts/ukazka-klient.js")]],
  ]);
  const common = Object.fromEntries(
    read("public/_headers")
      .trim()
      .split("\n")
      .slice(1)
      .map((l) => {
        const i = l.indexOf(":");
        return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
      }),
  );
  return async (req) => {
    const path = new URL(req.url).pathname;
    if (path === "/favicon.ico") return new Reply(null, { status: 204 });
    const file = files.get(path);
    return file
      ? new Reply(file[1], { headers: { ...common, "Content-Type": file[0] + "; charset=utf-8" } })
      : new Reply(null, { status: 404 });
  };
}

export async function startDemo() {
  const script = buildSync({
    entryPoints: [join(root, "scripts/ukazka-worker.ts")],
    write: false,
    bundle: true,
    format: "esm",
    target: "es2022",
  }).outputFiles[0].text;
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: "2026-12-01",
      host: "127.0.0.1",
      port: 0,
      // Příznaky aktivních zdrojů pro přehled měření. Worker volání služeb nepovoluje.
      bindings: {
        WRITE_TOKEN: randomBytes(32).toString("hex"),
        REGISTRY_REPO: "example/weby",
        CF_ANALYTICS_TOKEN: "ukazka",
        GOOGLE_SA_JSON: "{}",
      },
      d1Databases: ["DB"],
      serviceBindings: { ASSETS: assets() },
      outboundService: async () => new Reply(null, { status: 503 }),
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    for (const name of readdirSync(join(root, "migrations"))
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      await db.batch(split(read("migrations/" + name)).map((sql) => db.prepare(sql)));
    }
    const shift = Date.now() - 60000 - Date.parse("2026-12-29T22:30:00.000Z");
    const seed = (read("test/ukazka.sql") + "\n" + read("test/ukazka-mereni.sql")).replace(
      /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g,
      (iso) => new Date(Date.parse(iso) + shift).toISOString(),
    );
    await db.batch(split(seed).map((sql) => db.prepare(sql)));
    const url = await mf.ready;
    if (url.hostname !== "127.0.0.1") throw Error("Ukázka vyžaduje místní adresu.");
    return { url: url.origin, close: () => mf.dispose() };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const demo = await startDemo();
  const stop = async () => {
    await demo.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.log("Otevři místní ukázku v prohlížeči", demo.url);
  console.log("Dočasnou databázi ukázky ukončíš klávesami Ctrl+C.");
}
