import { chromium } from "playwright-core";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync, mkdirSync, lstatSync } from "node:fs";
import { resolve, extname, sep } from "node:path";
import { check, checkedRoutes } from "./lock.mjs";

const origin = "https://nahled.invalid";
const types = {
  ".html": "text/html; charset=UTF-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".gif": "image/gif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".json": "application/json",
};
function read(root, url) {
  const parsed = new URL(url);
  if (parsed.origin !== origin) return null;
  let file = resolve(root, "." + decodeURIComponent(parsed.pathname));
  if (!file.startsWith(root + sep) && file !== root) return null;
  if (existsSync(file) && statSync(file).isDirectory()) file = resolve(file, "index.html");
  if (!existsSync(file) && existsSync(file + ".html")) file += ".html";
  if (
    !existsSync(file) ||
    !realpathSync(file).startsWith(root + sep) ||
    !statSync(file).isFile() ||
    statSync(file).size > 12e6
  )
    return null;
  return { contentType: types[extname(file)] ?? "application/octet-stream", body: readFileSync(file) };
}

async function shot(browser, folder, route, width) {
  check(lstatSync(folder).isDirectory(), "Chybí složka se sestaveným webem.");
  const root = realpathSync(folder);
  const ctx = await browser.newContext({
    viewport: { width, height: 850 },
    deviceScaleFactor: 1,
    locale: "cs-CZ",
    timezoneId: "UTC",
    serviceWorkers: "block",
    reducedMotion: "reduce",
    acceptDownloads: false,
  });
  try {
    const page = await ctx.newPage(),
      errors = [];
    page.setDefaultTimeout(12000);
    page.on("pageerror", () => errors.push("Chyba na stránce"));
    await ctx.routeWebSocket("**/*", (route) => route.close());
    await ctx.route("**/*", (r) => {
      try {
        const res = read(root, r.request().url());
        if (res && r.request().method() === "GET") return r.fulfill(res);
      } catch {}
      if (!r.request().url().endsWith("/favicon.ico")) errors.push("Chybějící nebo externí zdroj");
      return r.abort();
    });
    const res = await page.goto(origin + route, { waitUntil: "networkidle" });
    check(res?.ok() && page.url().startsWith(origin + "/"), "Stránku nelze otevřít místně.");
    await page.evaluate(async () => document.fonts.ready);
    const ok = await page.evaluate(
      () => document.body.innerText.trim().length > 0 && document.documentElement.scrollHeight <= 12000,
    );
    check(ok && !errors.length, "Prázdná, příliš dlouhá nebo neúplná stránka. Nutná ruční prohlídka.");
    const result = await page.screenshot({ fullPage: true, animations: "disabled", caret: "hide", timeout: 12000 });
    check(!errors.length);
    return result;
  } finally {
    await ctx.close();
  }
}

async function diff(page, left, right) {
  if (left.equals(right)) return 0;
  return page.evaluate(
    async ([a, b]) => {
      async function pixels(value) {
        const image = new Image();
        image.src = "data:image/png;base64," + value;
        await image.decode();
        const c = document.createElement("canvas");
        c.width = image.width;
        c.height = image.height;
        const ctx = c.getContext("2d");
        ctx.drawImage(image, 0, 0);
        return { w: c.width, h: c.height, data: ctx.getImageData(0, 0, c.width, c.height).data };
      }
      const x = await pixels(a),
        y = await pixels(b);
      if (x.w !== y.w || x.h !== y.h) return 1;
      let changed = 0;
      for (let i = 0; i < x.data.length; i += 4) {
        if (Math.max(...[0, 1, 2].map((n) => Math.abs(x.data[i + n] - y.data[i + n]))) > 16) changed++;
      }
      return (changed * 4) / x.data.length;
    },
    [left.toString("base64"), right.toString("base64")],
  );
}

export async function compare(before, after, routes, destination) {
  checkedRoutes(routes);
  const executablePath = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find((p) => p && existsSync(p));
  const browser = await chromium.launch({ executablePath, headless: true });
  const result = [];
  mkdirSync(destination, { recursive: true });
  try {
    const pixels = await browser.newPage();
    for (const width of [390, 1366])
      for (const [index, path] of routes.entries()) {
        const a = await shot(browser, before, path, width),
          b = await shot(browser, after, path, width);
        for (const [name, img] of [
          ["pred", a],
          ["po", b],
        ])
          writeFileSync(resolve(destination, `${index}-${width}-${name}.png`), img);
        result.push({ width, index, ratio: await diff(pixels, a, b) });
      }
    writeFileSync(resolve(destination, "mereni.json"), JSON.stringify(result, null, 2));
    check(
      result.every((m) => m.ratio <= 0.001),
      "Rozdíl vzhledu překročil 0,1 % pixelů. Snímky vyžadují kontrolu.",
    );
    return { views: result.length, pixelsPpm: Math.ceil(Math.max(...result.map((m) => m.ratio)) * 1e6) };
  } finally {
    await browser.close();
  }
}
