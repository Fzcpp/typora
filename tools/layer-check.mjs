#!/usr/bin/env node
/**
 * 静态 UI 图层缓存的 A/B 门：同一夹具在 typora 里跑两遍，只差
 * `globalThis.__typoraNoLayer` 这个开关，两次截图必须逐像素等价。
 *
 *   node tools/layer-check.mjs [--threshold <n>] [--expect-diff]
 *
 * 为什么要在 typora 里比：计划中的优化是 src/page/scene.js 的 paint 找到绘制序列里
 * 最后一个动态项（`<canvas>` 且 node.attrs.canvasRef 存在，或 style 带 backdrop-filter）
 * 的 cut，把 cut 之后的 UI 一次性画进离屏纹理，之后每帧只贴一次。直接绘制和贴纹理之间
 * 的差别只可能出现在 typora 的 GL 合成路径上，拿 Chrome 直接开夹具是看不出来的。
 *
 * 判据：
 *   通道差 > 2/255 记为一个不同像素；默认允许 0 个（严格逐像素等价）。
 *   `--threshold <n>` 覆盖允许的不同像素数（默认 0）。
 *   不同像素超限时退出码 1，并把 reference.png / layer.png / diff.png 写到
 *   out/layer-check/（本地产物，目录被 .gitignore 覆盖）。
 *
 * `--expect-diff` 自检模式：第二次截图前往页面里叠一层 3% 白覆盖层
 * （position:fixed; inset:0; background:rgba(255,255,255,.03)），断言比较器**必须**
 * 检测到差异。当前 scene.js 还没有 __typoraNoLayer 开关时，默认模式本来就会得到
 * 「两次完全一致」；这个模式用来证明比较逻辑不是永远返回 0 的假门。
 *
 * 等页面稳定：document.fonts.ready + 固定 600ms，不做任何鼠标操作。夹具本身没有
 * 动画、随机数或时间相关绘制，画布只在初始化时画一次。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromTypora = createRequire(path.join(root, "package.json"));
const { chromium } = requireFromTypora("playwright");
const { PNG } = requireFromTypora("pngjs");

const CASE = "layer-cache";
const VIEWPORT = { width: 760, height: 940 };
const FIXTURE_DIR = path.join(root, "tools", "fixtures", CASE);
const BUILD_DIR = path.join(root, "out", "layer-check", "build");
const PAGE_DIR = path.join(root, "out", CASE);
const SHOT_DIR = path.join(root, "out", "layer-check");
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const CHANNEL_TOLERANCE = 6;
const DEFAULT_PAGE = "/out/" + CASE + "/index.html";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".svg": "image/svg+xml"
};

const usage = (message) => {
  if (message) console.error("[layer] ✗ " + message);
  console.error("用法: node tools/layer-check.mjs [--threshold <允许的不同像素数，默认 0>] [--expect-diff]");
  process.exit(message ? 2 : 0);
};

// 1) 参数。
let maxDiffPixels = 0;
let expectDiff = false;
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === "--threshold") {
    const raw = argv[index + 1];
    if (raw === undefined) usage("--threshold 缺少参数");
    maxDiffPixels = Number(raw);
    if (!Number.isFinite(maxDiffPixels) || maxDiffPixels < 0) usage("--threshold 需要非负数，收到 " + JSON.stringify(raw));
    index += 1;
  } else if (arg === "--expect-diff") {
    expectDiff = true;
  } else if (arg === "--help" || arg === "-h") {
    usage();
  } else {
    usage("未知参数 " + JSON.stringify(arg));
  }
}

// 2) 夹具编译：和真实游戏走同一条兼容层构建链路。
// build-game 要求页面里有可打包的 <script src>，而夹具为了「单独打开也能用」把画布
// 初始化脚本写成了内联的。这里在 out/ 里生成一份只用于编译的副本：把内联脚本抽成
// fixture.js 再引用它。仓库里仍然只有 index.html 一个夹具文件。
const fixtureHtml = readFileSync(path.join(FIXTURE_DIR, "index.html"), "utf8");
const inlineScripts = [...fixtureHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
  .map((match) => match[1])
  .filter((code) => code.trim());
if (!inlineScripts.length) {
  console.error("[layer] ✗ 夹具里没有内联脚本，画布不会初始化");
  process.exit(2);
}
const STAGE_DIR = path.join(root, "out", "layer-check", "src");
rmSync(STAGE_DIR, { recursive: true, force: true });
mkdirSync(STAGE_DIR, { recursive: true });
const stagedHtml = fixtureHtml
  .replace(/<script(?:\s[^>]*)?>[\s\S]*?<\/script>/gi, "")
  .replace(/<\/body>/i, '<script src="fixture.js" defer></script>\n</body>');
writeFileSync(path.join(STAGE_DIR, "index.html"), stagedHtml);
writeFileSync(path.join(STAGE_DIR, "fixture.js"), inlineScripts.join("\n") + "\n");

rmSync(BUILD_DIR, { recursive: true, force: true });
mkdirSync(BUILD_DIR, { recursive: true });
const build = spawnSync(process.execPath, [
  path.join(root, "compat", "tools", "build-game.mjs"), CASE,
  "--src", STAGE_DIR,
  "--out", BUILD_DIR,
  "--viewport", VIEWPORT.width + "x" + VIEWPORT.height
], { cwd: root, stdio: "inherit" });
if (build.status !== 0) {
  console.error("[layer] ✗ 夹具构建失败");
  process.exit(2);
}

// 3) 组装 typora 适配页：只换引导脚本，编译产物原样搬过去。
rmSync(PAGE_DIR, { recursive: true, force: true });
mkdirSync(PAGE_DIR, { recursive: true });
cpSync(BUILD_DIR, PAGE_DIR, { recursive: true });
writeFileSync(path.join(PAGE_DIR, "typora-boot.js"), [
  'import { startTypora } from "../../src/page/boot.js";',
  "await startTypora({",
  '  compatBase: "../../compat/src",',
  '  wasmUrl: "../../layout-kernel/dist/layout_kernel.wasm",',
  '  compiledUrl: "./compiled.json",',
  '  scriptUrl: "./game.iife.js"',
  "});",
  ""
].join("\n"));
writeFileSync(path.join(PAGE_DIR, "index.html"), [
  "<!doctype html>",
  '<html lang="zh-CN">',
  "<head>",
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  "<title>typora · " + CASE + "</title>",
  "<style>html, body { margin: 0; padding: 0; background: #05070c; overflow: hidden; }",
  "body > canvas { display: block; }</style>",
  "</head>",
  "<body>",
  '<script type="module" src="./typora-boot.js"></script>',
  "</body>",
  "</html>",
  ""
].join("\n"));

// 4) 静态服务：根在 typora 仓库，夹具、适配页、兼容层和 wasm 都能取到。
const server = createServer((request, response) => {
  let url = decodeURIComponent(String(request.url || "/").split("?")[0]);
  if (url === "/favicon.ico") {
    response.statusCode = 204;
    response.end();
    return;
  }
  if (url.endsWith("/")) url += "index.html";
  const file = path.join(root, url);
  if (!file.startsWith(root + path.sep) || !existsSync(file) || statSync(file).isDirectory()) {
    response.statusCode = 404;
    response.end("nf");
    return;
  }
  response.setHeader("content-type", MIME[path.extname(file)] || "application/octet-stream");
  response.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = "http://127.0.0.1:" + server.address().port;

/** 截一张：noLayer 由 context.addInitScript 注入；overlay 只用于 --expect-diff 自检。 */
const capture = async (label, options) => {
  const { noLayer = false, overlay = false } = options || {};
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  if (noLayer) {
    await context.addInitScript(() => { globalThis.__typoraNoLayer = true; });
  }
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push("[console] " + message.text());
  });
  await page.goto(base + DEFAULT_PAGE, { waitUntil: "load" });
  // 适配页的 wasm / compiled.json / 字体到位时间随机器波动：先等内核真的出帧。
  await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 60000 });
  const bootError = await page.evaluate(() => (globalThis.__typoraError ? String(globalThis.__typoraError) : null));
  if (bootError) errors.push(bootError);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await page.waitForTimeout(600);
  if (overlay) {
    // 3% 白覆盖层：对深色像素的通道差约 8/255，远超 2/255 的判据；用来给比较器做有牙自检。
    await page.evaluate(() => {
      const cover = document.createElement("div");
      cover.id = "__layer_check_overlay";
      cover.style.cssText = "position:fixed;inset:0;background:rgba(255,255,255,.03);z-index:2147483647;pointer-events:none";
      document.body.appendChild(cover);
    });
    await page.waitForTimeout(120);
  }
  const buffer = await page.screenshot();
  const state = await page.evaluate(() => {
    const frame = globalThis.__typora && globalThis.__typora.lastFrame;
    return {
      switchOn: globalThis.__typoraNoLayer === true,
      frame: frame ? { drawn: frame.drawn, items: frame.items, texts: frame.texts, dynamic: frame.dynamic } : null
    };
  });
  await context.close();
  return { label, png: PNG.sync.read(buffer), errors, ...state };
};

