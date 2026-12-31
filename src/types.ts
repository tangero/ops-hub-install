import type { MetricValue } from "./bots";

export interface Env {
  DB: D1Database;
  MAINTENANCE?: string; // údržba D1 zastaví API i naplánované úlohy
  ASSETS?: Fetcher;
  FEEDBACK_ADMIN?: import("./feedback").Moderation;
  /** Registr a security-watch na GitHubu. Instalace se seznamem ve weby.yml je nemá. */
  REGISTRY_REPO?: string;
  REGISTRY_PATH?: string;
  SECURITY_STATE_REF?: string; // oddělená větev pouze pro výstup hlídače
  /** Jen kopie z tlačítka, nastavuje ji handleFetch. Proměnná od uživatele je vždy text, zapnout ji tedy nejde. */
  PASSKEYS?: true;
  SETUP_CODE?: string;
  RECOVERY_CODE?: string;
  CF_VERSION_METADATA?: { id: string; timestamp: string };
  COPY_UPDATES?: string; // 1, když kopie má workflow připravující nové verze, jinak 0; doplní se spolu s COPY_REPO
  COPY_REPO?: string; // repozitář kopie z tlačítka, doplní ho scripts/wrangler.mjs při nasazení
  READ_TOKEN?: string;
  WRITE_TOKEN?: string; // samostatný klíč jen pro správu nálezů ve vlastní D1
  ACCESS_WRITERS?: string; // výslovný seznam účtů vlastníků
  ACCESS_OWNER_ONLY?: string; // i pro čtení přes Access vyžaduje identitu vlastníka
  MCP_TOKEN?: string;
  MCP_PROJECTS?: string; // seznam ID nebo * pro aktivní weby, účty jen u nákladů
  MCP_SCOPES?: string; // doplňková čtení pro MCP_TOKEN, agenti přes OAuth mají vlastní výběr
  MCP_OAUTH?: string; // 0 vypne připojování agentů i jejich dosavadní přístupy
  CF_TOKEN?: string; // jeden klíč pro čtení účtu, zón i analytiky; po instalaci z terminálu ho nahrazují samostatné klíče
  CF_USAGE_TOKEN?: string;
  CF_CONFIG?: string;
  AMBERSIGHT_ACCOUNT?: string;
  AMBERSIGHT_URL?: string;
  AMBERSIGHT_TOKEN?: string;
  GSC_ENABLED?: string;
  GSC_QUERIES?: string; // výslovný souhlas se sběrem textů dotazů
  GSC_PAGES?: string; // samostatný souhlas se sběrem cest stránek
  DOMAINS_ENABLED?: string;
  GITHUB_BILLING_ACCOUNT?: string;
  GITHUB_BILLING_TOKEN?: string;
  GITHUB_BUDGET_USD?: string;
  CF_BILLING_ACCOUNT?: string;
  CF_BILLING_TOKEN?: string;
  VERCEL_BILLING_TEAM?: string;
  VERCEL_BILLING_TOKEN?: string;
  VERCEL_CLIENT_ID?: string; // vlastní integrace Vercelu jen pro čtení projektů, klíč na hodinu si hub vyžádá
  VERCEL_CLIENT_SECRET?: string;
  VERCEL_INSTALLATION?: string; // icfg_…
  RAILWAY_WORKSPACE?: string;
  RAILWAY_VIEW_TOKEN?: string;
  RAILWAY_BUDGET_USD?: string;
  GITHUB_OWNER?: string;
  GITHUB_DEFINITIONS_TOKEN?: string;
  GITHUB_DEFINITIONS_REPOS?: string;
  SLACK_WEBHOOK?: string;
  DISCORD_WEBHOOK?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  GITHUB_TOKEN?: string;
  HEARTBEAT_URL?: string;
  HEARTBEAT_MODE?: string; // provoz = jen výpadek měření, kontroly ticha či odesílání
  MATOMO_URL?: string;
  MATOMO_TOKEN?: string; // jen pro čtení; bez něj konektor matomo neběží
  CF_ANALYTICS_TOKEN?: string; // Cloudflare: Zone Read a Zone Analytics Read; bez něj konektor ai neběží
  GOOGLE_SA_JSON?: string; // klíč servisního účtu s čtením GA4; bez něj konektor ga4 neběží
  RESEND_API_KEY?: string;
  DIGEST_COMPACT?: string; // 1 pro ranní e-mail jen s počty a odkazem
  EMAIL?: SendEmail; // Cloudflare Email Service, použije se jen bez RESEND_API_KEY
  ALERT_EMAIL_FROM?: string; // adresa na doméně ověřené u služby, která e-maily posílá
  ALERT_EMAIL_TO?: string; // příjemci oddělení čárkou
  HUB_URL?: string; // odkaz v e-mailu
  ACCESS_TEAM_DOMAIN?: string; // např. mojefirma.cloudflareaccess.com
  ACCESS_AUD?: string;
}

export const STATES = ["ok", "warn", "fail", "unknown"] as const;
export type CheckState = (typeof STATES)[number];

/** Pořadí závažnosti pro „nejhorší stav“. unknown je horší než ok, lepší než warn. */
export const SEVERITY: Record<CheckState, number> = { ok: 0, unknown: 1, warn: 2, fail: 3 };

export function worst(states: Iterable<CheckState>): CheckState {
  let w: CheckState = "ok";
  for (const s of states) if (SEVERITY[s] > SEVERITY[w]) w = s;
  return w;
}

/** Jedna konkrétní věc k řešení. Plní jen konektory hubu, push ji zahodí. */
export interface CheckDetail {
  title: string;
  lines: string[];
  link?: string;
}

export interface ReportCheck {
  /** Interní příznak pro čekání na potřebná data nebo chybějící pokrytí. */
  waiting?: boolean;
  id: string;
  state: CheckState;
  area?: string;
  value?: number;
  unit?: string;
  message?: string;
  link?: string;
  observed_at?: string;
  details?: CheckDetail[];
}

export interface Report {
  schema: "ops-hub/report@1";
  project: string;
  source: string;
  sent_at?: string;
  checks: ReportCheck[];
  /** Denní čísla do metric_daily, jen vyjmenované metriky (bots.ts). */
  metrics?: MetricValue[];
}
