#!/usr/bin/env node
/**
 * 把一个已构建好的 typora 适配版打包成**微信小游戏**工程：
 *
 *   node tools/build-wx.mjs sheep-sheep --out ../site/typora/sheep-sheep --dist ../site/wx/sheep-sheep
 *
 * 产物：
 *   game.js              运行时 + 兼容层的 IIFE 包（小游戏入口）
 *   game.json            小游戏配置
 *   project.config.json  开发者工具工程配置
 *   compiled.json        布局/样式编译产物（包内读取）
 *   game.iife.js         游戏源码（构建期静态内联进 game.js，不单独进包）
 *   layout_kernel.wasm   Rust 布局内核
 *
 * 资源都打进代码包，由 `wx-globals` 的 fetch 优先走 getFileSystemManager 读取；
 * 包放不下时（超过小游戏 20MB 主包上限）把它们挪到 CDN，改传 `--remote <baseUrl>`。
 */
import { existsSync, mkdirSync, copyFileSync, readFileSync, readdirSync, unlinkSync, writeFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromTypora = createRequire(import.meta.url);

function parseArgs(argv) {
  const config = { game: "", out: "", dist: "", remote: "" };
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out") { config.out = argv[++index] || ""; continue; }
    if (arg === "--dist") { config.dist = argv[++index] || ""; continue; }
    if (arg === "--remote") { config.remote = String(argv[++index] || "").replace(/\/+$/, ""); continue; }
    if (arg.startsWith("--")) throw new Error("[wx-build] 未知参数 " + arg);
    rest.push(arg);
  }
  config.game = rest[0] || "";
  return config;
}

const config = parseArgs(process.argv.slice(2));
if (!config.game) {
  console.error("用法: node tools/build-wx.mjs <game> [--out <web 产物目录>] [--dist <输出目录>] [--remote <cdn 前缀>]");
  process.exit(2);
}
const outDir = config.out ? path.resolve(config.out) : path.join(root, "..", "site", "typora", config.game);
const distDir = config.dist ? path.resolve(config.dist) : path.join(root, "..", "site", "wx", config.game);
if (!existsSync(path.join(outDir, "compiled.json"))) {
  console.error("[wx-build] 找不到 " + path.join(outDir, "compiled.json") + "（先构建网页适配版）");
  process.exit(2);
}

mkdirSync(distDir, { recursive: true });
const assetBase = config.remote || ".";
const assetUrl = (name) => (config.remote ? assetBase + "/" + name : "./" + name);

// ---- 1) 打 IIFE 包（生成静态入口：游戏源码内联为 runGame）----
// 真机/模拟器实测：包内 .js 用文件系统读不到（permission denied），且 JSVM 禁用
// Function/eval，字符串执行不可行。所以不再运行时取脚本文本，而是构建期生成一个
// 临时入口，把 game.iife.js 源码原样嵌进 __runGameInner 函数体——参数即兼容层
// 作用域（命名与 compat shim 的 globals 别名表保持一致），与网页版 Function 作用域
// 执行等价，且能被模拟器 SWC 转译成普通小游戏代码。
const { buildSync } = requireFromTypora("esbuild");
const banner = [
  "// 由 typora/tools/build-wx.mjs 生成（微信小游戏），不要手改。",
  "// 游戏源码已静态内联为 runGame（真机 JSVM 无 Function/eval）。"
].join("\n");
const gameScriptPath = path.join(outDir, "game.iife.js");
if (!existsSync(gameScriptPath)) {
  console.error("[wx-build] 找不到 " + gameScriptPath + "（先构建网页适配版）");
  process.exit(2);
}
const GAME_SCOPE_NAMES = [
  "document", "window", "location", "navigator", "localStorage", "sessionStorage",
  "requestAnimationFrame", "cancelAnimationFrame", "requestIdleCallback", "cancelIdleCallback",
  "matchMedia", "getComputedStyle", "Image", "Audio", "AudioContext", "webkitAudioContext",
  "CustomEvent", "Event", "KeyboardEvent", "MouseEvent", "PointerEvent", "TouchEvent",
  "FocusEvent", "MessageEvent", "HTMLElement", "Element", "Node", "ResizeObserver",
  "IntersectionObserver", "devicePixelRatio", "URLSearchParams", "HTMLCanvasElement"
];
const genDir = path.join(root, "out");
mkdirSync(genDir, { recursive: true });
const genEntry = path.join(genDir, ".wx-entry-gen.js");
writeFileSync(genEntry, [
  "// 由 typora/tools/build-wx.mjs 生成的临时入口，构建后即删除。",
  'import { startWxGame } from "../src/page/wx-entry.js";',
  "function __typoraRunGameInner(" + GAME_SCOPE_NAMES.join(", ") + ") {",
  readFileSync(gameScriptPath, "utf8"),
  "}",
  "function __typoraRunGame(scope) {",
  "  return __typoraRunGameInner(" + GAME_SCOPE_NAMES.map((name) => "scope[" + JSON.stringify(name) + "]").join(", ") + ");",
  "}",
  "startWxGame({",
  "  wasmUrl: " + JSON.stringify(assetUrl("layout_kernel.wasm")) + ",",
  "  compiledUrl: " + JSON.stringify(assetUrl("compiled.json")) + ",",
  "  scriptUrl: " + JSON.stringify(assetUrl("game.iife.js")) + ",",
  "  runGame: __typoraRunGame",
  "}).catch((error) => { console.error('[typora-wx] 启动失败', error); });",
  ""
].join("\n"), "utf8");

