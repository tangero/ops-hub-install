// workerd má v některých místech odlišnou implementaci fetch. Nahrazujeme až odchozí
// službu, aby se kontrolovaly i skutečné požadavky, migrace, plánovač a vazba D1.

import { readFileSync, readdirSync } from "node:fs";
import { buildSync } from "esbuild";
import { Miniflare, convertV4MiniflareOptions, Response as Reply } from "miniflare";
import { unstable_splitSqlQuery as split } from "wrangler";
export { Reply };

export async function runtime(
  entry: string,
  bindings: Record<string, string>,
  outgoing: (request: Request) => Promise<Response>,
  check: (mf: Miniflare, db: D1Database) => Promise<void>,
  limit = false,
  afterMigration?: (db: D1Database) => Promise<void>,
  afterPrefix = "0005_",
) {
  const script = buildSync({ entryPoints: [entry], write: false, bundle: true, format: "esm", target: "es2022" })
    .outputFiles[0].text;
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: "2026-12-01",
      bindings,
      d1Databases: ["DB"],
      outboundService: outgoing,
      ...(limit ? { ratelimits: { REQUESTS: { namespace_id: "2041", simple: { limit: 10, period: 60 } } } } : {}),
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    for (const file of readdirSync("migrations")
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      const statements = split(readFileSync("migrations/" + file, "utf8"));
      await db.batch(statements.map((s) => db.prepare(s)));
      if (file.startsWith(afterPrefix) && afterMigration) await afterMigration(db);
    }
    await check(mf, db);
  } finally {
    await mf.dispose();
  }
}
