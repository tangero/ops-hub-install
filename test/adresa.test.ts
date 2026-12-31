import { afterEach, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { parseSites, parseInventory, syncRegistry } from "../src/registry";
import { runWebConnector } from "../src/web";
import { runDomains, bootstrap } from "../src/domains";
import { applyReport } from "../src/report";
import { activeFindings, history } from "../src/findings";
import { handleScheduled } from "../src/index";

const at = (n: number) => new Date(Date.parse("2026-01-15T10:00:00Z") + n * 60000);
const site = (name = "example.org", health = "/zdravi") =>
  parseSites(
    JSON.stringify({
      weby: [{ id: "web", name, ...(health ? { health_url: "https://" + name + health } : {}) }],
    }),
  );
const checks = async (db: D1Database) =>
  (await db.prepare("SELECT check_id,state,link FROM checks_current WHERE project_id='web' ORDER BY check_id").all())
    .results;
const empty = async (db: D1Database) => {
  expect(await checks(db)).toEqual([]);
  expect(await db.prepare("SELECT count(*) n FROM sources").first()).toEqual({ n: 0 });
  expect(await activeFindings(db)).toHaveLength(0);
};
afterEach(() => vi.unstubAllGlobals());

it.each(["doména", "cesta kontroly", "odebrání adresy", "odebrání webu"])("změna během měření · %s", async (which) => {
  const db = makeDb();
  await syncRegistry(db, site(), at(0));
  const next =
    which === "doména"
      ? site("example.net")
      : which === "cesta kontroly"
        ? site("example.org", "/nova")
        : which === "odebrání adresy"
          ? site("example.org", "")
          : parseSites("weby:\n  - {id: druhy, name: example.net}\n");
  const gate = Promise.withResolvers<void>(),
    ready = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", async () => {
    ready.resolve();
    await gate.promise;
    return new Response(null, { status: 503 });
  });
  const slow = runWebConnector(db, at(10));
  await ready.promise;
  await syncRegistry(db, next, at(12));
  gate.resolve();
  await slow;
  await empty(db);
  vi.stubGlobal("fetch", async () => Response.json({ status: "ok" }));
  await runWebConnector(db, at(13));
  if (which !== "odebrání webu")
    expect(await checks(db)).toEqual([
      ...(next[0].health_url ? [{ check_id: "web.health", link: next[0].health_url, state: "ok" }] : []),
      { check_id: "web.uptime", link: next[0].url, state: "ok" },
    ]);
  expect(await activeFindings(db)).toHaveLength(0);
});

const rdap = () =>
  Response.json({
    objectClassName: "domain",
    ldhName: "example.org",
    events: [{ eventAction: "expiration", eventDate: "2026-01-16T00:00:00Z" }],
  });
const list = () => Response.json({ services: [[["org"], ["https://rdap.example.org/"]]] });
it("registrace staré domény nesmí vyvolat varování u nové ani po opožděné odpovědi", async () => {
  const db = makeDb();
  await syncRegistry(db, site(), at(0));
  vi.stubGlobal("fetch", async (url: URL | string) => {
    if (String(url) === bootstrap) return list();
    await syncRegistry(db, site("example.net"), at(3));
    return rdap();
  });
  await runDomains(db, at(1));
  await empty(db);
});

