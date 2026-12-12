#!/usr/bin/env node
/**
 * 布局增量收益量具：加载羊了个羊适配页，依次做
 *   ① 初始全量布局（trace 里的首批条目）
 *   ② HUD 文本宽度变化（改一个计数节点文本，触发布局源）
 *   ③ 无变化的同步几何读取（不应产生增量条目）
 * 并打印每次 compute 的 buildMs/kernelMs（__typoraLayoutTrace）。
 *
 *   node tools/bench-layout.mjs
 *
 * 判定口径在 docs/PERFORMANCE.md「下一步空间」第 2 条：增量帧 build+kernel 目标 <1ms。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const site = path.resolve(root, "..", "site");
const { chromium } = createRequire(path.join(root, "package.json"))("playwright");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".wasm": "application/wasm", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".glb": "model/gltf-binary", ".mp3": "audio/mpeg" };
const server = createServer((req, res) => {
  let url = decodeURIComponent(String(req.url || "/").split("?")[0]);
  if (url.endsWith("/")) url += "index.html";
  const file = path.join(site, url);
  if (!file.startsWith(site) || !existsSync(file) || statSync(file).isDirectory()) { res.statusCode = 404; res.end("nf"); return; }
  res.setHeader("content-type", MIME[path.extname(file)] || "application/octet-stream");
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
await page.addInitScript(() => { globalThis.__typoraLayoutTrace = []; });
await page.goto("http://127.0.0.1:" + port + "/typora/sheep-sheep/index.html", { waitUntil: "load" });
await page.waitForFunction(() => globalThis.__typora?.lastFrame, null, { timeout: 60000 });
await page.waitForTimeout(1500);

const summarize = (label, entries) => {
  if (!entries.length) { console.log(label, "（无布局条目）"); return; }
  const sum = (k) => entries.reduce((a, e) => a + (e[k] || 0), 0);
  const max = (k) => Math.max(...entries.map((e) => e[k] || 0));
  console.log(`${label}: 条目=${entries.length} buildMs 合计=${sum("buildMs").toFixed(2)} 最大=${max("buildMs").toFixed(2)} · kernelMs 合计=${sum("kernelMs").toFixed(2)} 最大=${max("kernelMs").toFixed(2)} · applyMs 合计=${sum("applyMs").toFixed(2)} · delta=${entries.filter((e) => e.delta).length}/${entries.length}`);
};

const initial = await page.evaluate(() => globalThis.__typoraLayoutTrace.slice());
summarize("初始帧", initial);

// 文本变宽：找到 HUD 里带数字的元素改文本（找不到就改 body 首个文本节点父元素）。
const mutated = await page.evaluate(() => {
  const W = window.__typora.dom.window;
  const D = W.document;
  const candidates = Array.from(D.querySelectorAll("*")).filter((el) => {
    const t = (el.textContent || "").trim();
    if (!/^\d+$/.test(t) || el.children.length !== 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  const target = candidates[0] || D.querySelector(".hud") || D.body;
  const before = (target.textContent || "").trim();
  target.textContent = before === "999" ? "0" : "999";
  // 同步几何读取触发排版。
  const r = target.getBoundingClientRect();
  return { tag: target.tagName, cls: target.className, before, rect: [r.x, r.y, r.width, r.height] };
});
await page.waitForTimeout(400);
const afterMutate = await page.evaluate((from) => globalThis.__typoraLayoutTrace.slice(from), initial.length);
console.log("变异目标:", JSON.stringify(mutated));
summarize("文本变宽后", afterMutate);

// 无变化再读几何：不应新增布局条目（或新增但近零）。
const idle = await page.evaluate(() => {
  const before = globalThis.__typoraLayoutTrace.length;
  const el = window.__typora.dom.window.document.querySelector(".hud") || window.__typora.dom.window.document.body;
  el.getBoundingClientRect();
  return globalThis.__typoraLayoutTrace.slice(before);
});
summarize("无变化读几何", idle);

await browser.close();
server.close();
