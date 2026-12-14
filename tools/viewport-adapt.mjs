#!/usr/bin/env node
/**
 * 视口自适应门：适配页的布局视口与画布尺寸必须跟着窗口走。
 *
 *   node tools/viewport-adapt.mjs [--game sheep-sheep] [--break]
 *
 * 为什么需要它：boot.js 曾经优先用 compiled.viewport（构建时烘焙的 800×997），
 * 且没有任何 resize 处理，于是页面永远按构建尺寸排——窗口比它宽时右边整片黑、
 * 3D 画布错位。而 page-diff 一直只跑 800×997，恰好等于烘焙尺寸，这个错位在指标里
 * 完全不可见。这条门按多个尺寸 + 一次真实 resize 来钉住它。
 *
 * --break：把 boot.js 在服务时改回旧行为（用 compiled.viewport），用来证明这条门有牙齿。
 *
 * 退出码：0 通过，1 不通过，2 用法/环境错误。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const project = path.resolve(root, "..");
const site = process.env.TYPORA_TEST_SITE ? path.resolve(process.env.TYPORA_TEST_SITE) : path.join(project, "site");
const { chromium } = createRequire(path.join(root, "package.json"))("playwright");
const argv = process.argv.slice(2);
const argOf = (n, d) => { const i = argv.indexOf("--" + n); return i >= 0 ? argv[i + 1] : d; };
const game = argOf("game", "sheep-sheep");
const broken = argv.includes("--break");

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".wasm": "application/wasm", ".png": "image/png", ".glb": "model/gltf-binary", ".mp3": "audio/mpeg" };
const server = createServer((req, res) => {
  let url = decodeURIComponent(String(req.url || "/").split("?")[0]);
  if (url.endsWith("/")) url += "index.html";
  const file = path.join(site, url);
  if (!file.startsWith(site) || !existsSync(file) || statSync(file).isDirectory()) { res.statusCode = 404; res.end("nf"); return; }
  let body = readFileSync(file);
  if (broken && url.endsWith("/typora/src/page/boot.js")) {
    body = Buffer.from(String(body).replace("const viewport = liveSize();", "const viewport = compiled.viewport || liveSize();"));
  }
  res.setHeader("content-type", MIME[path.extname(file)] || "application/octet-stream");
  res.end(body);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });

const SIZES = [[800, 997], [1440, 900], [1100, 700]];
const read = (page) => page.evaluate(() => ({
  innerWidth: window.innerWidth,
  innerHeight: window.innerHeight,
  canvasWidth: globalThis.__typora.canvas.width,
  canvasHeight: globalThis.__typora.canvas.height,
  viewport: { width: globalThis.__typora.viewport.width, height: globalThis.__typora.viewport.height },
  layouts: globalThis.__typora.stats.layouts
}));

const failures = [];
const check = (label, got, want) => {
  const ok = got === want;
  if (!ok) failures.push(label + " 期望 " + want + " 实际 " + got);
  console.log("  " + (ok ? "PASS" : "FAIL") + " " + label + " = " + got + (ok ? "" : "（期望 " + want + "）"));
};

for (const [width, height] of SIZES) {
  console.log("[viewport] " + game + " " + width + "x" + height + (broken ? " · --break" : ""));
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  await page.goto("http://127.0.0.1:" + port + "/typora/" + game + "/index.html", { waitUntil: "load" });
  await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 60000 });
  const a = await read(page);
  check("布局视口宽", a.viewport.width, a.innerWidth);
  check("布局视口高", a.viewport.height, a.innerHeight);
  check("画布宽", a.canvasWidth, a.innerWidth);
  check("画布高", a.canvasHeight, a.innerHeight);

  // 真实 resize：窗口变了，布局视口、画布与重排计数都要跟着动。
  const nextWidth = width > 1200 ? 900 : 1500;
  const nextHeight = height > 800 ? 700 : 950;
  await page.setViewportSize({ width: nextWidth, height: nextHeight });
  await page.waitForTimeout(400);
  const b = await read(page);
  check("resize 后布局视口宽", b.viewport.width, nextWidth);
  check("resize 后画布宽", b.canvasWidth, nextWidth);
  const relaid = b.layouts > a.layouts;
  if (!relaid) failures.push("resize 后没有重排（layouts " + a.layouts + " → " + b.layouts + "）");
  console.log("  " + (relaid ? "PASS" : "FAIL") + " resize 后触发了重排（layouts " + a.layouts + " → " + b.layouts + "）");
  await page.close();
}

await browser.close();
await new Promise((r) => server.close(r));
if (failures.length) {
  console.error("[viewport] FAIL · " + failures.length + " 项：" + failures.slice(0, 4).join("；"));
  process.exit(1);
}
console.log("[viewport] PASS · " + SIZES.length + " 个尺寸 + resize");
