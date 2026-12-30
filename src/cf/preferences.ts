import { blockedRead, missing, type Results } from "./client";
import type { Zone } from "./config";
import { snapshot } from "./snapshot";
import { addDays } from "../traffic";
import type { CheckDetail } from "../types";

const action = {
  disabled: "bez zákazu",
  disallow: "zákaz v robots.txt",
  block: "blokovat",
  only_on_ad_pages: "blokovat na stránkách s reklamou",
};
export async function collectPreferences(out: Results, z: Zone) {
  const ctx = out.ctx,
    id = "cf.settings:" + z.id;
  let config: Record<string, unknown>;
  try {
    config = await ctx.client.get<Record<string, unknown>>(`/zones/${z.id}/bot_management`);
  } catch (e) {
    out.add(z.project, blockedRead(id, z.host, "Bot Management", e));
    return;
  }
  const keys = ["ai_user", "ai_search", "ai_training"];
  if (!config || !keys.every((k) => typeof config[k] === "string" && Object.hasOwn(action, config[k] as string))) {
    out.add(
      z.project,
      missing(id, `${z.host} · nelze přečíst všechny tři volby pro AI roboty. Zkontroluj čtení Bot Management.`),
    );
    return;
  }
  const safe = Object.fromEntries(keys.map((k) => [k, config[k] as keyof typeof action]));
  await snapshot(ctx, z.id, "ai", safe);
  const { results } = await ctx.db
    .prepare(
      `SELECT observed_at FROM account_events WHERE project_id=? AND resource=? AND kind='ai'
    ORDER BY observed_at DESC LIMIT 2`,
    )
    .bind(ctx.id, z.id)
    .all<{ observed_at: string }>();
  const until = ctx.now.toISOString().slice(0, 10),
    changed = results.length === 2 ? results[0].observed_at.slice(0, 10) : null;
  const details: CheckDetail[] = [];
  if (changed) {
    const lines: string[] = [];
    if (addDays(changed, 8) <= until && addDays(changed, -7) >= results[1].observed_at.slice(0, 10)) {
      const { results: stats } = await ctx.db
        .prepare(
          `SELECT metric,day,value FROM metric_daily WHERE project_id=?
       AND metric IN ('traffic.from.ai','ai.blocked','ai.reads.user','ai.reads.training','ai.reads.search')
       AND day BETWEEN ? AND ? AND day<>?`,
        )
        .bind(z.project, addDays(changed, -7), addDays(changed, 7), changed)
        .all<{ metric: string; day: string; value: number }>();
      for (const [key, label] of [
        ["traffic.from.ai", "Návštěvy od AI"],
        ["ai.blocked", "Odmítnuto"],
        ["ai.reads.user", "Agenti"],
        ["ai.reads.training", "Trénování"],
        ["ai.reads.search", "Vyhledávání"],
      ]) {
        const rows = stats.filter((r) => r.metric === key);
        if (rows.length !== 14) continue;
        const period = (before: boolean) => rows.reduce((s, r) => s + (r.day < changed === before ? r.value : 0), 0);
        lines.push(`${label} · ${period(true)} → ${period(false)}`);
      }
    }
    if (!lines.length) lines.push("Chybí souvislých sedm dní měření na obou stranách změny.");
    else lines.push("Časová souvislost sama o sobě nedokládá příčinu.");
    details.push({ title: `Týden před změnou a po ní, bez dne zjištění ${changed}`, lines });
  }
  out.add(z.project, {
    id,
    state: "ok",
    area: "Cloudflare",
    message: `${z.host} · vyhledávání ${action[safe.ai_search]}, agenti ${action[safe.ai_user]}, trénování ${action[safe.ai_training]}.${changed ? " Změna zaznamenána " + changed + "." : ""}`,
    details,
  });
}