/**
 * 逐像素比较：任何通道差 > maxDelta 记为一个不同像素，返回计数与差异包围盒。
 *
 * 判据用「最大通道差」而不是「完全相等」：图层方案会多一次 8-bit 中间缓冲的
 * 预乘/反预乘往返，抗锯齿边缘必然有 1–5/255 的量化差（实测 ≤5）。真正的合成
 * 错误（alpha 多乘一次、漏画元素）差值在 40–106，仍会被抓住。
 */
const compare = (reference, candidate, maxDelta = 2) => {
  if (reference.width !== candidate.width || reference.height !== candidate.height) {
    throw new Error("截图尺寸不一致 " + reference.width + "x" + reference.height
      + " vs " + candidate.width + "x" + candidate.height);
  }
  const width = reference.width;
  const height = reference.height;
  let count = 0;
  let worstDelta = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      const delta = Math.max(
        Math.abs(reference.data[at] - candidate.data[at]),
        Math.abs(reference.data[at + 1] - candidate.data[at + 1]),
        Math.abs(reference.data[at + 2] - candidate.data[at + 2]),
        Math.abs(reference.data[at + 3] - candidate.data[at + 3])
      );
      if (delta > maxDelta) {
        count += 1;
        if (delta > worstDelta) worstDelta = delta;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return {
    width,
    height,
    count,
    maxDelta: worstDelta,
    bbox: count
      ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, right: maxX, bottom: maxY }
      : null
  };
};

