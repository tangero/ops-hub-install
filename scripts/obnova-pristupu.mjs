#!/usr/bin/env node
// Samostatná evidence před návratem D1 v čase. Skript sám zálohu neobnovuje.
// Obrana proti návratu odebraných oprávnění pracuje jen s průnikem obou stavů.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { constants, closeSync, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, realpathSync,
  rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { wranglerArgs } from "./konfigurace.mjs";
import { parseStoredSites } from "../src/registry.ts";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
class StateError extends Error {}
function requireState(ok, message) {
  if (!ok) throw new StateError(message);
}
// Výsledek každého vnořeného SELECTu potřebuje explicitní json(), typ jinak závisí na verzi SQLite.
// Jediný snímek. Hodnoty z dotazu nepatří do konzole ani do argumentů příkazové řádky.
export const inspection = `SELECT json_object(
  'keys',json((SELECT json_group_array(json_array(rowid,id,public_key,alg,host,created_at)) FROM passkeys)),
  'codes',json((SELECT json_group_array(json_array(fingerprint,purpose)) FROM passkey_codes)),
  'push',json((SELECT json_group_array(json_array(project_id,token_sha256,created_at,rotated_at)) FROM push_tokens)),
  'jobs',json((SELECT json_group_array(json_array(id,project_id,token_sha256)) FROM watched_jobs)),
  'active',json((SELECT json_group_array(json_array(id,name,url,repo)) FROM projects WHERE active=1 AND scope='web')),
  'retired',json((SELECT json_group_array(json_array(project_id,retired_at)) FROM retired_projects)),
  'erased',json((SELECT json_group_array(json_array(finding_id,project_id,first_seen,through_revision,erased_at))
    FROM forgotten_findings)),
  'list',(SELECT body FROM site_list WHERE id=1),
  'invalid',(SELECT count(*) FROM sessions)+(SELECT count(*) FROM passkey_used)+(SELECT count(*) FROM passkey_secret)
    +(SELECT count(*) FROM passkey_codes WHERE used_at IS NULL AND expires_at>0)
    +(SELECT count(*) FROM top_items)+(SELECT count(*) FROM checks_current WHERE source='hub-gsc' AND details IS NOT NULL)
    +(SELECT count(*) FROM digest_state WHERE pending IS NOT NULL)+(SELECT count(*) FROM recovery_request)
    +(SELECT count(*) FROM mcp_grants)+(SELECT count(*) FROM mcp_tokens),
  'applied',(SELECT max(at) FROM admin_events WHERE action='d1_restore')
) AS snapshot`;

function sites(state) {
  const {weby=[],paused=[]} = state.list ? JSON.parse(state.list) : {};
  const read = entries => parseStoredSites(JSON.stringify({weby:entries})).map(p => [p.id, digest(p)]);
  return { weby:read(weby), paused:read(paused) };
}
function identities(state) {
  return {
    active: state.active.map(digest),
    keys: state.keys.map(([, ...key]) => digest(key)),
    push: state.push.map(digest),
    // Id úlohy je náhodné a nic neprozrazuje, otisk adresy se ukládá jen znovu zahašovaný.
    jobs: state.jobs.map(job => [job[0], digest(job)]),
  };
}
export function checkpoint(state, database) {
  const list = sites(state);
  return {
    version:1, database, saved:new Date().toISOString(), ...identities(state),
    weby:list.weby.map(([,hash]) => hash), paused:list.paused.map(([,hash]) => hash),
    retired:state.retired, codes:state.codes, erased:state.erased,
  };
}

