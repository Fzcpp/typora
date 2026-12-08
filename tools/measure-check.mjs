#!/usr/bin/env node
/**
 * 验证运行时度量（src/text/measure.js）与黄金里的数字一致。
 *
 *   node tools/measure-check.mjs --case text-mechanics --case line-height-normal
 *
 * 页面按黄金用例的真实 URL 打开（真 Chrome = 平台），把度量模块装进页面，
 * 对黄金里每个带文本的节点用它的计算样式量一次，与 golden 的 textMetrics/fontMetrics 比。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const switchDir = path.resolve(process.env.SWITCH_DIR || path.join(root, "..", "switch"));
const requireFromSwitch = createRequire(path.join(switchDir, "package.json"));
const { chromium } = requireFromSwitch("playwright");

const args = { cases: [], tolerance: 0.5 };
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === "--case") args.cases.push(process.argv[++i]);
  else if (process.argv[i] === "--tolerance") args.tolerance = Number(process.argv[++i]);
}
if (!args.cases.length) {
  console.error("[measure] 用法: node tools/measure-check.mjs --case <id>");
  process.exit(2);
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json" };
const serve = (base) => (request, response) => {
  const url = decodeURIComponent(String(request.url || "/").split("?")[0]);
  const file = path.join(base, url);
  if (!file.startsWith(base) || !existsSync(file) || statSync(file).isDirectory()) {
    response.statusCode = 404;
    response.end("not found");
    return;
  }
  response.setHeader("content-type", MIME[path.extname(file)] || "application/octet-stream");
  // ES module 的 import 走 CORS 拉取：跨端口的模块必须回这个头，否则 import 被拦。
  response.setHeader("access-control-allow-origin", "*");
  response.end(readFileSync(file));
};

const caseServer = createServer(serve(path.join(switchDir, "conformance", "cases")));
await new Promise((resolve) => caseServer.listen(0, "127.0.0.1", resolve));
const casePort = caseServer.address().port;
const typoraServer = createServer(serve(root));
await new Promise((resolve) => typoraServer.listen(0, "127.0.0.1", resolve));
const typoraPort = typoraServer.address().port;

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
const rows = [];
let failures = 0;
let worst = 0;

for (const id of args.cases) {
  const goldenFile = path.join(root, "golden", id + ".json");
  if (!existsSync(goldenFile)) {
    rows.push("ERROR " + id + " · 缺少黄金");
    failures += 1;
    continue;
  }
  const golden = JSON.parse(readFileSync(goldenFile, "utf8"));
  const page = await browser.newPage({ viewport: { width: golden.viewport.width, height: golden.viewport.height }, deviceScaleFactor: 1 });
  page.on("pageerror", (error) => console.log("PAGEERROR " + id + " · " + error.message));
  page.on("console", (message) => { if (message.type() === "error") console.log("CONSOLE " + id + " · " + message.text()); });
  await page.goto("http://127.0.0.1:" + casePort + "/" + id + "/index.html", { waitUntil: "load" });
  await page.addScriptTag({
    type: "module",
    content: 'import { createTextMeasure } from "http://127.0.0.1:' + typoraPort + '/src/text/measure.js"; globalThis.__measure = createTextMeasure(); globalThis.__measureReady = true;'
  });
  await page.waitForFunction(() => globalThis.__measureReady === true, null, { timeout: 5000 });
  const report = await page.evaluate((nodes) => {
    const resolve = (goldenPath) => {
      const parts = goldenPath.split("/");
      let element = document.body;
      if (!element) return null;
      for (const part of parts.slice(1)) {
        const match = /^([a-z0-9]+)\[(\d+)\]$/.exec(part);
        if (!match) return null;
        const [, tag, index] = match;
        let seen = 0;
        let found = null;
        for (const child of element.children) {
          if (child.tagName.toLowerCase() !== tag) continue;
          seen += 1;
          if (seen === Number(index)) { found = child; break; }
        }
        if (!found) return null;
        element = found;
      }
      return element;
    };
    const out = [];
    for (const node of nodes) {
      if (!node.textMetrics && !node.fontMetrics) continue;
      const element = resolve(node.path);
      if (!element) { out.push({ path: node.path, missing: true }); continue; }
      const cs = getComputedStyle(element);
      const style = {
        fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight,
        fontStyle: cs.fontStyle, letterSpacing: cs.letterSpacing
      };
      const text = node.text || "";
      // 带上真实元素：度量必须在它自己的字体上下文里量（与黄金同一条口径）。
      const host = { host: element };
      const measured = globalThis.__measure.measure(style, text, host);
      // 黄金的 fontMetrics 也是拿元素自身文本作探针样本（无自身文本才回退 "中Hg"），
      // 用 null 会强制走 "中Hg"，纯拉丁元素的回退字体差异会差出固定 2px。
      const font = globalThis.__measure.measure(style, text.trim() ? text : null, host);
      out.push({ path: node.path, measured, font, want: node.textMetrics || null, wantFont: node.fontMetrics || null });
    }
    return out;
  }, golden.nodes);
  for (const row of report) {
    if (row.missing) {
      rows.push("ERROR " + id + " · 找不到元素 " + row.path);
      failures += 1;
      continue;
    }
    const pairs = [];
    if (row.want) {
      pairs.push(["width", row.measured.width, row.want.width], ["ascent", row.measured.ascent, row.want.ascent], ["descent", row.measured.descent, row.want.descent], ["strutAscent", row.measured.strutAscent, row.want.strutAscent], ["normalLineHeight", row.measured.normalLineHeight, row.want.normalLineHeight], ["xHeight", row.measured.xHeight, row.want.xHeight]);
    }
    if (row.wantFont) {
      pairs.push(["f.ascent", row.font.ascent, row.wantFont.ascent], ["f.descent", row.font.descent, row.wantFont.descent], ["f.strutAscent", row.font.strutAscent, row.wantFont.strutAscent], ["f.normal", row.font.normalLineHeight, row.wantFont.normalLineHeight]);
    }
    for (const [label, got, want] of pairs) {
      if (want == null) continue;
      const delta = Math.abs(got - want);
      if (delta > worst) worst = delta;
      if (delta > args.tolerance) {
        rows.push("DIFF " + id + " · " + row.path + " · " + label + " got " + got + " want " + want);
        failures += 1;
      }
    }
  }
  await page.close();
}

await browser.close();
await new Promise((resolve) => caseServer.close(resolve));
await new Promise((resolve) => typoraServer.close(resolve));

for (const row of rows.slice(0, 12)) console.log(row);
console.log("[measure] " + (failures === 0 ? "PASS" : "FAIL") + " · 最大差 " + worst.toFixed(2) + "px · " + args.cases.length + " 例");
process.exit(failures === 0 ? 0 : 1);
