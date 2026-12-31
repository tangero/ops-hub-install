import { canRead, sameOriginWrite } from "./auth";
import { json, readJson } from "./http";
import { safeError } from "./redact";
import type { Env } from "./types";

export const FEEDBACK_URL = "https://ops-hub.vibecoding.cz/api/podnety";
export const KINDS = ["bug", "idea", "security"] as const;
export type Kind = typeof KINDS[number];
export const TOPICS = ["general", "install", "websites", "security", "costs", "alerts", "other"] as const;
export interface Submission {
  kind: Kind;
  topic: typeof TOPICS[number];
  text: string;
  contact: string;
  request: string;
}
export interface Moderation {
  unread(): Promise<number>;
  inbox(filter: string, before: number): Promise<unknown>;
  update(input: unknown): Promise<{status: number; body: unknown}>;
}
export const MAX_SUBMISSION = 10 * 1024;
const invalid = (code: string) => ({ error: code });
const allowed = new Set(["kind","topic","text","contact","request","website"]);
const contactPattern = /^[^@\s<>]{1,64}@[a-z0-9](?:[a-z0-9.-]{0,185}[a-z0-9])?\.[a-z]{2,63}$/i;

export function parseSubmission(input: unknown, env?: Env): Submission | {error:string} {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(k => !allowed.has(k))) return invalid("form");
  const data = input as Record<string, unknown>;
  if (data.website !== "" && data.website !== undefined) return invalid("form");
  if (!KINDS.includes(data.kind as Kind) || !TOPICS.includes(data.topic as Submission["topic"]) ||
      typeof data.text !== "string" || typeof data.request !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(data.request))
    return invalid("form");
  const contact = typeof data.contact === "string" ? data.contact.trim() : "";
  if ((data.contact !== undefined && typeof data.contact !== "string") ||
      (contact && (contact.length>254 || !contactPattern.test(contact) || /[\x00-\x1f\x7f]/.test(contact))))
    return invalid("email");
  if (contact && contact.split("@").some(part => safeError(part,env,254)!==part)) return invalid("sensitive");
  const text = data.text.replace(/\r\n?/g,"\n").trim();
  if (text.length<10 || text.length>2000) return invalid("length");
  const line = text.replaceAll("\n"," ");
  if (safeError(line,env,2000)!==line || line.includes("@")) return invalid("sensitive");
  return { kind:data.kind as Kind, topic:data.topic as Submission["topic"], text, contact, request:data.request };
}

export async function submitFeedback(req: Request, env: Env) {
  if (req.method !== "POST") return json({error:"method"},405,{allow:"POST"});
  if (!sameOriginWrite(req,env) || !await canRead(req,env)) return json({error:"login"},403);
  const payload = await readJson(req,MAX_SUBMISSION);
  if ("error" in payload) return payload.error;
  const message = parseSubmission(payload.body,env);
  if ("error" in message) return json(message,400);
  // Nový požadavek s pevnou adresou. Nepřenášet žádné hlavičky, URL ani kontext klienta.
  try {
    const response = await fetch(FEEDBACK_URL,{
      method:"POST", headers:{"Content-Type":"application/json","X-Ops-Hub":"1"},
      body:JSON.stringify(message), redirect:"error", signal:AbortSignal.timeout(10000),
    });
    if (response.status===429) return json({error:"limit"},429);
    if (response.status===202) {
      const result = await readJson(response,512);
      if ("body" in result && (result.body as {accepted?:unknown})?.accepted===true)
        return json({accepted:true},202);
    }
  } catch { /* Nepropouštět cizí odpověď do stránky ani logu. */ }
  return json({error:"unavailable"},503);
}

// Samostatná vazba je k dispozici jen v osobním hubu. Klíče API ani passkey kopie
// nenahradí přihlášení vlastníka chráněné Access.
export async function managesFeedback(req: Request, env: Env) {
  return !!env.FEEDBACK_ADMIN && env.ACCESS_OWNER_ONLY==="1" && !req.headers.has("authorization") &&
    !!req.headers.get("Cf-Access-Jwt-Assertion") && await canRead(req,{...env,PASSKEYS:undefined});
}

export async function manageFeedback(req: Request, env: Env) {
  if (!await managesFeedback(req,env)) return json({error:"Jen pro vlastníka."},403);
  const service = env.FEEDBACK_ADMIN!;
  try {
    if (req.method==="GET") {
      const params = new URL(req.url).searchParams;
      const filter = params.get("filter") || "new", before = Number(params.get("before") ?? Number.MAX_SAFE_INTEGER);
      if (filter==="count") return json({count:await service.unread()});
      if (!["new","public","closed"].includes(filter) || !Number.isSafeInteger(before) || before<1)
        return json({error:"Neplatný výběr."},400);
      return json(await service.inbox(filter,before));
    }
    if (req.method!=="POST") return json({error:"Jen GET a POST."},405);
    if (!sameOriginWrite(req,env)) return json({error:"Očekávám potvrzení ze stránky hubu."},403);
    const payload = await readJson(req,6000);
    if ("error" in payload) return payload.error;
    const result = await service.update(payload.body);
    return json(result.body,result.status);
  } catch { return json({error:"Schránka není dostupná. Obnov seznam a ověř změny."},503); }
}
