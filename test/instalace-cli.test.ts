// Celá větev instalace v dočasné složce. Síť i program Wrangler jsou nahrazené, bez účtu a bez přihlašovacích údajů.
import { it, expect, beforeEach, afterEach } from "vitest";
import { WATCH_FILES } from "../scripts/balicek.mjs";
import { spawnSync, execFileSync } from "node:child_process";
import { join, dirname, delimiter } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  chmodSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  statSync,
  rmSync,
  existsSync,
  symlinkSync,
} from "node:fs";
import { addressStates, checkFlags, emailsFromInput, senderDomain, sitesFromInput } from "../scripts/pristupy.mjs";
import { GUIDES, serviceAccount, withProperty } from "../scripts/pruvodce.mjs";
import { parseSites } from "../src/registry.ts";
const project = fileURLToPath(new URL("../", import.meta.url));
let dir: string;
const path = (name: string) => join(dir, name);
const save = (name: string, content: string) => {
  mkdirSync(dirname(path(name)), { recursive: true });
  writeFileSync(path(name), content);
};
const read = (name: string) => readFileSync(path(name), "utf8");
const fixture = String.raw`
const fs=require("node:fs");
const args=process.argv.slice(2);
// Bez výslovného nastavení by Wrangler vzal wrangler.jsonc, šablonu pro tlačítko.
if(args.slice(-2).join(" ")==="--config wrangler.toml")args.splice(-2);
else if(fs.existsSync("wrangler.toml"))fs.appendFileSync("bez-nastaveni.log",args.join(" ")+"\n");
const cmd=args.join(" ");
const read=(file)=>fs.existsSync(file)?fs.readFileSync(file,"utf8"):"";
fs.appendFileSync("calls.log",cmd+"\n");
fs.appendFileSync("ucty.log",(process.env.CLOUDFLARE_ACCOUNT_ID||"-")+"\n");
const mode=read("mode");
if(cmd==="whoami --json") {
  if(mode==="odhlaseny"&&!read("prihlaseny")){console.log('{"loggedIn":false}');process.exit(1);}
  const accounts=[{id:"a".repeat(32),name:"Firma"},{id:"b".repeat(32),name:"Osobní"}];
  console.log(JSON.stringify({loggedIn:true,accounts:mode==="ucty"?accounts:accounts.slice(0,1)}));
} else if(cmd==="login") fs.writeFileSync("prihlaseny","ano");
else if(cmd==="deploy"&&mode==="adresa"&&!read("adresa")) {
  if(process.env.UKAZKA_TERMINAL&&read("dotaz")){fs.writeFileSync("adresa","ano");process.exit(0);}
  fs.writeFileSync("dotaz","ano");
  console.error("You can either deploy your worker to one or more routes or register a workers.dev subdomain here:");
  process.exit(1);
} else if(cmd==="d1 list --json") {
  console.log(JSON.stringify((mode==="db"||read("created"))?[{name:"ops-hub",uuid:"11111111-2222-4333-8444-555555555555"}]:[]));
} else if(cmd.startsWith("deployments list")) {
  if(mode==="worker")process.exit(0);
  if(mode!=="uncertain")console.error("[code: 10007]");
  process.exit(1);
} else if(cmd==="d1 create ops-hub")fs.writeFileSync("created","ok");
else if(cmd==="deploy") console.log("Published https://ops-hub.ukazka.workers.dev");
else if(cmd==="secret list --format json")console.log(JSON.stringify(read("set").split("\n").filter(Boolean).map(name=>({name}))));
else if(cmd.startsWith("secret put ")) {
  const value=fs.readFileSync(0,"utf8").trim();
  if(args[2].startsWith("ALERT_EMAIL_"))fs.appendFileSync("adresy.log",args[2]+"="+value+"\n");
  else if(value.length<32)process.exit(1);
  fs.appendFileSync("set",args[2]+"\n");
} else if(cmd==="secret delete RESEND_API_KEY")fs.writeFileSync("set",read("set").replace("RESEND_API_KEY\n",""));
else if(cmd.startsWith("email sending send "))process.exit(read("mode")==="nepripraveno"?1:0);
else if(cmd.startsWith("email sending settings "))process.exit(read("domena")===args[3]?0:1);
else if(cmd.startsWith("email sending enable ")) {
  if(!args[3].endsWith("mojedomena.cz")){console.error("Could not find a zone for "+args[3]);process.exit(1);}
  fs.writeFileSync("domena",args[3]);
} else if(cmd==="email routing addresses list") {
  // Majitel adresu potvrdí mezi druhým a třetím dotazem.
  if(mode==="bezvypisu")process.exit(1);
  const n=Number(read("dotazy"))+1;fs.writeFileSync("dotazy",String(n));
  const a=read("prijemce");
  if(!a)console.log("No destination addresses found.");
  else console.log("┌─┬─┬─┬─┐\n│ id │ email │ verified │ created │\n├─┼─┼─┼─┤\n│ 1 │ "+a+" │ "+(n>2?"2026-12-30T10:00:00Z":"pending")+" │ 2026-12-30T09:00:00Z │\n└─┴─┴─┴─┘");
} else if(cmd.startsWith("email routing addresses create "))fs.writeFileSync("prijemce",args[4]);
else if(!cmd.startsWith("d1 migrations apply DB --")&&!cmd.startsWith("deploy --dry-run"))process.exit(2);
`;
let accountInEnv: string | undefined;
const run = (mode: string, ...flags: string[]) => start(undefined, mode, ...flags);
/** `typed` jsou řádky, které uživatel napíše v terminálu. */
const start = (typed: string[] | undefined, mode: string, ...flags: string[]) => {
  const result = spawnSync(
    process.execPath,
    ["--import", pathToFileURL(path("fake.mjs")).href, path("scripts/instalace.mjs"), mode, ...flags],
    {
      cwd: dir,
      env: {
        PATH: path("bin") + delimiter + process.env.PATH,
        HOME: dir,
        NODE_NO_WARNINGS: "1",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: path(".gitconfig"),
        GIT_ALLOW_PROTOCOL: "file",
        GIT_TERMINAL_PROMPT: "0",
        ...(accountInEnv ? { CLOUDFLARE_ACCOUNT_ID: accountInEnv } : {}),
        ...(typed ? { UKAZKA_TERMINAL: "1" } : {}),
      },
      input: typed?.map((l) => l + "\n").join(""),
      encoding: "utf8",
      timeout: 10000,
    },
  );
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  expect(output).not.toContain("klíč-pro-test");
  if (existsSync(path(".dev.vars")))
    for (const row of read(".dev.vars").trim().split(/\r?\n/)) {
      const value = row.split("=")[1];
      if (value) expect(output).not.toContain(value);
    }
  return { output, code: result.status };
};
const calls = () => (existsSync(path("calls.log")) ? read("calls.log").trim().split("\n") : []);
const sites = "weby:\n  - name: example.org\n";
beforeEach(() => {
  accountInEnv = undefined;
  dir = mkdtempSync(join(tmpdir(), "ops-instalace-"));
  save("package.json", '{"type":"module"}');
  for (const name of [
    "scripts/instalace.mjs",
    "scripts/balicek.mjs",
    "scripts/pristupy.mjs",
    "scripts/pruvodce.mjs",
    "scripts/konfigurace.mjs",
    "src/registry.ts",
    "src/check-id.ts",
    "src/page-text.ts",
    "src/redact.ts",
    "src/web-probe.ts",
    "src/http.ts",
    "src/definition-scope.ts",
    "src/cf/config.ts",
    "wrangler.example.toml",
    "wrangler.jsonc",
    "weby.example.yml",
  ]) {
    save(name, readFileSync(join(project, existsSync(join(project, name)) ? name : "instalace/" + name), "utf8"));
  }
  save("node_modules/wrangler/package.json", '{"type":"commonjs"}');
  save("node_modules/wrangler/bin/wrangler.js", fixture);
  symlinkSync(join(project, "node_modules/yaml"), path("node_modules/yaml"), "dir");
  save(
    "fake.mjs",
    `import {appendFileSync,existsSync,readFileSync} from "node:fs";
  import tty from "node:tty";
  tty.isatty=()=>!!process.env.UKAZKA_TERMINAL;
  globalThis.fetch=async (url,init)=>{
   const u=new URL(url);
   appendFileSync("calls.log",(init.method??"GET")+" "+u.href+"\\n");
   if(u.origin==="https://www.example.org"&&u.pathname.startsWith("/cil/")){
    if(u.pathname==="/cil/porucha")return new Response(null,{status:503});
    return new Response("ok");
   }
   if(u.origin==="https://example.org"){
    if(u.pathname.startsWith("/cil/"))return new Response(null,{status:301,headers:{Location:"https://www.example.org"+u.pathname}});
    if (u.pathname==="/zmena")return new Response(null,{status:302,headers:{Location:"/login?access=nepredavat"}});
    if (u.pathname==="/porucha")return Response.json({status:"fail",alerts:["nepredavat"]});
    if (u.pathname==="/zdravi")return Response.json({status:"healthy"});
    if (u.pathname==="/login")throw Error("Nežádoucí přesměrování");
    return new Response("ok");
   }
   if(u.origin!=="https://ops-hub.ukazka.workers.dev"||!init.headers?.Authorization||init.redirect!=="error")throw Error("Nepovolená síť");
   if(u.pathname==="/v1/notify-test")return Response.json({results:[existsSync("odmitnuto")?{channel:"email",ok:false,error:"Cloudflare Email "+readFileSync("odmitnuto","utf8")}:{channel:"email",ok:true}]});
   return Response.json({items:[{label:"Dostupnost",state:"ok"}],sources:[]});
  };`,
  );
});
afterEach(() => {
  const wrong = existsSync(path("bez-nastaveni.log")) ? read("bez-nastaveni.log") : "";
  rmSync(dir, { recursive: true, force: true });
  expect(wrong).toBe("");
});

