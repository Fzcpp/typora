#!/usr/bin/env node
/**
 * 页面路径门：菜单 → 玩法说明 → 返回，逐像素比较原版与 typora 的返回帧。
 *
 *   node tools/screen-cycle.mjs [--game sheep-sheep]
 *
 * 静态判定集只拍初始帧，看不到「hidden → 再显示」。这条路径曾让菜单文字
 * 在返回后全部消失（node.lines 恢复但文字计划缓存键没变），盒/边框/徽标
 * 都还在，像素差 2.43%。本门用同样的按钮序列把那类回归挡住。
 */
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const site = process.env.TYPORA_TEST_SITE ? path.resolve(process.env.TYPORA_TEST_SITE) : path.resolve(root, "..", "site");
const requireFromTypora = createRequire(path.join(root, "package.json"));
const { chromium } = requireFromTypora("playwright");
const { PNG } = requireFromTypora("pngjs");
const pixelmatch = requireFromTypora("pixelmatch");

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const at = argv.indexOf(name);
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback;
};
const game = argOf("--game", "sheep-sheep");
const maxPercent = Number(argOf("--max", "1"));
const width = Number(argOf("--width", "1000"));
const height = Number(argOf("--height", "900"));
const originalEntry = ["game.html", "index.html"].find((name) => existsSync(path.join(site, "games", game, name)));
if (!originalEntry || !existsSync(path.join(site, "typora", game, "compiled.json"))) {
  console.error("[screen] 缺少原版或适配版产物，先 npm run build");
  process.exit(2);
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm", ".png": "image/png", ".glb": "model/gltf-binary",
  ".mp3": "audio/mpeg", ".svg": "image/svg+xml"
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

async function cycle(label, url, typora) {
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error && error.message ? error.message : error)));
  await page.goto("http://127.0.0.1:" + port + url, { waitUntil: "load" });
  await page.waitForFunction((useTypora) => {
    const W = useTypora ? globalThis.__typora?.dom?.window : globalThis;
    return Boolean(W && W.__sheep);
  }, typora, { timeout: 60000 });
  await page.waitForTimeout(1000);

  const clickText = async (pattern) => {
    const point = await page.evaluate(({ label: which, pattern: source }) => {
      const W = which === "typora" ? globalThis.__typora.dom.window : window;
      const button = [...W.document.querySelectorAll("button")]
        .find((el) => new RegExp(source).test(el.textContent || ""));
      if (!button) return null;
      const rect = button.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }, { label, pattern });
    if (!point) throw new Error("找不到按钮: " + pattern);
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(700);
  };

  await clickText("玩法说明");
  const helpTexts = typora ? await page.evaluate(() => globalThis.__typora.lastFrame.texts) : null;
  await clickText("^返回$");
  await page.waitForTimeout(500);
  const shot = PNG.sync.read(await page.screenshot());
  const texts = typora ? await page.evaluate(() => globalThis.__typora.lastFrame.texts) : null;
  await page.close();
  return { shot, texts, helpTexts, errors };
}

let ok = true;
try {
  const original = await cycle("original", "/games/" + game + "/" + originalEntry, false);
  const adapted = await cycle("typora", "/typora/" + game + "/index.html", true);
  if (original.shot.width !== adapted.shot.width || original.shot.height !== adapted.shot.height) {
    console.error("[screen] 截图尺寸不一致: " + original.shot.width + "x" + original.shot.height
      + " vs " + adapted.shot.width + "x" + adapted.shot.height);
    ok = false;
  } else {
    const need = original.shot.width * original.shot.height * 4;
    if (original.shot.data.length !== need || adapted.shot.data.length !== need) {
      console.error("[screen] PNG 通道不一致: " + original.shot.data.length + " / " + adapted.shot.data.length + "，期望 " + need);
      ok = false;
    } else {
    const diff = new Uint8Array(original.shot.width * original.shot.height * 4);
    const changed = pixelmatch(original.shot.data, adapted.shot.data, diff, original.shot.width, original.shot.height, { threshold: 0.1 });
    const percent = (100 * changed) / (original.shot.width * original.shot.height);
    console.log("[screen] " + game + " · 玩法说明→返回 · 差异像素 " + percent.toFixed(2) + "% / " + changed + " · 阈值 " + maxPercent + "%");
    console.log("[screen] 文字节点 " + adapted.helpTexts + " → " + adapted.texts + "（隐藏项留在计划里属预期）");
    if (percent > maxPercent) ok = false;
    }
  }
  const errors = [...original.errors, ...adapted.errors];
  if (errors.length) {
    console.log("[screen] errors " + errors.slice(0, 3).join(" | "));
    ok = false;
  }
} finally {
  await browser.close();
  server.close();
}
console.log(ok ? "[screen] PASS" : "[screen] FAIL");
process.exit(ok ? 0 : 1);

