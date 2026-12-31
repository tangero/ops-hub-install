// Vstup výhradně pro dočasnou místní ukázku. Nasazení používá src/index.ts.
import { sameOriginWrite } from "../src/auth";
import { handleFetch } from "../src/index";
import { applyReport } from "../src/report";
import type { Env } from "../src/types";

export default {
  async fetch(req: Request, env: Env) {
    const url = new URL(req.url);
    const denied = () => new Response(null, { status: 403 });
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      req.headers.get("host") !== url.host ||
      req.headers.has("authorization") ||
      (req.headers.has("origin") && req.headers.get("origin") !== url.origin)
    )
      return denied();
    if (req.method !== "GET" && (req.method !== "POST" || !sameOriginWrite(req, env))) return denied();
    const state = url.pathname.match(/^\/v1\/ukazka\/(ok|unknown|fail)$/)?.[1];
    if (state && req.method === "POST") {
      const now = new Date();
      await applyReport(
        env.DB,
        {
          project: "a",
          source: "hub-web",
          schema: "ops-hub/report@1",
          checks: [
            {
              id: "web.uptime",
              area: "web",
              state: state as "ok" | "unknown" | "fail",
              message: state === "ok" ? "HTTP 200" : state === "fail" ? "HTTP 503" : "Chybí výsledek měření.",
            },
          ],
        },
        now,
        15,
      );
    }
    if ((state && req.method === "POST") || (url.pathname === "/v1/ukazka" && req.method === "GET")) {
      const current = await env.DB.prepare(
        `SELECT state, EXISTS(SELECT 1 FROM enabled_findings WHERE project_id=c.project_id
          AND check_id=c.check_id AND closed_at IS NULL AND archived_at IS NULL) active
         FROM enabled_checks c WHERE project_id='a' AND check_id='web.uptime'`,
      ).first<{ state: string; active: number }>();
      if (!current) return denied();
      return Response.json(
        { state: current.state, active: !!current.active },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (!url.pathname.startsWith("/v1/")) return req.method === "GET" ? env.ASSETS!.fetch(req) : denied();
    if (req.method === "POST" && !/^\/v1\/findings\/[1-9]\d{0,14}$/.test(url.pathname)) return denied();
    if (!/^\/v1\/(?:overview|findings|changes|monitoring|alerts|projects|costs)(?:\/|$)/.test(url.pathname)) return denied();
    const headers = new Headers(req.headers);
    headers.set("Authorization", "Bearer " + env.WRITE_TOKEN);
    return handleFetch(new Request(req, { headers }), env);
  },
} satisfies ExportedHandler<Env>;
