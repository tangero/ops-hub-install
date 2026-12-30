import { execFileSync } from "node:child_process";
import { join, dirname, resolve } from "node:path";
import { mkdtempSync, writeFileSync, mkdirSync, copyFileSync, lstatSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { files, load, input, check, update, applicationRoot, pages } from "./lock.mjs";
import { compare } from "./compare.mjs";

export function sandbox(dir, install, run = execFileSync) {
  const args = [
    "run",
    "--rm",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=256",
    "--user",
    process.getuid() + ":" + process.getgid(),
    "--env",
    "HOME=/tmp",
    "--env",
    "CI=true",
    "--memory=3g",
    "--volume",
    dir + ":/app",
    "--workdir",
    "/app",
    "--network=" + (install ? "bridge" : "none"),
    "node:22-bookworm@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63",
    ...(install
      ? [
          "npm",
          "ci",
          "--engine-strict",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--registry=https://registry.npmjs.org/",
        ]
      : ["sh", "-ec", "npm test && npm run build"]),
  ];
  return run("docker", args, {
    timeout: 420000,
    env: { PATH: process.env.PATH },
    stdio: "pipe",
    maxBuffer: 8 * 1024 * 1024,
  });
}

function build(root, manifest, dest) {
  // Síť je dostupná jen pro npm ci nad samotnými veřejnými manifesty. Testy a sestavení přístup ven nemají.
  mkdirSync(dest);
  for (const name of files) writeFileSync(join(dest, name), manifest[name]);
  const scripts = JSON.parse(manifest["package.json"]).scripts;
  check(scripts?.test && scripts?.build, "Pro ověření jsou povinné oba skripty test a build.");
  sandbox(dest, true);
  const names = execFileSync("git", ["ls-files", "-z", "--", "."], { cwd: root, maxBuffer: 16000000 })
    .toString()
    .split("\0");
  for (const name of names) {
    if (
      !name ||
      files.includes(name) ||
      /(?:^|\/)(?:node_modules|\.git(?:hub)?|\.env[^/]*|\.npmrc|\.dev\.vars[^/]*|dist|.*\.(?:key|pem))(?:\/|$)/.test(
        name,
      )
    )
      continue;
    check(
      !name.split("/").includes("..") && lstatSync(join(root, name)).isFile(),
      "Odkazy a podmoduly vyžadují ruční posouzení.",
    );
    mkdirSync(dirname(join(dest, name)), { recursive: true });
    copyFileSync(join(root, name), join(dest, name));
  }
  sandbox(dest, false);
}

async function main() {
  const task = input(process.env),
    root = applicationRoot(process.cwd(), task.folder);
  check(process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_SHA === task.commit);
  const artifact = resolve(process.env.RUNNER_TEMP, "ops-patch");
  const temp = mkdtempSync(join(tmpdir(), "ops-check-"));
  try {
    const metrics = update(root, artifact, task);
    const before = load(root),
      after = load(artifact);
    const old = join(temp, "before"),
      next = join(temp, "after");
    build(root, before, old);
    build(root, after, next);
    const routes = pages(process.env.PAGES);
    const visual = await compare(
      join(old, "dist"),
      join(next, "dist"),
      routes,
      resolve(process.env.RUNNER_TEMP, "ops-pages"),
    );
    const diff = createHash("sha256").update(JSON.stringify(after)).digest("hex");
    writeFileSync(
      join(artifact, "result.json"),
      JSON.stringify({ task, metrics, visual, diff, tests: true, build: true }),
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
if (import.meta.main)
  main().catch(() => {
    console.error("Změnu se nepodařilo ověřit, PR nevznikne.");
    process.exitCode = 1;
  });
