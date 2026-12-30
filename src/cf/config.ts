// Neobsahuje klíče, povolené operace jsou napevno v konektoru.
export const counters = ["requests", "cpuMs", "rowsRead", "rowsWritten", "r2Requests", "queueOperations"] as const;
export type Counter = (typeof counters)[number];
export type Meter = { day?: number; floor?: number; included?: number; perMillion?: number };
export type WorkerSite = {
  name: string;
  project: string;
  staging?: string;
  crons?: string[];
  resultCheck?: string;
  ignoreBindings?: string[];
};
export type Assigned = { project: string; id: string };
export type Zone = Assigned & { host: string; dns?: boolean; certificates?: boolean; bots?: boolean };
export type CfConfig = {
  account: string;
  workers?: WorkerSite[];
  pages?: { name: string; project: string }[];
  zones?: Zone[];
  queues?: Assigned[];
  databases?: Assigned[];
  buckets?: { name: string; project: string }[];
  meters?: Partial<Record<Counter, Meter>>;
  monthlyBase?: number;
  monthlyBudget?: number;
  access?: boolean;
};
type Json = Record<string, unknown>;
function requireValue(test: unknown, field: string): asserts test {
  if (!test) throw new Error(`Neplatná nebo chybějící položka CF_CONFIG (${field}).`);
}
function object(v: unknown, keys: string[], name: string): asserts v is Json {
  requireValue(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k)), name);
}
function matches(v: unknown, pattern: RegExp) {
  return typeof v === "string" && pattern.test(v);
}
const cfId = /^[0-9a-f]{32}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const name = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const validList = (x: unknown, test: (e: unknown) => boolean) =>
  Array.isArray(x) && x.length <= 100 && x.every(test) && new Set(x).size === x.length;
const resources = {
  workers: ["name", "staging", "crons", "resultCheck", "ignoreBindings"],
  pages: ["name"],
  zones: ["id", "host", "dns", "certificates", "bots"],
  queues: ["id"],
  databases: ["id"],
  buckets: ["name"],
};

/** Používá i instalátor. Překlep ve výběru nesmí tiše vypnout kontrolu. */
export function parseCf(raw: string | undefined, projects: Set<string>): CfConfig {
  let doc: unknown;
  try {
    doc = JSON.parse(raw || "{}");
  } catch {
    throw new Error("CF_CONFIG musí být JSON.");
  }
  object(doc, ["account", ...Object.keys(resources), "meters", "monthlyBase", "monthlyBudget", "access"], "kořen");
  requireValue(matches(doc.account, cfId), "account");
  for (const [key, allowed] of Object.entries(resources)) {
    const list = doc[key] ?? [];
    requireValue(Array.isArray(list) && list.length <= 100, key);
    const seen = new Set();
    for (const entry of list) {
      object(entry, ["project", ...allowed], key);
      requireValue(
        typeof entry.project === "string" && projects.has(entry.project) && !entry.project.startsWith("account:"),
        key + ".project",
      );
      const ref = entry.id ?? entry.name;
      requireValue(!seen.has(ref), key + " opakování");
      seen.add(ref);
      if (allowed.includes("name"))
        requireValue(
          matches(entry.name, key === "buckets" ? /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/ : name),
          key + ".name",
        );
      else
        requireValue(
          matches(entry.id, cfId) || (["databases", "queues"].includes(key) && matches(entry.id, uuid)),
          key + ".id",
        );
      if (key === "workers") {
        if ("crons" in entry)
          requireValue(
            validList(entry.crons, (c) => matches(c, /^[a-zA-Z0-9/ *,#-]{9,90}$/)),
            "workers.crons",
          );
        if ("staging" in entry)
          requireValue(matches(entry.staging, name) && entry.staging !== entry.name, "workers.staging");
        if ("resultCheck" in entry)
          requireValue(matches(entry.resultCheck, /^(?!cf\.|hub-)[a-z0-9_][a-z0-9:_.-]{0,79}$/), "workers.resultCheck");
        if ("ignoreBindings" in entry)
          requireValue(
            validList(entry.ignoreBindings, (v) => matches(v, /^[a-zA-Z0-9_$.-]{1,128}$/)),
            "workers.ignoreBindings",
          );
      }
      if (key === "zones") {
        requireValue(matches(entry.host, /^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z0-9-]{2,63}$/), "zones.host");
        for (const flag of ["dns", "certificates", "bots"])
          if (flag in entry) requireValue(typeof entry[flag] === "boolean", key + "." + flag);
      }
    }
  }
  if ("meters" in doc) {
    object(doc.meters, [...counters], "meters");
    for (const [key, m] of Object.entries(doc.meters)) {
      object(m, ["day", "floor", "included", "perMillion"], "meters." + key);
      for (const [k, v] of Object.entries(m))
        requireValue(
          typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e15 && (k !== "day" || v > 0),
          "meters." + key + "." + k,
        );
    }
  }
  for (const k of ["monthlyBase", "monthlyBudget"])
    if (k in doc) requireValue(typeof doc[k] === "number" && Number.isFinite(doc[k]) && doc[k] >= 0, k);
  if ("access" in doc) requireValue(typeof doc.access === "boolean", "access");
  return doc as CfConfig;
}
