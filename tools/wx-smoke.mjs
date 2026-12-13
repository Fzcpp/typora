#!/usr/bin/env node
/**
 * 微信小游戏包的浏览器冒烟测试。
 *
 *   node tools/wx-smoke.mjs sheep-sheep
 *
 * 做法：把 `build-wx.mjs` 产出的 `game.js` 放进一个测试页，用一个**mock wx**
 * （canvas/图片/网络/存储都转发到真实浏览器能力）驱动它。这样跑的是小游戏入口
 * 与 wx 平台的真实代码路径（含 WebGL2、wasm、包内文件读取），只是宿主换成了浏览器。
 *
 * 断言：无页面异常、拿到上下文版本 2、出现首帧、帧间隔正常。
 */
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromTypora = createRequire(import.meta.url);
const { chromium } = requireFromTypora("playwright");

const game = process.argv[2] || "sheep-sheep";
const webDir = path.join(root, "..", "site", "typora", game);
const distDir = path.join(root, "out", "wx", game);
if (!existsSync(path.join(webDir, "compiled.json"))) {
  console.error("[wx-smoke] 缺少网页适配版产物：" + webDir);
  process.exit(2);
}
rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

const build = spawnSync(process.execPath, [
  path.join(root, "tools", "build-wx.mjs"), game,
  "--out", webDir, "--dist", distDir
], { cwd: root, stdio: "inherit" });
if (build.status !== 0) process.exit(build.status || 1);

// 测试页：先定义 mock wx（capture 真实 DOM 能力），再加载小游戏包。
const mockWx = `
const realCreate = document.createElement.bind(document);
// 必须在 installWxGlobals 覆盖 globalThis.fetch 之前抓住真 fetch，
// 否则 wx.request 里的 fetch 会指回 shim，形成无限递归。
const realFetch = window.fetch.bind(window);
const RealImage = window.Image;
const files = new Map();
async function loadPackaged(url) {
  if (files.has(url)) return files.get(url);
  const response = await realFetch(url);
  files.set(url, response);
  return response;
}
window.wx = {
  createCanvas() { const canvas = realCreate('canvas'); canvas.style.display = 'none'; document.body.appendChild(canvas); return canvas; },
  getSystemInfoSync() {
    return { windowWidth: innerWidth, windowHeight: innerHeight, screenWidth: innerWidth, screenHeight: innerHeight, pixelRatio: 1, platform: 'devtools', benchmarkLevel: 30 };
  },
  getFileSystemManager() {
    // 同步读取：用同步 XHR（仅测试页用，量很小）。
    return {
      readFileSync(file, encoding) {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', './' + String(file).replace(/^\\.\\//, ''), false);
        // 同步 XHR 不能设 responseType（Chrome 直接抛错）：二进制走
        // x-user-defined 把每个字节映射成一个字符，读完再转回 Uint8Array。
        if (encoding) xhr.overrideMimeType('text/plain; charset=utf-8');
        else xhr.overrideMimeType('text/plain; charset=x-user-defined');
        xhr.send(null);
        if (xhr.status !== 200) throw new Error('missing ' + file);
        if (encoding) return xhr.responseText;
        const text = xhr.responseText;
        const bytes = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
        return bytes.buffer;
      }
    };
  },
  request(options) {
    loadPackaged(options.url.replace(/^\\.\\//, './'))
      .then(async (response) => {
        const data = options.responseType === 'arraybuffer' ? await response.arrayBuffer() : await response.text();
        options.success && options.success({ statusCode: 200, data });
      })
      .catch((error) => options.fail && options.fail({ errMsg: String(error) }));
  },
  createImage() { return new RealImage(); },
  createInnerAudioContext() { return { play() {}, stop() {}, destroy() {}, volume: 1 }; },
  onTouchStart() {}, onTouchMove() {}, onTouchEnd() {}, onTouchCancel() {}, onShow() {}, onHide() {},
  getStorageSync(key) { const raw = localStorage.getItem(key); return raw == null ? '' : JSON.parse(raw); },
  setStorageSync(key, value) { localStorage.setItem(key, JSON.stringify(value)); },
  removeStorageSync(key) { localStorage.removeItem(key); },
  getLaunchOptionsSync() { return { query: {} }; },
  canvasToTempFilePath() {}
};
`;