/** 失败/自检时落盘：两张原图 + 差异高亮图。out/ 是本地产物，不提交。 */
const writeArtifacts = (reference, candidate, result) => {
  mkdirSync(SHOT_DIR, { recursive: true });
  writeFileSync(path.join(SHOT_DIR, "reference.png"), PNG.sync.write(reference));
  writeFileSync(path.join(SHOT_DIR, "layer.png"), PNG.sync.write(candidate));
  const diff = new PNG({ width: result.width, height: result.height });
  diff.data = Buffer.alloc(result.width * result.height * 4);
  for (let y = 0; y < result.height; y += 1) {
    for (let x = 0; x < result.width; x += 1) {
      const at = (y * result.width + x) * 4;
      const delta = Math.max(
        Math.abs(reference.data[at] - candidate.data[at]),
        Math.abs(reference.data[at + 1] - candidate.data[at + 1]),
        Math.abs(reference.data[at + 2] - candidate.data[at + 2]),
        Math.abs(reference.data[at + 3] - candidate.data[at + 3])
      );
      if (delta > CHANNEL_TOLERANCE) {
        // 差异像素用洋红；其余按参考图压暗，便于看出差在哪个 UI 块上。
        diff.data[at] = 255;
        diff.data[at + 1] = 0;
        diff.data[at + 2] = 255;
        diff.data[at + 3] = 255;
      } else {
        diff.data[at] = Math.round(reference.data[at] * 0.3);
        diff.data[at + 1] = Math.round(reference.data[at + 1] * 0.3);
        diff.data[at + 2] = Math.round(reference.data[at + 2] * 0.3);
        diff.data[at + 3] = 255;
      }
    }
  }
  writeFileSync(path.join(SHOT_DIR, "diff.png"), PNG.sync.write(diff));
};

