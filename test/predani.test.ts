import { it, expect } from "vitest";
import { createServer } from "node:https";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { handleReport } from "../src/index";
import { sha256Hex } from "../src/auth";
import { makeDb } from "./d1-shim";

it.skipIf(process.platform === "win32")(
  "ukázková zpráva do místního hubu přes HTTPS, bez přesměrování a bez přerušení vlastní práce",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-prenos-"));
    const key = join(dir, "local.key"),
      cert = join(dir, "local.crt"),
      cfg = join(dir, "local.cnf");
    const env = { PATH: process.env.PATH, HOME: dir };
    const token = randomBytes(32).toString("base64url");
    const db = makeDb();
    await db
      .prepare("INSERT INTO projects(id,name,active,updated_at) VALUES ('web','web',1,?)")
      .bind(new Date().toISOString())
      .run();
    await db
      .prepare("INSERT INTO push_tokens(project_id,token_sha256,created_at) VALUES ('web',?,?)")
      .bind(await sha256Hex(token), new Date().toISOString())
      .run();
    writeFileSync(
      cfg,
      "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=CA:TRUE\n",
    );
    execFileSync(
      "openssl",
      [
        "req",
        "-new",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-config",
        cfg,
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { env, stdio: "ignore" },
    );
    const events: string[] = [];
    let status = 0;
    const remote = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
      events.push(req.method + " " + req.url);
      let body = "";
      for await (const chunk of req) body += chunk;
      const reply = await handleReport(
        new Request("https://example.org/v1/report", {
          method: "POST",
          headers: { authorization: req.headers.authorization ?? "" },
          body,
        }),
        { DB: db },
      );
      if (status === 307) res.setHeader("Location", "/mimo");
      res.writeHead(status || reply.status);
      res.end();
    });
    try {
      remote.listen(0, "127.0.0.1");
      await once(remote, "listening");
      const { port } = remote.address() as { port: number };
      const origin = "https://127.0.0.1:" + port + "/";
      writeFileSync(join(dir, ".curlrc"), "location\nverbose\n");
      const invoke = async (change: Record<string, string> = {}) => {
        const child = spawn("bash", [resolve("scripts/send-report.sh")], {
          cwd: dir,
          env: {
            ...env,
            CURL_CA_BUNDLE: cert,
            OPS_HUB_URL: origin,
            OPS_HUB_TOKEN: token,
            OPS_HUB_PROJECT: "web",
            OPS_HUB_SOURCE: "rano",
            OPS_HUB_MESSAGE: 'Stav "úloha"\\čeká\nzkouška',
            ...change,
          },
        });
        let output = "";
        child.stdout.on("data", (d) => (output += d));
        child.stderr.on("data", (d) => (output += d));
        expect((await once(child, "close"))[0]).toBe(0);
        expect(output.includes(token)).toBe(false);
        return output;
      };
      expect(await invoke()).toBe("");
      expect(await db.prepare("SELECT check_id,message FROM checks_current").first()).toEqual({
        check_id: "zaloha.hotova",
        message: 'Stav "úloha"\\čeká zkouška',
      });
      status = 307;
      expect(await invoke()).toContain("202");
      status = 503;
      expect(await invoke()).toContain("nebyla odeslána");
      for (const args of [
        { OPS_HUB_SOURCE: "" },
        { OPS_HUB_TOKEN: "" },
        { OPS_HUB_URL: "http://example.org" },
        { OPS_HUB_CHECK: 'x"' },
      ])
        expect(await invoke(args)).toContain("nebyla odeslána");
      expect(events).toEqual(Array(3).fill("POST /v1/report"));
    } finally {
      remote.close();
      rmSync(dir, { recursive: true });
    }
  },
  20000,
);