it("změna domény zachová historii webu, vyžádá nové měření a neohlásí falešné zotavení", async () => {
  const db = makeDb();
  await syncRegistry(db, site(), at(0));
  vi.stubGlobal("fetch", async (url: URL | string) =>
    String(url) === bootstrap
      ? list()
      : String(url).startsWith("https://rdap.")
        ? rdap()
        : new Response(null, { status: 503 }),
  );
  await runDomains(db, at(1));
  await runWebConnector(db, at(2));
  await db
    .prepare("INSERT INTO hub_jobs(job,last_run_at,last_ok) VALUES('domains',?,1)")
    .bind(at(1).toISOString())
    .run();
  const before = await activeFindings(db);
  expect(before).toHaveLength(3);
  const old = before.find((f) => f.check_id === "web.uptime")!;
  await syncRegistry(db, site("example.net", ""), at(3));
  expect(await checks(db)).toEqual([{ check_id: "web.uptime", state: "unknown", link: "https://example.net/" }]);
  expect(await db.prepare("SELECT last_ok FROM hub_jobs WHERE job='domains'").first()).toEqual({ last_ok: 0 });
  expect(await activeFindings(db)).toMatchObject([{ id: old.id, gap_since: at(3).toISOString() }]);
  expect(await db.prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NOT NULL").first()).toEqual({ n: 0 });
  vi.stubGlobal("fetch", async () => new Response("ok"));
  await runWebConnector(db, at(4));
  expect(await activeFindings(db)).toHaveLength(0);
  expect((await history(db, old.id)).map((e) => e.event)).toEqual(["verified", "gap", "new"]);
});
it("vyřadí pouze dříve deklarovaný zdroj při změně registru na GitHubu", async () => {
  const db = makeDb();
  const inventory = "tier1:\n - name: example.org\n   ops:\n     id: web\n";
  await syncRegistry(db, parseInventory(inventory + "     sources: [{ id: probe, interval_min: 15 }]\n"), at(0));
  for (const source of ["probe", "extra"])
    await applyReport(
      db,
      { project: "web", schema: "ops-hub/report@1", source, checks: [{ id: source + ".web", state: "fail" }] },
      at(1),
    );
  vi.stubGlobal("fetch", async () => new Response(inventory));
  await handleScheduled({ DB: db, REGISTRY_REPO: "owner/registry", REGISTRY_PATH: "inventory.yml" }, at(2));
  expect((await activeFindings(db)).map((f) => f.check_id)).toEqual(["extra.web"]);
  expect(await db.prepare("SELECT count(*) n FROM sources WHERE source='probe'").first()).toEqual({ n: 0 });
});
it("pozdější doručení starého registru nevrátí změnu adresy", async () => {
  const db = makeDb();
  await syncRegistry(db, site("example.net"), at(2));
  await expect(syncRegistry(db, site(), at(1))).rejects.toThrow();
  expect(await db.prepare("SELECT name,active FROM projects WHERE id='web'").first()).toEqual({
    name: "example.net",
    active: 1,
  });
});

it("neplatný vzdálený registr nepřepíše seznam webů ani původní deklaraci", async () => {
  const db = makeDb();
  const valid =
    "tier1:\n - name: example.org\n   ops:\n     id: web\n     sources: [{ id: probe, interval_min: 15 }]\n";
  await syncRegistry(db, parseInventory(valid), at(0));
  for (const raw of [
    "{}",
    "tier1: chyba\n",
    valid.replace("sources: [", "sources: slovo # ["),
    valid.replace("ops:", "ops: špatný-tvar\n   jine:"),
    valid.replace("sources:", "source:"),
    valid.replace(
      "[{ id: probe, interval_min: 15 }]",
      "[{ id: probe, interval_min: 1 }, { id: probe, interval_min: 15 }]",
    ),
  ]) {
    expect(() => parseInventory(raw)).toThrow();
  }
  expect(await db.prepare("SELECT count(*) n FROM sources").first()).toEqual({ n: 1 });
});
it("zastaralá deklarace zdroje, jeho ticho a upozornění se vyřadí najednou", async () => {
  const db = makeDb();
  const v = site();
  v[0].sources = [{ id: "extra", interval_min: 15 }];
  await syncRegistry(db, v, at(0));
  await applyReport(
    db,
    { project: "web", schema: "ops-hub/report@1", source: "extra", checks: [{ id: "extra.web", state: "fail" }] },
    at(1),
  );
  const { checkSilence } = await import("../src/silence");
  await checkSilence(db, at(35));
  expect(await activeFindings(db)).toHaveLength(2);
  await syncRegistry(db, site(), at(55));
  expect(await db.prepare("SELECT count(*) n FROM alerts").first()).toEqual({ n: 0 });
  expect(
    await db
      .prepare("SELECT count(*) n FROM findings WHERE archived_at=? AND closed_at IS NULL")
      .bind(at(55).toISOString())
      .first(),
  ).toEqual({ n: 2 });
  await empty(db);
});

it.each(["odebrání", "úspěšná zpráva"])("souběh změn při kontrole ticha · %s", async (which) => {
  const db = makeDb();
  const v = site();
  v[0].sources = [{ id: "extra", interval_min: 15 }];
  await syncRegistry(db, v, at(0));
  const { checkSilence } = await import("../src/silence");
  let once = true;
  const delayed = {
    ...db,
    prepare(sql: string) {
      const p = db.prepare(sql);
      if (!sql.includes("AS silent_state")) return p;
      return {
        async all() {
          const before = await p.all();
          if (once) {
            once = false;
            if (which === "odebrání") await syncRegistry(db, site(), at(36));
            else
              await applyReport(
                db,
                {
                  project: "web",
                  schema: "ops-hub/report@1",
                  source: "extra",
                  checks: [{ id: "extra.test", state: "ok" }],
                },
                at(36),
              );
          }
          return before;
        },
      };
    },
  } as D1Database;
  expect(await checkSilence(delayed, at(35))).toBe(0);
  expect(await db.prepare("SELECT count(*) n FROM alerts").first()).toEqual({ n: 0 });
  expect(await db.prepare("SELECT count(*) n FROM checks_current WHERE state='fail'").first()).toEqual({ n: 0 });
});

it("po výpadku inventáře se vrací jen stejný web, vyřazené ID je vyhrazené historii", async () => {
  const db = makeDb();
  await syncRegistry(db,site(),at(0));
  await db.prepare("INSERT INTO push_tokens(project_id,token_sha256,created_at) VALUES('web','otisk',?)").bind(at(0).toISOString()).run();
  await syncRegistry(db,[],at(1));
  expect(await db.prepare("SELECT active FROM projects WHERE id='web'").first()).toEqual({active:0});
  await expect(syncRegistry(db, site("example.net"), at(2))).rejects.toThrow("jinému webu");
  await expect(syncRegistry(db, [{ ...site()[0],repo:"odlisny" }], at(3))).rejects.toThrow("jinému webu");
  await syncRegistry(db,site(),at(4));
  expect(await db.prepare("SELECT token_sha256 FROM push_tokens").first()).toEqual({token_sha256:"otisk"});
  await db.prepare("INSERT INTO retired_projects(project_id,retired_at) VALUES('web',?)").bind(at(5).toISOString()).run();
  await expect(syncRegistry(db,site(),at(6))).rejects.toThrow("vyřazené ID");
  expect(await db.prepare("SELECT 1 FROM push_tokens").first()).toBeNull();
  expect(await db.prepare("SELECT active FROM projects WHERE id='web'").first()).toEqual({active:0});
});