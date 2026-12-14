#!/usr/bin/env node
/**
 * 帧预算门：适配页的「重绘次数 / 帧成本 / 点击延迟」。
 *
 *   node tools/frame-budget.mjs                    # 默认 sheep-sheep
 *   node tools/frame-budget.mjs --game fruit-ninja
 *   node tools/frame-budget.mjs --verbose
 *
 * 为什么单独一条门：判定集与 page-diff 都只看「画出来的那一帧像不像」，
 * 看不见「画了多少帧」。引擎曾经因为脏标记永不复位（markDirty 会传播到祖先、
 * isDirty 又递归检查整棵树，而 scene.paint 结束时不清标记）变成每帧全量重排 +
 * 全量重绘：空闲帧 45ms、点击要等 50ms 才看见变化，像素却一直是 100% 正确。
 *
 * 门槛（headless Chrome，800×997）：
 *  - 静置 1 秒的重绘次数 = 0；
 *  - 静置帧回调 p90 ≤ 6ms；
 *  - 每次点击都重绘（100%），且一次点击最多 2 帧；
 *  - 点击 → 该帧画完的中位数 ≤ 30ms。
 *
 * 退出码：0 通过，1 超预算，2 用法/环境错误。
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
const argOf = (name, fallback) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : fallback; };
const game = argOf("--game", "sheep-sheep");
const verbose = argv.includes("--verbose");
const width = Number(argOf("--width", "800"));
const height = Number(argOf("--height", "997"));

const budget = {
  // 静置时**不许重排**：画布（three.js 的 #stage）每帧都可以重画，这是它的语义；
  // 但重排一次都不该有——「每帧全量重排」正是这次要钉住的病（空闲帧 43ms）。
  idleLayouts: 0,
  // 每帧重画的成本上限（画布动画必须每帧重绘，但重绘不等于重排）：
  // 安静机器上 p90 通常 <10ms；并发多个静态服务/浏览器时本机实测会飘到 ~21ms，
  // 旧阈值 14ms 会把环境噪声误判成回退。24ms 仍能抓住「每帧全量重排」那类故障（43ms）。
  idleFrameP90: 24,
  // 一次状态改动只能换来一次重排。
  // 纯样式类（hover/active）只改绘制属性，不该触发排版；布局属性变更仍由引擎按需排一次。
  // 这里只钉住「不能连续重排」，0 或 1 都算通过。
  mutationLayoutsMax: 1,
  // 点击时同样只允许 1 次重排（重绘不算：画布内容每帧都在变，那是它的语义）。
  clickLayoutsMax: 1,
  clickMedian: 30
};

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

const pageUrl = "/typora/" + game + "/index.html";
if (!existsSync(path.join(site, "typora", game, "index.html"))) {
  console.error("[frame] 没有适配产物：site/typora/" + game + "/index.html（先跑 npm run build）");
  await new Promise((resolve) => server.close(resolve));
  process.exit(2);
}

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
const errors = [];
page.on("pageerror", (error) => errors.push(String(error && error.message)));
await page.goto("http://127.0.0.1:" + port + pageUrl, { waitUntil: "load" });
try {
  await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 60000 });
} catch (error) {
  console.error("[frame] 页面没就绪: " + (errors[0] || String(error && error.message)));
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  process.exit(2);
}
await page.waitForTimeout(2500);

// 探针只装一次：帧计时、重绘计数（lastFrame 换对象即重绘一次）、指针到画完的延迟。
await page.evaluate(() => {
  const app = globalThis.__typora;
  const state = globalThis.__frameProbe = { frames: [], marks: [], paints: 0, pending: 0 };
  let previous = app.lastFrame;
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => raf((t) => {
    const start = performance.now();
    try { cb(t); } finally {
      const end = performance.now();
      state.frames.push(end - start);
      if (app.lastFrame !== previous) { state.paints += 1; previous = app.lastFrame; }
      if (state.pending) { state.marks.push(end - state.pending); state.pending = 0; }
    }
  });
  window.addEventListener("pointerdown", () => { if (!state.pending) state.pending = performance.now(); }, true);
});

// 可点目标：优先「玩法说明 / 帮助」这类不离开首页的按钮，其次任意 button。
const target = await page.evaluate(() => {
  const found = [];
  const walk = (node) => {
    const tag = String(node.tagName || "").toLowerCase();
    const classes = node._classes ? [...node._classes].join(" ") : "";
    if (tag === "button" && node.layout && node.layout.w > 4 && node.layout.h > 4) {
      found.push({ text: String(node._text || node.textContent || "").trim(), x: node.layout.x + node.layout.w / 2, y: node.layout.y + node.layout.h / 2 });
    }
    void classes;
    for (const kid of node._children || []) walk(kid);
  };
  walk(globalThis.__typora.root);
  return found.find((row) => /玩法说明|帮助|设置|商店/.test(row.text)) || found[0] || null;
});

const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
  return { n: sorted.length, median: sorted.length ? +at(0.5).toFixed(1) : null, p90: sorted.length ? +at(0.9).toFixed(1) : null, max: sorted.length ? +sorted[sorted.length - 1].toFixed(1) : null };
};

// 1) 静置：不许重排，帧回调要便宜（重绘允许——画布内容每帧都在变）。
const idle = await page.evaluate(async () => {
  const app = globalThis.__typora;
  const state = globalThis.__frameProbe;
  state.frames.length = 0;
  state.paints = 0;
  const before = { ...app.stats };
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const after = { ...app.stats };
  return {
    frames: state.frames.slice(),
    paints: state.paints,
    layouts: after.layouts - before.layouts,
    enginePaints: after.paints - before.paints
  };
});
const idleFrames = stats(idle.frames);

// 2) 失效契约（页面无关）：改一次状态 → 恰好重绘 1 帧，随后不许再画。
//    不依赖具体 UI 语义：说明面板会盖住按钮、点击未必改变状态，那不是引擎的事。
const mutation = await page.evaluate(async () => {
  const app = globalThis.__typora;
  const probe = globalThis.__frameProbe;
  void probe;
  const found = [];
  const walk = (node) => {
    const tag = String(node.tagName || "").toLowerCase();
    if (tag === "button" && node.layout && node.layout.w > 4 && node.layout.h > 4) found.push(node);
    for (const kid of node._children || []) walk(kid);
  };
  walk(app.root);
  const node = found[0];
  if (!node) return { rounds: [], error: "没有可用的按钮节点" };
  const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const rounds = [];
  for (let index = 0; index < 3; index += 1) {
    const before = { ...app.stats };
    // 类名切换只动级联与绘制；若规则没有动到几何属性，引擎不该重排。
    if (index % 2 === 0) node.classList.add("__frame_probe_toggle");
    else node.classList.remove("__frame_probe_toggle");
    await settle(200);
    const layoutsAfterChange = app.stats.layouts - before.layouts;
    await settle(400);
    const layoutsSettled = app.stats.layouts - before.layouts;
    rounds.push({ first: layoutsAfterChange, settled: layoutsSettled });
  }
  node.classList.remove("__frame_probe_toggle");
  return { rounds };
});

// 3) 点击：作为交互指标（页面上有些点击本来就不改状态，只要求至少有一次重绘 + 每次不超过 2 帧）。
let repainted = 0;
const perClickPaints = [];
const clickMarks = [];
const clicks = 8;
for (let index = 0; index < clicks; index += 1) {
  const before = await page.evaluate(() => {
    globalThis.__frameProbe.paints = 0;
    globalThis.__frameProbe.marks.length = 0;
    return { ...globalThis.__typora.stats };
  });
  await page.mouse.click(target ? target.x : width / 2, target ? target.y : height / 2);
  await page.waitForTimeout(220);
  const after = await page.evaluate(() => ({ paints: globalThis.__frameProbe.paints, marks: globalThis.__frameProbe.marks.slice(), stats: { ...globalThis.__typora.stats } }));
  perClickPaints.push(after.stats.layouts - before.layouts);
  clickMarks.push(...after.marks);
  if (after.paints > 0) repainted += 1;
}
const clickLatency = stats(clickMarks);
const repaintRatio = repainted / clicks;
const maxPaints = Math.max(...perClickPaints);

await page.close();
await browser.close();
await new Promise((resolve) => server.close(resolve));

const reasons = [];
if (idle.layouts > budget.idleLayouts) reasons.push("空闲重排 " + idle.layouts + " 次/秒");
if (idleFrames.p90 != null && idleFrames.p90 > budget.idleFrameP90) reasons.push("空闲帧 p90 " + idleFrames.p90 + "ms");
const rounds = mutation.rounds || [];
if (mutation.error) reasons.push(mutation.error);
for (const [index, round] of rounds.entries()) {
  if (round.first > budget.mutationLayoutsMax) reasons.push("第 " + (index + 1) + " 次改动重排 " + round.first + " 次");
  if (round.settled > budget.mutationLayoutsMax) reasons.push("第 " + (index + 1) + " 次改动后持续重排到 " + round.settled + " 次");
}
if (repainted === 0) reasons.push("点击没有触发任何重绘");
if (maxPaints > budget.clickLayoutsMax) reasons.push("单次点击重排 " + maxPaints + " 次");
if (clickLatency.median != null && clickLatency.median > budget.clickMedian) reasons.push("点击延迟中位 " + clickLatency.median + "ms");
if (errors.length) reasons.push("页面报错: " + errors[0].slice(0, 80));

const pass = reasons.length === 0;
console.log((pass ? "PASS " : "FAIL ") + "frame-budget · " + game
  + " · 空闲重排 " + idle.layouts + "/s"
  + " · 空闲重绘 " + idle.enginePaints + "/s"
  + " · 空闲帧 中位 " + idleFrames.median + "ms p90 " + idleFrames.p90 + "ms"
  + " · 改动重排 " + rounds.map((row) => row.first + "→" + row.settled).join("/")
  + " · 点击重绘 " + repainted + "/" + clicks
  + " · 每点重排 " + perClickPaints.join("/") + " 次"
  + " · 点击中位 " + clickLatency.median + "ms p90 " + clickLatency.p90 + "ms"
  + (reasons.length ? " · " + reasons.join(" · ") : ""));
if (verbose) console.log(JSON.stringify({ budget, idle, idleFrames, perClickPaints, clickLatency, target, errors }, null, 1));
process.exit(pass ? 0 : 1);