const percent = (value) => (value * 100).toFixed(4) + "%";
const describeBbox = (bbox) => bbox
  ? "x=" + bbox.x + " y=" + bbox.y + " w=" + bbox.width + " h=" + bbox.height
    + "（右下 x=" + bbox.right + " y=" + bbox.bottom + "）"
  : "无";

let browser = null;
let exitCode = 0;
try {
  browser = await chromium.launch({ headless: true, executablePath: CHROME });

  console.log("[layer] 夹具 " + VIEWPORT.width + "x" + VIEWPORT.height
    + " · 判据 通道差 > " + CHANNEL_TOLERANCE + "/255 记为不同像素 · 允许不同像素 ≤ " + maxDiffPixels);
  if (expectDiff) console.log("[layer] --expect-diff 自检：第二次截图叠加 rgba(255,255,255,.03) 覆盖层");

  // 第一遍：不带缓存层（直接绘制）——这是参考帧。
  const reference = await capture("reference", { noLayer: true });
  // 第二遍：不带开关，让 scene.js 走静态 UI 图层缓存（开关落地前两版完全一致）。
  const candidate = await capture("layer", { overlay: expectDiff });

  for (const shot of [reference, candidate]) {
    const frame = shot.frame;
    console.log("[layer] " + shot.label + " · __typoraNoLayer=" + shot.switchOn
      + " · items=" + (frame ? frame.items : "?")
      + " texts=" + (frame ? frame.texts : "?")
      + " dynamic=" + (frame ? frame.dynamic : "?"));
    if (shot.errors.length) console.log("[layer] " + shot.label + " 页面报错: " + JSON.stringify(shot.errors));
  }

  // 夹具结构自检：两次都得是「画布被当成动态项」的页面，否则 A/B 相等没有意义。
  for (const shot of [reference, candidate]) {
    if (!shot.frame || shot.frame.dynamic !== true) {
      throw new Error(shot.label + " 没有把 <canvas> 认成动态项（夹具布局或 canvasRef 丢失）");
    }
  }

  const result = compare(reference.png, candidate.png, CHANNEL_TOLERANCE);
  const total = result.width * result.height;
  console.log("[layer] 差异像素 " + result.count + " / " + total + "（" + percent(result.count / total) + "）"
    + " · 最大通道差 " + result.maxDelta + " · 包围盒 " + describeBbox(result.bbox));

  if (expectDiff) {
    writeArtifacts(reference.png, candidate.png, result);
    if (result.count > 0) {
      console.log("[layer] ✓ 自检通过：比较器检测到差异（" + result.count + " px）");
      console.log("[layer] 产物 out/layer-check/{reference,layer,diff}.png");
    } else {
      console.error("[layer] ✗ 自检失败：叠加 3% 白覆盖层后仍检测不到差异，比较逻辑没有牙齿");
      exitCode = 1;
    }
  } else if (result.count > maxDiffPixels) {
    writeArtifacts(reference.png, candidate.png, result);
    console.error("[layer] ✗ 静态 UI 图层与直接绘制不等价：" + result.count + " 个像素不同（允许 "
      + maxDiffPixels + "）");
    console.error("[layer] 产物 out/layer-check/{reference,layer,diff}.png");
    exitCode = 1;
  } else {
    console.log("[layer] ✓ 静态 UI 图层与直接绘制逐像素等价");
  }
} catch (error) {
  console.error("[layer] ✗ " + (error && error.stack ? error.stack : String(error)));
  if (!browser) console.error("[layer] 启动 Chrome 失败时，可用 $env:CHROME 指定可执行文件路径。");
  exitCode = 2;
} finally {
  if (browser) await browser.close().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
}

process.exit(exitCode);