it("odmítne i volbu spolknutou npm, neznámou roli a opakovaný přepínač", () => {
  expect(() => checkFlags("instalace", [], { npm_config_mistni: "true" })).toThrow("oddělovač");
  expect(() => checkFlags("vydat", ["--obnovit-klic=token"])).toThrow();
  expect(() => checkFlags("pristupy", ["--dns", "--dns"])).toThrow();
  expect(() => checkFlags("bezpecnost", ["--repo=account/repo"])).not.toThrow();
  expect(() => checkFlags("pristupy", ["--ucet", "--certificates", "--access", "--dns"])).not.toThrow();
  expect(run("instalace", "--mistn").code).toBe(1);
  expect(existsSync(path("wrangler.toml"))).toBe(false);
  expect(calls()).toEqual([]);
});
it("pozná zbylou ukázkovou adresu před čtením webů, podobná cizí doména projde", () => {
  run("instalace", "--mistni");
  for (const [key, host] of [
    ["url", "example.com"],
    ["health_url", "shop.example.com"],
    ["admin_url", "example.com."],
  ]) {
    save("weby.yml", sites + "    " + key + ": https://" + host + "/cesta?param=nepredavat\n");
    const result = run("instalace", "--mistni");
    expect(result.code).toBe(1);
    expect(result.output).toContain(key);
    expect(result.output).not.toContain("nepredavat");
  }
  expect(calls()).toEqual([]);
  save("weby.yml", "weby:\n  - name: mojeexample.com\n");
  expect(run("instalace", "--mistni").code).toBe(0);
  expect(calls()).toContain("GET https://mojeexample.com/");
}, 15000);
it("místní pokus nepřejde nenápadně do nasazení ani po vynechání volby", () => {
  expect(run("instalace", "--mistni").output).toContain("instalace -- --mistni");
  save("weby.yml", sites);
  expect(run("instalace").code).toBe(1);
  expect(run("instalace", "--mistni", "--nasadit").code).toBe(1);
  expect(calls()).toEqual([]);
  expect(run("instalace", "--mistni", "--mcp").code).toBe(0);
  expect(calls()).toEqual([
    "GET https://example.org/",
    "d1 migrations apply DB --local",
    "deploy --dry-run --outdir .wrangler/ukazka",
  ]);
  expect(statSync(path(".dev.vars")).mode & 0o777).toBe(0o600);
  expect(
    new Set(
      read(".dev.vars")
        .trim()
        .split("\n")
        .map((x) => x.split("=")[1]),
    ).size,
  ).toBe(3);
  expect(run("instalace", "--nasadit", "--mcp").code).toBe(0);
  expect(calls()).toContain("POST https://ops-hub.ukazka.workers.dev/v1/verify");
}, 15000);
it("nepřepisuje cizí databázi ani Workera při kolizi a nejasné odpovědi", () => {
  save("weby.yml", sites);
  for (const mode of ["worker", "uncertain", "db"]) {
    save("mode", mode);
    expect(run("instalace").code).toBe(1);
    if (mode === "worker") expect(run("instalace", "--obnovit").code).toBe(1);
  }
  expect(calls().every((line) => /^(GET |whoami |d1 list |deployments list )/.test(line))).toBe(true);
  expect(existsSync(path(".dev.vars"))).toBe(false);
}, 15000);
it("založí jednu databázi, ověří první výsledek, zachová nastavení a obnoví jedinou roli", () => {
  save("weby.yml", sites);
  expect(run("instalace").code).toBe(0);
  const old = read(".dev.vars").trim().split("\n");
  expect(old).toHaveLength(2);
  expect(read("weby.yml")).toContain("id: example");
  expect(read("wrangler.toml")).toContain('HUB_URL = "https://ops-hub.ukazka.workers.dev"');
  expect(run("instalace").code).toBe(0);
  expect(read(".dev.vars").trim().split("\n")).toEqual(old);
  expect(run("kontrola").code).toBe(0);
  expect(calls().at(-1)).toBe("GET https://ops-hub.ukazka.workers.dev/v1/monitoring");
  const rotate = run("vydat", "--obnovit-klic=WRITE_TOKEN");
  expect(rotate.code).toBe(0);
  expect(read(".dev.vars")).toContain(old[0]);
  expect(read(".dev.vars")).not.toContain(old[1]);
  expect(calls().filter((c) => c.startsWith("d1 create"))).toHaveLength(1);
  expect(calls().filter((c) => c.startsWith("secret put"))).toEqual([
    "secret put READ_TOKEN",
    "secret put WRITE_TOKEN",
    "secret put WRITE_TOKEN",
  ]);
  expect(calls().filter((c) => c.startsWith("POST "))).toHaveLength(3);
  save(".dev.vars", old[0] + "\n" + old[0] + "\n");
  const count = calls().length;
  expect(run("vydat").code).toBe(1);
  expect(calls()).toHaveLength(count);
}, 20000);