export function selection(state, record) {
  const retired = new Set([...state.retired,...record.retired].map(([id]) => id));
  const list = sites(state);
  const keep = [], pause = [], alreadyPaused = [], enabled = new Set();
  for (const [i,[id,hash]] of list.weby.entries()) {
    if (retired.has(id)) continue;
    if (record.weby.includes(hash)) {
      keep.push(i);
      enabled.add(id);
    } else if (record.paused.includes(hash)) pause.push(i);
  }
  for (const [i,[id,hash]] of list.paused.entries())
    if (!retired.has(id) && (record.weby.includes(hash) || record.paused.includes(hash))) alreadyPaused.push(i);
  // Web ze souboru (weby.yml, inventory.yml) v seznamu ze stránky není a řídí se jen evidencí.
  const listed = new Set([...list.weby, ...list.paused].map(([id]) => id));
  const active = state.active.filter(entry => record.active.includes(digest(entry))
    && !retired.has(entry[0]) && (!listed.has(entry[0]) || enabled.has(entry[0]))).map(([id]) => id);
  const keys = state.keys.filter(([, ...entry]) => record.keys.includes(digest(entry))).map(([row]) => row);
  const push = state.push.filter(entry => record.push.includes(digest(entry)) && active.includes(entry[0])).map(([id]) => id);
  // Vyměněnou adresu záloha nesmí oživit, úloha se ale hlídá dál. Zrušená úloha se nevrátí.
  const known = new Map(record.jobs ?? []);
  const jobs = state.jobs.map(([id]) => id).filter(id => known.has(id));
  const jobKeys = state.jobs.filter(job => job[2] && known.get(job[0]) === digest(job)).map(([id]) => id);
  return {version:1, at:new Date().toISOString(), keys, push, jobs, jobKeys, active, keep, pause, alreadyPaused,
    retired:record.retired, codes:record.codes, erased:record.erased};
}
export function reconciliation(plan) {
  const sql = "INSERT INTO recovery_request(id,body) VALUES(1,'" + JSON.stringify(plan).replaceAll("'","''") + "');";
  requireState(Buffer.byteLength(sql) < 100000, "Evidence přesahuje mez jednoho příkazu D1.");
  return sql;
}
function verify(state, record, plan) {
  const after = selection(state, record);
  const ids = pairs => new Set(pairs.map(([id]) => id));
  const burned = ids(state.codes), retired = ids(state.retired);
  requireState(state.invalid === 0 && state.applied === plan.at
    && state.keys.length === after.keys.length && state.push.length === after.push.length
    && state.jobs.length === after.jobs.length && state.jobs.every(([id,,hash]) => !hash || after.jobKeys.includes(id))
    && state.active.length === after.active.length && sites(state).weby.length === after.keep.length
    && sites(state).paused.length === after.alreadyPaused.length
    && record.codes.every(([hash]) => burned.has(hash)) && record.retired.every(([id]) => retired.has(id))
    && record.erased.every(([id,project,first,rev]) => state.erased.some(
      ([i,p,f,r]) => i===id && p===project && f===first && r>=rev)),
    "Nelze potvrdit výsledek.");
}

// Wrangler může při chybě zopakovat dotaz nebo vrácená data. Ven jde jen obecný popis kroku.
function wr(args, parse=true) {
  const r = spawnSync(process.execPath, wranglerArgs(args), {
    stdio:["ignore","pipe","pipe"], encoding:"utf8", maxBuffer:8*1024*1024,
    env:{ ...process.env, WRANGLER_SEND_METRICS:"false", WRANGLER_HIDE_BANNER:"true", WRANGLER_LOG:"log", WRANGLER_WRITE_LOGS:"false" },
  });
  requireState(!r.error && r.status===0, "Operaci Wrangleru se nepodařilo potvrdit.");
  return parse ? JSON.parse(r.stdout) : null;
}

function binding(remote) {
  if (!remote) {
    const name = ["wrangler.toml","wrangler.jsonc","wrangler.json"].find(f => existsSync(f));
    requireState(name, "Chybí nastavení místní D1.");
    return digest(["local",readFileSync(name,"utf8")]);
  }
  const database = wr(["d1","info","DB","--json"]).uuid;
  const result = wr(["deployments","list","--json"]);
  const live = (result.deployments ?? result).sort((a,b) => a.created_on.localeCompare(b.created_on)).at(-1).versions;
  requireState(live.length===1 && live[0].percentage===100, "Nejednoznačná verze Workeru.");
  const version = wr(["versions","view",live[0].version_id,"--json"]);
  const vars = version.resources.bindings;
  requireState(database && vars.some(v => v.name==="DB" && v.type==="d1" && v.id===database)
    && vars.some(v => v.name==="MAINTENANCE" && v.type==="plain_text" && v.text==="1")
    && !vars.some(v => ["SETUP_CODE","RECOVERY_CODE"].includes(v.name)),
    "Ověř vazbu D1, vypnutí jednorázových kódů a režim údržby na všech požadavcích.");
  return digest(["remote",database]);
}

