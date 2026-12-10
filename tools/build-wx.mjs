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
 *   game.iife.js         游戏自己的 bundle（包内读取，和网页版同一份）
 *   layout_kernel.wasm   Rust 布局内核
 *
 * 资源都打进代码包，由 `wx-globals` 的 fetch 优先走 getFileSystemManager 读取；
 * 包放不下时（超过小游戏 20MB 主包上限）把它们挪到 CDN，改传 `--remote <baseUrl>`。
 */
import { existsSync, mkdirSync, copyFileSync, readFileSync, readdirSync, writeFileSync, statSync } from "node:fs";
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

// ---- 1) 打 IIFE 包 ----
const { buildSync } = requireFromTypora("esbuild");
const entry = path.join(root, "src", "page", "wx-entry.js");
const banner = [
  "// 由 typora/tools/build-wx.mjs 生成（微信小游戏），不要手改。",
  "// 入口在文件末尾调用 startWxGame()。"
].join("\n");
// 注意：format=iife + globalName 会把导出包进一个变量，footer 在包外，
// 必须通过 globalName 访问入口。
const footer = [
  "__typoraWx.startWxGame({",
  "  wasmUrl: " + JSON.stringify(assetUrl("layout_kernel.wasm")) + ",",
  "  compiledUrl: " + JSON.stringify(assetUrl("compiled.json")) + ",",
  "  scriptUrl: " + JSON.stringify(assetUrl("game.iife.js")) + "",
  "}).catch((error) => { console.error('[typora-wx] 启动失败', error); });"
].join("\n");

const bundleFile = path.join(distDir, "game.js");
buildSync({
  entryPoints: [entry],
  outfile: bundleFile,
  bundle: true,
  // 小游戏没有 ESM：打成 IIFE，脚本末尾自己调用入口。
  format: "iife",
  globalName: "__typoraWx",
  platform: "neutral",
  target: "es2020",
  logLevel: "warning",
  legalComments: "none",
  // 兼容层里可选的 taffy 后端是运行时 try/catch 的动态 import，保持外部引用。
  external: ["taffy-layout"],
  banner: { js: banner },
  footer: { js: footer },
  define: { "process.env.NODE_ENV": '"production"' }
});

// ---- 2) 复制资源 ----
const assets = [
  ["compiled.json", "compiled.json"],
  ["game.iife.js", "game.iife.js"],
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
