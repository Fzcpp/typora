#!/usr/bin/env node
/**
 * 页面路径门：内联 SVG。
 *
 *   node tools/svg-check.mjs
 *
 * 夹具 tools/fixtures/svg-icon 有五种形态：静态 fill 图标、仅 viewBox 靠 CSS 定尺寸、
 * currentColor、CSS 覆盖 attrs 尺寸、linearGradient，以及 case.js 运行时 innerHTML
 * 注入、靠类名 fill 的 svg。原版与 typora 逐项对拍盒子（≤1px）并逐像素比较整页。
 * SVG 子树不进 CSS 版式、判定集黄金也不捕获图形属性，所以需要这条页面路径门。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromTypora = createRequire(path.join(root, "package.json"));
const { chromium } = requireFromTypora("playwright");
const { PNG } = requireFromTypora("pngjs");
const pixelmatchModule = requireFromTypora("pixelmatch");
const pixelmatch = pixelmatchModule.default || pixelmatchModule;

const CASE = "svg-icon";
const VIEWPORT = { width: 800, height: 600 };
const PAINT_MAX = 0.01;
const IDS = ["i1", "i2", "i3", "i4", "i5", "i6"];
const fixtureDir = path.join(root, "tools", "fixtures", CASE);
const buildDir = path.join(root, "out", "svg-check", "build");
const pageDir = path.join(root, "out", CASE);

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm", ".png": "image/png", ".svg": "image/svg+xml"
};

rmSync(buildDir, { recursive: true, force: true });
mkdirSync(buildDir, { recursive: true });
const build = spawnSync(process.execPath, [
  path.join(root, "compat", "tools", "build-game.mjs"), CASE,
  "--src", fixtureDir,
  "--out", buildDir,
  "--viewport", VIEWPORT.width + "x" + VIEWPORT.height
], { cwd: root, stdio: "inherit" });
if (build.status !== 0) {
  console.error("[font] 夹具构建失败");
  process.exit(2);
}
const fixtureHtml = readFileSync(path.join(fixtureDir, "index.html"), "utf8");
const inlineScripts = [...fixtureHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
  .map((match) => match[1])
  .filter((code) => code.trim());
if (inlineScripts.length) appendFileSync(path.join(buildDir, "game.iife.js"), "\n" + inlineScripts.join("\n") + "\n");

rmSync(pageDir, { recursive: true, force: true });
mkdirSync(pageDir, { recursive: true });
cpSync(buildDir, pageDir, { recursive: true });
writeFileSync(path.join(pageDir, "typora-boot.js"), [
  'import { startTypora } from "../../src/page/boot.js";',
  "await startTypora({",
  '  compatBase: "../../compat/src",',
  '  wasmUrl: "../../layout-kernel/dist/layout_kernel.wasm",',
  '  compiledUrl: "./compiled.json",',
  '  scriptUrl: "./game.iife.js"',
  "});",
  ""
].join("\n"));
writeFileSync(path.join(pageDir, "index.html"), [
  "<!doctype html>",
  '<html lang="zh-CN">',
  "<head>",
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  "<title>typora · " + CASE + "</title>",
  "<style>html, body { margin: 0; padding: 0; background: #05070c; overflow: hidden; } body > canvas { display: block; }</style>",
  "</head>",
  "<body>",
  '<script type="module" src="./typora-boot.js"></script>',
  "</body>",
  "</html>",
  ""
].join("\n"));

const server = createServer((request, response) => {
  let url = decodeURIComponent(String(request.url || "/").split("?")[0]);
  if (url.endsWith("/")) url += "index.html";
  const file = path.join(root, url);
  if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) {
    response.statusCode = 404;
    response.end("nf");
    return;
  }
  response.setHeader("content-type", MIME[path.extname(file)] || "application/octet-stream");
  response.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {})
});

async function shot(typora) {
  const page = await browser.newPage({ viewport: VIEWPORT });
  await page.goto("http://127.0.0.1:" + port + (typora ? "/out/" + CASE + "/index.html" : "/tools/fixtures/" + CASE + "/index.html"), { waitUntil: "load" });
  if (typora) await page.waitForFunction(() => globalThis.__typora?.lastFrame, null, { timeout: 60000 });
  await page.waitForTimeout(700);
  const widths = await page.evaluate((ids) => {
    const W = globalThis.__typora ? __typora.dom.window : window;
    const D = W.document;
    const out = {};
    for (const id of ids) {
      const el = D.getElementById(id);
      const r = el.getBoundingClientRect();
      out[id] = { x: r.x, y: r.y, w: r.width, h: r.height };
    }
    return out;
  }, IDS);
  const png = PNG.sync.read(await page.screenshot());
  await page.close();
  return { png, widths };
}

const original = await shot(false);
const adapted = await shot(true);
const diff = new Uint8Array(original.png.width * original.png.height * 4);
const changed = pixelmatch(original.png.data, adapted.png.data, diff, original.png.width, original.png.height, { threshold: 0.1 });
const percent = (100 * changed) / (original.png.width * original.png.height);
const near = (a, b, tolerance = 1) => Math.abs(a - b) <= tolerance;
const widthChecks = {};
for (const id of IDS) {
  widthChecks[id] = near(adapted.widths[id].w, original.widths[id].w)
    && near(adapted.widths[id].x, original.widths[id].x)
    && near(adapted.widths[id].y, original.widths[id].y);
}
// 机制本身要在原版里成立：i2 靠 CSS 尺寸、i3 的 CSS 尺寸覆盖 attrs。
const mechanism = {
  cssSized: near(original.widths["i2"].w, 72) && near(original.widths["i2"].h, 72),
  cssOverridesAttrs: near(original.widths["i3"].w, 96) && near(original.widths["i3"].h, 96)
};
const checks = {
  ...Object.fromEntries(Object.entries(widthChecks).map(([k, v]) => [k, v])),
  mechanismCssSized: mechanism.cssSized,
  mechanismCssOverride: mechanism.cssOverridesAttrs,
  pixels: percent <= PAINT_MAX * 100
};
// 语义色采样：像素总量对不上色也能蒙混过关（小三角形），必须点名验证三处颜色。
// i2 中心 = currentColor（面板色 #ff9f43）；i5 三角内 = 类名 fill #3ec6ff（运行时注入）；
// i6 三角内 = 静态类名 fill #ff5a6e（编译期原始串 + 注入的 <style>）。
const sample = (png, x, y) => {
  const at = ((y | 0) * png.width + (x | 0)) * 4;
  return [png.data[at], png.data[at + 1], png.data[at + 2]];
};
const closeColor = (rgb, want, tolerance = 48) =>
  Math.abs(rgb[0] - want[0]) <= tolerance && Math.abs(rgb[1] - want[1]) <= tolerance && Math.abs(rgb[2] - want[2]) <= tolerance;
const boxOf = (id) => adapted.widths[id];
const colorProbes = {
  i2current: closeColor(sample(adapted.png, boxOf("i2").x + boxOf("i2").w / 2, boxOf("i2").y + boxOf("i2").h / 2), [0xff, 0x9f, 0x43]),
  i5runtimeFill: closeColor(sample(adapted.png, boxOf("i5").x + boxOf("i5").w / 2, boxOf("i5").y + boxOf("i5").h * 0.47), [0x3e, 0xc6, 0xff]),
  i6staticFill: closeColor(sample(adapted.png, boxOf("i6").x + boxOf("i6").w / 2, boxOf("i6").y + boxOf("i6").h * 0.62), [0xff, 0x5a, 0x6e])
};
Object.assign(checks, colorProbes);
console.log("[svg] " + CASE + " · 逐项盒子对拍（原版 → typora）");
for (const id of IDS) {
  const o = original.widths[id], a = adapted.widths[id];
  console.log("  " + id.padEnd(12) + o.w.toFixed(1).padStart(7) + " → " + a.w.toFixed(1).padStart(7)
    + "  pos " + o.x.toFixed(1) + "," + o.y.toFixed(1) + " → " + a.x.toFixed(1) + "," + a.y.toFixed(1)
    + "  " + (widthChecks[id] ? "ok" : "FAIL"));
}
console.log("  pixels  " + percent.toFixed(2) + "% / " + changed + "px");
console.log("  checks  " + Object.entries(checks).map(([key, value]) => key + "=" + (value ? "ok" : "FAIL")).join(" "));
const ok = Object.values(checks).every(Boolean);
console.log(ok ? "[svg] PASS" : "[svg] FAIL");
await browser.close();
server.close();
process.exit(ok ? 0 : 1);