function outside(file) {
  const dir = realpathSync(dirname(resolve(file)));
  const stat = statSync(dir);
  const own = typeof process.getuid !== "function" || stat.uid === process.getuid();
  requireState(own && (stat.mode & 0o077)===0, "Zvol vlastní soukromou složku s právy 700.");
  for (let d=dir; d!==dirname(d); d=dirname(d))
    requireState(!existsSync(join(d,".git")) && d!==realpathSync(process.cwd()),"Soubor ulož mimo repozitář.");
  return join(dir,basename(file));
}
function read(file) {
  const fd = openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const s = fstatSync(fd);
    requireState(s.isFile() && s.nlink===1 && (s.mode & 0o077)===0 &&
      (typeof process.getuid !== "function" || s.uid===process.getuid()),"Zkontroluj vlastnictví a práva evidence.");
    return JSON.parse(readFileSync(fd,"utf8"));
  } finally { closeSync(fd); }
}

const usage = "node scripts/obnova-pristupu.mjs ulozit|nahled|uplatnit <soubor> [--remote] [--potvrdit=<značka>]";
function main([command,filename,...flags]) {
  const remote = flags.includes("--remote");
  const tag = flags.find(f => f.startsWith("--potvrdit="));
  const apply = command === "uplatnit";
  if (!["ulozit","nahled","uplatnit"].includes(command) || !filename || filename.startsWith("-") ||
      apply!==!!tag || flags.length !== Number(remote)+Number(!!tag)) throw new StateError(usage);
  const file = outside(filename);
  const db = binding(remote);
  const scope = remote ? "--remote" : "--local";
  const inspect = () => {
    const [result] = wr(["d1","execute","DB",scope,"--json","--command",inspection]);
    requireState(result?.success && result.results.length===1, "Chybí evidence.");
    return JSON.parse(result.results[0].snapshot);
  };
  if (command==="ulozit") {
    const record = checkpoint(inspect(),db);
    const checksum = digest(record);
    writeFileSync(file,JSON.stringify({record,checksum})+"\n",{flag:"wx",mode:0o600});
    console.log("Evidence uložena. Značka pro kontrolu před obnovou",checksum.slice(0,16));
    return;
  }
  const {record,checksum} = read(file);
  requireState(record.version===1 && record.database===db && checksum===digest(record),
    "Nesouhlasí evidence nebo cílová databáze.");
  const state = inspect(), plan = selection(state,record);
  console.log("Evidence z",record.saved,"Značka",checksum.slice(0,16));
  console.log("K odebrání",state.keys.length-plan.keys.length,"zařízení a",state.push.length-plan.push.length,
    "klíčů webů. Zůstanou", plan.keys.length, "zařízení a", plan.push.length, "klíčů webů.");
  const replaced = state.jobs.filter(([id,,hash]) => hash && plan.jobs.includes(id) && !plan.jobKeys.includes(id)).length;
  console.log("Pravidelné úlohy: k odebrání", state.jobs.length-plan.jobs.length, "a k výměně adresy v hubu", replaced + ".");
  console.log("Ukončí se všechny relace a rozpracované kódy, odpojí se všichni agenti MCP. Vyčistí se texty vyhledávání a rozepsaný souhrn.");
  if (!apply) return;
  requireState(tag==="--potvrdit="+checksum.slice(0,16) && binding(remote)===db, "Nesouhlasí potvrzení nebo databáze.");
  const work = mkdtempSync(join(tmpdir(),"ops-obnova-"));
  try {
    const sql = join(work,"uplatnit.sql");
    writeFileSync(sql,reconciliation(plan),{flag:"wx",mode:0o600});
    wr(["d1","execute","DB",scope,"--file",sql,"--yes"],false);
    verify(inspect(),record,plan);
  } finally {
    rmSync(work,{force:true,recursive:true});
  }
  console.log("Ověřeno v D1. Před ukončením údržby zkontroluj také oprávnění mimo D1 a seznam webů.");
}

if (import.meta.main) {
  try {
    process.umask(0o077);
    main(process.argv.slice(2));
  } catch (e) {
    if (e instanceof StateError) console.error(e.message);
    console.error("Obnovu nelze potvrdit. Ponech údržbu zapnutou a ověř evidenci, přístup, migrace i cíl.");
    process.exitCode = 1;
  }
}
