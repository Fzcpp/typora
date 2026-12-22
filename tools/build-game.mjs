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
import { copyFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GAMES_ROOT } from "../compat/tools/paths.mjs";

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
    if (arg === "--prebake") { config.prebake = true; continue; }
    if (arg === "--no-prebake") { config.prebake = false; continue; }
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

// PREBAKE-1 B1 可选预烘开关：显式 --prebake（或环境变量 TYPORA_PREBAKE=1）或游戏 lowpoly.json 的 typoraPrebake===true。
// 默认不传时完全走原路径：不跑额外 Chrome、不产 prebake.json、typora-boot.js / index.html 与基线逐字节一致。
function readLowpolyPrebakeFlag(gameId) {
  try {
    const f = path.join(GAMES_ROOT, gameId, "lowpoly.json");
    if (!existsSync(f)) return false;
    const j = JSON.parse(readFileSync(f, "utf8"));
    return j && j.typoraPrebake === true;
  } catch { return false; }
}
const lowpolyPrebake = readLowpolyPrebakeFlag(config.game);
const envPrebake = process.env.TYPORA_PREBAKE;
const prebakeEnabled = config.prebake === true || envPrebake === "1" || (config.prebake !== false && envPrebake !== "0" && lowpolyPrebake);
let prebakeEngineHash = "";
if (prebakeEnabled) {
  const { computeEngineHash } = await import("./prebake/engine-hash.mjs");
  prebakeEngineHash = computeEngineHash(root);
}

const outDir = config.out ? path.resolve(config.out) : path.join(root, "build", config.game);
const result = await buildGame({
  game: config.game,
  src: config.src || undefined,
  out: outDir,
  viewport: config.viewport || undefined
});

// 预热清单是可选优化：只有 tools/warm-manifests/<game>.json 存在才复制并启用请求，
// 其余游戏向 boot 显式传 warmManifestUrl: null（不发请求，避免 404 console error）。
const warmManifestSource = path.join(root, "tools", "warm-manifests", config.game + ".json");
const hasWarmManifest = existsSync(warmManifestSource);
const warmManifestUrl = hasWarmManifest ? "./warm-manifest.json" : null;
if (hasWarmManifest) copyFileSync(warmManifestSource, path.join(outDir, "warm-manifest.json"));

// 兼容层：DOM shim / 级联 / 事件 / 编译产物读取都在 typora 自带的 compat/src 里（平台无关）。
const compatPrefix = trim(config.compatPrefix) || relativeImport(outDir, path.join(compatDir, "src"));
const runtimePrefix = trim(config.runtimePrefix) || relativeImport(outDir, path.join(root, "src"));
const wasm = trim(config.wasm) || relativeImport(outDir, path.join(root, "layout-kernel", "dist", "layout_kernel.wasm"));

const prebakeBootGlobals = prebakeEnabled
  ? ["globalThis.__typoraPrebakeUrl = \"./prebake.json\";", "globalThis.__typoraPrebakeEngineHash = " + JSON.stringify(prebakeEngineHash) + ";"]
  : [];
