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
const requireFromTypora = createRequire(path.join(root, "package.json"));
const { chromium } = requireFromTypora("playwright");
const { PNG } = requireFromTypora("pngjs");
const pixelmatch = requireFromTypora("pixelmatch");

function parseArgs(argv) {
  // 总像素比之外再看最大连通块：虚线端点的抗锯齿是零散 1–3px，
  // 圆角/阴影/渐变缺口是成片的；只放宽总量会把后者一起放过去。
  // blobDelta：连通块只统计**可见**色差。原来用 12/255（≈4.7%），一整块渐变上
  // 肉眼看不出的色差会连成上万像素的「结构差异」，于是出现 paint 0.00%、遮罩后 0px、
  // 但连通块 11503px 的自相矛盾。32/255 ≈ 12.5% 才是肉眼可辨的量级。
  const out = { case: "box-sizing", threshold: 0.005, blob: 16, blobDelta: 32, ink: 0.5, inkMass: 0.15, readyTimeout: Number(process.env.TYPORA_RENDER_READY_TIMEOUT) || 15000, masks: [], text: process.env.TYPORA_TEXT === "1", outDir: path.join(root, "out", "render") };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--case") out.case = argv[++i];
    else if (key === "--golden") out.golden = path.resolve(argv[++i]);
    else if (key === "--reference") out.reference = path.resolve(argv[++i]);
    else if (key === "--out") out.outDir = path.resolve(argv[++i]);
    else if (key === "--threshold") out.threshold = Number(argv[++i]);
    else if (key === "--blob") out.blob = Number(argv[++i]);
    else if (key === "--blob-delta") out.blobDelta = Number(argv[++i]);
    else if (key === "--ink") out.ink = Number(argv[++i]);
    else if (key === "--ink-mass") out.inkMass = Number(argv[++i]);
    else if (key === "--mask") out.masks.push(argv[++i]);
    else if (key === "--text") out.text = true;
    else if (key === "--report") out.report = path.resolve(argv[++i]);
    else if (key === "--ready-timeout") out.readyTimeout = Number(argv[++i]);
    else if (key === "--no-text") out.text = false;
  }
  return out;
}

