#!/usr/bin/env node
/**
 * 页面路径的悬浮门：真实鼠标移到按钮上，适配版必须和 Chrome 一样变。
 *
 *   node tools/hover-check.mjs
 *
 * 判定集（tools/conformance-typora.mjs）测不到这条：它没有鼠标，运行时表的样式与
 * transform 矩阵都取自 Chrome 的计算样式，出图走 render-golden 而不是页面路径。
 * 这里跑的是真页面——boot + DOM shim + 事件层 + GL2 绘制——所以「类挂上了但画面没变」
 * 这类问题只有它能看见。
 *
 * 夹具：tools/fixtures/hover-state。两个目标：
 *   #target  位移 2px + 背景 + 阴影（级联层叠顺序）
 *   #mover   位移 80px（页面路径的 transform 绘制；2px 会被像素阈值吞掉）
 * 判据：空闲帧与 Chrome 一致（≤0.5%）、每个目标悬停后适配版**像素必须变**、悬停帧与
 * Chrome 一致（≤0.5%）、移开后回到空闲帧（≤0.5%）。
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

const CASE = "hover-state";
const TARGETS = ["#target", "#mover", "#rebuild"];
// 点击后节点自我重建：光标不动时必须重新命中新节点，而不是留在旧节点上。
const CLICK_TARGETS = new Set(["#rebuild"]);
const VIEWPORT = { width: 800, height: 600 };
const PAINT_MAX = 0.005;
const fixtureDir = path.join(root, "tools", "fixtures", CASE);
const buildDir = path.join(root, "out", "hover-check", "build");
const pageDir = path.join(root, "out", CASE);
const shotDir = path.join(root, "out", "hover-check");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".svg": "image/svg+xml"
};

// 1) 夹具编译：走本仓库兼容层的构建工具，产物与真实游戏同一条链路。
rmSync(buildDir, { recursive: true, force: true });
mkdirSync(buildDir, { recursive: true });
const build = spawnSync(process.execPath, [
  path.join(root, "compat", "tools", "build-game.mjs"), CASE,
  "--src", fixtureDir,
  "--out", buildDir,
  "--viewport", VIEWPORT.width + "x" + VIEWPORT.height
], { cwd: root, stdio: "inherit" });
if (build.status !== 0) {
  console.error("[hover] 夹具构建失败");
  process.exit(2);
}
// build-game 只打包带 src 的脚本；夹具里「点击后重建」的内联脚本要原样追加到
// 适配版 bundle，才能保证原版 / 适配版跑的是同一份逻辑（而不是门里注入的替身）。
const fixtureHtml = readFileSync(path.join(fixtureDir, "index.html"), "utf8");
const inlineScripts = [...fixtureHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
  .map((match) => match[1])
  .filter((code) => code.trim());
if (inlineScripts.length) {
  appendFileSync(path.join(buildDir, "game.iife.js"), "\n" + inlineScripts.join("\n") + "\n");
}

// 2) 组装 typora 页面：只换引导脚本，产物原样搬过去。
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
  "<style>html, body { margin: 0; padding: 0; background: #05070c; overflow: hidden; }",
  "body > canvas { display: block; }</style>",
  "</head>",
  "<body>",
  '<script type="module" src="./typora-boot.js"></script>',
  "</body>",
  "</html>",
  ""
].join("\n"));

// 3) 静态服务：根在本仓库，夹具、适配页、兼容层和 wasm 都能取到。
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
const base = "http://127.0.0.1:" + port;

const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {})
});

const read = (buffer) => PNG.sync.read(buffer);
const differ = (a, b) => pixelmatch(a.data, b.data, null, a.width, a.height, { threshold: 0.1 });
const ratio = (a, b) => differ(a, b) / (a.width * a.height);
const percent = (value) => (value * 100).toFixed(2) + "%";

const capture = async (label, url, adapted) => {
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(base + url, { waitUntil: "load" });
  if (adapted) {
    await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 60000 });
  }
  await page.waitForTimeout(800);
  await page.mouse.move(2, 2);
  await page.waitForTimeout(400);
  const idle = read(await page.screenshot());
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(path.join(shotDir, label + "-idle.png"), PNG.sync.write(idle));

  const frames = {};
  for (const selector of TARGETS) {
    const target = await page.evaluate(({ selector, adapted }) => {
      if (adapted) {
        const app = globalThis.__typora;
        const rect = app.dom.document.querySelector(selector).getBoundingClientRect();
        const canvas = app.canvas.getBoundingClientRect();
        return { x: canvas.left + rect.left + rect.width / 2, y: canvas.top + rect.top + rect.height / 2 };
      }
      const rect = document.querySelector(selector).getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }, { selector, adapted });

    await page.mouse.move(target.x, target.y, { steps: 8 });
    await page.waitForTimeout(500);
    const hover = read(await page.screenshot());
    const hovered = await page.evaluate(({ selector, adapted }) => {
      if (adapted) {
        const app = globalThis.__typora;
        const el = app.dom.document.querySelector(selector);
        return { className: el.className, hovered: app.input.getHovered() === el };
      }
      const style = getComputedStyle(document.querySelector(selector));
      return { className: document.querySelector(selector).className, transform: style.transform, boxShadow: style.boxShadow };
    }, { selector, adapted });

    await page.mouse.move(2, 2);
    await page.waitForTimeout(400);
    const back = read(await page.screenshot());

    const name = selector.replace("#", "");
    writeFileSync(path.join(shotDir, label + "-" + name + "-hover.png"), PNG.sync.write(hover));
    writeFileSync(path.join(shotDir, label + "-" + name + "-back.png"), PNG.sync.write(back));
    const frame = { hover, back, hovered };

    if (CLICK_TARGETS.has(selector)) {
      // 记住点击前的节点：重建后 getHovered() 必须指向新节点，不能是脱树的旧节点。
      await page.evaluate(({ selector, adapted }) => {
        globalThis.__hoverBefore = adapted
          ? globalThis.__typora.dom.document.querySelector(selector)
          : document.querySelector(selector);
      }, { selector, adapted });
      // 鼠标停在原地（不再 move）：Chrome 会因为 DOM 换新元素重新求值 :hover。
      await page.mouse.click(target.x, target.y);
      await page.waitForTimeout(500);
      frame.click = read(await page.screenshot());
      frame.clicked = await page.evaluate(({ selector, adapted }) => {
        if (adapted) {
          const app = globalThis.__typora;
          const el = app.dom.document.querySelector(selector);
          return {
            className: el.className,
            hovered: app.input.getHovered() === el,
            replaced: globalThis.__hoverBefore !== el
          };
        }
        const el = document.querySelector(selector);
        const style = getComputedStyle(el);
        return {
          className: el.className,
          transform: style.transform,
          replaced: globalThis.__hoverBefore !== el
        };
      }, { selector, adapted });
      writeFileSync(path.join(shotDir, label + "-" + name + "-click.png"), PNG.sync.write(frame.click));
    }
    frames[selector] = frame;
  }
  await page.close();
  return { idle, frames, errors };
};

const reference = await capture("reference", "/tools/fixtures/" + CASE + "/index.html", false);
const adapted = await capture("adapted", "/out/" + CASE + "/index.html", true);

await browser.close();
await new Promise((resolve) => server.close(resolve));

const failures = [];
const idleRatio = ratio(adapted.idle, reference.idle);
console.log("[hover] 空闲帧差 " + percent(idleRatio));
if (!(idleRatio <= PAINT_MAX)) failures.push("空闲帧与 Chrome 不一致 " + percent(idleRatio));

for (const selector of TARGETS) {
  const mine = adapted.frames[selector];
  const theirs = reference.frames[selector];
  const changedPixels = differ(adapted.idle, mine.hover);
  const hoverRatio = ratio(mine.hover, theirs.hover);
  const backRatio = ratio(mine.back, adapted.idle);
  console.log("[hover] " + selector + " · 悬停变化 " + changedPixels + " px · 悬停帧差 " + percent(hoverRatio)
    + " · 还原差 " + percent(backRatio));
  console.log("[hover] " + selector + " 适配版 " + JSON.stringify(mine.hovered) + " · 原版 " + JSON.stringify(theirs.hovered));
  if (!(changedPixels > 0)) failures.push(selector + " 悬停后适配版像素没变（hover 无反应）");
  if (!(hoverRatio <= PAINT_MAX)) failures.push(selector + " 悬停帧与 Chrome 不一致 " + percent(hoverRatio));
  if (!(backRatio <= PAINT_MAX)) failures.push(selector + " 移开后没回到空闲帧 " + percent(backRatio));

  if (CLICK_TARGETS.has(selector)) {
    const clickRatio = ratio(mine.click, theirs.click);
    console.log("[hover] " + selector + " · 点击重建帧差 " + percent(clickRatio)
      + " · 适配版 " + JSON.stringify(mine.clicked) + " · 原版 " + JSON.stringify(theirs.clicked));
    if (!(clickRatio <= PAINT_MAX)) failures.push(selector + " 点击重建后 hover 帧与 Chrome 不一致 " + percent(clickRatio));
    if (!mine.clicked.replaced) failures.push(selector + " 点击后节点没有被重建");
    if (!mine.clicked.hovered) failures.push(selector + " 点击重建后 getHovered() 没指向新节点");
    if (!/\bhover\b/.test(mine.clicked.className)) failures.push(selector + " 点击重建后新节点没有 hover 类");
  }
}

if (adapted.errors.length) console.log("[hover] 页面报错: " + JSON.stringify(adapted.errors));

if (failures.length) {
  for (const line of failures) console.error("[hover] ✗ " + line);
  process.exit(1);
}
console.log("[hover] ✓ 悬浮与 Chrome 一致");