it("první instalace projde jedním příkazem: zeptá se na weby, přihlásí a nasadí", () => {
  save("mode", "odhlaseny");
  const result = start(["nesmysl", "https://Example.org/ mujweb.cz/blog", "a", "", "n"], "instalace");
  expect(result.output).toContain("na výpadek zatím neupozorní");
  expect(result.output).toContain("„nesmysl“ není doména");
  expect(result.code, result.output).toBe(0);
  expect(parseSites(read("weby.yml")).map((s) => [s.name, s.url])).toEqual([
    ["example.org", "https://example.org/"],
    ["mujweb.cz", "https://mujweb.cz/blog"],
  ]);
  expect(calls().filter((c) => c === "login")).toHaveLength(1);
  expect(calls()).toContain("d1 create ops-hub");
  expect(result.output).toContain("https://ops-hub.ukazka.workers.dev");
  expect(result.output).toContain("npm run pruvodce");
}, 15000);
it("bez terminálu nečeká na odpověď a řekne, co chybí", () => {
  save("mode", "odhlaseny");
  const out = run("instalace", "--weby=example.org");
  expect(out.code).toBe(1);
  expect(out.output).toContain("wrangler login");
  save("mode", "ucty");
  const accounts = run("instalace");
  expect(accounts.code).toBe(1);
  expect(accounts.output).toContain("CLOUDFLARE_ACCOUNT_ID");
  expect(calls().some((c) => /^(login|d1|deploy)/.test(c))).toBe(false);
  expect(run("instalace", "--weby=jiny.cz").output).toContain("už máš");
  save("mode", "");
  const again = run("instalace", "--weby=example.org");
  expect(again.code, again.output).toBe(0);
  expect(run("pruvodce").code).toBe(1);
}, 15000);
it("vybraný účet uloží do nastavení a přerušení nic nezaloží", () => {
  save("weby.yml", sites);
  save("mode", "ucty");
  expect(start([], "instalace").output).toContain("Přerušeno");
  expect(calls()).not.toContain("d1 create ops-hub");
  expect(start(["7", "2", "a", "", "n"], "instalace").code).toBe(0);
  expect(read("wrangler.toml")).toMatch(new RegExp(`^name = "ops-hub"\naccount_id = "b{32}"$`, "m"));
}, 15000);
it("novému účtu bez adresy workers.dev ji nechá zvolit a nasazení dokončí", () => {
  save("weby.yml", sites);
  save("mode", "adresa");
  const result = start(["a", "", "n"], "instalace");
  expect(result.code, result.output).toBe(0);
  expect(result.output).toContain("Odpověz y");
  expect(read("wrangler.toml")).toContain('HUB_URL = "https://ops-hub.ukazka.workers.dev"');
}, 15000);
it("průvodce uloží klíč Googlu i ID služby a klíč nevypíše", () => {
  save("weby.yml", "# moje weby\n" + sites);
  expect(run("instalace").code).toBe(0);
  save(
    "klic.json",
    JSON.stringify({
      type: "service_account",
      client_email: "hub@demo.iam.gserviceaccount.com",
      private_key: "klíč-pro-test-dost-dlouhý-na-uložení",
    }),
  );
  save("cizi.json", '{"private_key":"klíč-pro-test"}');
  const google = String(GUIDES.findIndex((g) => g.id === "navstevnost") + 1);
  const result = start(
    [google, "n", path("cizi.json"), google, "n", `'${path("klic.json")}'`, "G-ABC1234", "123456789", ""],
    "pruvodce",
  );
  expect(result.code, result.output).toBe(0);
  expect(result.output).toContain("není klíč servisního účtu");
  expect(result.output).toContain("hub@demo.iam.gserviceaccount.com");
  expect(result.output).toContain("ID streamu");
  expect(read("weby.yml")).toContain("# moje weby");
  expect(parseSites(read("weby.yml"))[0]).toMatchObject({ id: "example", ga4_property: "123456789" });
  expect(calls().filter((c) => c === "secret put GOOGLE_SA_JSON")).toHaveLength(1);
  expect(calls().filter((c) => c === "deploy").length).toBeGreaterThan(2);
}, 20000);
it("průvodce bez potvrzení nenahradí klíč Googlu a jen doplní ID služby", () => {
  save("weby.yml", sites);
  expect(run("instalace").code).toBe(0);
  save("set", read("set") + "GOOGLE_SA_JSON\n");
  const google = String(GUIDES.findIndex((g) => g.id === "navstevnost") + 1);
  const result = start([google, "n", "", "123456789", ""], "pruvodce");
  expect(result.code, result.output).toBe(0);
  expect(calls()).not.toContain("secret put GOOGLE_SA_JSON");
  expect(read("weby.yml")).toContain("123456789");
}, 20000);
it("zapsaný účet platí i přes jinou proměnnou prostředí", () => {
  save("weby.yml", sites);
  expect(run("instalace").code).toBe(0);
  expect(read("wrangler.toml")).toContain(`account_id = "${"a".repeat(32)}"`);
  save("ucty.log", "");
  accountInEnv = "b".repeat(32);
  expect(start([""], "pruvodce").code).toBe(0);
  expect(run("vydat").code).toBe(0);
  expect(new Set(read("ucty.log").trim().split("\n"))).toEqual(new Set(["a".repeat(32)]));
}, 20000);
it("na účtu bez databáze hubu průvodce žádný klíč neuloží", () => {
  save("weby.yml", sites);
  expect(run("instalace").code).toBe(0);
  const old = read("wrangler.toml").replace(/^account_id.*\n/m, "");
  save("wrangler.toml", old);
  rmSync(path("created"));
  const before = calls().length;
  const result = start(["2", "n", "a"], "pruvodce");
  expect(result.code).toBe(1);
  expect(result.output).toContain("databáze hubu není");
  expect(read("wrangler.toml")).toBe(old);
  expect(calls().slice(before)).toEqual(["whoami --json", "d1 list --json"]);
}, 20000);
it("se zadanými weby se instalace v terminálu na nic neptá", () => {
  const result = start([], "instalace", "--weby=example.org");
  expect(result.code, result.output).toBe(0);
}, 15000);
it("průvodce předá zadání klíče Wrangleru a zeptá se před nahrazením", () => {
  save("weby.yml", sites);
  expect(run("instalace").code).toBe(0);
  const ai = String(GUIDES.findIndex((g) => g.id === "ai") + 1);
  save("set", read("set") + "CF_ANALYTICS_TOKEN\n");
  const kept = start([ai, "n", "a", "n", ""], "pruvodce");
  expect(kept.code, kept.output).toBe(0);
  expect(kept.output).toContain("Specific zone");
  expect(calls()).not.toContain("secret put CF_ANALYTICS_TOKEN");
}, 20000);
it("první instalace skončí zkušebním e-mailem přes Cloudflare", () => {
  save("weby.yml", sites);
  const result = start(
    ["a", "nesmysl", "ja@example.cz", "cizi.cz", "a", "https://www.mojedomena.cz/", "a", "", "a", "n"],
    "instalace",
  );
  expect(result.code, result.output).toBe(0);
  expect(result.output).toContain("na účtu Cloudflare nevidím");
  expect(result.output).toContain("adresa potvrzená");
  expect(result.output).not.toContain("zatím neupozorní");
  expect(calls()).toContain("POST https://ops-hub.ukazka.workers.dev/v1/notify-test");
  expect(read("adresy.log")).toBe("ALERT_EMAIL_FROM=hub@ops-hub.mojedomena.cz\nALERT_EMAIL_TO=ja@example.cz\n");
  expect(read("wrangler.toml").match(/\[\[send_email\]\]/g)).toHaveLength(1);
  expect(read("wrangler.toml")).toMatch(/^name = "ops-hub"$/m);
  // Vazba musí být nasazená dřív, než hub dostane adresy a pošle zkoušku.
  const log = calls();
  expect(log.lastIndexOf("deploy")).toBeLessThan(log.indexOf("secret put ALERT_EMAIL_FROM"));
  const again = run("vydat");
  expect(again.output).toContain("e-maily s upozorněním");
  expect(again.output).not.toContain("zatím neupozorní");
}, 20000);
it("přechod z Resendu chce potvrzení a opakované nastavení vazbu nezdvojí", () => {
  save("weby.yml", sites);
  expect(run("instalace").output).toContain("zatím neupozorní");
  save("set", read("set") + "RESEND_API_KEY\n");
  const email = String(GUIDES.findIndex((g) => g.id === "email") + 1);
  expect(start([email, "n", ""], "pruvodce").code).toBe(0);
  expect(calls().some((c) => c.startsWith("email "))).toBe(false);
  save("domena", "ops-hub.mojedomena.cz");
  save("prijemce", "ja@example.cz");
  save("dotazy", "5");
  for (const typed of [
    [email, "a", "ja@example.cz", "mojedomena.cz", "a", "a", ""],
    [email, "ja@example.cz", "mojedomena.cz", "a", ""],
  ]) {
    const result = start(typed, "pruvodce");
    expect(result.code, result.output).toBe(0);
  }
  expect(calls().some((c) => /^email (sending enable|routing addresses create)/.test(c))).toBe(false);
  expect(calls().filter((c) => c === "secret delete RESEND_API_KEY")).toHaveLength(1);
  expect(read("wrangler.toml").match(/\[\[send_email\]\]/g)).toHaveLength(1);
}, 20000);
it("dokud Cloudflare zprávu nepřijme, Resend zůstane beze změny", () => {
  save("weby.yml", sites);
  expect(run("instalace").code).toBe(0);
  save("set", read("set") + "RESEND_API_KEY\nALERT_EMAIL_FROM\nALERT_EMAIL_TO\n");
  save("domena", "ops-hub.mojedomena.cz");
  save("prijemce", "ja@example.cz");
  save("dotazy", "5");
  save("mode", "nepripraveno");
  const before = calls().length;
  const email = String(GUIDES.findIndex((g) => g.id === "email") + 1);
  const result = start([email, "a", "ja@example.cz", "mojedomena.cz", "n", ""], "pruvodce");
  expect(result.code, result.output).toBe(0);
  expect(result.output).toContain("dál posílá přes Resend");
  expect(calls().slice(before).some((c) => /^(deploy|secret (put|delete))/.test(c))).toBe(false);
  expect(read("wrangler.toml")).not.toContain("send_email");
}, 20000);
it("chybný seznam webů ani neověřená adresa se přes nastavení e-mailu nenasadí", () => {
  save("weby.yml", sites);
  expect(run("instalace").code).toBe(0);
  const email = String(GUIDES.findIndex((g) => g.id === "email") + 1);
  const before = calls().length;
  save("weby.yml", sites + "    healt_url: https://example.org/zdravi\n");
  expect(start([email], "pruvodce").code).toBe(1);
  save("weby.yml", sites);
  save("domena", "ops-hub.mojedomena.cz");
  save("mode", "bezvypisu");
  const result = start([email, "ja@example.cz", "mojedomena.cz", "", "konec", ""], "pruvodce");
  expect(result.code, result.output).toBe(0);
  expect(calls().slice(before).some((c) => /^(deploy|secret put)/.test(c))).toBe(false);
}, 20000);
it("obnova doplní chybějící vazbu a neúspěšná zkouška se projeví ve výsledku", () => {
  save("weby.yml", sites);
  expect(run("instalace").code).toBe(0);
  save("set", read("set") + "ALERT_EMAIL_FROM\nALERT_EMAIL_TO\nSLACK_WEBHOOK\n");
  expect(run("instalace").output).toContain("vazba pro e-maily obnovená");
  expect(read("wrangler.toml").match(/\[\[send_email\]\]/g)).toHaveLength(1);
  save("domena", "ops-hub.mojedomena.cz");
  save("prijemce", "ja@example.cz");
  save("dotazy", "5");
  save("odmitnuto", "E_RECIPIENT_SUPPRESSED");
  const email = String(GUIDES.findIndex((g) => g.id === "email") + 1);
  const result = start([email, "ja@example.cz", "mojedomena.cz", "n", ""], "pruvodce");
  expect(result.code, result.output).toBe(1);
  expect(result.output).toContain("příjemce zablokoval");
  save("odmitnuto", "E_DELIVERY_FAILED");
  const early = start([email, "ja@example.cz", "mojedomena.cz", "n", ""], "pruvodce");
  expect(early.output).toContain("Cloudflare ještě připravuje DNS");
  expect(early.output).toContain("odmítl server příjemce");
}, 20000);
it("adresy a domény z odpovědí ověří a z výpisu pozná potvrzené", () => {
  expect(emailsFromInput("a@example.cz, b@example.cz a@example.cz")).toEqual(["a@example.cz", "b@example.cz"]);
  for (const bad of ["", "a", "a@b", "--help", 'a@b.cz"x']) expect(() => emailsFromInput(bad), bad).toThrow();
  expect(senderDomain("https://www.Mojedomena.cz/")).toBe("ops-hub.mojedomena.cz");
  expect(senderDomain("ops-hub.mojedomena.cz")).toBe("ops-hub.mojedomena.cz");
  for (const bad of ["localhost", "a.cz/cesta", "--zone-id=1", "háčky.cz"])
    expect(() => senderDomain(bad), bad).toThrow();
  const states = addressStates(
    "│ id │ email │ verified │\n│ 1 │ A@example.cz │ 2026-12-30T10:00:00Z │\n│ 2 │ b@example.cz │ pending │",
  );
  expect([...states]).toEqual([
    ["a@example.cz", true],
    ["b@example.cz", false],
  ]);
});
it("ze zadaných domén vznikne platný seznam, nejasný vstup odmítne", () => {
  expect(parseSites(sitesFromInput("háčky.cz, www.example.org;shop.example.org")).map((s) => s.name)).toEqual([
    "háčky.cz",
    "www.example.org",
    "shop.example.org",
  ]);
  expect(parseSites(sitesFromInput("firma.cz firma.eu jina.cz")).map((s) => s.id)).toEqual([
    "firma-cz",
    "firma-eu",
    "jina",
  ]);
  for (const bad of ["", "localhost", "a.cz a.cz", "a.cz/?token=x", "jmeno:heslo@a.cz", 'a.cz"x'])
    expect(() => sitesFromInput(bad), bad).toThrow();
  expect(() => withProperty(sites, "example", "G-ABC1234")).toThrow("ID streamu");
  expect(() => serviceAccount("{klíč-pro-test")).toThrow("není JSON");
});

