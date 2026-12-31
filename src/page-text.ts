// Hledání očekávaného textu ve stránce. Modul načítá i instalátor přímo v Node.js.
const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", ensp: " ", emsp: " ", thinsp: " ", Tab: " ", NewLine: " ", zwnj: "", zwj: "",
  ndash: "–", mdash: "—", hellip: "…", bdquo: "„", ldquo: "“", rdquo: "”", sbquo: "‚", lsquo: "‘", rsquo: "’", lsaquo: "‹", rsaquo: "›",
  trade: "™", euro: "€", bull: "•", dagger: "†", Dagger: "‡", permil: "‰", prime: "′", Prime: "″", minus: "−", numero: "№",
  larr: "←", uarr: "↑", rarr: "→", darr: "↓", harr: "↔", lArr: "⇐", rArr: "⇒", hArr: "⇔", ne: "≠", le: "≤", ge: "≥", asymp: "≈", infin: "∞",
  check: "✓", cross: "✗", star: "☆", starf: "★", hearts: "♥", phone: "☎", lstrok: "ł", Lstrok: "Ł", oelig: "œ", OElig: "Œ",
  excl: "!", num: "#", dollar: "$", percnt: "%", lpar: "(", rpar: ")", ast: "*", plus: "+", comma: ",", period: ".", sol: "/",
  colon: ":", semi: ";", equals: "=", quest: "?", commat: "@", lsqb: "[", bsol: "\\", rsqb: "]", lowbar: "_", lbrace: "{", vert: "|", rbrace: "}",
};
// Základní sada jde v Unicode za sebou od U+00A0. Písmena s čárkou a háčkem skládá MARKS.
"nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest"
  .split(" ")
  .forEach((name, i) => (NAMED[name] = String.fromCharCode(0xa0 + i)));
Object.assign(NAMED, { AElig: "Æ", ETH: "Ð", times: "×", Oslash: "Ø", THORN: "Þ", szlig: "ß", aelig: "æ", eth: "ð", divide: "÷", oslash: "ø", thorn: "þ" });
const MARKS: Record<string, string> = {
  acute: "\u0301", caron: "\u030c", ring: "\u030a", uml: "\u0308", circ: "\u0302", grave: "\u0300", tilde: "\u0303", cedil: "\u0327", ogon: "\u0328", dot: "\u0307", dblac: "\u030b",
};
/** Značky uvnitř věty slovo nedělí, ostatní (odstavec, nový řádek, buňka) ano. */
const INLINE = /^(?:a|abbr|b|bdi|bdo|cite|code|data|dfn|del|em|font|i|ins|kbd|mark|q|s|samp|small|span|strong|sub|sup|time|tt|u|var|wbr)$/i;

function entities(text: string) {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,7}));/gi, (all, dec, hex, name) => {
    if (name) {
      if (Object.hasOwn(NAMED, name)) return NAMED[name];
      const mark = MARKS[name.slice(1)];
      return mark ? (name[0] + mark).normalize("NFC") : all;
    }
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** Stejná podoba pro stránku i hledaný text: bez neviditelných znaků, s jednou mezerou a malými písmeny. */
export const plain = (text: string) =>
  text.normalize("NFC").replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

const LABELS = /(?<![\w-])(?:alt|title|placeholder|value|label|content)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;

/** Hledá v tom, co vidí návštěvník, a v popiscích, třeba na tlačítku. Značky, skripty, styly, šablony a poznámky vynechá. */
export function hasText(html: string, wanted: string) {
  const page = html
    // Najednou, aby „<!--“ uvnitř skriptu nesmazalo zbytek stránky. Nic z toho slovo nedělí.
    .replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|template)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
    .replace(/<[!?][^>]*(?:>|$)/g, " ");
  const visible = page.replace(/<\/?([a-z][^\s/>]*)[^>]*(?:>|$)/gi, (_, tag) => (INLINE.test(tag) ? "" : " "));
  const needle = plain(wanted);
  const labels = [...page.matchAll(LABELS)].map((m) => m[1] ?? m[2] ?? m[3]);
  return [visible, ...labels].some((x) => plain(entities(x)).includes(needle));
}

/** Kódování určuje hlavička, jinak značka meta na začátku stránky. Neznámé se čte jako UTF-8. */
export function decodePage(bytes: Uint8Array, contentType: string | null) {
  const label =
    /charset\s*=\s*["']?([\w-]+)/i.exec(contentType ?? "")?.[1] ??
    /<meta\b[^>]*charset\s*=\s*["']?([\w-]+)/i.exec(new TextDecoder().decode(bytes.subarray(0, 1024)))?.[1];
  let decoder = new TextDecoder();
  try {
    if (label) decoder = new TextDecoder(label);
  } catch {
    /* neznámé kódování */
  }
  // Se `stream` se znak přeříznutý koncem čtené části vynechá.
  return decoder.decode(bytes, { stream: true });
}
