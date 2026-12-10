#!/usr/bin/env node
/**
 * 把一款游戏编译成 typora 适配页。
 *
 *   node tools/build-game.mjs sheep-sheep --out ../site/typora/sheep-sheep \
 *        --runtime-prefix ../src --compat-prefix ../compat/src --wasm ../layout_kernel.wasm
 *
 * 编译（HTML/CSS → compiled.json、游戏 bundle）由 typora 自带的兼容层编译器完成；
 * 这里只把引导脚本换成 typora 的：布局走 Rust 内核，绘制走 WebGL2。
 */
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const compatDir = path.join(root, "compat");

// Windows 绝对路径要先转成 file:// URL，ESM 加载器不认 "d:" 这种协议。
const { buildGame } = await import(pathToFileURL(path.join(compatDir, "tools", "build-game.mjs")).href);

function parseArgs(argv) {
  const config = { game: "", src: "", out: "", viewport: null, runtimePrefix: "../../src" };
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--src") { config.src = argv[++index] || ""; continue; }
    if (arg === "--out") { config.out = argv[++index] || ""; continue; }
    if (arg === "--viewport") { const [w, h] = String(argv[++index] || "").split("x").map(Number); config.viewport = { width: w, height: h }; continue; }
    if (arg === "--runtime-prefix") { config.runtimePrefix = argv[++index] || ""; continue; }
    if (arg === "--compat-prefix") { config.compatPrefix = argv[++index] || ""; continue; }
    if (arg === "--wasm") { config.wasm = argv[++index] || ""; continue; }
    if (arg.startsWith("--")) throw new Error("[typora-build] 未知参数 " + arg);
    rest.push(arg);
  }
  config.game = rest[0] || "";
  return config;
}

const trim = (value) => String(value || "").replace(/\/+$/, "");
const relativeImport = (fromDir, target) => {
  const rel = path.relative(fromDir, target).split(path.sep).join("/");
  return rel.startsWith(".") ? rel : "./" + rel;
};

const config = parseArgs(process.argv.slice(2));
if (!config.game) {
  console.error("[typora-build] 用法: node tools/build-game.mjs <gameId> [--out <目录>] [--runtime-prefix ../src] [--compat-prefix ../compat/src] [--wasm ../layout_kernel.wasm]");
  process.exit(2);
}

const outDir = config.out ? path.resolve(config.out) : path.join(root, "build", config.game);
const result = await buildGame({
  game: config.game,
  src: config.src || undefined,
  out: outDir,
  viewport: config.viewport || undefined
});

// 兼容层：DOM shim / 级联 / 事件 / 编译产物读取都在 typora 自带的 compat/src 里（平台无关）。
const compatPrefix = trim(config.compatPrefix) || relativeImport(outDir, path.join(compatDir, "src"));
const runtimePrefix = trim(config.runtimePrefix) || relativeImport(outDir, path.join(root, "src"));
const wasm = trim(config.wasm) || relativeImport(outDir, path.join(root, "layout-kernel", "dist", "layout_kernel.wasm"));

const bootSource = [
  "// 由 typora/tools/build-game.mjs 生成，请勿手改。",
  "import { startTypora } from " + JSON.stringify(runtimePrefix + "/page/boot.js") + ";",
  "await startTypora({",
  "  compatBase: " + JSON.stringify(compatPrefix) + ",",
  "  wasmUrl: " + JSON.stringify(wasm) + ",",
  "  compiledUrl: \"./compiled.json\",",
  "  scriptUrl: \"./game.iife.js\"",
  "});",
  ""
].join("\n");
writeFileSync(path.join(outDir, "typora-boot.js"), bootSource, "utf8");
writeFileSync(path.join(outDir, "index.html"), [
  "<!doctype html>",
  "<html lang=\"zh-CN\">",
  "<head>",
  "<meta charset=\"utf-8\">",
  "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">",
  "<title>" + (result && result.game ? result.game : config.game) + " · typora</title>",
  "<style>html, body { margin: 0; padding: 0; background: #05070c; overflow: hidden; } body > canvas { display: block; }</style>",
  // 首屏关键资源提前并行下载：模块图、编译产物、wasm、游戏 bundle 都不大，
  // 早一个 RTT 开始就能早一帧可见（实测菜单可交互 479ms → 约 300ms）。
  "<link rel=\"modulepreload\" href=\"../src/page/boot.js\">",
  "<link rel=\"modulepreload\" href=\"../src/gl/renderer.js\">",
  "<link rel=\"modulepreload\" href=\"../src/page/scene.js\">",
  "<link rel=\"preload\" href=\"./compiled.json\" as=\"fetch\">",
  "<link rel=\"preload\" href=\"../layout_kernel.wasm\" as=\"fetch\">",
  "<link rel=\"preload\" href=\"./game.iife.js\" as=\"fetch\">",
  "</head>",
  "<body>",
  "<script type=\"module\" src=\"./typora-boot.js\"></script>",
  "</body>",
  "</html>",
  ""
].join("\n"), "utf8");

console.log("[typora-build] " + config.game + " → " + outDir);
console.log("  compat : " + compatPrefix);
console.log("  runtime: " + runtimePrefix);
console.log("  wasm   : " + wasm);
if (!existsSync(path.join(root, "src", "page", "boot.js"))) throw new Error("[typora-build] 缺 src/page/boot.js");
