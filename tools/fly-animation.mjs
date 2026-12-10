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
const site = path.resolve(root, "..", "site");
const requireFromTypora = createRequire(import.meta.url);
const { chromium } = requireFromTypora("playwright");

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

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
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

  const trace = await page.evaluate(() => new Promise((resolve) => {
    const W = __typora.dom.window;
    const s = W.__sheep;
    const samples = [];
    const start = performance.now();
    s.pick(s.solution[0]);
    const tick = (now) => {
      const ghost = W.document.querySelector(".fly-tile");
      samples.push({
        t: Math.round(now - start),
        ghost: Boolean(ghost),
        transform: ghost && ghost._animatedStyle ? ghost._animatedStyle.transform : null
      });
      if (now - start < 650) W.requestAnimationFrame(tick);
      else resolve({
        samples,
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
  await page.close();

  const ghosts = trace.samples.filter((sample) => sample.ghost);
  const transforms = new Set(ghosts.map((sample) => sample.transform).filter(Boolean));
  const first = ghosts.length ? ghosts[0].t : null;
  const last = ghosts.length ? ghosts[ghosts.length - 1].t : null;
  const checks = {
    reducedDetected: ready.reduced === reduced,
    picked: ready.left - trace.left === 1,
    ghostFrames: ghosts.length >= 8,
    moving: transforms.size >= 4,
    persists: last != null && last >= 250,
    startsSoon: first != null && first <= 120,
    landed: final.tray === 1,
    noErrors: errors.length === 0
  };
  const ok = Object.values(checks).every(Boolean);
  console.log("[fly] " + mode + " · " + game + " · " + width + "x" + height);
  console.log("  ghost   " + ghosts.length + " frames · " + transforms.size + " transforms · " + (first == null ? "-" : first) + ".." + (last == null ? "-" : last) + "ms · paints=" + trace.paints);
  console.log("  tray    " + trace.tray + " → " + final.tray + " · left " + ready.left + " → " + final.left);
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
