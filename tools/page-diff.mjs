#!/usr/bin/env node
/**
 * 页面级像素对比：原版 game.html 与 typora 适配页同视口截图，逐像素比。
 *
 *   node tools/page-diff.mjs [--game sheep-sheep] [--width 800] [--height 997] [--max 2.0]
 *
 * 输出：差异像素占比、按行/列聚合的最大差异带（便于定位是哪一块）、差异图。
 * 退出码：0 在阈值内，1 超阈值，2 用法/环境错误。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const project = path.resolve(root, "..");
const site = process.env.TYPORA_TEST_SITE ? path.resolve(process.env.TYPORA_TEST_SITE) : path.join(project, "site");
const { chromium } = createRequire(path.join(root, "package.json"))("playwright");

const argv = process.argv.slice(2);
const argOf = (name, fallback) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : fallback; };
const game = argOf("--game", "sheep-sheep");
const width = Number(argOf("--width", "800"));
const height = Number(argOf("--height", "997"));
const maxPercent = Number(argOf("--max", "2"));
// --region x,y,w,h：只统计这个矩形内的差异（用于把「3D 场景」与「卡片内部」分开量）。
const regionRaw = argOf("--region", "");
const region = regionRaw
  ? regionRaw.split(",").map(Number)
  : null;
const outDir = path.join(root, "out");
mkdirSync(outDir, { recursive: true });

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".css": "text/css; charset=utf-8", ".wasm": "application/wasm", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".glb": "model/gltf-binary", ".mp3": "audio/mpeg" };
const server = createServer((request, response) => {
  let url = decodeURIComponent(String(request.url || "/").split("?")[0]);
  if (url.endsWith("/")) url += "index.html";
  const file = path.join(site, url);
  if (!file.startsWith(site) || !existsSync(file) || statSync(file).isDirectory()) { response.statusCode = 404; response.end("nf"); return; }
  response.setHeader("content-type", MIME[path.extname(file)] || "application/octet-stream");
  response.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
const shots = {};
// --baseline：两边都取原版，量「同一页面两次加载」的噪声（3D 场景在动的话这里会给出下限）。
const baseline = argv.includes("--baseline");
// SDF 开关（默认不注入 = 混合自动）：0/off/false 强制关闭，1/true/on/all 强制全量，
// hybrid/auto 显式混合，其余按 JSON（对象可覆盖阈值等参数）。
const parseSdfSwitch = (raw) => {
  if (raw == null || String(raw).trim() === "") return null;
  const text = String(raw).trim();
  const lower = text.toLowerCase();
  if (lower === "0" || lower === "off" || lower === "false") return false;
  if (lower === "1" || lower === "true" || lower === "on" || lower === "all" || lower === "force") return true;
  if (lower === "hybrid" || lower === "auto") return "hybrid";
  try { return JSON.parse(text); } catch { return text; }
};
// SDF 开关：只注入 typora 侧页面；默认不注入 = 引擎的混合自动策略。
const sdfValue = parseSdfSwitch(process.env.TYPORA_GLYPH_SDF);
const initTyporaPage = async (page, label) => {
  if (label !== "typora") return;
  if (argv.includes("--skip-text")) {
    await page.addInitScript(() => { globalThis.__typoraPaintFlags = { skipText: true }; });
  }
  if (sdfValue !== null) {
    await page.addInitScript((value) => { globalThis.__typoraGlyphSDF = value; }, sdfValue);
  }
};
// 原版入口不是固定的：羊了个羊是 game.html，其余是 index.html（lowpoly.json 的 entry）。
// 写死会让「入口不同」的游戏把原版取成 404 白页，像素差直接 100% 并把人引向错误方向。
const entryOf = (id) => {
  for (const name of ["game.html", "index.html"]) {
    if (existsSync(path.join(site, "games", id, name))) return name;
  }
  return "index.html";
};
const originalUrl = "/games/" + game + "/" + entryOf(game);
const pages = baseline
  ? [["original", originalUrl], ["typora", originalUrl]]
  : [["original", originalUrl], ["typora", "/typora/" + game + "/index.html"]];
for (const [label, url] of pages) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  // --skip-text：只关掉 typora 侧的文字绘制，用来量「文字占多少差异」。
  await initTyporaPage(page, label);
  await page.goto("http://127.0.0.1:" + port + url, { waitUntil: "load" });
  // 适配页是 404 字节的加载页：compiled.json / wasm / 字体的到位时间随机器波动，
  // 固定超时会让「有没有画出第一帧」变成随机数（同一份代码量出过 0.00% 与 13.90%）。
  // 先等内核真的出帧，再给动画留稳定时间。
  if (url.indexOf("/typora/") >= 0) {
    await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 60000 });
  }
  await page.waitForTimeout(4500);
  // 冻住动画/过渡，避免两张图取到不同帧。
  await page.addStyleTag({ content: "*{animation:none!important;transition:none!important}" });
  await page.waitForTimeout(400);
  const buffer = await page.screenshot();
  shots[label] = buffer.toString("base64");
  await page.close();
}

const differ = await browser.newPage({ viewport: { width, height } });
async function diffPair(pair, suffix) {
const result = await differ.evaluate(async ({ a, b, w, h, region }) => {
  const load = (data) => new Promise((resolve) => { const image = new Image(); image.onload = () => resolve(image); image.src = "data:image/png;base64," + data; });
  const [imageA, imageB] = await Promise.all([load(a), load(b)]);
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const grab = (image) => { ctx.clearRect(0, 0, w, h); ctx.drawImage(image, 0, 0); return ctx.getImageData(0, 0, w, h); };
  const dataA = grab(imageA).data;
  const dataB = grab(imageB).data;
  const diff = ctx.createImageData(w, h);
  let changed = 0;
  let sum = 0;
  const rowHits = new Array(h).fill(0);
  const x0 = region ? Math.max(0, region[0]) : 0;
  const y0 = region ? Math.max(0, region[1]) : 0;
  const x1 = region ? Math.min(w, region[0] + region[2]) : w;
  const y1 = region ? Math.min(h, region[1] + region[3]) : h;
  let counted = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      counted += 1;
      const i = (y * w + x) * 4;
      const dr = Math.abs(dataA[i] - dataB[i]);
      const dg = Math.abs(dataA[i + 1] - dataB[i + 1]);
      const db = Math.abs(dataA[i + 2] - dataB[i + 2]);
      const delta = Math.max(dr, dg, db);
      sum += delta;
      if (delta > 12) { changed += 1; rowHits[y] += 1; diff.data[i] = 255; diff.data[i + 1] = delta > 60 ? 255 : 0; diff.data[i + 2] = 0; diff.data[i + 3] = 255; }
      else { diff.data[i] = dataA[i] * 0.35; diff.data[i + 1] = dataA[i + 1] * 0.35; diff.data[i + 2] = dataA[i + 2] * 0.35; diff.data[i + 3] = 255; }
    }
  }
  // 差异最密的 5 个行带（相邻行合并）。
  const bands = [];
  let start = -1;
  for (let y = 0; y <= h; y += 1) {
    const hit = y < h && rowHits[y] > w * 0.05;
    if (hit && start < 0) start = y;
    if (!hit && start >= 0) { let total = 0; for (let k = start; k < y; k += 1) total += rowHits[k]; bands.push({ y: start, h: y - start, pixels: total }); start = -1; }
  }
  bands.sort((left, right) => right.pixels - left.pixels);
  const canvas2 = document.createElement("canvas");
  canvas2.width = w; canvas2.height = h;
  canvas2.getContext("2d").putImageData(diff, 0, 0);
  return { percent: (changed / Math.max(1, counted)) * 100, meanDelta: sum / (w * h), bands: bands.slice(0, 5), image: canvas2.toDataURL("image/png") };
}, { a: shots.original, b: shots.typora, w: width, h: height, region });

const { writeFileSync } = await import("node:fs");
writeFileSync(path.join(outDir, "page-diff-" + game + suffix + ".png"), Buffer.from(String(result.image).split(",")[1], "base64"));
return result;
}
const result = await diffPair(shots, "");

// --play：进入游戏、关掉新手指南后再对一次，专门覆盖菜单首屏看不到的卡槽/道具栏。
if (argv.includes("--play")) {
  const playShots = {};
  for (const [label, url] of pages) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    await initTyporaPage(page, label);
    await page.goto("http://127.0.0.1:" + port + url, { waitUntil: "load" });
    if (url.indexOf("/typora/") >= 0) {
      await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 60000 });
    } else {
      await page.waitForTimeout(1200);
    }
    const clickText = async (pattern) => {
      const point = await page.evaluate(({ label, pattern }) => {
        const doc = label === "typora" ? globalThis.__typora.dom.document : document;
        const el = [...doc.querySelectorAll("button")].find((b) => new RegExp(pattern).test(b.textContent || ""));
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, { label, pattern });
      if (!point) return false;
      await page.mouse.click(point.x, point.y);
      await page.waitForTimeout(900);
      return true;
    };
    await clickText("开始闯关");
    await clickText("知道了|开始玩");
    await page.addStyleTag({ content: "*{animation:none!important;transition:none!important}" });
    await page.waitForTimeout(500);
    playShots[label] = (await page.screenshot()).toString("base64");
    await page.close();
  }
  const playResult = await diffPair(playShots, "-play");
  console.log("  游戏中差异像素 " + playResult.percent.toFixed(2) + "% · 平均通道差 " + playResult.meanDelta.toFixed(1));
  console.log("  游戏中热点行带 " + playResult.bands.map((band) => "y=" + band.y + "(h" + band.h + ", " + band.pixels + "px)").join(" · "));
  if (playResult.percent > maxPercent) process.exitCode = 1;
}

await browser.close();
await new Promise((resolve) => server.close(resolve));

console.log("[page-diff] " + game + " · " + width + "x" + height);
console.log("  差异像素 " + result.percent.toFixed(2) + "% · 平均通道差 " + result.meanDelta.toFixed(1));
console.log("  热点行带 " + result.bands.map((band) => "y=" + band.y + "(h" + band.h + ", " + band.pixels + "px)").join(" · "));
process.exit(result.percent <= maxPercent ? 0 : 1);
