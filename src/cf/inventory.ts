import type { Env, ReportCheck } from "../types";
import { blockedRead, connect, Results, missing, type Context, type Client } from "./client";
import { addresses, type AccessApp } from "./access";
import type { WorkerSite, Zone } from "./config";
import { collectPreferences } from "./preferences";

const day = 86400000;
interface Deployment {
  id: string;
  created_on: string;
  versions: { version_id: string; percentage: number }[];
}
interface Page {
  name: string;
  subdomain?: string;
  canonical_deployment?: null | {
    id: string;
    created_on: string;
    deployment_trigger?: { metadata?: { commit_hash?: string } };
  };
}
interface Binding {
  type: string;
  name: string;
}
interface Script {
  id: string;
}
interface Pack {
  hosts: string[];
  status: string;
  certificates: { status: string; expires_on?: string }[];
}
type RecordRow = { name: string; content: string };

import { requireKnownZones } from "./auto";
import { snapshot, readSnapshot } from "./snapshot";
const safeId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(id);
async function deployed(
  ctx: Context,
  project: string,
  provider: string,
  items: { version: string; at: string; revision?: string }[],
) {
  const stmts = items
    .filter((d) => Number.isFinite(Date.parse(d.at)) && Date.parse(d.at) <= ctx.now.getTime() && safeId(d.version))
    .map((d) =>
      ctx.db
        .prepare(
          "INSERT OR IGNORE INTO deployments(project_id,provider,version,deployed_at,revision) VALUES(?,?,?,?,?)",
        )
        .bind(
          project,
          provider,
          d.version,
          new Date(d.at).toISOString(),
          /^[a-f0-9]{40,64}$/.test(d.revision ?? "") ? d.revision : null,
        ),
    );
  if (stmts.length) await ctx.db.batch(stmts);
}

async function current(ctx: Context, name: string, project?: string) {
  const route = `/workers/scripts/${name}`;
  const { deployments } = await ctx.client.get<{ deployments: Deployment[] }>(route + "/deployments");
  if (!Array.isArray(deployments) || !deployments.length) throw new Error();
  const ds = deployments.filter(
    (d) =>
      safeId(d.id) &&
      Number.isFinite(Date.parse(d.created_on)) &&
      Array.isArray(d.versions) &&
      d.versions.every((v) => safeId(v.version_id)),
  );
  if (ds.length !== deployments.length) throw new Error();
  ds.sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on));
  if (project)
    await deployed(
      ctx,
      project,
      "Workers · " + name,
      ds.slice(0, 20).map((d) => ({ version: d.id, at: d.created_on })),
    );
  const live = ds[0].versions.filter((v) => v.percentage > 0);
  if (!live.length || live.length > 4 || live.reduce((sum, v) => sum + v.percentage, 0) !== 100) throw new Error();
  const snapshots = await Promise.all(
    live.map(async (v) => {
      const { resources } = await ctx.client.get<{ resources: { bindings?: Binding[] } }>(
        route + "/versions/" + v.version_id,
      );
      if (!Array.isArray(resources?.bindings)) throw new Error();
      // Z odpovědi nesmí do databáze ani do výjimky uniknout hodnoty, URL ani identifikátory databází.
      return resources.bindings
        .map((b) => {
          if (!/^[A-Za-z0-9_$.-]{1,128}$/.test(b.name) || typeof b.name !== "string" || !safeId(b.type))
            throw new Error();
          return b.type + ":" + b.name;
        })
        .sort();
    }),
  );
  if (snapshots.some((s) => JSON.stringify(s) !== JSON.stringify(snapshots[0]))) throw new Error();
  return { bindings: snapshots[0], deployment: ds[0].id, versions: live.map((v) => v.version_id) };
}
async function bindings(out: Results, w: WorkerSite) {
  const ctx = out.ctx,
    id = "cf.bindings:" + w.name;
  const prod = await current(ctx, w.name, w.project).catch(() => null);
  if (!prod) {
    out.add(w.project, missing(id, `${w.name} · chybí údaje o nasazení nebo se liší aktivní verze.`));
    return;
  }
  const ignore = new Set(w.ignoreBindings);
  const keep = (list: string[]) => list.filter((s) => !ignore.has(s.split(":")[1]));
  const before = await readSnapshot<{ expected: string[] }>(ctx, w.name, "bindings");
  const expected = keep([...new Set([...(before?.expected ?? []), ...prod.bindings])]).sort();
  const removed = expected.filter((x) => !prod.bindings.includes(x));
  await snapshot(ctx, w.name, "bindings", { ...prod, expected });
  const differences: string[] = [];
  if (removed.length) differences.push("Chybí dříve přítomné názvy " + removed.join(", "));
  const staging = w.staging ? await current(ctx, w.staging).catch(() => null) : null;
  if (staging) {
    const prodOnly = keep(prod.bindings).filter((v) => !staging.bindings.includes(v));
    const stageOnly = keep(staging.bindings).filter((v) => !prod.bindings.includes(v));
    if (stageOnly.length) differences.push("Jen v testování " + stageOnly.join(", "));
    if (prodOnly.length) differences.push("Jen v produkci " + prodOnly.join(", "));
  }
  if (w.staging && !staging && !removed.length) {
    out.add(w.project, missing(id, `${w.name} · nelze porovnat s testovacím prostředím.`));
    return;
  }
  if (w.staging && !staging) differences.push("Testovací prostředí se nepodařilo načíst");
  out.add(w.project, {
    id,
    state: differences.length ? "warn" : "ok",
    message:
      `${w.name} · nasazení ${prod.deployment}, verze ${prod.versions.join(", ")}. ${differences.join(". ") || (before ? "Bez rozdílu v názvech." : "Uložen výchozí seznam názvů.")}`.slice(
        0,
        950,
      ),
  });
}
async function worker(out: Results, w: WorkerSite, suffix: string | null, apps: AccessApp[] | null) {
  const { client } = out.ctx;
  const domain = await client
    .get<{ enabled: boolean; previews_enabled: boolean }>(`/workers/scripts/${w.name}/subdomain`)
    .catch(() => null);
  const name = "worker:" + w.name;
  if (suffix && typeof domain?.enabled === "boolean" && typeof domain?.previews_enabled === "boolean") {
    out.add(
      w.project,
      ...addresses(name, w.name + "." + suffix, domain.enabled, domain.previews_enabled, apps, w.name),
    );
  } else
    out.add(
      w.project,
      ...["default", "versions"].map((k) =>
        missing(`cf.preview:${name}:${k}`, `${w.name} · adresy Workeru se nepodařilo ověřit.`),
      ),
    );
  await bindings(out, w);
}

