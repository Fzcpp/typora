#!/usr/bin/env node
/**
 * 页面路径门：容器查询（@container）。
 *
 *   node tools/container-check.mjs
 *
 * 夹具 tools/fixtures/container-query 有 300px/500px 两个容器开同一条 min-width:400px
 * 查询、一个具名容器，以及一个运行期靠 classList 加宽的容器。原版与 typora 逐项对拍
 * 盒子（≤1px）、整页像素（≤1%），并双侧断言：宽容器的 .t 变大变红、窄容器不变、
 * 具名背景只落在具名容器、运行期加宽后 .t 翻转（两趟排版收敛）。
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

const CASE = "container-query";
const VIEWPORT = { width: 800, height: 600 };
const PAINT_MAX = 0.01;
const IDS = ["cq-small", "cq-big", "cq-named", "cq-dyn", "t-small", "t-big", "t-named", "t-dyn"];
const fixtureDir = path.join(root, "tools", "fixtures", CASE);
const buildDir = path.join(root, "out", "container-check", "build");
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
  console.error("[cq] 夹具构建失败");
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
// 容器查询语义探针（原版与适配版双侧）：min-width:400px 只在宽容器里把 .t 放大变红；
const checks = {
  ...Object.fromEntries(Object.entries(widthChecks).map(([k, v]) => [k, v])),
  pixels: percent <= PAINT_MAX * 100
};
// 具名查询只命中 sidebar 容器（背景变 #26333f）；运行期加宽容器的 .t 必须翻转。
const sample = (png, x, y) => {
  const at = ((y | 0) * png.width + (x | 0)) * 4;
  return [png.data[at], png.data[at + 1], png.data[at + 2]];
};
const closeColor = (rgb, want, tolerance = 48) =>
  Math.abs(rgb[0] - want[0]) <= tolerance && Math.abs(rgb[1] - want[1]) <= tolerance && Math.abs(rgb[2] - want[2]) <= tolerance;
const PANEL = [0x16, 0x28, 0x20];
const redCount = (png, box) => {
  let n = 0;
  const x0 = Math.max(0, Math.floor(box.x)), x1 = Math.min(png.width, Math.ceil(box.x + box.w));
  const y0 = Math.max(0, Math.floor(box.y)), y1 = Math.min(png.height, Math.ceil(box.y + box.h));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const at = (y * png.width + x) * 4;
    if (png.data[at] > 180 && png.data[at + 1] < 150 && png.data[at + 2] < 170) n++;
  }
  return n;
};
const probesFor = (shot, prefix) => {
  const box = (id) => shot.widths[id];
  const small = box("t-small");
  const big = box("t-big");
  const named = box("t-named");
  const dyn = box("t-dyn");
  return {
    [prefix + "BigTaller"]: big.h > small.h + 8,
    [prefix + "BigRed"]: redCount(shot.png, big) > 40,
    [prefix + "SmallNotRed"]: redCount(shot.png, small) < 10,
    [prefix + "DynFlipped"]: dyn.h > small.h + 8 && redCount(shot.png, dyn) > 40,
    [prefix + "NamedBg"]: closeColor(sample(shot.png, named.x + 3, named.y + 3), [0x26, 0x33, 0x3f], 30),
    [prefix + "UnnamedNoBg"]: closeColor(sample(shot.png, big.x + 3, big.y + 3), PANEL, 34)
  };
};
Object.assign(checks, probesFor(original, "original"), probesFor(adapted, "typora"));
console.log("[cq] " + CASE + " · 逐项盒子对拍（原版 → typora）");
for (const id of IDS) {
  const o = original.widths[id], a = adapted.widths[id];
  console.log("  " + id.padEnd(12) + o.w.toFixed(1).padStart(7) + " → " + a.w.toFixed(1).padStart(7)
    + "  pos " + o.x.toFixed(1) + "," + o.y.toFixed(1) + " → " + a.x.toFixed(1) + "," + a.y.toFixed(1)
    + "  " + (widthChecks[id] ? "ok" : "FAIL"));
}
console.log("  pixels  " + percent.toFixed(2) + "% / " + changed + "px");
console.log("  checks  " + Object.entries(checks).map(([key, value]) => key + "=" + (value ? "ok" : "FAIL")).join(" "));
const ok = Object.values(checks).every(Boolean);
console.log(ok ? "[cq] PASS" : "[cq] FAIL");
await browser.close();
server.close();
process.exit(ok ? 0 : 1);
