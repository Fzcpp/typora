#!/usr/bin/env node
/**
 * 黄金盒树 → gl2 像素 → 与原版 Chrome 截图对拍。
 *
 *   node tools/render-golden.mjs --case box-sizing
 *
 * 文本区域在两张图里都遮掉（gl2 v0 不画字），只看背景、边框与盒子。
 * 退出码：0 通过，1 超阈值，2 用法/环境错误。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const switchDir = path.resolve(process.env.SWITCH_DIR || path.join(root, "..", "switch"));
const requireFromSwitch = createRequire(path.join(switchDir, "package.json"));
const { chromium } = requireFromSwitch("playwright");
const { PNG } = requireFromSwitch("pngjs");
const pixelmatch = requireFromSwitch("pixelmatch");

function parseArgs(argv) {
  // 总像素比之外再看最大连通块：虚线端点的抗锯齿是零散 1–3px，
  // 圆角/阴影/渐变缺口是成片的；只放宽总量会把后者一起放过去。
  const out = { case: "box-sizing", threshold: 0.005, blob: 16, masks: [], outDir: path.join(root, "out", "render") };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--case") out.case = argv[++i];
    else if (key === "--golden") out.golden = path.resolve(argv[++i]);
    else if (key === "--reference") out.reference = path.resolve(argv[++i]);
    else if (key === "--out") out.outDir = path.resolve(argv[++i]);
    else if (key === "--threshold") out.threshold = Number(argv[++i]);
    else if (key === "--blob") out.blob = Number(argv[++i]);
    else if (key === "--mask") out.masks.push(argv[++i]);
  }
  return out;
}

const config = parseArgs(process.argv.slice(2));
const goldenFile = config.golden || path.join(root, "golden", config.case + ".json");
const referenceFile = config.reference || path.join(switchDir, "verify-output", "conformance", config.case, "reference.png");
if (!existsSync(goldenFile) || !existsSync(referenceFile)) {
  console.error("[render] 缺少输入: " + (!existsSync(goldenFile) ? goldenFile : referenceFile));
  process.exit(2);
}

const pageDir = path.join(config.outDir, config.case);
mkdirSync(pageDir, { recursive: true });
copyFileSync(goldenFile, path.join(pageDir, "golden.json"));
writeFileSync(path.join(pageDir, "index.html"), [
  "<!doctype html>",
  "<html><head><meta charset=\"utf-8\">",
  "<style>html, body { margin: 0; padding: 0; background: #05070c; overflow: hidden; }",
  "body > canvas { display: block; }</style></head>",
  "<body><script type=\"module\" src=\"/src/render-golden.js\"></script></body></html>"
].join("\n"));

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json" };
const server = createServer((request, response) => {
  const url = decodeURIComponent(String(request.url || "/").split("?")[0]);
  const file = path.join(root, url);
  if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) {
    response.statusCode = 404;
    response.end("not found");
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
const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
const errors = [];
page.on("pageerror", (error) => errors.push(String(error && error.message ? error.message : error)));
await page.goto("http://127.0.0.1:" + port + "/out/render/" + config.case + "/index.html", { waitUntil: "load" });
await page.waitForFunction(() => globalThis.__typoraRender && globalThis.__typoraRender.mode === "gl2-rect", null, { timeout: 5000 });
const renderFile = path.join(pageDir, "render.png");
await page.screenshot({ path: renderFile });
const drawn = await page.evaluate(() => globalThis.__typoraRender.drawn);
await browser.close();
await new Promise((resolve) => server.close(resolve));

const golden = JSON.parse(readFileSync(goldenFile, "utf8"));
const actual = PNG.sync.read(readFileSync(renderFile));
const expected = PNG.sync.read(readFileSync(referenceFile));
if (actual.width !== expected.width || actual.height !== expected.height) {
  console.error("[render] 尺寸不一致: " + actual.width + "x" + actual.height + " vs " + expected.width + "x" + expected.height);
  process.exit(1);
}

// 两边都把文本行片段遮成白色：v0 不画字，文字差异不计入这一轮。
const mask = (png) => {
  for (const node of golden.nodes) {
    for (const rect of node.textRects || []) {
      const [x, y, w, h] = rect.map((value) => Math.round(value));
      const pad = 1;
      for (let py = Math.max(0, y - pad); py < Math.min(png.height, y + h + pad); py += 1) {
        for (let px = Math.max(0, x - pad); px < Math.min(png.width, x + w + pad); px += 1) {
          const index = (py * png.width + px) * 4;
          png.data[index] = 255;
          png.data[index + 1] = 255;
          png.data[index + 2] = 255;
          png.data[index + 3] = 255;
        }
      }
    }
  }
};
mask(actual);
mask(expected);

// --mask <path>：把指定节点整个盒子遮掉，用来隔离别的已知残差。
const fillWhite = (png, rect) => {
  const [x, y, w, h] = rect.map((value) => Math.round(value));
  for (let py = Math.max(0, y); py < Math.min(png.height, y + h); py += 1) {
    for (let px = Math.max(0, x); px < Math.min(png.width, x + w); px += 1) {
      const at = (py * png.width + px) * 4;
      png.data[at] = 255;
      png.data[at + 1] = 255;
      png.data[at + 2] = 255;
      png.data[at + 3] = 255;
    }
  }
};
for (const nodePath of config.masks) {
  const node = golden.nodes.find((entry) => entry.path === nodePath);
  if (!node) continue;
  fillWhite(actual, node.rect);
  fillWhite(expected, node.rect);
}

// 参考图的边缘：强梯度像素是抗锯齿。两边都涂白，paint 与连通块都不再算它；
// 这与判定集 pixelmatch 的 includeAA:false 是同一口径。
const edge = new Uint8Array(actual.width * actual.height);
for (let y = 0; y < actual.height; y += 1) {
  for (let x = 0; x < actual.width; x += 1) {
    const index = y * actual.width + x;
    const at = index * 4;
    const check = (nx, ny) => {
      if (nx >= actual.width || ny >= actual.height) return;
      const next = ny * actual.width + nx;
      const other = next * 4;
      const delta = Math.max(
        Math.abs(expected.data[at] - expected.data[other]),
        Math.abs(expected.data[at + 1] - expected.data[other + 1]),
        Math.abs(expected.data[at + 2] - expected.data[other + 2])
      );
      if (delta > 8) { edge[index] = 1; edge[next] = 1; }
    };
    check(x + 1, y);
    check(x, y + 1);
  }
}
for (let index = 0; index < edge.length; index += 1) {
  if (!edge[index]) continue;
  const at = index * 4;
  for (const png of [actual, expected]) {
    png.data[at] = 255;
    png.data[at + 1] = 255;
    png.data[at + 2] = 255;
    png.data[at + 3] = 255;
  }
}

const diff = new PNG({ width: actual.width, height: actual.height });
const changed = pixelmatch(actual.data, expected.data, diff.data, actual.width, actual.height, { threshold: 0.12 });
const ratio = changed / (actual.width * actual.height);
writeFileSync(path.join(pageDir, "diff.png"), PNG.sync.write(diff));

// 连通块：颜色通道差 > 12 才算差异；边缘已在 pixelmatch 之前涂白。
const diffMask = new Uint8Array(actual.width * actual.height);
for (let i = 0; i < diffMask.length; i += 1) {
  if (edge[i]) continue;
  const at = i * 4;
  const delta = Math.max(
    Math.abs(actual.data[at] - expected.data[at]),
    Math.abs(actual.data[at + 1] - expected.data[at + 1]),
    Math.abs(actual.data[at + 2] - expected.data[at + 2])
  );
  if (delta > 12) diffMask[i] = 1;
}
let largest = 0;
const seen = new Uint8Array(diffMask.length);
const stack = [];
for (let start = 0; start < diffMask.length; start += 1) {
  if (!diffMask[start] || seen[start]) continue;
  let size = 0;
  stack.length = 0;
  stack.push(start);
  seen[start] = 1;
  while (stack.length) {
    const index = stack.pop();
    size += 1;
    const x = index % actual.width;
    const y = (index - x) / actual.width;
    const visit = (nx, ny) => {
      if (nx < 0 || ny < 0 || nx >= actual.width || ny >= actual.height) return;
      const next = ny * actual.width + nx;
      if (diffMask[next] && !seen[next]) { seen[next] = 1; stack.push(next); }
    };
    visit(x - 1, y); visit(x + 1, y); visit(x, y - 1); visit(x, y + 1);
  }
  if (size > largest) largest = size;
}

const pass = ratio <= config.threshold && largest <= config.blob && errors.length === 0;
console.log(
  (pass ? "PASS " : "FAIL ") + config.case
  + " · paint " + (ratio * 100).toFixed(2) + "%"
  + " · 最大连通块 " + largest + "px"
  + " · 遮罩后 " + changed + " px"
  + " · 绘制 " + drawn + " 个盒子"
  + (errors.length ? " · " + errors[0] : "")
);
console.log("[render] 产物 " + path.relative(root, pageDir));
process.exit(pass ? 0 : 1);
