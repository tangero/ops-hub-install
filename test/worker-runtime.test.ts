import { it, expect } from "vitest";
import { runtime, Reply } from "./runtime";
import { sha256Hex } from "../src/auth";
import { applyReport } from "../src/report";
import { summary } from "./summary-fixture";
it("v runtime Workers čte GitHub, ověří oprávnění a přes D1 ohlásí výpadek i zotavení právě jednou", async () => {
  const unknown: string[] = [],
    deliveries: string[] = [];
  const future = new Date(Date.now() + 90 * 86400_000).toISOString();
  let until: string | undefined = future;
  let status = 503,
    redirect = false;
  const token = "testovaci-pristup-do-registru";
  await runtime(
    "src/index.ts",
    {
      REGISTRY_REPO: "owner/watch",
      REGISTRY_PATH: "inventory.yml",
      GITHUB_TOKEN: token,
      READ_TOKEN: "a".repeat(48),
      SLACK_WEBHOOK: "https://hooks.slack.com/services/TEST/TEST/RECEIVER",
      AMBERSIGHT_URL: "https://amb.example.org/",
      AMBERSIGHT_ACCOUNT: "acct",
      AMBERSIGHT_TOKEN: "testovaci-klic",
    },
    async (request) => {
      const url = new URL(request.url);
      if (url.host === "api.github.com" && request.headers.get("authorization") === "Bearer " + token) {
        if (url.pathname === "/repos/owner/watch/contents/inventory.yml")
          return redirect
            ? new Reply("", { status: 302, headers: { location: "https://redirect.example.org/" } })
            : new Reply("tier1:\n  - name: example.org");
        if (url.pathname.endsWith("/contents/state/summary.json")) return Reply.json(summary());
        if (url.pathname === "/repos/owner/watch")
          return Reply.json({}, { headers: until ? { "github-authentication-token-expiration": until } : {} });
      }
      if (url.host === "amb.example.org" && request.headers.get("authorization") === "Bearer testovaci-klic") {
        if (url.pathname === "/api/overview")
          return Reply.json({
            setupDone: true,
            account: { id: "acct" },
            accountCount: 1,
            scanHealth: { failures: 0, lastError: null },
            lastScanAt: new Date().toISOString(),
            findings: [],
          });
        if (url.pathname === "/api/findings") return Reply.json([]);
      }
      if (url.href === "https://example.org/") {
        if (status === 302)
          return new Reply("", { status, headers: { Location: "/prihlaseni?kod=nedavat-do-zpravy" } });
        if (status === 200) return new Reply("", { status: 301, headers: { Location: "https://www.example.org/" } });
        return new Reply("ukázka", { status });
      }
      if (url.href === "https://www.example.org/") return new Reply("stránka");
      if (url.host === "hooks.slack.com" && request.method === "POST") {
        deliveries.push(await request.text());
        return new Reply("ok");
      }
      unknown.push(url.host);
      return new Reply("", { status: 400 });
    },
    async (mf, db) => {
      const w = await mf.getWorker();
      const tick = async () => expect((await w.scheduled({ cron: "*/15 * * * *" })).outcome).toBe("ok");
      await tick();
      const failed = await db.prepare("SELECT job,last_message FROM hub_jobs WHERE last_ok<>1").all();
      expect(failed.results).toEqual([]);
      expect(
        (await db.prepare("SELECT state FROM checks_current WHERE check_id='ambersight.summary'").first()).state,
      ).toBe("ok");
      expect(await db.prepare("SELECT expires_at FROM credentials WHERE source='security'").first()).toEqual({
        expires_at: future,
      });
      const findings = await mf.dispatchFetch("https://hub.example.org/v1/findings", {
        headers: { authorization: "Bearer " + "a".repeat(48) },
      });
      expect(findings.status).toBe(200);
      expect((await findings.json()).groups).toHaveLength(1);
      expect(deliveries).toHaveLength(1);
      await tick();
      expect(deliveries).toHaveLength(1);
      status = 302;
      await tick();
      expect(deliveries).toHaveLength(1);
      expect(await db.prepare("SELECT state FROM checks_current WHERE check_id='web.uptime'").first()).toEqual({
        state: "unknown",
      });
      expect(await db.prepare("SELECT count(*) n FROM alerts WHERE closed_at IS NULL").first()).toEqual({ n: 1 });
      status = 200;
      await tick();
      expect(deliveries).toHaveLength(2);
      await tick();
      expect(deliveries).toHaveLength(2);
      expect(deliveries.join("")).not.toContain(token);
      const expiryTick = async () => {
        await db.prepare("UPDATE hub_jobs SET last_ok=0 WHERE job='credentials'").run();
        await tick();
      };
      until = new Date(Date.now() + 2 * 86400_000).toISOString();
      await expiryTick();
      expect(deliveries).toHaveLength(3);
      expect(deliveries[2]).toContain("Platnost klíče pro souhrn z GitHubu");
      until = undefined;
      await expiryTick();
      expect(deliveries).toHaveLength(3);
      until = future;
      await expiryTick();
      await tick();
      expect(deliveries).toHaveLength(4);
      expect(deliveries[3]).toContain("zase v pořádku");
      expect(deliveries.join("")).not.toContain(token);
      redirect = true;
      await db.prepare("UPDATE hub_jobs SET last_ok=0 WHERE job='registry'").run();
      await tick();
      expect((await db.prepare("SELECT last_ok FROM hub_jobs WHERE job='registry'").first()).last_ok).toBe(0);
      expect(unknown).toEqual([]);
    },
  );
}, 30000);