const config = parseArgs(process.argv.slice(2));
const goldenFile = config.golden || path.join(root, "golden", config.case + ".json");
const referenceFile = config.reference || path.join(root, "verify-output", "conformance", config.case, "reference.png");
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
// 视口跟黄金走：判定集固定 800x600，但游戏整页是别的尺寸（1334x750），
// 写死会让画布尺寸和参考图对不上。
const goldenViewport = (() => {
  try { return JSON.parse(readFileSync(goldenFile, "utf8")).viewport || null; } catch { return null; }
})();
const page = await browser.newPage({ viewport: goldenViewport || { width: 800, height: 600 }, deviceScaleFactor: 1 });
// TYPORA_GL1=1：强制走 WebGL1 后端（微信小游戏路径），用来跑同一套判定集。
if (process.env.TYPORA_GL1 === "1") {
  await page.addInitScript(() => { globalThis.__typoraForceWebGL1 = true; });
}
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
const sdfValue = parseSdfSwitch(process.env.TYPORA_GLYPH_SDF);
if (sdfValue !== null) {
  await page.addInitScript((value) => { globalThis.__typoraGlyphSDF = value; }, sdfValue);
}
const errors = [];
page.on("pageerror", (error) => errors.push(String(error && error.message ? error.message : error)));
await page.goto("http://127.0.0.1:" + port + "/out/render/" + config.case + "/index.html", { waitUntil: "load" });
try {
  await page.waitForFunction(() => globalThis.__typoraRender && globalThis.__typoraRender.mode === "gl2-rect", null, { timeout: config.readyTimeout });
} catch (error) {
  // 页面里抛错时先把它亮出来，不然只看到一句 waitForFunction 超时。
  console.error("[render] 页面没就绪: " + (errors[0] || String(error && error.message ? error.message : error)));
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  process.exit(2);
}
const renderFile = path.join(pageDir, "render.png");
await page.screenshot({ path: renderFile });
const state = await page.evaluate(() => ({ drawn: globalThis.__typoraRender.drawn, shape: globalThis.__typoraRender.shape || [] }));
const drawn = state.drawn;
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
// 口径（与判定集一致）：字形盒在 pixelmatch 前两边都盖掉，文字由墨迹重心判；
// 所以遮罩一直做，重心先算完再遮。
const textRectsAll = golden.nodes.flatMap((node) => node.textRects || []);
const centroidOf = (png, rects) => {
  let weight = 0;
  let sumX = 0;
  let sumY = 0;
  for (const rect of rects) {
    const [rx, ry, rw, rh] = rect.map((value) => Math.round(value));
    const tally = new Map();
    for (let py = Math.max(0, ry); py < Math.min(png.height, ry + rh); py += 1) {
      for (let px = Math.max(0, rx); px < Math.min(png.width, rx + rw); px += 1) {
        const at = (py * png.width + px) * 4;
        const key = (png.data[at] << 16) | (png.data[at + 1] << 8) | png.data[at + 2];
        tally.set(key, (tally.get(key) || 0) + 1);
      }
    }
    let bgKey = 0;
    let bgCount = -1;
    for (const [key, count] of tally) if (count > bgCount) { bgCount = count; bgKey = key; }
    const bg = [(bgKey >> 16) & 255, (bgKey >> 8) & 255, bgKey & 255];
    for (let py = Math.max(0, ry); py < Math.min(png.height, ry + rh); py += 1) {
      for (let px = Math.max(0, rx); px < Math.min(png.width, rx + rw); px += 1) {
        const at = (py * png.width + px) * 4;
        const delta = Math.max(
          Math.abs(png.data[at] - bg[0]),
          Math.abs(png.data[at + 1] - bg[1]),
          Math.abs(png.data[at + 2] - bg[2])
        );
        if (delta <= 12) continue;
        weight += delta;
        sumX += delta * (px + 0.5);
        sumY += delta * (py + 0.5);
      }
    }
  }
  return weight > 0 ? [sumX / weight, sumY / weight, weight] : [0, 0, 0];
};
// 墨迹剖面最优位移：把矩形里的墨迹压成一维剖面，找让两边剖面最贴合的整数位移，
// 再用抛物线拟合到小数。为什么不用重心：canvas 与 DOM 文字是两条光栅管线，
// 同位置实测重心差 0.5–0.9px（汉字 +0.89、拉丁 −0.50），那是平台偏差不是引擎落点误差。
// 剖面位移对「笔画更细」不敏感，但对整行错位很敏感，仍然抓得住真错位。
const profileOf = (png, rect, axis) => {
  const [rx, ry, rw, rh] = rect.map((value) => Math.round(value));
  const x0 = Math.max(0, rx);
  const y0 = Math.max(0, ry);
  const x1 = Math.min(png.width, rx + rw);
  const y1 = Math.min(png.height, ry + rh);
  if (x1 <= x0 || y1 <= y0) return new Float64Array(0);
  const size = axis === "x" ? x1 - x0 : y1 - y0;
  const out = new Float64Array(size);
  const base = axis === "x" ? x0 : y0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const at = (y * png.width + x) * 4;
      const weight = 255 * 3 - (png.data[at] + png.data[at + 1] + png.data[at + 2]);
      out[(axis === "x" ? x : y) - base] += weight;
    }
  }
  // 减去均值：背景亮度不参与，只留墨迹起伏。
  let mean = 0;
  for (const value of out) mean += value / size;
  for (let index = 0; index < size; index += 1) out[index] -= mean;
  return out;
};
// 移出窗口的部分按 0（无墨迹）算，否则「少比几个点」会让大位移占便宜。
const profileCost = (want, have, shift) => {
  if (!want.length) return Number.POSITIVE_INFINITY;
  let sum = 0;
  for (let index = 0; index < want.length; index += 1) {
    const other = index + shift;
    const value = other >= 0 && other < have.length ? have[other] : 0;
    sum += Math.abs(want[index] - value);
  }
  return sum / want.length;
};
const bestShift = (want, have) => {
  if (!want.length || !have.length) return 0;
  let best = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (let shift = -4; shift <= 4; shift += 1) {
    const cost = profileCost(want, have, shift);
    if (cost < bestCost) { bestCost = cost; best = shift; }
  }
  const left = profileCost(want, have, best - 1);
  const right = profileCost(want, have, best + 1);
  const curvature = left - 2 * bestCost + right;
  const refine = curvature > 1e-9 ? (0.5 * (left - right)) / curvature : 0;
  return best + Math.max(-0.5, Math.min(0.5, refine));
};
let shiftWorst = 0;
let shiftTotal = 0;
let shiftWorstAt = "";
let centroidWorst = 0;
if (config.text) {
  for (const node of golden.nodes) {
    for (const rect of node.textRects || []) {
      const dx = bestShift(profileOf(expected, rect, "x"), profileOf(actual, rect, "x"));
      const dy = bestShift(profileOf(expected, rect, "y"), profileOf(actual, rect, "y"));
      const want = centroidOf(expected, [rect]);
      const have = centroidOf(actual, [rect]);
      if (want[2] > 0 && have[2] > 0) {
        centroidWorst = Math.max(centroidWorst, Math.abs(have[0] - want[0]), Math.abs(have[1] - want[1]));
      }
      shiftTotal += Math.abs(dx) + Math.abs(dy);
      const worst = Math.max(Math.abs(dx), Math.abs(dy));
      if (worst > shiftWorst) {
        shiftWorst = worst;
        shiftWorstAt = " @" + node.path + " Δ(" + dx.toFixed(2) + "," + dy.toFixed(2) + ")";
      }
    }
  }
}
// 墨迹重量（ink mass）：每个文本行带里「离该带背景色的偏离量之和」，两边比**比值**。
// 行带由 lines 的 x/width/baseline 推出来：运行时表没有 textRects，mask() 因此不会盖掉文字，
// 而剖面位移对「笔画更粗/更细」不敏感、pixelmatch 的边缘遮罩又正好涂掉抗锯齿像素——
// 文字墨迹偏重 13%～60% 在上面两个口径里都是 0。这一条专看重量。
// 墨迹质量用**三通道均值**：原版在 Windows 上是 LCD 亚像素（同一像素三通道是三个子像素的覆盖率），
// 取最大通道会把原版抬高、把我们压低（白字行实测 0.852 的假象）；均值对 LCD 与灰度都守恒。
const inkMassOf = (png, rect) => {
  const [rx, ry, rw, rh] = rect.map((value) => Math.round(value));
  const x0 = Math.max(0, rx);
  const y0 = Math.max(0, ry);
  const x1 = Math.min(png.width, rx + rw);
  const y1 = Math.min(png.height, ry + rh);
  if (x1 <= x0 || y1 <= y0) return 0;
  // 背景色取带内出现最多的颜色（与重心口径一致）。
  const tally = new Map();
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const at = (y * png.width + x) * 4;
      const key = (png.data[at] << 16) | (png.data[at + 1] << 8) | png.data[at + 2];
      tally.set(key, (tally.get(key) || 0) + 1);
    }
  }
  let bgKey = 0;
  let bgCount = -1;
  for (const [key, count] of tally) if (count > bgCount) { bgCount = count; bgKey = key; }
  const bg = [(bgKey >> 16) & 255, (bgKey >> 8) & 255, bgKey & 255];
  let mass = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const at = (y * png.width + x) * 4;
      const delta = (Math.abs(png.data[at] - bg[0]) + Math.abs(png.data[at + 1] - bg[1]) + Math.abs(png.data[at + 2] - bg[2])) / 3;
      if (delta > 8) mass += delta;
    }
  }
  return mass;
};
const inkBands = [];
if (config.text) {
  for (const node of golden.nodes) {
    const size = Number.parseFloat(String((node.style || {}).fontSize || "16px")) || 16;
    for (const line of node.lines || []) {
      const width = Number(line && line.width);
      const baseline = Number(line && line.baseline);
      if (!(width > 0) || !Number.isFinite(baseline)) continue;
      inkBands.push({
        path: node.path,
        text: String(line.text || "").slice(0, 24),
        fullText: String(line.text || ""),
        opacity: Number.parseFloat(String((node.style || {}).opacity ?? 1)),
        rect: [Number(line.x) - 1, baseline - size * 1.1, width + 2, size * 1.5]
      });
    }
  }
}
// 只对**可归因于光栅层**的行带入门，另两类照常报告但不算失败：
//  - 自身 opacity < 1：组透明度语义不同（我们把文字与背景各乘一次，Chrome 是整体乘一次），
//    attr-reflection 的禁用按钮因此差 61%，是合成层的缺口，不该由墨重门背；
//  - 我们量的行宽与 Chrome 差 > 1%：字体回退不同（初始 font-family 在 Chrome 里解析成
//    Microsoft YaHei，canvas 按字符串解析成 Times），墨迹差不可归因，grid-gap 因此差 22%。
const shapeScale = new Map();
for (const entry of state.shape || []) {
  const scale = Number(entry.scale);
  if (Number.isFinite(scale)) shapeScale.set(String(entry.path) + "\u0000" + String(entry.text || ""), scale);
}
let inkMassWorst = 0;
let inkMassWorstAt = "";
let inkMassSkippedWorst = 0;
let inkMassSkippedAt = "";
const inkMassRows = [];
for (const band of inkBands) {
  const want = inkMassOf(expected, band.rect);
  const have = inkMassOf(actual, band.rect);
  // 墨迹太少的行带（空白行、1px 装饰）噪声压过信号，不参与判定。
  if (!(want > 2000)) continue;
  const ratio = have / want;
  const scale = shapeScale.get(band.path + "\u0000" + band.fullText);
  const skip = band.opacity < 1
    ? "组透明度"
    : (Number.isFinite(scale) && Math.abs(scale - 1) > 0.01 ? "行宽差" : null);
  inkMassRows.push({ path: band.path, text: band.text, want: Math.round(want), have: Math.round(have), ratio: Math.round(ratio * 1000) / 1000, skip });
  const delta = Math.abs(ratio - 1);
  if (skip) {
    if (delta > inkMassSkippedWorst) {
      inkMassSkippedWorst = delta;
      inkMassSkippedAt = " @" + band.path + " ×" + ratio.toFixed(3) + "（" + skip + "）";
    }
    continue;
  }
  if (delta > inkMassWorst) {
    inkMassWorst = delta;
    inkMassWorstAt = " @" + band.path + " ×" + ratio.toFixed(3) + "「" + band.text + "」";
  }
}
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

