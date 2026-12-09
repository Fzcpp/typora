#!/usr/bin/env node
/**
 * 用原版 Chrome 生成判定集的参考截图。
 *
 *   node tools/reference.mjs --all
 *   node tools/reference.mjs --case box-sizing --case text-wrap
 *
 * 纪律：参考图只能由原版 Chrome 对纯 HTML/CSS 用例页截图生成；
 * 任何引擎实现都不能自己产出期望值。clicks 序列取自 conformance/cases.json。
 * 输出到 verify-output/conformance/<id>/reference.png（本地产物，不提交）。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromTypora = createRequire(path.join(root, "package.json"));
const { chromium } = requireFromTypora("playwright");

const args = { cases: [], all: false, wait: 1500 };
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === "--case") args.cases.push(process.argv[++i]);
  else if (process.argv[i] === "--all") args.all = true;
  else if (process.argv[i] === "--wait") args.wait = Number(process.argv[++i]);
}
if (!args.cases.length && !args.all) {
  console.error("[reference] 用法: node tools/reference.mjs --all | --case <id>");
  process.exit(2);
}

const caseIndexFile = path.join(root, "conformance", "cases.json");
const caseIndex = JSON.parse(readFileSync(caseIndexFile, "utf8"));
const clicksById = new Map(
  (caseIndex.cases || []).filter((entry) => Array.isArray(entry.clicks) && entry.clicks.length)
    .map((entry) => [entry.id, entry.clicks])
);
if (args.all) {
  args.cases = (caseIndex.cases || []).map((entry) => entry.id);
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png"
};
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
let failed = 0;
for (const id of args.cases) {
  const caseFile = path.join(root, "conformance", "cases", id, "index.html");
  if (!existsSync(caseFile)) {
    console.error("[reference] 找不到用例: " + id);
    failed += 1;
    continue;
  }
  const goldenFile = path.join(root, "golden", id + ".json");
  let viewport = { width: 800, height: 600 };
  if (existsSync(goldenFile)) {
    try {
      const golden = JSON.parse(readFileSync(goldenFile, "utf8"));
      if (golden.viewport) viewport = golden.viewport;
    } catch { /* 黄金坏掉时用判定集固定视口 */ }
  }
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error && error.message ? error.message : error)));
  await page.goto("http://127.0.0.1:" + port + "/conformance/cases/" + id + "/index.html", { waitUntil: "load" });
  await page.evaluate(() => (document.fonts ? document.fonts.ready : Promise.resolve()));
  // 冻结动画：参考图必须是稳定帧，和 golden/verify-scene 的口径一致。
  await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
  await page.waitForTimeout(args.wait);
  for (const [x, y] of clicksById.get(id) || []) {
    await page.mouse.click(x, y);
    await page.waitForTimeout(80);
  }
  if ((clicksById.get(id) || []).length) await page.waitForTimeout(args.wait);
  const outDir = path.join(root, "verify-output", "conformance", id);
  mkdirSync(outDir, { recursive: true });
  await page.screenshot({ path: path.join(outDir, "reference.png") });
  await page.close();
  if (errors.length) {
    console.log("ERROR " + id + " · " + errors[0]);
    failed += 1;
  } else {
    console.log("OK    " + id);
  }
}
await browser.close();
await new Promise((resolve) => server.close(resolve));
console.log("[reference] " + (args.cases.length - failed) + "/" + args.cases.length + " → verify-output/conformance/");
process.exit(failed === 0 ? 0 : 1);