it("Worker přijme 100 kontrol a 100 metrik naráz a zpožděná zpráva nic nepřepíše", async () => {
  const token = "testovaci-token-pro-zpravy".repeat(2);
  const base = Date.now() - 300000;
  const iso = (min: number) => new Date(base + min * 60000).toISOString();
  await runtime(
    "src/index.ts",
    {},
    async () => {
      throw new Error("Žádné síťové volání");
    },
    async (mf, db) => {
      await db.batch([
        db
          .prepare("INSERT INTO projects(id,name,tier,updated_at) VALUES('web','web.example.org','tier1',?)")
          .bind(iso(0)),
        db
          .prepare("INSERT INTO push_tokens(project_id,token_sha256,created_at) VALUES('web',?,?)")
          .bind(await sha256Hex(token), iso(0)),
      ]);
      const metrics = ["bots.readers", "bots.useful", "bots.unwanted", "bots.blocked"];
      const send = (n: number, state: string) =>
        mf.dispatchFetch("https://hub.example.org/v1/report", {
          method: "POST",
          headers: { authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({
            schema: "ops-hub/report@1",
            project: "web",
            source: "zpravy",
            sent_at: iso(n),
            checks: Array.from({ length: 100 }, (_, i) => ({ id: "check." + i, state })),
            metrics: Array.from({ length: 100 }, (_, i) => ({
              metric: metrics[i % 4],
              day: new Date(base - 86400000 * Math.floor(i / 4)).toISOString().slice(0, 10),
              value: n,
            })),
          }),
        });
      const check = async (n: number, state: string) => {
        expect(
          await db.prepare("SELECT count(*) AS pocet FROM checks_current WHERE state=?").bind(state).first(),
        ).toEqual({ pocet: 100 });
        expect(await db.prepare("SELECT count(*) AS pocet FROM metric_daily WHERE value=?").bind(n).first()).toEqual({
          pocet: 100,
        });
        expect(await db.prepare("SELECT count(*) AS pocet FROM alerts WHERE closed_at IS NULL").first()).toEqual({
          pocet: state === "fail" ? 100 : 0,
        });
      };
      expect((await send(0, "ok")).status).toBe(202);
      await check(0, "ok");
      expect((await send(2, "fail")).status).toBe(202);
      expect((await send(3, "fail")).status).toBe(202);
      expect((await send(1, "ok")).status).toBe(202);
      await check(3, "fail");
      const mixed = (source: string) =>
        mf.dispatchFetch("https://hub.example.org/v1/report", {
          method: "POST",
          headers: { authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({
            schema: "ops-hub/report@1",
            project: "web",
            source,
            sent_at: iso(3.5),
            checks: [
              { id: "check.0", state: "ok", observed_at: iso(2.5) },
              { id: "check.1", state: "fail", observed_at: iso(3.5) },
            ],
          }),
        });
      const conflict = await mixed("jiny");
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ error: expect.stringMatching(/jiný zdroj/) });
      expect((await mixed("zpravy")).status).toBe(202);
      await check(3, "fail");
      expect((await send(4, "ok")).status).toBe(202);
      await check(4, "ok");
      expect(await db.prepare("SELECT count(*) AS pocet FROM check_events").first()).toEqual({ pocet: 300 });
    },
  );
}, 30000);