// 连通块：颜色通道差 > blobDelta（默认 32/255）才算差异；边缘已在 pixelmatch 之前涂白。
const diffMask = new Uint8Array(actual.width * actual.height);
for (let i = 0; i < diffMask.length; i += 1) {
  if (edge[i]) continue;
  const at = i * 4;
  const delta = Math.max(
    Math.abs(actual.data[at] - expected.data[at]),
    Math.abs(actual.data[at + 1] - expected.data[at + 1]),
    Math.abs(actual.data[at + 2] - expected.data[at + 2])
  );
  if (delta > config.blobDelta) diffMask[i] = 1;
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

const inkPass = !config.text || shiftWorst <= config.ink;
const inkMassPass = !config.text || inkMassWorst <= config.inkMass;
const pass = ratio <= config.threshold && largest <= config.blob && inkPass && inkMassPass && errors.length === 0;
// shaping 偏差：我们量出来的行宽与 Chrome 给的差多少（差距归因的「行」级）。
let shapeWorst = { text: "", path: "", delta: 0 };
for (const entry of state.shape) {
  const delta = Math.abs(Number(entry.want) - Number(entry.got));
  if (Number.isFinite(delta) && delta > shapeWorst.delta) shapeWorst = { text: entry.text, path: entry.path, delta };
}
const shapeNote = config.text && shapeWorst.delta > 0.01
  ? " · 行宽差 " + shapeWorst.delta.toFixed(2) + "px @" + shapeWorst.path
  : "";
// 门槛看剖面位移（落点）；重心只作参考，它带着平台光栅化偏差。
const inkNote = config.text
  ? " · 位移 最大 " + shiftWorst.toFixed(2) + "px · 合计 " + shiftTotal.toFixed(2) + "px" + shiftWorstAt
    + " · 重心参考 " + centroidWorst.toFixed(2) + "px"
    + " · 墨重 " + (inkMassWorst * 100).toFixed(1) + "%" + inkMassWorstAt
    + (inkMassSkippedWorst > 0 ? " · 跳过 " + (inkMassSkippedWorst * 100).toFixed(1) + "%" + inkMassSkippedAt : "")
  : "";
console.log(
  (pass ? "PASS " : "FAIL ") + config.case
  + " · paint " + (ratio * 100).toFixed(2) + "%"
  + " · 最大连通块 " + largest + "px"
  + " · 遮罩后 " + changed + " px"
  + " · 绘制 " + drawn + " 个盒子"
  + inkNote
  + shapeNote
  + (errors.length ? " · " + errors[0] : "")
);
// 机器可读的一份：判定集看板（typora 通道）要拿这些数当列，别解析百分比字符串。
if (config.report) {
  writeFileSync(config.report, JSON.stringify({
    case: config.case,
    pass,
    ratio,
    largest,
    changed,
    drawn,
    shiftWorst: config.text ? shiftWorst : null,
    shiftTotal: config.text ? shiftTotal : null,
    centroidWorst: config.text ? centroidWorst : null,
    inkMassWorst: config.text ? inkMassWorst : null,
    inkMassWorstAt: config.text ? inkMassWorstAt : "",
    inkMassSkippedWorst: config.text ? inkMassSkippedWorst : null,
    inkMassSkippedAt: config.text ? inkMassSkippedAt : "",
    inkMassMax: config.inkMass,
    inkMass: config.text ? inkMassRows : [],
    shapeWorst,
    shape: state.shape.map((entry) => ({ path: entry.path, text: String(entry.text).slice(0, 24), want: entry.want, got: entry.got, scale: entry.scale })),
    errors
  }, null, 1));
}
console.log("[render] 产物 " + path.relative(root, pageDir));
process.exit(pass ? 0 : 1);