// Opravdový Git pracuje výlučně se souborovým repozitářem. Seznam a akce gh jsou náhražka.
const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_CONFIG_GLOBAL: path(".gitconfig"),
    },
    encoding: "utf8",
  }).trim();
const setupSecurity = () => {
  git("init", "--bare", "--initial-branch=hlavni", "-q", "repo.git");
  git(
    "config",
    "--global",
    `url.${pathToFileURL(path("repo.git")).href}.insteadOf`,
    "https://github.com/demo/ops-hub-bezpecnost.git",
  );
  save(
    "wrangler.toml",
    'name = "ops-hub"\n[vars]\n[[d1_databases]]\ndatabase_id = "11111111-2222-4333-8444-555555555555"\n',
  );
  save("weby.yml", "weby:\n  - {name: example.org, repo: obchod}\n");
  save("set", "GITHUB_TOKEN\n");
  for (const file of WATCH_FILES) save("bezpecnost/" + file, "hlídač\n");
  save(
    "bin/gh",
    String.raw`#!/usr/bin/env node
import fs from "node:fs";
const root=process.env.HOME+"/";
const cmd=process.argv.slice(2).join(" ");
const mode=fs.existsSync(root+"mode")?fs.readFileSync(root+"mode","utf8"):"";
fs.appendFileSync(root+"calls.log","gh "+cmd+"\n");
if(cmd==="api user --jq .login") console.log("demo");
else if(cmd==="api repos/demo/obchod --jq .name") console.log("obchod");
else if(cmd.startsWith("api repos/demo/ops-hub-bezpecnost --jq ")) {
 if(!fs.existsSync(root+"registered")){
   console.error("HTTP 404");process.exit(1);
 }
 console.log(JSON.stringify({name:"demo/"+(mode==="jiny"?"jiny":"ops-hub-bezpecnost"),private:mode!=="verejny",fork:mode==="odvozeny",archived:false,branch:mode==="vetev"?"main":"hlavni"}));
} else if(cmd.startsWith("repo create demo/ops-hub-bezpecnost --private ")) fs.writeFileSync(root+"registered","ano");
else if(cmd==="secret list -R demo/ops-hub-bezpecnost --json name") console.log('[{"name":"SW_GH_TOKEN"}]');
else if(cmd!=="workflow run watch.yml -R demo/ops-hub-bezpecnost") process.exit(2);
`,
  );
  chmodSync(path("bin/gh"), 0o755);
};
const head = (...args: string[]) => git("--git-dir=repo.git", ...args);
it.skipIf(process.platform === "win32")(
  "vydá jen soubory hlídače do správné větve a zachová stav i při opakovaném spuštění",
  () => {
    setupSecurity();
    for (const file of [
      ".env",
      ".dev.vars",
      "scripts/__pycache__/x.pyc",
      "pravidla/lokalni.json",
      "state/vcera.json",
      "scripts/navic.py",
    ])
      save("bezpecnost/" + file, "klíč-pro-test");
    const result = run("bezpecnost");
    expect(result.code, result.output).toBe(0);
    expect(read("wrangler.toml")).toContain('REGISTRY_REPO = "demo/ops-hub-bezpecnost"');
    expect(head("ls-tree", "-r", "--name-only", "HEAD").split("\n").sort()).toEqual(
      [...WATCH_FILES, "inventory.yml", ".ops-hub-bezpecnost"].sort(),
    );
    expect(head("show", "HEAD:inventory.yml")).toContain('"repo": "obchod"');
    expect(head("symbolic-ref", "--short", "HEAD")).toBe("hlavni");
    // Stav hlídače vzniká samostatně až po prvním měření.
    git("clone", "-q", "repo.git", "mereni");
    save("mereni/state/summary.json", '{"n":1}\n');
    git("-C", "mereni", "add", "state/summary.json");
    git("-C", "mereni", "-c", "user.name=Pokus", "-c", "user.email=test@example.org", "commit", "-qm", "Měření");
    git("-C", "mereni", "push", "-q", "origin", "hlavni");
    const original = head("rev-parse", "HEAD");
    expect(run("bezpecnost").code).toBe(0);
    expect(head("rev-parse", "HEAD")).toBe(original);
    save("bezpecnost/scripts/watch.py", "nový\n");
    expect(run("bezpecnost").code).toBe(0);
    expect(head("show", "HEAD:scripts/watch.py")).toBe("nový");
    expect(head("show", "HEAD:state/summary.json")).toBe('{"n":1}');
    expect(calls().filter((c) => c.startsWith("gh workflow run"))).toHaveLength(3);
    expect(calls().filter((c) => c.startsWith("gh repo create"))).toHaveLength(1);
    save("mode", "vetev");
    expect(run("bezpecnost").output).toContain("výchozí větev");
  },
  25000,
);
it.skipIf(process.platform === "win32")(
  "odmítne jiný cíl a odkazy u zdroje, seznamu i složky workflow",
  () => {
    setupSecurity();
    save("registered", "ano");
    for (const mode of ["verejny", "odvozeny", "jiny"]) {
      save("mode", mode);
      expect(run("bezpecnost").output).toContain("samostatný soukromý");
    }
    save("mode", "");
    expect(head("rev-list", "--all", "--count")).toBe("0");
    expect(run("bezpecnost").code).toBe(0);
    git("clone", "-q", "repo.git", "mereni");
    const change = () => {
      git("-C", "mereni", "add", "-A");
      git("-C", "mereni", "-c", "user.name=Pokus", "-c", "user.email=test@example.org", "commit", "-qm", "Změna");
      git("-C", "mereni", "push", "-q", "origin", "hlavni");
    };
    save("mimo", "beze změny");
    for (const name of ["inventory.yml", ".github"]) {
      const file = path("mereni/" + name);
      rmSync(file, { recursive: true });
      symlinkSync(path("mimo"), file);
      change();
      expect(run("bezpecnost").output).toContain("odkazem");
      expect(read("mimo")).toBe("beze změny");
      rmSync(file);
    }
    rmSync(path("bezpecnost/scripts/watch.py"));
    symlinkSync(path("mimo"), path("bezpecnost/scripts/watch.py"));
    expect(run("bezpecnost").output).toContain("odkazem");
    expect(calls().filter((c) => c.startsWith("gh workflow run"))).toHaveLength(1);
  },
  25000,
);

