#!/usr/bin/env node
/**
 * typora 空壳的像素 smoke：
 * 起静态服务 → 打开 out/<id>/index.html → 等 __typora → 读回画布像素。
 *
 *   node tools/smoke.mjs --case box-sizing
 *
 * 期望色从 compiled.json 计算，不读实现自己的变量；读回值必须落在 ±2/255。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bodyBackground, parseColor } from "../src/background.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const switchDir = path.resolve(process.env.SWITCH_DIR || path.join(root, "..", "switch"));
const { chromium } = createRequire(path.join(switchDir, "package.json"))("playwright");

function parseArgs(argv) {
  const out = { cases: [], tolerance: 2 };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--case") out.cases.push(argv[++i]);
    else if (key === "--tolerance") out.tolerance = Number(argv[++i]);
  }
  return out;
}

const config = parseArgs(process.argv.slice(2));
if (!config.cases.length) {
  console.error("[smoke] 用法: node tools/smoke.mjs --case <id> [--case <id>]");
  process.exit(2);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml"
};

function startServer(rootDir) {
  const server = createServer((request, response) => {
    const url = decodeURIComponent(String(request.url || "/").split("?")[0]);
    let file = path.join(rootDir, url);
    if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!file.startsWith(rootDir) || !existsSync(file)) {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    response.setHeader("content-type", MIME[path.extname(file)] || "application/octet-stream");
    response.end(readFileSync(file));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

const { server, port } = await startServer(root);
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {})
});
let failed = 0;

for (const id of config.cases) {
  const dir = path.join(root, "out", id);
  const compiledFile = path.join(dir, "compiled.json");
  if (!existsSync(compiledFile)) {
    console.error("[smoke] 缺少页面: " + id + "（先跑 node tools/build-page.mjs --case " + id + "）");
    failed += 1;
    continue;
  }
  const compiled = JSON.parse(readFileSync(compiledFile, "utf8"));
  const expected = parseColor(bodyBackground(compiled)).map((value) => Math.round(value * 255));
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error && error.message ? error.message : error)));
  await page.goto("http://127.0.0.1:" + port + "/out/" + id + "/index.html", { waitUntil: "load" });
  try {
    await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.mode === "shell", null, { timeout: 5000 });
  } catch {
    console.log("FAIL " + id + " · 启动超时" + (errors.length ? " · " + errors[0] : ""));
    failed += 1;
    await page.close();
    continue;
  }
  const info = await page.evaluate(() => {
    const app = globalThis.__typora;
    const pixel = new Uint8Array(4);
    app.gl.readPixels(2, app.canvas.height - 2, 1, 1, app.gl.RGBA, app.gl.UNSIGNED_BYTE, pixel);
    return {
      width: app.canvas.width,
      height: app.canvas.height,
      background: app.background,
      pixel: Array.from(pixel)
    };
  });
  const channels = info.pixel.slice(0, 3);
  const delta = Math.max(...channels.map((value, index) => Math.abs(value - expected[index])));
  const sizeOk = info.width === compiled.viewport.width && info.height === compiled.viewport.height;
  const pass = sizeOk && delta <= config.tolerance && errors.length === 0;
  if (!pass) failed += 1;
  console.log(
    (pass ? "PASS " : "FAIL ") + id
    + " · " + info.width + "x" + info.height
    + " · 背景 " + info.background
    + " · 读回 [" + channels.join(",") + "] 期望 [" + expected.join(",") + "] Δ" + delta
    + (errors.length ? " · " + errors[0] : "")
  );
  await page.close();
}

await browser.close();
await new Promise((resolve) => server.close(resolve));
console.log("[smoke] " + (config.cases.length - failed) + "/" + config.cases.length + " 通过");
process.exit(failed === 0 ? 0 : 1);
