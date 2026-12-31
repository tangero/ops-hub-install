export function json(data: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}

/** Limit platí i bez Content-Length, v bajtech před dekódováním. */
export async function readText(
  req: Request | Response,
  max: number,
): Promise<{ content: string } | { error: Response }> {
  const large = { error: json({ error: "Příliš velké tělo požadavku" }, 413) };
  if (Number(req.headers.get("content-length")) > max) {
    void req.body?.cancel().catch(() => {});
    return large;
  }
  const reader = req.body?.getReader(),
    decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0,
    content = "";
  try {
    if (reader)
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > max) {
          void reader.cancel().catch(() => {});
          return large;
        }
        content += decoder.decode(value, { stream: true });
      }
    content += decoder.decode();
    return { content };
  } catch {
    void reader?.cancel().catch(() => {});
    return { error: json({ error: "Nečitelné tělo zprávy" }, 400) };
  }
}

export async function readJson(
  req: Request | Response,
  max: number,
): Promise<{ body: unknown; content: string } | { error: Response }> {
  const data = await readText(req, max);
  if ("error" in data) return data;
  try {
    return { body: JSON.parse(data.content), content: data.content };
  } catch {
    return { error: json({ error: "Neplatný JSON" }, 400) };
  }
}

/** Soubor z repa registru přes GitHub API. */
export async function fetchRepoFile(
  repo: string,
  path: string,
  token?: string,
  onHeaders?: (status: number, headers: Headers) => void,
  ref?: string,
): Promise<string> {
  const url = new URL(`https://api.github.com/repos/${repo}/contents/${path}`);
  if (ref !== undefined) {
    if (!/^[\w-][\w./-]{0,127}$/.test(ref) || ref.includes("..") || ref.includes("//") || ref.endsWith("/"))
      throw new Error("Neplatná větev souhrnu hlídače");
    url.searchParams.set("ref", ref);
  }
  const r = await fetch(url.href, {
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
    headers: {
      Accept: "application/vnd.github.raw+json",
      "User-Agent": "ops-hub",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  onHeaders?.(r.status, r.headers);
  if (!r.ok) {
    await r.body?.cancel();
    throw new Error(`GitHub ${r.status} při čtení ${repo}/${path}`);
  }
  const parsed = await readText(r, path === "state/summary.json" ? 8 * 1024 * 1024 : 1024 * 1024);
  if ("error" in parsed) throw new Error(`Soubor ${path} je příliš velký nebo není v UTF-8.`);
  return parsed.content;
}