it("odhad dostupnosti včetně opakování a kontrol zdraví upozorní na hranici tarifu Free", () => {
  const config = (n: number, health: boolean) =>
    JSON.stringify({
      weby: Array.from({ length: n }, (_, i) => ({
        id: "test" + i,
        name: "example.org",
        url: "https://example.org/" + i + "/",
        ...(health ? { health_url: "https://example.org/" + i + "/stav" } : {}),
      })),
    });
  save("weby.yml", config(13, false));
  const small = run("instalace", "--mistni");
  expect(small.code).toBe(0);
  expect(small.output).toContain("13 požadavků");
  expect(small.output).not.toContain("překročí");
  save("weby.yml", config(13, true));
  const large = run("instalace", "--mistni");
  expect(large.code).toBe(0);
  expect(large.output).toContain("26 požadavků");
  expect(large.output).toContain("52");
  expect(large.output).toContain("překročí");
  save("weby.yml", config(25, false));
  const exact = run("instalace", "--mistni");
  expect(exact.output).toContain("nezbude rezerva");
}, 20000);

it("započte přesměrování do odhadu pro tarif i skutečná opakování do počtu pokusů", () => {
  save(
    "weby.yml",
    JSON.stringify({
      weby: Array.from({ length: 13 }, (_, i) => ({
        id: "test" + i,
        name: "example.org",
        url: "https://example.org/cil/" + i,
      })),
    }),
  );
  const redirected = run("instalace", "--mistni");
  expect(redirected.code).toBe(0);
  expect(read("calls.log").match(/^GET /gm)).toHaveLength(26);
  expect(redirected.output).toContain("26 požadavků");
  expect(redirected.output).toContain("přesměrování 13");
  expect(redirected.output).toContain("52 požadavků");
  expect(redirected.output).toContain("překročí");
  expect(redirected.output).toContain("test12 · url");
  save("calls.log", "");
  save(
    "weby.yml",
    JSON.stringify({ weby: [{ id: "zkouska", name: "example.org", url: "https://example.org/cil/porucha" }] }),
  );
  const outage = run("kontrola");
  expect(outage.code).toBe(1);
  expect(read("calls.log").match(/^GET /gm)).toHaveLength(4);
  expect(outage.output).toContain("4 požadavky");
  expect(outage.output).toContain("přesměrování 2");
  expect(outage.output).toContain("opakování 1");
  expect(outage.output).not.toContain("8 požadavků");
  expect(outage.output).not.toContain("www.example.org");
}, 20000);

