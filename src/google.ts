/** Přihlášení servisním účtem Google (JWT RS256 → access token). Klíč se nikdy nevypisuje, ani v chybě. */
const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const ANALYTICS_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";

function b64url(data: string | ArrayBuffer): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function googleToken(saJson: string, scope: string, now: Date): Promise<string> {
  let email: unknown;
  let key: CryptoKey;
  try {
    const sa = JSON.parse(saJson) as Record<string, unknown>;
    email = sa.client_email;
    const der = atob(String(sa.private_key).replace(/-----[^-]+-----|\s/g, ""));
    key = await crypto.subtle.importKey(
      "pkcs8", Uint8Array.from(der, (c) => c.charCodeAt(0)),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
    );
    if (typeof email !== "string") throw new Error();
  } catch {
    // Původní chyba může obsahovat kus klíče, proto se nepředává dál.
    throw new Error("GOOGLE_SA_JSON není platný klíč servisního účtu");
  }
  const iat = Math.floor(now.getTime() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(
    JSON.stringify({ iss: email, scope, aud: TOKEN_URL, iat, exp: iat + 3600 }),
  )}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const r = await fetch(TOKEN_URL, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${b64url(sig)}`,
    }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await r.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (!r.ok || !body.access_token) throw new Error(`Google přihlášení: HTTP ${r.status} ${body.error ?? ""}`.trim());
  return body.access_token;
}