it("Access i v prostředí Workers rozlišuje člověka od služby a přijme nový podpisový klíč po výměně", async () => {
  const team = "demo.cloudflareaccess.com",
    origin = "https://hub.example.org",
    aud = "3".repeat(64),
    email = "autor@example.org";
  const pair = async (kid: string) => {
    const generated = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
      true,
      ["sign", "verify"],
    );
    const publicKey = { ...(await crypto.subtle.exportKey("jwk", generated.publicKey)), kid };
    const issue = async (extra: Record<string, unknown> = {}) => {
      const b64 = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");
      const content =
        b64({ kid, alg: "RS256" }) +
        "." +
        b64({
          aud: [aud],
          exp: Math.floor(Date.now() / 1000) + 3600,
          iss: "https://" + team,
          type: "app",
          sub: "osoba",
          email,
          ...extra,
        });
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        generated.privateKey,
        new TextEncoder().encode(content),
      );
      return content + "." + Buffer.from(signature).toString("base64url");
    };
    return { publicKey, issue };
  };
  const [first, second, invalid] = await Promise.all(["a1", "b2", "c3"].map(pair));
  let rotated = false;
  const requests: string[] = [];
  await runtime(
    "src/index.ts",
    { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud, ACCESS_WRITERS: email, HUB_URL: origin },
    async (req) => {
      requests.push(req.url);
      return Reply.json({ keys: rotated ? [first.publicKey, second.publicKey] : [first.publicKey] });
    },
    async (mf, db) => {
      await db
        .prepare("INSERT INTO projects(id,name,updated_at) VALUES('a','demo',?)")
        .bind(new Date().toISOString())
        .run();
      await applyReport(
        db,
        { project: "a", source: "push", schema: "ops-hub/report@1", checks: [{ id: "mail", state: "fail" }] },
        new Date(),
      );
      const use = async (token: string, write = false, from = origin) =>
        mf.dispatchFetch(origin + "/v1/findings" + (write ? "/1" : ""), {
          method: write ? "POST" : "GET",
          headers: {
            "cf-access-jwt-assertion": token,
            "x-ops-hub": "1",
            origin: from,
            "content-type": "application/json",
          },
          ...(write
            ? { body: JSON.stringify({ revision: 1, action: "note", note: "Uloženo v lokálním testu." }) }
            : {}),
        });
      const service = await first.issue({ sub: "", common_name: "pristup.access" });
      const list = await use(service);
      expect(list.status).toBe(200);
      expect((await list.json()).writable).toBe(false);
      expect((await use(service, true)).status).toBe(403);
      expect((await use(await first.issue({ email: "pozorovatel@example.org" }), true)).status).toBe(403);
      expect((await use(await first.issue(), true, "https://other.example.org")).status).toBe(403);
      expect((await use(await first.issue({ exp: 1 }))).status).toBe(401);
      expect((await use(await first.issue({ aud: ["jine"] }))).status).toBe(401);
      rotated = true;
      const writer = await second.issue();
      expect((await use(writer, true)).status).toBe(200);
      expect(await db.prepare("SELECT actor,revision FROM findings WHERE id=1").first()).toEqual({
        actor: email,
        revision: 2,
      });
      const other = await invalid.issue();
      for (let i = 0; i < 4; i++) expect((await use(other)).status).toBe(401);
      expect((await use(service)).status).toBe(200);
      expect(requests).toEqual(Array(2).fill("https://" + team + "/cdn-cgi/access/certs"));
    },
  );
}, 20000);

it("vstup pro tlačítko se sestaví bez weby.yml a ve Workers čte weby z D1", async () => {
  const seen: string[] = [];
  await runtime(
    "src/button.ts",
    {},
    async (request) => {
      seen.push(request.url);
      return new Reply("ok");
    },
    async (mf, db) => {
      const worker = await mf.getWorker();
      await db.prepare("INSERT INTO site_list(id,body,updated_at) VALUES(1,?,?)")
        .bind('{"weby":[{"name":"example.org"}]}', new Date().toISOString()).run();
      await worker.scheduled({ cron: "*/15 * * * *" });
      await expect
        .poll(async () => (await db.prepare("SELECT project_id,state FROM checks_current WHERE check_id='web.uptime'").all()).results)
        .toEqual([{ project_id: "example", state: "ok" }]);
      expect(seen).toContain("https://example.org/");
    },
  );
});
