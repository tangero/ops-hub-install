// Tvar souboru verze.json. Používá ho hub i export vydání, proto tu nejsou žádné další importy.
export type Release = { verze: string; nazev: string; novinky: string[]; opravy: string[]; udelej: string[] };

const parts = (v: string) => v.split(".").map(Number);
/** Verze je datum vydání, druhé vydání téhož dne má na konci .2. */
export function newer(a: string, b: string) {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 4; i++) if ((x[i] ?? 1) !== (y[i] ?? 1)) return (x[i] ?? 1) > (y[i] ?? 1);
  return false;
}

/** Stejná pravidla platí pro vydání i pro čtení. Popis je pro laika, proto krátké věty a málo bodů. */
export function parseReleases(value: unknown): Release[] {
  const bad = (why: string) => new Error("Popis verzí: " + why);
  if (!Array.isArray(value) || !value.length || value.length > 500) throw bad("chybí seznam verzí");
  return value.map((r, i) => {
    const at = typeof r?.verze === "string" ? r.verze.slice(0, 20) : `položka ${i + 1}`;
    if (!/^20\d\d\.(?:[1-9]|1[0-2])\.(?:[1-9]|[12]\d|3[01])(?:\.[2-9])?$/.test(at)) throw bad(at + " není datum vydání");
    if (i && !newer(value[i - 1].verze, at)) throw bad(at + " není v pořadí od nejnovější");
    const line = (t: unknown, max: number) => {
      if (typeof t !== "string" || !t.trim() || t.length > max || /[\r\n]/.test(t)) throw bad(at + " má prázdný nebo dlouhý text");
      return t.trim();
    };
    const list = (key: string) => {
      const items = r[key];
      if (!Array.isArray(items) || items.length > 8) throw bad(`${at} nemá seznam ${key}, nebo je delší než 8 bodů`);
      return items.map((t) => line(t, 200));
    };
    const out = { verze: at, nazev: line(r.nazev, 80), novinky: list("novinky"), opravy: list("opravy"), udelej: list("udelej") };
    if (!out.novinky.length && !out.opravy.length) throw bad(at + " neříká, co se změnilo");
    return out;
  });
}