it("u definic ověří výběr před voláním cloudu, na přístupech odliší vlastníka repozitáře a účet za Actions", () => {
  run("instalace", "--mistni");
  save("weby.yml", sites + "    repo: vybrany\n");
  const base = read("wrangler.toml")
    .replace('GITHUB_OWNER = ""', 'GITHUB_OWNER = "ukazka"')
    .replace('GITHUB_BILLING_ACCOUNT = ""', 'GITHUB_BILLING_ACCOUNT = "org/placeni"');
  for (const name of ["", "cizi", "../mimo"]) {
    save("wrangler.toml", base + '\nGITHUB_DEFINITIONS_REPOS = "' + name + '"\n');
    const { code, output } = run("instalace", "--mistni", "--definice");
    expect(code).toBe(1);
    expect(output).toContain("GITHUB_DEFINITIONS_REPOS");
  }
  expect(calls()).toEqual([]);
  save("wrangler.toml", base + '\nGITHUB_DEFINITIONS_REPOS = "vybrany"\n');
  const { code, output } = run("instalace", "--mistni", "--definice", "--actions");
  expect(code).toBe(0);
  expect(output).toContain("Contents");
  const links = output
    .split("\n")
    .filter((x) => x.startsWith("https://github.com/settings/personal-access-tokens/new"))
    .map((x) => new URL(x).searchParams);
  expect(links.find((x) => x.get("name") === "Ops hub definice")?.get("target_name")).toBe("ukazka");
  expect(links.find((x) => x.has("organization_administration"))?.get("target_name")).toBe("placeni");
}, 15000);