writeFileSync(path.join(distDir, "index.html"), [
  "<!doctype html>",
  "<html lang=\"zh-CN\"><head><meta charset=\"utf-8\">",
  "<style>html,body{margin:0;padding:0;background:#05070c;overflow:hidden}</style>",
  "</head><body>",
  "<script>" + mockWx + "</script>",
  "<script src=\"./game.js\"></script>",
  "</body></html>",
  ""
].join("\n"), "utf8");

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".wasm": "application/wasm", ".png": "image/png" };
const server = createServer((request, response) => {
  const url = decodeURIComponent(String(request.url || "/").split("?")[0]);
  const file = path.join(distDir, url === "/" ? "index.html" : url);
  if (!file.startsWith(distDir) || !existsSync(file) || statSync(file).isDirectory()) {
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
const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
const errors = [];
page.on("pageerror", (error) => errors.push(String(error && error.message ? error.message : error)));
page.on("console", (message) => {
  if (message.type() !== "error") return;
  const text = message.text();
  // favicon 之类的页面级 404 与小游戏运行时无关。
  // 浏览器的「Failed to load resource」不带 URL（这里多是 favicon），
  // 真正的脚本异常走 pageerror，不受这条影响。
  if (/favicon\.ico/.test(text) || /Failed to load resource/.test(text)) return;
  errors.push(text);
});

await page.goto("http://127.0.0.1:" + port + "/index.html", { waitUntil: "load" });
try {
  await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 60000 });
} catch {
  const state = await page.evaluate(() => ({
    hasTypora: Boolean(globalThis.__typora),
    error: globalThis.__typoraError ? String(globalThis.__typoraError).slice(0, 300) : null
  })).catch(() => ({ hasTypora: false, error: "无法读取页面状态" }));
  console.error("[wx-smoke] 启动失败", JSON.stringify(state));
  console.error("[wx-smoke] 页面错误", errors.slice(0, 3).map((e) => String(e).slice(0, 200)).join(" | "));
  await browser.close();
  server.close();
  process.exit(1);
}
await page.waitForTimeout(1500);

const info = await page.evaluate(() => {
  const app = globalThis.__typora;
  return {
    version: (() => { const gl = app.gl; return typeof gl.blitFramebuffer === "function" ? 2 : 1; })(),
    items: app.lastFrame.items,
    layer: app.lastFrame.layer,
    layouts: app.stats.layouts,
    paints: app.stats.paints
  };
});

const frames = await page.evaluate(() => new Promise((resolve) => {
  const deltas = [];
  let last = performance.now();
  function tick(now) {
    deltas.push(now - last);
    last = now;
    if (deltas.length < 90) requestAnimationFrame(tick);
    else {
      const sorted = [...deltas].sort((a, b) => a - b);
      const at = (q) => +sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))].toFixed(1);
      resolve({ p50: at(0.5), p90: at(0.9), p99: at(0.99) });
    }
  }
  requestAnimationFrame(tick);
}));

await browser.close();
server.close();

console.log("[wx-smoke] " + game);
console.log("  context   WebGL" + info.version);
console.log("  frame     items=" + info.items + " layer=" + info.layer + " layouts=" + info.layouts + " paints=" + info.paints);
console.log("  pacing    p50/p90/p99 " + frames.p50 + "/" + frames.p90 + "/" + frames.p99 + "ms");
if (errors.length) console.log("  errors    " + errors.slice(0, 3).join(" | "));
const ok = info.version === 2 && info.items > 0 && frames.p99 < 60 && errors.length === 0;
console.log(ok ? "[wx-smoke] PASS" : "[wx-smoke] FAIL");
process.exit(ok ? 0 : 1);
