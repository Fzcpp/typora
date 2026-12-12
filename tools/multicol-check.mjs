#!/usr/bin/env node
/**
 * 页面路径门：多列布局。
 *
 *   node tools/multicol-check.mjs
 *
 * 夹具 tools/fixtures/multicol 有一段两栏文本和一组块子盒：原版与 typora 逐项对拍
 * 盒子（≤1px）、整页像素（≤1.5%，正文 AA 基线约 1.15%），双侧断言文本流进第二列、块盒平衡分发、总高为平衡高。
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

const CASE = "multicol";
const VIEWPORT = { width: 800, height: 600 };
// 正文行 AA 差约 1.15%（分布错误在 5% 量级）；盒子 ≤1px 与语义探针是硬断言。
const PAINT_MAX = 0.015;
const IDS = ["mc-text", "mc-blocks", "chip1", "chip2", "chip3", "chip4", "chip5", "chip6"];
const fixtureDir = path.join(root, "tools", "fixtures", CASE);
const buildDir = path.join(root, "out", "multicol-check", "build");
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
  console.error("[mc] 夹具构建失败");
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
  const data = await page.evaluate((ids) => {
    const W = globalThis.__typora ? __typora.dom.window : window;
    const D = W.document;
    const out = {};
    for (const id of ids) {
      const el = D.getElementById(id);
      const r = el.getBoundingClientRect();
      out[id] = { x: r.x, y: r.y, w: r.width, h: r.height };
    }
    // 文本探针：夹具是裸文本（长 inline 元素跨列折行是既有限制，不在这门里）。
    // 原版用 Range 子串矩形，适配版用行盒（顺序保序时末行即文尾）。
    const host = D.getElementById("mc-text");
    const hostRect = host.getBoundingClientRect();
    const secondX = hostRect.x + 2 + 16 + 308 + 24; // border + padding + 列宽 + 列距
    let probe;
    if (globalThis.__typora) {
      const lines = host.lines || [];
      probe = {
        inSecond: lines.some((l) => Math.abs(l.x - secondX) < 2),
        tailInSecond: lines.length > 0 && Math.abs(lines[lines.length - 1].x - secondX) < 2
      };
    } else {
      const walker = D.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      let textNode = null;
      while (!textNode) textNode = walker.nextNode();
      const rects = [];
      const walker2 = D.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker2.nextNode())) {
        const range = D.createRange();
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) rects.push(r);
      }
      const wordAt = (word) => {
        const i = textNode.data.indexOf(word);
        const range = D.createRange();
        range.setStart(textNode, i);
        range.setEnd(textNode, i + word.length);
        return range.getBoundingClientRect();
      };
      const fin = wordAt("finalword");
      probe = {
        inSecond: rects.some((r) => r.x >= secondX - 2),
        tailInSecond: fin.x >= secondX - 2
      };
    }
    return { widths: out, probe };
  }, IDS);
  const png = PNG.sync.read(await page.screenshot());
  await page.close();
  return { png, widths: data.widths, probe: data.probe };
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
// 多列语义探针（原版与适配版双侧）：文本流进第二列、块子盒平衡分发。
const checks = {
  ...Object.fromEntries(Object.entries(widthChecks).map(([k, v]) => [k, v])),
  pixels: percent <= PAINT_MAX * 100
};
const probesFor = (shot, prefix) => {
  const box = (id) => shot.widths[id];
  const text = box("mc-text");
  const blocks = box("mc-blocks");
  const chip1 = box("chip1");
  const chip4 = box("chip4");
  return {
    [prefix + "TextReachesSecondColumn"]: shot.probe.inSecond && shot.probe.tailInSecond,
    [prefix + "BalancedHeight"]: text.h < 320 && blocks.h < 240,
    [prefix + "ChipInSecondColumn"]: chip4.x > chip1.x + 150
  };
};
Object.assign(checks, probesFor(original, "original"), probesFor(adapted, "typora"));
console.log("[mc] " + CASE + " · 逐项盒子对拍（原版 → typora）");
for (const id of IDS) {
  const o = original.widths[id], a = adapted.widths[id];
  console.log("  " + id.padEnd(12) + o.w.toFixed(1).padStart(7) + " → " + a.w.toFixed(1).padStart(7)
    + "  pos " + o.x.toFixed(1) + "," + o.y.toFixed(1) + " → " + a.x.toFixed(1) + "," + a.y.toFixed(1)
    + "  " + (widthChecks[id] ? "ok" : "FAIL"));
}
console.log("  pixels  " + percent.toFixed(2) + "% / " + changed + "px");
console.log("  checks  " + Object.entries(checks).map(([key, value]) => key + "=" + (value ? "ok" : "FAIL")).join(" "));
const ok = Object.values(checks).every(Boolean);
console.log(ok ? "[mc] PASS" : "[mc] FAIL");
await browser.close();
server.close();
process.exit(ok ? 0 : 1);