const bootSource = [
  "// 由 typora/tools/build-game.mjs 生成，请勿手改。",
  ...prebakeBootGlobals,
  "import { startTypora } from " + JSON.stringify(runtimePrefix + "/page/boot.js") + ";",
  "await startTypora({",
  "  compatBase: " + JSON.stringify(compatPrefix) + ",",
  "  wasmUrl: " + JSON.stringify(wasm) + ",",
  "  compiledUrl: \"./compiled.json\",",
  "  scriptUrl: \"./game.iife.js\",",
  "  warmManifestUrl: " + JSON.stringify(warmManifestUrl),
  "});",
  ""
].join("\n");
// ---- 打包：把运行时与兼容层各合成一个 ESM bundle ----
// 页面原先要按模块图发二十多个请求（每个都是 RTT + 解析）。首屏可交互里
// 这部分占一百多毫秒，合成两个文件后可压到 2 个请求。
// 用 esbuild（typora 的 devDependency），失败时回退到未打包路径，构建不因此中断。
const requireFromTypora = createRequire(import.meta.url);
let bundled = false;
try {
  const { buildSync } = requireFromTypora("esbuild");
  const compatEntry = path.join(outDir, ".compat-entry.js");
  writeFileSync(compatEntry, [
    'export { boot } from ' + JSON.stringify(path.join(compatDir, "src", "boot.js").replace(/\\/g, "/")) + ';',
    'export { createBrowserPlatform } from ' + JSON.stringify(path.join(compatDir, "src", "platform", "browser.js").replace(/\\/g, "/")) + ';',
    'export { registerBackend, setDefaultBackend, layout } from ' + JSON.stringify(path.join(compatDir, "src", "layout", "index.js").replace(/\\/g, "/")) + ';',
    'export { setLayoutHost } from ' + JSON.stringify(path.join(compatDir, "src", "ui", "layout-host.js").replace(/\\/g, "/")) + ';',
    'export { isDirty } from ' + JSON.stringify(path.join(compatDir, "src", "ui", "painter.js").replace(/\\/g, "/")) + ';',
    'export { layoutStyleOf, baseLayoutStyleOf, firstLineStyleOf, clearLayoutSources, layoutVersion, layoutPlan, setTextWidthHook, takePaintSources, peekPaintSources, clearDirtyNodes, rootFontSizeOf, resolvedFontPxOf, mediaViewportOf, TreeMutationObserver, takeInvalidations, pendingInvalidationCount, recordViewportInvalidation } from ' + JSON.stringify(path.join(compatDir, "src", "ui", "tree.js").replace(/\\/g, "/")) + ';',
    'export { createInput } from ' + JSON.stringify(path.join(compatDir, "src", "ui", "events.js").replace(/\\/g, "/")) + ';',
    'export { transformMatrix, transformOrigin } from ' + JSON.stringify(path.join(compatDir, "src", "css", "transform.js").replace(/\\/g, "/")) + ';',
    'export { tickAnimations } from ' + JSON.stringify(path.join(compatDir, "src", "ui", "animation.js").replace(/\\/g, "/")) + ';',
    ""
  ].join("\n"), "utf8");
  for (const [entry, outfile] of [
    [path.join(root, "src", "page", "boot.js"), path.join(outDir, "typora-runtime.js")],
    [compatEntry, path.join(outDir, "typora-compat.js")]
  ]) {
    const esbuildOptions = {
      entryPoints: [entry],
      outfile,
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      logLevel: "silent",
      legalComments: "none",
      // 兼容层里有一个可选的 `await import('taffy-layout')` 兜底后端（运行时 try/catch），
      // 让它保持动态 import、不参与打包。
      external: ["taffy-layout"]
    };
    if (prebakeEnabled) esbuildOptions.define = { __TYPORA_PREBAKE_ENGINE_HASH__: JSON.stringify(prebakeEngineHash) };
    buildSync(esbuildOptions);
  }
  unlinkSync(compatEntry);
  bundled = true;
} catch (error) {
  try { unlinkSync(path.join(outDir, ".compat-entry.js")); } catch { /* 已经删掉 */ }
  const reasons = (error && error.errors || []).map((item) => item.text).join("; ");
  console.warn("[typora-build] bundle 跳过：" + (reasons || (error && error.message ? error.message : error)));
}

