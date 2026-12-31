// Očekávaný text na stránce a pomalá odezva (krok 2.2).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeDb } from "./d1-shim";
import { runtime, Reply } from "./runtime";
import { decodePage, hasText } from "../src/page-text";
import { parseInventory, parseSites, syncRegistry } from "../src/registry";
import { handleFetch } from "../src/index";
import { runWebConnector } from "../src/web";
import { measureAddress } from "../src/web-probe";
import type { Env } from "../src/types";

const KB64 = 64 * 1024;
const at = (min: number) => new Date(Date.parse("2026-12-31T06:00:00Z") + min * 60_000);
let clock = 0;
beforeEach(() => {
  clock = 0;
  const real = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => real() + clock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("hledání textu", () => {
  it.each([
    ["<h1>VÍTEJTE\n   v&nbsp;obchodě</h1>", "vítejte v obchodě"],
    ["<p>Vítejte <b>v&#160;ob</b>chod&#283;</p>", "Vítejte v obchodě"],
    ["<p>V&iacute;tejte<br>v obchod&ecaron;", "Vítejte v obchodě"],
    ["<p>Tom &amp; Jerry &#x2013; &bdquo;kocour&ldquo;</p>", "Tom & Jerry – „kocour“"],
    ["<p>ne&shy;zapo\u200bmenutelný</p>", "nezapomenutelný"],
    ["<p>Vi\u0301tejte</p>", "Vítejte"],
    ["<input type=submit value='Do košíku'>", "do košíku"],
    ["<title>Obchod</title>", "obchod"],
    ["<img alt=\"Tom &amp; Jerry\">", "tom & jerry"],
    ["<p>2 &lt; 3</p>", "2 < 3"],
    ["<h1>Vítejte v obchodě<!-- -->!</h1>", "Vítejte v obchodě!"],
    ["<p>Na platbu &rarr; &frac12; ceny&excl; 20&nbsp;m&sup2;</p>", "na platbu → ½ ceny! 20 m²"],
    ["<script>x='<!--'</script><p>Vítejte</p>", "Vítejte"],
  ])("%s obsahuje %s", (html, text) => expect(hasText(html, text)).toBe(true));
  it.each([
    ["<!-- Vítejte --><p>Chyba", "Vítejte"],
    ["<script>const t='Vítejte'</script><p>Chyba", "Vítejte"],
    ["<p>Vitejte</p>", "Vítejte"],
    ["<h1>Chyba</h1><template><button>Do košíku</button></template>", "Do košíku"],
    ["<h1 data-title='Do košíku'>Chyba</h1>", "Do košíku"],
    ["<p>Vítej</p><p>te</p>", "Vítejte"],
    ["<p>&amp;lt;</p>", "<"],
    ["<!doctype html><html><div class=obsah>Chyba</div>", "div"],
    ["<!doctype html><html><div class=obsah>Chyba</div>", "html"],
  ])("%s neobsahuje %s", (html, text) => expect(hasText(html, text)).toBe(false));
  it("kódování vezme z hlavičky i ze značky meta, neznámé čte jako UTF-8", () => {
    const old = new Uint8Array([0x9a, 0x65, 0x9d]); // „šeť“ ve windows-1250
    expect(decodePage(old, "text/html; charset=windows-1250")).toBe("šeť");
    const meta = new TextEncoder().encode('<meta http-equiv="Content-Type" content="text/html; charset=windows-1250">');
    expect(decodePage(new Uint8Array([...meta, ...old]), "text/html")).toMatch(/šeť$/);
    expect(decodePage(new TextEncoder().encode("šeť"), "text/html; charset=nesmysl")).toBe("šeť");
  });
});

describe("čtení stránky", () => {
  const page = (chunks: Uint8Array[], onPull = () => {}) => {
    let i = 0;
    return new Response(
      new ReadableStream(
        { pull: (c) => (onPull(), i < chunks.length ? c.enqueue(chunks[i++]) : c.close()) },
        { highWaterMark: 0 },
      ),
    );
  };
  const text = (s: string) => new TextEncoder().encode(s);
  const measure = async (make: () => Response, wanted: string | null = "příliš žluťoučký") => {
    vi.stubGlobal("fetch", vi.fn(async () => make()));
    return measureAddress("https://a.cz/", false, wanted);
  };
  it("bez nastaveného textu přestane číst u prvního obsahu, s ním čte dál", async () => {
    let pulls = 0;
    const make = () => page(Array.from({ length: 5 }, () => text("<p>obsah</p>")), () => pulls++);
    expect((await measure(make, null)).text).toBeNull();
    expect(pulls).toBe(1);
    pulls = 0;
    await measure(make, "chybí");
    expect(pulls).toBe(12);
  });
  it("najde text, i když hranice bloků půlí písmeno", async () => {
    const bytes = text("<p>Příliš žluťoučký kůň</p>");
    const r = await measure(() => page([...bytes].map((b) => new Uint8Array([b]))));
    expect(r.text).toMatchObject({ id: "hub.web.text", state: "ok" });
    expect(r.requests).toBe(1);
  });
  it("čte právě 64 KB a delší stránku přizná", async () => {
    const wanted = text("příliš žluťoučký");
    const pad = (n: number) => text("x".repeat(n));
    const fits = await measure(() => page([pad(KB64 - wanted.length), wanted, pad(10)]));
    expect(fits.text!.state).toBe("ok");
    const beyond = await measure(() => page([pad(KB64 - wanted.length + 1), wanted, pad(10)]));
    expect(beyond.text).toMatchObject({ state: "fail", message: expect.stringContaining("Stránka je delší a zbytek hub nečte") });
    const whole = await measure(() => page([pad(KB64)]));
    expect(whole.text).toMatchObject({ state: "fail", message: "Na stránce chybí text „příliš žluťoučký“" });
  });
  it("chybějící text ověří druhým pokusem, jeho selhání není výpadek", async () => {
    let n = 0;
    const once = await measure(() => page([text(n++ ? "příliš žluťoučký" : "údržba")]));
    expect(once).toMatchObject({ text: { state: "ok" }, requests: 2, retried: true });
    n = 0;
    const broken = await measure(() => (n++ ? new Response("", { status: 503 }) : page([text("údržba")])));
    expect(broken).toMatchObject({ check: { state: "ok" }, text: { state: "fail" } });
    for (const status of [403, 404, 429]) {
      n = 0;
      const refused = await measure(() => (n++ ? new Response("", { status }) : page([text("údržba")])));
      expect(refused).toMatchObject({ check: { state: "ok" }, text: { state: "fail" } });
    }
  });
  it("výpadek ani prázdná stránka netvrdí nic o textu", async () => {
    for (const make of [() => new Response("x", { status: 500 }), () => new Response("x", { status: 404 }), () => new Response("")])
      expect(await measure(make)).toMatchObject({ check: { state: "fail" }, text: null, ms: null });
  });
  it("přerušené čtení po prvním obsahu není výpadek, text zůstane neověřený", async () => {
    let i = 0;
    const cutOff = () => {
      i = 0;
      return new Response(new ReadableStream({ pull: (c) => (i++ ? c.error(new Error("konec")) : c.enqueue(text("<p>obsah")))}, { highWaterMark: 0 }));
    };
    expect(await measure(cutOff)).toMatchObject({ check: { state: "ok" }, text: { state: "unknown" }, requests: 1 });
  });
});

describe("nastavení", () => {
  const both = (extra: string) => [
    () => parseSites(`weby:\n  - { name: a.cz, ${extra} }\n`)[0],
    () => parseInventory(`tier1:\n  - { name: a.cz, ops: { ${extra} } }\n`)[0],
  ];
  it("stejná pole platí ve weby.yml i v bloku ops", () => {
    for (const read of both("expected_text: ' Vítejte ', slow_seconds: 2.5")) expect(read()).toMatchObject({ expected_text: "Vítejte", slow_ms: 2500 });
    for (const read of both("level: 1".replace("level: 1", "id: a"))) expect(read()).toMatchObject({ expected_text: null, slow_ms: null });
  });
  it.each(["expected_text: 2026", "expected_text: ''", `expected_text: ${"x".repeat(101)}`, 'expected_text: "a\\nb"', "slow_seconds: 0", "slow_seconds: 10", "slow_seconds: '5'"])(
    "odmítne %s",
    (extra) => {
      for (const read of both(extra)) expect(read).toThrow(/a/);
    },
  );
});

/** Hub s jedním webem, `answer` určuje stránku a její zpoždění. */
async function hub(rules: Record<string, unknown> = {}) {
  const db = makeDb();
  let answer: () => Response = () => new Response("<h1>Vítejte</h1>"),
    delay = 0;
  vi.stubGlobal("fetch", async () => ((clock += delay), answer()));
  const set = (min: number, next: Record<string, unknown>, url = "https://a.cz/") =>
    syncRegistry(db, parseSites(JSON.stringify({ weby: [{ id: "a", name: "a.cz", url, ...next }] })), at(min));
  await set(0, rules);
  const row = async (id: string) =>
    db.prepare("SELECT state,message FROM checks_current WHERE check_id=?").bind(id).first<{ state: string; message: string }>();
  return {
    db,
    set,
    slow: (ms: number) => void (delay = ms),
    page: (make: () => Response) => void (answer = make),
    run: async (min: number) => {
      await runWebConnector(db, at(min));
      return { speed: (await row("hub.web.speed"))?.state ?? null, text: (await row("hub.web.text"))?.state ?? null, uptime: (await row("web.uptime"))?.state };
    },
    row,
    open: async () => (await db.prepare("SELECT check_id FROM alerts WHERE closed_at IS NULL ORDER BY 1").all<{ check_id: string }>()).results.map((r) => r.check_id),
    streak: () => db.prepare("SELECT * FROM web_slow").first(),
  };
}

describe("zpomalení", () => {
  it("dvě pomalé odpovědi varují, po hodině je poplach a ukončí ho až dvě rychlé", async () => {
    const h = await hub();
    expect((await h.run(0)).speed).toBeNull();
    h.slow(6000);
    expect((await h.run(15)).speed).toBeNull();
    expect((await h.run(30)).speed).toBe("warn");
    expect((await h.run(45)).speed).toBe("warn");
    expect((await h.run(60)).speed).toBe("warn");
    expect(await h.open()).toEqual([]);
    expect((await h.run(75)).speed).toBe("fail");
    expect(await h.open()).toEqual(["hub.web.speed"]);
    h.slow(0);
    expect((await h.run(90)).speed).toBe("fail");
    h.slow(6000);
    expect((await h.run(105)).speed).toBe("fail");
    h.slow(0);
    expect((await h.run(120)).speed).toBe("fail");
    expect((await h.run(135)).speed).toBe("ok");
    expect(await h.open()).toEqual([]);
    expect(await h.streak()).toBeNull();
  });
  it("střídání pomalé a rychlé odpovědi ani dvě pomalé s velkou mezerou nevarují", async () => {
    const h = await hub();
    for (let i = 0; i < 6; i++) {
      h.slow(i % 2 ? 0 : 6000);
      expect((await h.run(i * 15)).speed).toBeNull();
    }
    h.slow(6000);
    await h.run(90);
    expect((await h.run(300)).speed).toBeNull();
    expect((await h.run(315)).speed).toBe("warn");
  });
  it("výpadek má přednost a otevřené zpomalení neukončí", async () => {
    const h = await hub();
    h.slow(6000);
    for (const min of [0, 15, 30, 45, 60]) await h.run(min);
    expect(await h.open()).toEqual(["hub.web.speed"]);
    h.page(() => new Response("", { status: 503 }));
    expect(await h.run(75)).toMatchObject({ uptime: "fail", speed: "fail" });
    expect(await h.open()).toEqual(["hub.web.speed", "web.uptime"]);
    h.slow(0);
    h.page(() => new Response("ok"));
    expect(await h.run(90)).toMatchObject({ uptime: "ok", speed: "fail" });
    expect(await h.run(105)).toMatchObject({ speed: "ok" });
    // Samotný výpadek pomalé odpovědi nepočítá.
    h.slow(6000);
    h.page(() => new Response("", { status: 503 }));
    for (const min of [120, 135, 150]) expect((await h.run(min)).speed).toBe("ok");
  });
  it("poplach neotevře rychlá odpověď, ani když hodina uplynula", async () => {
    const h = await hub();
    h.slow(6000);
    for (const min of [0, 15, 30, 45]) await h.run(min);
    h.slow(0);
    expect((await h.run(60)).speed).toBe("warn");
    expect(await h.open()).toEqual([]);
    expect((await h.run(75)).speed).toBe("ok");
  });
  it("najednou měří nejvýš šest adres, čekání ve frontě není odezva webu", async () => {
    const db = makeDb();
    const weby = Array.from({ length: 20 }, (_, i) => ({ id: "w" + i, name: `w${i}.cz`, health_url: `https://w${i}.cz/health` }));
    await syncRegistry(db, parseSites(JSON.stringify({ weby })), at(0));
    let running = 0,
      most = 0,
      all = 0;
    vi.stubGlobal("fetch", async () => {
      all++;
      most = Math.max(most, ++running);
      await new Promise((go) => setTimeout(go, 2));
      running--;
      return new Response('{"status":"ok"}');
    });
    await runWebConnector(db, at(0));
    expect({ most, all }).toEqual({ most: 6, all: 40 });
  });
  it("mez webu platí místo výchozí", async () => {
    const h = await hub({ slow_seconds: 1.5 });
    h.slow(2000);
    await h.run(0);
    expect((await h.run(15)).speed).toBe("warn");
    expect((await h.row("hub.web.speed"))!.message).toContain("1,5 s");
    // Vyšší mez zpomalení ukončí stejně jako jindy, dvěma odpověďmi.
    await h.set(20, { slow_seconds: 9 });
    expect((await h.run(30)).speed).toBe("warn");
    expect((await h.run(45)).speed).toBe("ok");
  });
  it("při trvajícím stavu se tabulky zpomalení ani kontrol nezapisují", async () => {
    const h = await hub({ expected_text: "Vítejte" });
    const writes = async (ticks: number[]) => {
      await h.db.prepare("CREATE TABLE IF NOT EXISTS zapisy(t TEXT)").run();
      for (const t of ["web_slow", "checks_current"])
        for (const op of ["INSERT", "UPDATE", "DELETE"])
          await h.db.prepare(`CREATE TRIGGER IF NOT EXISTS z_${t}_${op} AFTER ${op} ON ${t} BEGIN INSERT INTO zapisy VALUES('${t}'); END`).run();
      await h.db.prepare("DELETE FROM zapisy").run();
      for (const min of ticks) await h.run(min);
      return (await h.db.prepare("SELECT t FROM zapisy").all()).results.length;
    };
    await h.run(0);
    expect(await writes([15, 30, 45])).toBe(0);
    h.slow(6000);
    await h.run(60);
    await h.run(75);
    expect(await writes([90, 105])).toBe(0);
    await h.run(120);
    expect(await writes([135, 150, 165])).toBe(0);
  });
  it("jiná adresa i pauza začínají měřit rychlost znovu", async () => {
    const h = await hub();
    h.slow(6000);
    await h.run(0);
    await h.run(15);
    await h.set(20, {}, "https://b.cz/");
    expect(await h.streak()).toBeNull();
    expect((await h.run(30)).speed).toBeNull();
    await syncRegistry(h.db, [], at(35));
    expect(await h.streak()).toBeNull();
  });
});

describe("očekávaný text v hubu", () => {
  it("chybějící text otevře poplach, výpadek ho nezavře a návrat textu ano", async () => {
    const h = await hub({ expected_text: "vítejte" });
    expect((await h.run(0)).text).toBe("ok");
    h.page(() => new Response("<h1>Database error</h1>"));
    expect(await h.run(15)).toMatchObject({ uptime: "ok", text: "fail" });
    h.page(() => new Response("", { status: 500 }));
    expect(await h.run(30)).toMatchObject({ uptime: "fail", text: "fail" });
    expect(await h.open()).toEqual(["hub.web.text", "web.uptime"]);
    h.page(() => new Response("Vítejte"));
    expect(await h.run(45)).toMatchObject({ uptime: "ok", text: "ok" });
    expect(await h.open()).toEqual([]);
  });
  it("změna textu čeká na nové měření, zrušení kontrolu odebere bez zprávy o nápravě", async () => {
    const h = await hub({ expected_text: "sleva" });
    expect((await h.run(0)).text).toBe("fail");
    await h.set(5, { expected_text: "Vítejte" });
    expect(await h.row("hub.web.text")).toMatchObject({ state: "unknown", message: "Změna očekávaného textu, čekáme na měření" });
    expect(await h.open()).toEqual(["hub.web.text"]);
    // Dostupnosti ani hlídání ticha se změna netýká.
    expect((await h.row("web.uptime"))!.state).toBe("ok");
    expect(await h.db.prepare("SELECT 1 FROM sources WHERE source='hub-web'").first()).not.toBeNull();
    expect((await h.run(15)).text).toBe("ok");
    await h.set(20, { expected_text: "sleva" });
    await h.run(30);
    await h.set(35, {});
    expect(await h.row("hub.web.text")).toBeNull();
    expect(await h.open()).toEqual([]);
    expect((await h.db.prepare("SELECT event FROM findings WHERE check_id='hub.web.text'").first())).toEqual({ event: "archived" });
  });
  it("po opravě očekávaného textu uvádí otevřený poplach nový text", async () => {
    const h = await hub({ expected_text: "Kopuit" });
    await h.run(0);
    await h.set(5, { expected_text: "Koupit" });
    await h.run(15);
    const { results } = await h.db.prepare("SELECT message FROM alerts WHERE closed_at IS NULL").all();
    expect(results).toEqual([{ message: "Na stránce chybí text „Koupit“" }]);
  });
  it("měření rozběhlé se starým textem se nezapíše", async () => {
    const h = await hub({ expected_text: "sleva" });
    h.page(() => new Response("Vítejte"));
    let first = true;
    vi.stubGlobal("fetch", async () => {
      if (first) await h.set(1, { expected_text: "Vítejte" });
      first = false;
      return new Response("Vítejte");
    });
    expect((await h.run(2)).text).toBeNull();
  });
});

describe("kopie z tlačítka", () => {
  const WRITE = "w".repeat(40),
    base = "https://hub.example.org";
  const call = async (env: Env, body?: unknown) => {
    const r = await handleFetch(
      new Request(base + (body ? "/v1/sites" : "/v1/monitoring"), {
        method: body ? "POST" : "GET",
        headers: { origin: base, "x-ops-hub": "1", "content-type": "application/json", authorization: "Bearer " + WRITE },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      null,
    );
    return { status: r.status, json: (await r.json()) as any };
  };
  it("nastavení uloží správce, web zůstane tentýž a hned se změří", async () => {
    const env: Env = { DB: makeDb(), WRITE_TOKEN: WRITE };
    vi.stubGlobal("fetch", async () => new Response("<h1>Vítejte</h1>"));
    await call(env, { revision: 0, add: "a.cz" });
    const saved = await call(env, { revision: 1, set: "a.cz", expected_text: " Sleva ", slow_seconds: 3 });
    expect(saved.json.sites.items).toEqual([{ id: "a.cz", name: "a.cz", url: "https://a.cz/", expected_text: "Sleva", slow_seconds: 3 }]);
    expect(await env.DB.prepare("SELECT state FROM checks_current WHERE check_id='hub.web.text'").first()).toEqual({ state: "fail" });
    // Pauza nastavení zachová, prázdná pole ho zruší.
    await call(env, { revision: 2, remove: "a.cz" });
    expect((await call(env, { revision: 3, resume: "a.cz" })).json.sites.items[0]).toMatchObject({ expected_text: "Sleva", slow_seconds: 3 });
    const cleared = await call(env, { revision: 4, set: "a.cz", expected_text: "", slow_seconds: null });
    expect(cleared.json.sites.items).toEqual([{ id: "a.cz", name: "a.cz", url: "https://a.cz/" }]);
    expect(await env.DB.prepare("SELECT expected_text,slow_ms FROM projects").first()).toEqual({ expected_text: null, slow_ms: null });
  });
  it("odmítne chybné hodnoty, neznámý web a dvě změny najednou", async () => {
    const env: Env = { DB: makeDb(), WRITE_TOKEN: WRITE };
    vi.stubGlobal("fetch", async () => new Response("ok"));
    await call(env, { revision: 0, add: "a.cz" });
    for (const bad of [{ expected_text: 5 }, { expected_text: "x".repeat(101) }, { slow_seconds: 20 }, { slow_seconds: "5" }])
      expect((await call(env, { revision: 1, set: "a.cz", ...bad })).status).toBe(400);
    expect((await call(env, { revision: 1, set: "b.cz" })).status).toBe(404);
    expect((await call(env, { revision: 1, set: "a.cz", remove: "a.cz" })).status).toBe(400);
    expect((await call(env, { revision: 0, set: "a.cz" })).status).toBe(409);
  });
});

it("ve skutečném Workeru a D1 najde text i ve stránce ve windows-1250", async () => {
  await runtime(
    "src/button.ts",
    { WRITE_TOKEN: "w".repeat(40) },
    async () => new Reply(new Uint8Array([0x3c, 0x70, 0x3e, 0x9a, 0x65, 0x9d]), { headers: { "content-type": "text/html; charset=windows-1250" } }),
    async (mf, db) => {
      const send = async (body: unknown) =>
        (await mf.dispatchFetch("https://hub.example.org/v1/sites", {
          method: "POST",
          headers: { origin: "https://hub.example.org", "x-ops-hub": "1", "content-type": "application/json", authorization: "Bearer " + "w".repeat(40) },
          body: JSON.stringify(body),
        })).status;
      expect(await send({ revision: 0, add: "a.cz" })).toBe(200);
      expect(await send({ revision: 1, set: "a.cz", expected_text: "Šeť" })).toBe(200);
      await expect
        .poll(async () => db.prepare("SELECT state FROM checks_current WHERE check_id='hub.web.text'").first(), { timeout: 8000 })
        .toEqual({ state: "ok" });
    },
  );
}, 20_000);
