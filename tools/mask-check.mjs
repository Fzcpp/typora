#!/usr/bin/env node
/**
 * 页面路径门：CSS mask。
 *
 *   node tools/mask-check.mjs
 *
 * 夹具 tools/fixtures/mask-fade 有线性渐变淡出、径向遮罩、url 遮罩与 opacity 子项四种形态。
 * 原版与 typora 逐项对拍盒子（≤1px）、整页像素（≤1%），并对六处点名采样：
 * 遮住处必须回到面板底色、露出处必须是内容色（原版与适配版双侧断言）。
 * 判定集的黄金路径没有遮罩合成这一步，所以需要这条页面路径门。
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

const CASE = "mask-fade";
const VIEWPORT = { width: 800, height: 600 };
const PAINT_MAX = 0.01;
const IDS = ["m-fade", "m-radial", "m-url", "m-dim", "m-opacity", "m-multi", "m-lum", "m-rep"];
const fixtureDir = path.join(root, "tools", "fixtures", CASE);
const buildDir = path.join(root, "out", "mask-check", "build");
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
  console.error("[mask] 夹具构建失败");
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
// 像素探针（原版与适配版双侧）：遮住处回到面板底色 #162820，露出处是内容本身。
const checks = {
  ...Object.fromEntries(Object.entries(widthChecks).map(([k, v]) => [k, v])),
  pixels: percent <= PAINT_MAX * 100
};
const sample = (png, x, y) => {
  const at = ((y | 0) * png.width + (x | 0)) * 4;
  return [png.data[at], png.data[at + 1], png.data[at + 2]];
};
const closeColor = (rgb, want, tolerance = 48) =>
  Math.abs(rgb[0] - want[0]) <= tolerance && Math.abs(rgb[1] - want[1]) <= tolerance && Math.abs(rgb[2] - want[2]) <= tolerance;
const PANEL = [0x16, 0x28, 0x20];
const probesFor = (shot, prefix) => {
  const box = (id) => shot.widths[id];
  const fade = box("m-fade");
  const radial = box("m-radial");
  const url = box("m-url");
  const multi = box("m-multi");
  const lum = box("m-lum");
  const rep = box("m-rep");
  return {
    [prefix + "FadeLeftVisible"]: !closeColor(sample(shot.png, fade.x + 24, fade.y + fade.h / 2), PANEL, 30),
    [prefix + "FadeRightGone"]: closeColor(sample(shot.png, fade.x + fade.w - 14, fade.y + fade.h / 2), PANEL, 34),
    [prefix + "RadialCenterVisible"]: !closeColor(sample(shot.png, radial.x + radial.w / 2, radial.y + radial.h / 2), PANEL, 30),
    [prefix + "RadialCornerGone"]: closeColor(sample(shot.png, radial.x + 6, radial.y + 6), PANEL, 34),
    [prefix + "UrlLeftVisible"]: sample(shot.png, url.x + 24, url.y + url.h / 2)[0] > 180,
    [prefix + "UrlRightGone"]: closeColor(sample(shot.png, url.x + 220, url.y + url.h / 2), PANEL, 34),
    [prefix + "MultiOverlapVisible"]: !closeColor(sample(shot.png, multi.x + multi.w * 0.3, multi.y + multi.h / 2), PANEL, 30),
    [prefix + "MultiRightGone"]: closeColor(sample(shot.png, multi.x + multi.w - 14, multi.y + multi.h / 2), PANEL, 34),
    [prefix + "LumLeftVisible"]: !closeColor(sample(shot.png, lum.x + 24, lum.y + lum.h / 2), PANEL, 30),
    [prefix + "LumRightGone"]: closeColor(sample(shot.png, lum.x + lum.w - 14, lum.y + lum.h / 2), PANEL, 34),
    [prefix + "RepStripeOn"]: !closeColor(sample(shot.png, rep.x + 6, rep.y + 6), PANEL, 30),
    [prefix + "RepStripeOff"]: closeColor(sample(shot.png, rep.x + 18, rep.y + 6), PANEL, 34),
    [prefix + "RepStripeOn2"]: !closeColor(sample(shot.png, rep.x + 30, rep.y + 6), PANEL, 30)
  };
};
Object.assign(checks, probesFor(original, "original"), probesFor(adapted, "typora"));
console.log("[mask] " + CASE + " · 逐项盒子对拍（原版 → typora）");
for (const id of IDS) {
  const o = original.widths[id], a = adapted.widths[id];
  console.log("  " + id.padEnd(12) + o.w.toFixed(1).padStart(7) + " → " + a.w.toFixed(1).padStart(7)
    + "  pos " + o.x.toFixed(1) + "," + o.y.toFixed(1) + " → " + a.x.toFixed(1) + "," + a.y.toFixed(1)
    + "  " + (widthChecks[id] ? "ok" : "FAIL"));
}
console.log("  pixels  " + percent.toFixed(2) + "% / " + changed + "px");
console.log("  checks  " + Object.entries(checks).map(([key, value]) => key + "=" + (value ? "ok" : "FAIL")).join(" "));
const ok = Object.values(checks).every(Boolean);
console.log(ok ? "[mask] PASS" : "[mask] FAIL");
await browser.close();
server.close();
process.exit(ok ? 0 : 1);