it("náklady mají oddělené klíče a instalátor ověří oba účty před nasazením", () => {
  expect(run("instalace", "--mistni").code).toBe(0);
  save("weby.yml", sites);
  const config = read("wrangler.toml");
  for (const [flag, key, bad] of [
    ["--naklady-cf", "CF_BILLING_ACCOUNT", "ukazka"],
    ["--naklady-vercel", "VERCEL_BILLING_TEAM", "team_neco?a=1"],
  ]) {
    save("wrangler.toml", config.replace(key + ' = ""', key + ' = "' + bad + '"'));
    const invalid = run("vydat", flag);
    expect(invalid.code).toBe(1);
    expect(invalid.output).toContain(key);
    expect(calls()).not.toContain("deploy");
  }
  save("wrangler.toml", config
    .replace('CF_BILLING_ACCOUNT = ""', 'CF_BILLING_ACCOUNT = "' + "a".repeat(32) + '"')
    .replace('VERCEL_BILLING_TEAM = ""', 'VERCEL_BILLING_TEAM = "team_Demo"'));
  const result = run("instalace", "--mistni", "--naklady-cf", "--naklady-vercel");
  expect(result.code).toBe(0);
  expect(result.output).toContain("CF_BILLING_TOKEN");
  expect(result.output).toContain("VERCEL_BILLING_TOKEN");
  expect(result.output).not.toContain("CF_USAGE_TOKEN");
}, 15000);

it("kontrola rozliší stránku, přesměrování, nečitelný výsledek a chybu aplikace i za HTTP 200", () => {
  const check = (path: string) => {
    save("weby.yml", sites + "    health_url: https://example.org/" + path + "\n");
    const result = run("kontrola");
    expect(result.output).not.toContain("nepredavat");
    return result;
  };
  const invalid = check("zdravi?param=nepredavat");
  expect(invalid.code).toBe(1);
  expect(invalid.output).toContain("health_url");
  const healthy = check("zdravi");
  expect(healthy.code).toBe(0);
  expect(healthy.output).toContain("všechny adresy odpovídají");
  for (const [path, reason] of [
    ["prazdno", "nečitelná"],
    ["zmena", "HTTP 302"],
    ["porucha", "aplikace hlásí problém"],
  ]) {
    const result = check(path);
    expect(result.code).toBe(1);
    expect(result.output).toContain("health_url");
    expect(result.output).toContain(reason);
    expect(result.output).not.toContain("všechny adresy odpovídají");
  }
  expect(calls().join("|")).not.toContain("/login");
  expect(run("instalace", "--mistni").code).toBe(0);
}, 20000);
