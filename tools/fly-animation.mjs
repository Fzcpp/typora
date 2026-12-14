#!/usr/bin/env node
/**
 * 飞牌动画门：真实鼠标点牌后，`.fly-tile` 必须持续可见并逐帧改变 transform。
 *
 *   node tools/fly-animation.mjs [--game sheep-sheep] [--width 1000 --height 900]
 *
 * 特别覆盖 `prefers-reduced-motion: reduce`：原版浏览器不会因为系统「减少动态效果」
 * 禁用 `Element.animate()`；兼容层曾把所有动画压成 0.01ms，飞牌直接消失。
 * 这个门在旧实现下 reduced 模式会读到 0 帧，属于真正的回归用例。
 */
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const site = process.env.TYPORA_TEST_SITE ? path.resolve(process.env.TYPORA_TEST_SITE) : path.resolve(root, "..", "site");
const requireFromTypora = createRequire(import.meta.url);
const { chromium } = requireFromTypora("playwright");
const { PNG } = requireFromTypora("pngjs");

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const game = argOf("--game", "sheep-sheep");
const width = Number(argOf("--width", "1000"));
const height = Number(argOf("--height", "900"));
const pageUrl = "/typora/" + game + "/index.html";
if (!existsSync(path.join(site, "typora", game, "compiled.json"))) {
  console.error("[fly] 缺少适配版产物：" + path.join(site, "typora", game) + "（先 npm run build）");
  process.exit(2);
}
// 原版页面是几何基准：兼容层的 getBoundingClientRect 必须和真浏览器一致，
// 否则游戏用卡槽矩形算出的飞行终点会整体偏移（羊了个羊的卡槽面板用
// translateX(-50%) 居中，曾把每个卡槽报成右移半个面板）。
const originalEntry = ["game.html", "index.html"].find((name) => existsSync(path.join(site, "games", game, name)));
if (!originalEntry) {
  console.error("[fly] 缺少原版页面：" + path.join(site, "games", game) + "（先 npm run build）");
  process.exit(2);
}
const originalUrl = "/games/" + game + "/" + originalEntry;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".glb": "model/gltf-binary",
  ".mp3": "audio/mpeg",
  ".svg": "image/svg+xml"
};
const server = createServer((request, response) => {
  const url = decodeURIComponent(String(request.url || "/").split("?")[0]);
  const file = path.join(site, url === "/" ? "index.html" : url);
  if (!file.startsWith(site) || !existsSync(file) || statSync(file).isDirectory()) {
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

/** Tray panel + slot rects, read from the page's own DOM (typora or original). */
function readTrayGeometry(page, typora) {
  return page.evaluate((useTypora) => {
    const W = useTypora ? __typora.dom.window : window;
    const D = W.document;
    const rect = (el) => {
      const b = el.getBoundingClientRect();
      return { x: b.x, y: b.y, w: b.width, h: b.height };
    };
    return {
      panel: rect(D.querySelector(".tray-panel")),
      slots: [...D.querySelectorAll("#tray .slot")].map(rect)
    };
  }, typora);
}

async function readOriginalGeometry() {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto("http://127.0.0.1:" + port + originalUrl, { waitUntil: "load" });
  await page.waitForFunction(() => globalThis.__sheep, null, { timeout: 60000 });
  const geometry = await page.evaluate(() => {
    const s = __sheep;
    s.save.tutorialSeen = true;
    s.start(0);
    const rect = (el) => {
      const b = el.getBoundingClientRect();
      return { x: b.x, y: b.y, w: b.width, h: b.height };
    };
    return {
      panel: rect(document.querySelector(".tray-panel")),
      slots: [...document.querySelectorAll("#tray .slot")].map(rect)
    };
  });
  await page.close();
  return geometry;
}

// 读一次原版几何，后面每个 reduced 模式都拿它当基准。
const originalGeometry = await readOriginalGeometry();

const rectDelta = (a, b) => Math.max(
  Math.abs(a.x - b.x), Math.abs(a.y - b.y),
  Math.abs(a.w - b.w), Math.abs(a.h - b.h)
);

async function run(mode) {
  const reduced = mode === "reduce";
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: reduced ? "reduce" : "no-preference" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error && error.message ? error.message : error)));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    // favicon / 预加载提示与动画无关。
    if (/favicon\.ico/.test(text) || /Failed to load resource/.test(text)) return;
    errors.push(text);
  });

  await page.goto("http://127.0.0.1:" + port + pageUrl, { waitUntil: "load" });
  await page.waitForFunction(
    () => globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.window && globalThis.__typora.dom.window.__sheep,
    null,
    { timeout: 60000 }
  );
  const ready = await page.evaluate(() => {
    const W = __typora.dom.window;
    const s = W.__sheep;
    s.save.tutorialSeen = true;
    s.start(0);
    return { reduced: window.matchMedia("(prefers-reduced-motion: reduce)").matches, solution: s.solution.slice(0, 2), left: s.board.tiles.filter((tile) => !tile.removed).length };
  });
  await page.waitForTimeout(1200);
  const geometry = await readTrayGeometry(page, true);

  const trace = await page.evaluate(() => new Promise((resolve) => {
    const W = __typora.dom.window;
    const s = W.__sheep;
    const samples = [];
    const start = performance.now();
    const pickStart = performance.now();
    s.pick(s.solution[0]);
    const pickMs = performance.now() - pickStart;
    const tick = (now) => {
      const ghost = W.document.querySelector(".fly-tile");
      const rect = ghost && ghost.getBoundingClientRect ? ghost.getBoundingClientRect() : null;
      const animation = ghost && ghost.getAnimations ? ghost.getAnimations()[0] : null;
      samples.push({
        t: Math.round(now - start),
        ghost: Boolean(ghost),
        transform: ghost && ghost._animatedStyle ? ghost._animatedStyle.transform : null,
        animT: animation && animation.currentTime != null ? Math.round(animation.currentTime) : null,
        cx: rect ? rect.x + rect.width / 2 : null,
        cy: rect ? rect.y + rect.height / 2 : null
      });
      if (now - start < 650) W.requestAnimationFrame(tick);
      else resolve({
        samples,
        pickMs,
        tray: s.tray.length,
        left: s.board.tiles.filter((tile) => !tile.removed).length,
        paints: __typora.stats.paints
      });
    };
    W.requestAnimationFrame(tick);
  }));

  await page.waitForTimeout(500);
  const final = await page.evaluate(() => {
    const s = __typora.dom.window.__sheep;
    return { tray: s.tray.length, left: s.board.tiles.filter((tile) => !tile.removed).length };
  });
  // 落点不仅要几何正确，像素也要落在同一个卡槽里：填充后的牌是浅色图标，
  // 空槽是暗色虚线框。刷新路径丢掉祖先 transform 时，牌会在别的槽位出现。
  const shot = PNG.sync.read(await page.screenshot());
  await page.close();

  const luminance = (rect) => {
    let sum = 0;
    let count = 0;
    const x0 = Math.round(rect.x + 8);
    const x1 = Math.round(rect.x + rect.w - 8);
    const y0 = Math.round(rect.y + 8);
    const y1 = Math.round(rect.y + rect.h - 8);
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const i = (y * shot.width + x) * 4;
        sum += 0.2126 * shot.data[i] + 0.7152 * shot.data[i + 1] + 0.0722 * shot.data[i + 2];
        count += 1;
      }
    }
    return count ? sum / count : 0;
  };

  const ghosts = trace.samples.filter((sample) => sample.ghost);
  const transforms = new Set(ghosts.map((sample) => sample.transform).filter(Boolean));
  const first = ghosts.length ? ghosts[0].t : null;
  const last = ghosts.length ? ghosts[ghosts.length - 1].t : null;
  const slot = geometry.slots[0];
  const slotCx = slot ? slot.x + slot.w / 2 : NaN;
  const slotCy = slot ? slot.y + slot.h / 2 : NaN;
  const distances = ghosts
    .filter((sample) => sample.cx != null && sample.cy != null)
    .map((sample) => Math.hypot(sample.cx - slotCx, sample.cy - slotCy));
  const landingError = distances.length ? Math.min(...distances) : Infinity;
  const geometryError = !slot || originalGeometry.slots.length !== geometry.slots.length
    ? Infinity
    : Math.max(
      rectDelta(originalGeometry.panel, geometry.panel),
      ...geometry.slots.map((rect, index) => rectDelta(originalGeometry.slots[index], rect))
    );
  const lastGhost = ghosts[ghosts.length - 1] || null;
  const slotLuminance = geometry.slots.map(luminance);
  const filledLuminance = slotLuminance[0] || 0;
  const emptyLuminance = slotLuminance.length > 1 ? Math.max(...slotLuminance.slice(1)) : 0;
  // landing：最后一帧采样通常在 ~320ms，尚未到 340ms 终点；6px 容差只吸收
  // 缓动尾段误差。真正的几何基准是 targetGeometry（原版 vs 适配版 ≤1px）。
  const checks = {
    reducedDetected: ready.reduced === reduced,
    picked: ready.left - trace.left === 1,
    ghostFrames: ghosts.length >= 8,
    moving: transforms.size >= 4,
    persists: last != null && last >= 250,
    startsSoon: first != null && first <= 120,
    targetGeometry: geometryError <= 1,
    landing: landingError <= 6,
    landedPixels: filledLuminance >= 120 && emptyLuminance <= 80,
    landed: final.tray === 1,
    noErrors: errors.length === 0
  };
  const ok = Object.values(checks).every(Boolean);
  console.log("[fly] " + mode + " · " + game + " · " + width + "x" + height);
  console.log("  ghost   " + ghosts.length + " frames · " + transforms.size + " transforms · " + (first == null ? "-" : first) + ".." + (last == null ? "-" : last) + "ms · paints=" + trace.paints + " · firstPick=" + trace.pickMs.toFixed(1) + "ms");
  console.log("  target  slot#0 " + (slot ? slot.x.toFixed(1) + "," + slot.y.toFixed(1) + " " + slot.w.toFixed(1) + "x" + slot.h.toFixed(1) : "-")
    + " · refΔ " + (Number.isFinite(geometryError) ? geometryError.toFixed(2) : "-") + "px"
    + " · landingErr " + (Number.isFinite(landingError) ? landingError.toFixed(2) : "-") + "px"
    + (lastGhost && lastGhost.animT != null ? " @ " + lastGhost.animT + "ms" : ""));
  console.log("  tray    " + trace.tray + " → " + final.tray + " · left " + ready.left + " → " + final.left);
  console.log("  pixels  slot#0 " + filledLuminance.toFixed(1) + " · empty max " + emptyLuminance.toFixed(1));
  if (errors.length) console.log("  errors  " + errors.slice(0, 3).join(" | "));
  console.log("  checks  " + Object.entries(checks).map(([key, value]) => key + "=" + (value ? "ok" : "FAIL")).join(" "));
  console.log(ok ? "[fly] PASS" : "[fly] FAIL");
  return ok;
}

let ok = true;
try {
  ok = (await run("no-preference")) && ok;
  ok = (await run("reduce")) && ok;
} finally {
  await browser.close();
  server.close();
}
process.exit(ok ? 0 : 1);
