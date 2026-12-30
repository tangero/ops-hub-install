// Ověřujeme formát mezi skutečným hlídačem, Gitem a hubem. Odpověď místního
// modelu je tu řízená. Přesnost modelu se měří zvlášť, nikdy v CI cizí instalace.
import { it, expect, vi, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { makeDb } from "./d1-shim";
import { runSecurityConnector } from "../src/security";
import { parseSites, syncRegistry } from "../src/registry";
import { handleFetch } from "../src/index";
import { summary } from "./summary-fixture";

const root = process.env.OPS_HLIDAC;
afterEach(() => vi.unstubAllGlobals());
const model = String.raw`
import json, sys, posouzeni, local_ai
mode=sys.argv.pop(1)
def answer(path,body=None):
    if path=="tags":
        return {"models":[{"name":"zkouska","digest":"f"*64,"size":100000000,"details":{"format":"gguf"}}]}
    if path=="show":
        return {}
    assert path=="chat"
    task=json.loads(body["messages"][1]["content"])
    assert task["soubory"]=={"příklad.ts":"1 | let n = 123\n2 | doplnek(true)"}
    assert "repository" not in task
    out={"podminka":"","radek":"2","soubor":"příklad.ts",
         "obsah":"doplnek(false)" if mode=="spatny-radek" else "doplnek(true)",
         "verdikt":"vylouceno" if mode=="vyloucit" else "splneno"}
    return {"done":True,"done_reason":"stop","message":{"content":json.dumps(out)}}
local_ai.request=answer
posouzeni.main()
`;

it.runIf(root)(
  "od hlášení přes skutečný commit a soukromý posudek po lidské potvrzení v hubu",
  async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ops-posudek-"));
    const local = {
      HOME: tmp,
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: join(tmp, ".gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "file",
      PYTHONUTF8: "1",
    };
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf8", env: local }).trim();
      git("init", "-q");
      const file = join(tmp, "příklad.ts");
      writeFileSync(file, "let n = 123\ndoplnek(true)\n");
      git("add", "příklad.ts");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=demo@example.org",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "ukázka",
      );
      const revision = git("rev-parse", "HEAD");
      writeFileSync(file, "nedokončená změna\n");
      const now = new Date();
      const DB = makeDb(),
        HUB_URL = "https://monitor.example.org";
      const env = {
        DB,
        HUB_URL,
        REGISTRY_REPO: "owner/watch",
        GITHUB_TOKEN: "jen-mistni",
        WRITE_TOKEN: "w".repeat(40),
        READ_TOKEN: "r".repeat(40),
      };
      await syncRegistry(DB, parseSites("weby:\n - {name: demo.example.org, id: web, repo: obchod}"), now);
      const entry = {
        ghsa: "GHSA-1234-5678-abcd",
        package: "demo",
        severity: "high",
        verdict: "hned",
        installed: ["1.0.0"],
        numbers: [1],
        files: ["package-lock.json"],
        fixed: [],
        reason: "Prověřit",
        summary: "Používání doplňku",
      };
      const snapshot = summary({
        generated_at: now.toISOString(),
        repos: {
          obchod: {
            scanned: true,
            hned: 1,
            tyden: 0,
            open: 1,
            items: [],
            index: {
              entries: [entry],
              complete: true,
              started_at: new Date(+now - 120000).toISOString(),
              fixed: [],
              revision,
            },
          },
        },
      });
      const remote = vi.fn(async () => Response.json(snapshot));
      vi.stubGlobal("fetch", remote);
      await runSecurityConnector(env, now);
      const row = await DB.prepare("SELECT id FROM findings WHERE kind='advisory'").first<{ id: number }>();
      const address = HUB_URL + "/v1/findings/" + row!.id;
      async function detail() {
        const r = await handleFetch(
          new Request(address, { headers: { authorization: "Bearer " + env.READ_TOKEN } }),
          env,
        );
        expect(r.status).toBe(200);
        return await r.json();
      }
      async function change(body: object) {
        return (
          await handleFetch(
            new Request(address, {
              method: "POST",
              body: JSON.stringify(body),
              headers: {
                authorization: "Bearer " + env.WRITE_TOKEN,
                origin: HUB_URL,
                "content-type": "application/json",
                "x-ops-hub": "1",
              },
            }),
            env,
          )
        ).status;
      }
      const { finding: f } = await detail();
      const input = {
        schema: "ops-hub/zadani@1",
        finding: f.id,
        version: f.revision,
        repository: f.repo,
        commit: f.evidence.revision,
        ghsa: f.evidence.ghsa,
        package: f.evidence.package,
        summary: f.evidence.summary,
      };
      expect(input.commit).toBe(revision);
      const path = join(tmp, "zadani.json");
      writeFileSync(path, JSON.stringify(input));
      const run = (mode: string) => {
        const text = execFileSync(
          process.env.OPS_PYTHON || "python3",
          [
            "-B",
            "-c",
            model,
            mode,
            path,
            "--repo",
            tmp,
            "--soubor",
            "příklad.ts",
            "--model",
            "zkouska",
            "--pravidla",
            tmp,
          ],
          { cwd: join(resolve(root!), "scripts"), encoding: "utf8", env: local },
        );
        expect(text).not.toMatch(/doplnek\(|let n|nedokončená/);
        return JSON.parse(text);
      };
      for (const mode of ["vyloucit", "spatny-radek"])
        expect(run(mode)).toMatchObject({ suggestion: "unknown", support: 0, citation: "" });
      const proposal = run("dolozit");
      expect(proposal).toMatchObject({ suggestion: "affected", citation: "příklad.ts:2", support: 1 });
      expect(await change({ action: "propose", proposal, revision: f.revision })).toBe(200);
      const pending = await detail();
      expect(pending.finding).toMatchObject({ impact: "unknown", closed_at: null, proposal: { support: 1 } });
      expect(pending.citationLink).toBe(
        "https://github.com/owner/obchod/blob/" + revision + "/" + encodeURIComponent("příklad.ts") + "#L2",
      );
      expect(pending.brief).not.toMatch(/příklad\.ts|doplnek\(|obchod/);
      expect(
        await change({ action: "accept", note: "Použití ručně potvrzeno", revision: pending.finding.revision }),
      ).toBe(200);
      const reviewed = await detail();
      expect(reviewed.finding).toMatchObject({
        impact: "affected",
        closed_at: null,
        proposal: null,
        citation: "příklad.ts:2",
      });
      expect(reviewed.citationLink).toBe(pending.citationLink);
      expect(remote).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  30000,
);