const bundleFile = path.join(distDir, "game.js");
try {
  buildSync({
    entryPoints: [genEntry],
    outfile: bundleFile,
    bundle: true,
    // 小游戏没有 ESM：打成 IIFE，生成的入口自己调用 startWxGame。
    format: "iife",
    platform: "neutral",
    target: "es2020",
    logLevel: "warning",
    legalComments: "none",
    // 兼容层里可选的 taffy 后端是运行时 try/catch 的动态 import，保持外部引用。
    external: ["taffy-layout"],
    banner: { js: banner },
    define: { "process.env.NODE_ENV": '"production"' }
  });
} finally {
  try { unlinkSync(genEntry); } catch { /* 生成文件残留只是本地产物 */ }
}

// ---- 2) 复制资源 ----
// game.iife.js 不再单独打进包：源码已静态内联进 game.js（见上方生成入口）。
const assets = [
  ["compiled.json", "compiled.json"],
  ["../layout_kernel.wasm", "layout_kernel.wasm"]
];
for (const [from, to] of assets) {
  const source = path.join(outDir, from);
  if (!existsSync(source)) {
    console.warn("[wx-build] 缺少 " + source + "（跳过）");
    continue;
  }
  if (config.remote) continue; // 资源留在 CDN，不打进包
  copyFileSync(source, path.join(distDir, to));
}

// ---- 2.5) 游戏静态资源（图片/音频/关卡数据）----
// 网页版的 assets/ 同时是游戏的运行时资源目录；小游戏里也要能按相对路径读到。
function copyDir(from, to) {
  if (!existsSync(from)) return;
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(source, target);
    else copyFileSync(source, target);
  }
}
copyDir(path.join(outDir, "assets"), path.join(distDir, "assets"));

// ---- 3) 配置 ----
writeFileSync(path.join(distDir, "game.json"), JSON.stringify({
  deviceOrientation: "portrait",
  showStatusBar: false,
  networkTimeout: { request: 20000 }
}, null, 2) + "\n", "utf8");

writeFileSync(path.join(distDir, "project.config.json"), JSON.stringify({
  description: "typora 适配版 · " + config.game,
  appid: "touristappid",
  projectname: "typora-" + config.game,
  setting: { urlCheck: false, es6: true, minified: false }
}, null, 2) + "\n", "utf8");

const kb = (file) => Math.round(statSync(file).size / 1024);
console.log("[wx-build] " + config.game + " → " + distDir);
console.log("  game.js   " + kb(bundleFile) + " KB");
for (const [, to] of assets) {
  const file = path.join(distDir, to);
  if (existsSync(file)) console.log("  " + to.padEnd(20) + kb(file) + " KB");
}
console.log("  remote    " + (config.remote || "(资源打进包)"));
