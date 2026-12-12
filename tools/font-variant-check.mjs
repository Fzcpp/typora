#!/usr/bin/env node
/**
 * 页面路径门：font-variant-numeric / font-feature-settings / font-kerning。
 *
 *   node tools/font-variant-check.mjs
 *
 * 夹具 tools/fixtures/font-variant 用 Arial 摆了可测宽度的 inline-block：
 * tabular「111」对比例「111」、tabular「180」、kerning 的「AVAT」对 kerning:none、
 * 连字「file」对 liga 关闭、slashed-zero「1000」，另有两行大号数字看字形本身。
 * 原版与 typora 逐项对拍宽度（≤1px），并逐像素比较整页。
 * 判定集的黄金行步进来自 Chrome DOM，但运行时量宽/图集光栅走 canvas 路径，
 * canvas 不能直接设 fontVariantNumeric（元素样式 + 重设 ctx.font 才生效），
 * 所以需要这条页面路径门。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromTypora = createRequire(path.join(root, "package.json"));
const { chromium } = requireFromTypora("playwright");
const { PNG } = requireFromTypora("pngjs");
const pixelmatchModule = requireFromTypora("pixelmatch");
const pixelmatch = pixelmatchModule.default || pixelmatchModule;

const CASE = "font-variant";
const VIEWPORT = { width: 800, height: 600 };
const PAINT_MAX = 0.01;
const IDS = ["w-normal", "w-tabular", "w-tabular2", "w-kern", "w-kern-none", "w-liga", "w-liga-off", "w-slashed", "w-fillred", "w-hollow"];
const fixtureDir = path.join(root, "tools", "fixtures", CASE);
const buildDir = path.join(root, "out", "font-variant-check", "build");
const pageDir = path.join(root, "out", CASE);

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm", ".png": "image/png", ".svg": "image/svg+xml"
};

rmSync(buildDir, { recursive: true, force: true });
mkdirSync(buildDir, { recursive: true });
const build = spawnSync(process.execPath, [
  path.join(root, "compat", "tools", "build-game.mjs"), CASE,
  "--src", fixtureDir,
  "--out", buildDir,
  "--viewport", VIEWPORT.width + "x" + VIEWPORT.height
], { cwd: root, stdio: "inherit" });
if (build.status !== 0) {
  console.error("[font] 夹具构建失败");
  process.exit(2);
}
const fixtureHtml = readFileSync(path.join(fixtureDir, "index.html"), "utf8");
const inlineScripts = [...fixtureHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
  .map((match) => match[1])
  .filter((code) => code.trim());
if (inlineScripts.length) appendFileSync(path.join(buildDir, "game.iife.js"), "\n" + inlineScripts.join("\n") + "\n");

rmSync(pageDir, { recursive: true, force: true });
mkdirSync(pageDir, { recursive: true });
cpSync(buildDir, pageDir, { recursive: true });
writeFileSync(path.join(pageDir, "typora-boot.js"), [
  'import { startTypora } from "../../src/page/boot.js";',
  "await startTypora({",
  '  compatBase: "../../compat/src",',
  '  wasmUrl: "../../layout-kernel/dist/layout_kernel.wasm",',
  '  compiledUrl: "./compiled.json",',
  '  scriptUrl: "./game.iife.js"',
  "});",
  ""
].join("\n"));
writeFileSync(path.join(pageDir, "index.html"), [
  "<!doctype html>",
  '<html lang="zh-CN">',
  "<head>",
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  "<title>typora · " + CASE + "</title>",
  "<style>html, body { margin: 0; padding: 0; background: #05070c; overflow: hidden; } body > canvas { display: block; }</style>",
  "</head>",
  "<body>",
  '<script type="module" src="./typora-boot.js"></script>',
  "</body>",
  "</html>",
  ""
].join("\n"));

const server = createServer((request, response) => {
  let url = decodeURIComponent(String(request.url || "/").split("?")[0]);
  if (url.endsWith("/")) url += "index.html";
  const file = path.join(root, url);
  if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) {
    response.statusCode = 404;
    response.end("nf");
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

async function shot(typora) {
  const page = await browser.newPage({ viewport: VIEWPORT });
  await page.goto("http://127.0.0.1:" + port + (typora ? "/out/" + CASE + "/index.html" : "/tools/fixtures/" + CASE + "/index.html"), { waitUntil: "load" });
  if (typora) await page.waitForFunction(() => globalThis.__typora?.lastFrame, null, { timeout: 60000 });
  await page.waitForTimeout(700);
  const widths = await page.evaluate((ids) => {
    const W = globalThis.__typora ? __typora.dom.window : window;
    const D = W.document;
    const out = {};
    for (const id of ids) {
      const el = D.getElementById(id);
      const r = el.getBoundingClientRect();
      out[id] = { x: r.x, y: r.y, w: r.width, h: r.height };
    }
    return out;
  }, IDS);
  const png = PNG.sync.read(await page.screenshot());
  await page.close();
  return { png, widths };
}

const original = await shot(false);
const adapted = await shot(true);
const diff = new Uint8Array(original.png.width * original.png.height * 4);
const changed = pixelmatch(original.png.data, adapted.png.data, diff, original.png.width, original.png.height, { threshold: 0.1 });
const percent = (100 * changed) / (original.png.width * original.png.height);
const near = (a, b, tolerance = 1) => Math.abs(a - b) <= tolerance;
const widthChecks = {};
for (const id of IDS) {
  widthChecks[id] = near(adapted.widths[id].w, original.widths[id].w)
    && near(adapted.widths[id].x, original.widths[id].x)
    && near(adapted.widths[id].y, original.widths[id].y);
}
// 机制本身要在原版里成立：tabular 必须比比例宽，kerning:none 必须比 kern 宽（或至少不窄）。
const mechanism = {
  tabularWider: original.widths["w-tabular"].w > original.widths["w-normal"].w + 2,
  kernNoneWider: original.widths["w-kern-none"].w >= original.widths["w-kern"].w - 0.01
};
const checks = {
  ...Object.fromEntries(Object.entries(widthChecks).map(([k, v]) => [k, v])),
  mechanismTabular: mechanism.tabularWider,
  mechanismKern: mechanism.kernNoneWider,
  pixels: percent <= PAINT_MAX * 100
};
// -webkit-text-fill-color 语义探针（行带内计数）：fillred 行必须以 #ff5a6e 为主墨色；
// hollow 行 fill 透明，只剩 #f2f7ef 描边——红色像素应近零、亮描边像素应成规模。
// 两版都测：原版不成立说明夹具失效，适配版不成立说明机制没生效。
const bandCount = (png, box, test) => {
  let n = 0;
  const x0 = Math.max(0, Math.floor(box.x)), x1 = Math.min(png.width, Math.ceil(box.x + box.w));
  const y0 = Math.max(0, Math.floor(box.y)), y1 = Math.min(png.height, Math.ceil(box.y + box.h));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const at = (y * png.width + x) * 4;
    if (test(png.data[at], png.data[at + 1], png.data[at + 2])) n += 1;
  }
  return n;
};
const isRed = (r, g, b) => r > 200 && g < 140 && b < 170;
const isBrightStroke = (r, g, b) => r > 200 && g > 200 && b > 200;
const fillProbes = {};
for (const [label, shot] of [["Original", original], ["Typora", adapted]]) {
  const redInFillred = bandCount(shot.png, shot.widths["w-fillred"], isRed);
  const redInHollow = bandCount(shot.png, shot.widths["w-hollow"], isRed);
  const strokeInHollow = bandCount(shot.png, shot.widths["w-hollow"], isBrightStroke);
  fillProbes[label.toLowerCase() + "FillRed"] = redInFillred > 150;
  fillProbes[label.toLowerCase() + "HollowNoRed"] = redInHollow < 10;
  fillProbes[label.toLowerCase() + "HollowStroke"] = strokeInHollow > 100;
}
Object.assign(checks, fillProbes);
console.log("[font] " + CASE + " · 逐项宽度对拍（原版 → typora）");
for (const id of IDS) {
  console.log("  " + id.padEnd(12) + original.widths[id].w.toFixed(1).padStart(7) + " → " + adapted.widths[id].w.toFixed(1).padStart(7) + "  " + (widthChecks[id] ? "ok" : "FAIL"));
}
console.log("  pixels  " + percent.toFixed(2) + "% / " + changed + "px");
console.log("  checks  " + Object.entries(checks).map(([key, value]) => key + "=" + (value ? "ok" : "FAIL")).join(" "));
const ok = Object.values(checks).every(Boolean);
console.log(ok ? "[font] PASS" : "[font] FAIL");
await browser.close();
server.close();
process.exit(ok ? 0 : 1);