if (bundled) {
  const bundledBoot = [
    "// 由 typora/tools/build-game.mjs 生成（打包版），不要手改。",
    ...prebakeBootGlobals,
    "import { startTypora } from \"./typora-runtime.js\";",
    "await startTypora({",
    "  compatBase: " + JSON.stringify(compatPrefix) + ",",
    "  compatBundle: \"./typora-compat.js\",",
    "  wasmUrl: " + JSON.stringify(wasm) + ",",
    "  compiledUrl: \"./compiled.json\",",
    "  scriptUrl: \"./game.iife.js\",",
    "  warmManifestUrl: " + JSON.stringify(warmManifestUrl),
    "});",
    ""
  ].join("\n");
  writeFileSync(path.join(outDir, "typora-boot.js"), bundledBoot, "utf8");
} else {
  writeFileSync(path.join(outDir, "typora-boot.js"), bootSource, "utf8");
}
writeFileSync(path.join(outDir, "index.html"), [
  "<!doctype html>",
  "<html lang=\"zh-CN\">",
  "<head>",
  "<meta charset=\"utf-8\">",
  "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">",
  "<title>" + (result && result.game ? result.game : config.game) + " · typora</title>",
  "<style>html, body { margin: 0; padding: 0; background: #05070c; overflow: hidden; } body > canvas { display: block; }</style>",
  // 首屏关键资源提前并行下载：编译产物、wasm、游戏 bundle 都不大，
  // 早一个 RTT 开始就能早一帧可见。打包后不再需要 modulepreload 源码模块
  // （那会白白多下载两百多 KB 的 src/）。
  ...(bundled ? [] : [
    "<link rel=\"modulepreload\" href=\"../src/page/boot.js\">",
    "<link rel=\"modulepreload\" href=\"../src/gl/renderer.js\">",
    "<link rel=\"modulepreload\" href=\"../src/page/scene.js\">"
  ]),
  "<link rel=\"preload\" href=\"./compiled.json\" as=\"fetch\" crossorigin=\"anonymous\">",
  "<link rel=\"preload\" href=\"../layout_kernel.wasm\" as=\"fetch\" crossorigin=\"anonymous\">",
  "<link rel=\"preload\" href=\"./game.iife.js\" as=\"fetch\" crossorigin=\"anonymous\">",
  "</head>",
  "<body>",
  "<script type=\"module\" src=\"./typora-boot.js\"></script>",
  "</body>",
  "</html>",
  ""
].join("\n"), "utf8");

// PREBAKE-1 B1 打包钩子：开启时产出 site/typora/<id>/prebake.json（与 warm-manifest 同级）并跑 Editor 零进包扫描硬门。
if (prebakeEnabled) {
  try {
    const { runPrebake } = await import("./prebake/run-prebake.mjs");
    const { scanPrebakePackage } = await import("./prebake/scan-package.mjs");
    let bakedVp = null;
    try { bakedVp = JSON.parse(readFileSync(path.join(outDir, "compiled.json"), "utf8")).viewport || null; } catch { bakedVp = null; }
    const vpW = config.viewport && config.viewport.width > 0 ? config.viewport.width : (bakedVp && bakedVp.width > 0 ? bakedVp.width : 800);
    const vpH = config.viewport && config.viewport.height > 0 ? config.viewport.height : (bakedVp && bakedVp.height > 0 ? bakedVp.height : 997);
    const pb = await runPrebake({
      game: config.game,
      webOutDir: outDir,
      viewport: vpW + "x" + vpH,
      engineHash: prebakeEngineHash,
    });
    if (pb.prebakeRequestsDuringCollection !== 0) throw new Error("[typora-build] 采集期意外发起 prebake.json 请求");
    const scan = scanPrebakePackage(outDir);
    if (!scan.ok) throw new Error("[typora-build] Editor 特征进包扫描失败: " + JSON.stringify(scan.hits.slice(0, 5)));
    if (!existsSync(path.join(outDir, "prebake.json"))) throw new Error("[typora-build] prebake.json 未生成");
    console.log("[typora-build] prebake entries=" + pb.entries + " raw=" + pb.rawBytes + "B gzip=" + pb.gzipBytes + "B br=" + pb.brotliBytes + "B");
  } catch (error) {
    console.error("[typora-build] prebake 失败（硬失败拒绝静默回退出包）:", error && error.message ? error.message : error);
    process.exit(1);
  }
}
console.log("[typora-build] " + config.game + " → " + outDir);
console.log("  compat : " + compatPrefix);
console.log("  runtime: " + runtimePrefix);
console.log("  wasm   : " + wasm);
if (!existsSync(path.join(root, "src", "page", "boot.js"))) throw new Error("[typora-build] 缺 src/page/boot.js");