export function certificate(packs: Pack[], zone: Zone, now: Date): ReportCheck {
  const id = "cf.certificates:" + zone.id;
  const unknown = missing(id, `${zone.host} · chybí údaje o platnosti aktivních certifikátů. Ověř v Cloudflare.`);
  const dates: number[] = [];
  for (const p of packs) {
    if (typeof p?.status !== "string" || !Array.isArray(p.hosts) || !Array.isArray(p.certificates)) return unknown;
    if (
      p.status !== "active" ||
      !p.hosts.some(
        (host) =>
          host === zone.host || (host.startsWith("*.") && host.slice(2) === zone.host.split(".").slice(1).join(".")),
      )
    )
      continue;
    for (const c of p.certificates) {
      if (c.status !== "active") continue;
      const end = Date.parse(c.expires_on ?? "");
      if (!Number.isFinite(end)) return unknown;
      dates.push(end);
    }
  }
  if (!dates.length) return unknown;
  const expiry = Math.min(...dates),
    days = Math.floor((expiry - now.getTime()) / day);
  return {
    id,
    state: days < 0 ? "fail" : days <= 14 ? "warn" : "ok",
    value: days,
    unit: "dní",
    message: `${zone.host} · u aktivních certifikátů začíná dobíhat platnost ${new Date(expiry).toISOString().slice(0, 10)}. Ověř automatickou obnovu.`,
  };
}

