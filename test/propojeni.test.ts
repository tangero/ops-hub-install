// Samostatně lze spustit s OPS_HLIDAC=/cesta/k/hlidaci a OPS_PYTHON=/cesta/k/python (PyYAML).
// V CI čisté instalace se použije přímo přibalený hlídač.
import { it, expect } from "vitest";
import { runtime, Reply } from "./runtime";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { parseSummary } from "../src/security";
const root = process.env.OPS_HLIDAC;
const script = String.raw`
import json, watch, datetime as dt, triage
now=dt.datetime.now(dt.timezone.utc)-dt.timedelta(seconds=10)
def example(i):
    urgent=i<=8
    return {"package":f"lib-{i}","ghsa":f"GHSA-1234-5678-{i:04d}","number":i,"repo":"demo","scope":"runtime","relationship":"transitive",
            "severity":"high" if i<=64 else "low","verdict":watch.HNED if urgent else watch.SLEDOVAT,
            "summary":"Podklad pro kontrolu","reason":"ověřit použití","url":f"https://github.com/demo/app/security/dependabot/{i}",
            "group":"" if urgent else triage.POSOUDIT if i<=63 else triage.HROMADNE if i==64 else triage.SLEDOVAT,
            "copies":[["1.0.0",False]],"range":"< 1.1.0","cve":None,"manifest":"pnpm-lock.yaml","fixed":None if i==30 else "1.1.0"}
rows=[example(i) for i in range(1,610)]+[dict(example(1),number=610,manifest="second/package-lock.json")]
for row in rows:
    if row["verdict"]==watch.HNED: row.pop("group")
proof={"started_at":(now-dt.timedelta(seconds=30)).strftime("%Y-%m-%dT%H:%M:%SZ"),"revision":"a"*40,"fixed":[],"tracked":[]}
value=watch.build_summary(now,["demo"],rows,[],[],[],set(),{}, {},{"demo"},{"demo":proof})
print(json.dumps(value))
`;

it.runIf(root)(
  "610 hlášení z přibaleného hlídače projde do D1 bez záměny krácených polí za úplný výsledek",
  async () => {
    const text = execFileSync(process.env.OPS_PYTHON || "python3", ["-B", "-c", script], {
      cwd: join(resolve(root!), "scripts"),
      encoding: "utf8",
      env: { PATH: process.env.PATH },
      maxBuffer: 5 * 1024 * 1024,
    });
    const result = parseSummary(text).repos.get("demo")!;
    expect(result.index?.entries).toHaveLength(609);
    expect(result.items).toHaveLength(5);
    expect(result.triage?.items).toHaveLength(12);
    expect(result.triage?.no_patch).toBe(1);
    expect(result.triage?.bulk).toEqual([{ file: "pnpm-lock.yaml", packages: ["lib-64"], workspace: false }]);
    let value = text;
    const token = "z".repeat(36);
    await runtime(
      "src/index.ts",
      { REGISTRY_REPO: "owner/watch", REGISTRY_PATH: "inventory.yml", GITHUB_TOKEN: "gh", READ_TOKEN: token },
      async (request) => {
        const url = new URL(request.url);
        if (url.host === "example.org") return new Reply("ok");
        if (url.host === "api.github.com" && request.headers.get("authorization") === "Bearer gh") {
          if (url.pathname.endsWith("/inventory.yml")) return new Reply("tier1:\n  - {name: example.org, repo: demo}");
          if (url.pathname.endsWith("/summary.json")) return new Reply(value);
          return Reply.json({});
        }
        return new Reply(null, { status: 400 });
      },
      async (mf, db) => {
        const worker = await mf.getWorker();
        const tick = async () => {
          await db.prepare("UPDATE hub_jobs SET last_ok=0 WHERE job='security'").run();
          expect((await worker.scheduled({ cron: "*/15 * * * *" })).outcome).toBe("ok");
          expect((await db.prepare("SELECT last_message FROM hub_jobs WHERE last_ok<>1").all()).results).toEqual([]);
        };
        const count = async (sql: string) => (await db.prepare("SELECT count(*) n FROM " + sql).first()).n;
        await tick();
        expect(await count("alerts WHERE closed_at IS NULL")).toBe(8);
        expect(await count("findings WHERE kind='advisory'")).toBe(63);
        const detail = await mf.dispatchFetch("https://hub.example.org/v1/findings", {
          headers: { authorization: "Bearer " + token },
        });
        expect(detail.status).toBe(200);
        const { groups } = await detail.json();
        expect(groups).toHaveLength(63);
        expect(groups.flat().find((x) => x.evidence.package === "lib-1").evidence).toMatchObject({
          numbers: [1, 610],
          files: ["pnpm-lock.yaml", "second/package-lock.json"],
        });
        const later = JSON.parse(text);
        later.generated_at = new Date().toISOString();
        later.repos.demo.index.entries.pop();
        value = JSON.stringify(later);
        await tick();
        expect(await count("findings WHERE gap_since IS NOT NULL AND kind='advisory' AND closed_at IS NULL")).toBe(63);
        expect(await count("alerts WHERE closed_at IS NULL")).toBe(8);
        expect(await count("alerts WHERE closed_at IS NOT NULL")).toBe(0);
      },
    );
  },
  30000,
);
