#!/usr/bin/env node
/**
 * 页面路径门：滚动容器 + position: sticky。
 *
 *   node tools/scroll-check.mjs
 *
 * 夹具 tools/fixtures/scroll-sticky 有 16 行内容、300×200 的 overflow:auto 容器和
 * 一个 top:0 的 sticky 标题。原版与 typora 都设 scrollTop=120，逐像素比较；
 * 同时断言 sticky 的视口位置和内容行位移一致。判定集只看静态 layout，
 * render-golden 也不会跑页面的 scroll 回路，所以需要这条门。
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

const CASE = "scroll-sticky";
const VIEWPORT = { width: 800, height: 600 };
const SCROLL_TOP = 120;
const PAINT_MAX = 0.01;
const fixtureDir = path.join(root, "tools", "fixtures", CASE);
const buildDir = path.join(root, "out", "scroll-check", "build");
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
  console.error("[scroll] 夹具构建失败");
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
  const state = await page.evaluate((value) => {
    const W = globalThis.__typora ? __typora.dom.window : window;
    const D = W.document;
    const scroller = D.getElementById("scroller");
    scroller.scrollTop = value;
    // 滚动后再改 sticky 的文字：走 item 增量刷新路径，sticky 偏移必须还在。
    D.getElementById("sticky").textContent = "固定标题 · 已更新";
    const sticky = D.getElementById("sticky").getBoundingClientRect();
    return {
      scrollTop: scroller.scrollTop,
      sticky: [sticky.x, sticky.y, sticky.width, sticky.height]
    };
  }, SCROLL_TOP);
  await page.waitForTimeout(350);
  const png = PNG.sync.read(await page.screenshot());
  const after = await page.evaluate(() => {
    const W = globalThis.__typora ? __typora.dom.window : window;
    const D = W.document;
    const scroller = D.getElementById("scroller");
    const sticky = D.getElementById("sticky").getBoundingClientRect();
    const row = D.querySelector(".row").getBoundingClientRect();
    return { scrollTop: scroller.scrollTop, sticky: [sticky.x, sticky.y, sticky.width, sticky.height], row: [row.x, row.y] };
  });
  // 真实滚轮：platform 的监听挂在真实 window 上，测滚动容器能否被命中并滚动。
  await page.mouse.move(150, 150);
  await page.mouse.wheel(0, 60);
  await page.waitForTimeout(300);
  const wheelTop = await page.evaluate(() => {
    const W = globalThis.__typora ? __typora.dom.window : window;
    return W.document.getElementById("scroller").scrollTop;
  });
  await page.close();
  return { png, state, after, wheelTop };
}

const original = await shot(false);
const adapted = await shot(true);
const diff = new Uint8Array(original.png.width * original.png.height * 4);
const changed = pixelmatch(original.png.data, adapted.png.data, diff, original.png.width, original.png.height, { threshold: 0.1 });
const percent = (100 * changed) / (original.png.width * original.png.height);
const near = (a, b, tolerance = 1) => Math.abs(a - b) <= tolerance;
const checks = {
  scrollTop: adapted.after.scrollTop === SCROLL_TOP && original.after.scrollTop === SCROLL_TOP,
  sticky: near(adapted.after.sticky[0], original.after.sticky[0]) && near(adapted.after.sticky[1], original.after.sticky[1]),
  content: near(adapted.after.row[0], original.after.row[0]) && near(adapted.after.row[1], original.after.row[1]),
  wheel: adapted.wheelTop === original.wheelTop && adapted.wheelTop > adapted.after.scrollTop,
  pixels: percent <= PAINT_MAX * 100
};
console.log("[scroll] " + CASE + " · scrollTop=" + SCROLL_TOP);
console.log("  sticky  original=" + original.after.sticky.map((n) => n.toFixed(1)).join(",") + " · typora=" + adapted.after.sticky.map((n) => n.toFixed(1)).join(","));
console.log("  row     original=" + original.after.row.map((n) => n.toFixed(1)).join(",") + " · typora=" + adapted.after.row.map((n) => n.toFixed(1)).join(","));
console.log("  wheel   original=" + original.wheelTop + " · typora=" + adapted.wheelTop);
console.log("  pixels  " + percent.toFixed(2) + "% / " + changed + "px");
console.log("  checks  " + Object.entries(checks).map(([key, value]) => key + "=" + (value ? "ok" : "FAIL")).join(" "));
const ok = Object.values(checks).every(Boolean);
console.log(ok ? "[scroll] PASS" : "[scroll] FAIL");
await browser.close();
server.close();
process.exit(ok ? 0 : 1);