async function dns(out: Results, zone: Zone, suffix: string | null, workers: Script[] | null, pages: Page[] | null) {
  const { client } = out.ctx;
  const id = "cf.dns:" + zone.id;
  let records: RecordRow[];
  try {
    records = await client.list<RecordRow>(`/zones/${zone.id}/dns_records?type=CNAME`);
  } catch (e) {
    return out.add(zone.project, blockedRead(id, zone.host, "DNS", e));
  }
  const unknown = missing(id, `${zone.host} · k ověření cílů DNS chybí údaje o záznamech nebo projektech účtu.`);
  if (!records?.every((r) => typeof r?.name === "string" && typeof r.content === "string"))
    return out.add(zone.project, unknown);
  const ownPages = pages?.map((p) => p.subdomain).filter((s): s is string => !!s);
  const prior = (await readSnapshot<string[]>(out.ctx, zone.id, "known-domains")) ?? [];
  const missingTargets: string[] = [],
    uncertain: string[] = [],
    observed: string[] = [];
  for (const record of records) {
    const target = record.content.toLowerCase().replace(/\.$/, "");
    if (!/\.(workers|pages)\.dev$/.test(target)) continue;
    let known: boolean | undefined;
    if (target.endsWith(".pages.dev")) {
      if (ownPages?.length !== pages?.length || !pages) return out.add(zone.project, unknown);
      known = ownPages?.some((p) => target === p || target.endsWith("." + p));
    } else {
      if (!workers || !suffix) return out.add(zone.project, unknown);
      if (!target.endsWith("." + suffix)) {
        uncertain.push(record.name);
        continue;
      }
      known = workers.some((w) => w.id + "." + suffix === target);
    }
    if (known) observed.push(target);
    else if (prior.includes(target)) missingTargets.push(record.name);
    else uncertain.push(record.name);
  }
  if (observed.length) await snapshot(out.ctx, zone.id, "known-domains", [...new Set([...prior, ...observed])].sort());
  const list = (items: string[]) => items.slice(0, 6).join(", ");
  out.add(zone.project, {
    id,
    state: missingTargets.length ? "warn" : uncertain.length ? "unknown" : "ok",
    message:
      `${zone.host} · ${missingTargets.length ? "Dříve známý cíl nyní v účtu chybí u " + list(missingTargets) + ". " : ""}${uncertain.length ? "Ověř vlastníka cíle u " + list(uncertain) + "." : ""}${!uncertain.length && !missingTargets.length ? "Kontrolovaných vazeb CNAME na prostředky Cloudflare " + observed.length + "." : ""}`.slice(
        0,
        650,
      ),
  });
}

export async function runInventory(env: Env, now: Date) {
  const ctx = await connect(env, now),
    { client, config } = ctx;
  if (env.CF_TOKEN && !env.CF_CONFIG) await requireKnownZones(env.DB, config);
  const out = new Results(ctx, "inventory");
  const packs = new Map<string, Promise<Pack[]>>();
  const checkDns = config.zones?.some((z) => z.dns);
  const [apps, sub, pages, scripts] = await Promise.all([
    config.access ? client.list<AccessApp>("/access/apps").catch(() => null) : null,
    checkDns || config.workers?.length
      ? client.get<{ subdomain: string }>("/workers/subdomain").catch(() => null)
      : null,
    checkDns || config.pages?.length ? client.list<Page>("/pages/projects").catch(() => null) : null,
    checkDns ? client.list<Script>("/workers/scripts").catch(() => null) : null,
  ]);
  const suffix = sub && safeId(sub.subdomain) ? sub.subdomain + ".workers.dev" : null;
  for (const w of config.workers ?? []) await worker(out, w, suffix, apps);
  for (const p of config.pages ?? []) {
    const page = pages?.find((x) => x.name === p.name);
    const name = "page:" + p.name;
    if (page?.subdomain && /^[\w-]+\.pages\.dev$/.test(page.subdomain)) {
      out.add(p.project, ...addresses(name, page.subdomain, true, true, apps));
      const d = page.canonical_deployment;
      if (d)
        await deployed(ctx, p.project, "Pages · " + p.name, [
          { version: d.id, at: d.created_on, revision: d.deployment_trigger?.metadata?.commit_hash },
        ]);
    } else
      out.add(
        p.project,
        ...["default", "versions"].map((k) =>
          missing(`cf.preview:${name}:${k}`, `Nelze ověřit adresy projektu Pages ${p.name}.`),
        ),
      );
  }
  for (const z of config.zones ?? []) {
    if (z.dns) await dns(out, z, suffix, scripts, pages);
    if (z.certificates) {
      try {
        if (!packs.has(z.id)) packs.set(z.id, client.list<Pack>(`/zones/${z.id}/ssl/certificate_packs`));
        out.add(z.project, certificate(await packs.get(z.id)!, z, now));
      } catch (e) {
        out.add(z.project, blockedRead("cf.certificates:" + z.id, z.host, "SSL and Certificates", e));
      }
    }
    if (z.bots) await collectPreferences(out, z);
  }
  return out.save();
}
