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
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { createRequire } from "node:module";
import { scanWxPrebakePackage, WX_RUNGAME_SEG_BEGIN, WX_RUNGAME_SEG_END } from "./prebake/scan-package.mjs";
import { computeEngineHash } from "./prebake/engine-hash.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromTypora = createRequire(import.meta.url);

function parseArgs(argv) {
  const config = { game: "", out: "", dist: "", remote: "", subpackage: false, minify: false, wasmBr: false, sharedThree: false, srcGame: "", prebake: false };
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out") { config.out = argv[++index] || ""; continue; }
    if (arg === "--dist") { config.dist = argv[++index] || ""; continue; }
    if (arg === "--remote") { config.remote = String(argv[++index] || "").replace(/\/+$/, ""); continue; }
    if (arg === "--subpackage") { config.subpackage = true; continue; }
    if (arg === "--minify") { config.minify = true; continue; }
    if (arg === "--wasm-br") { config.wasmBr = true; continue; }
    if (arg === "--shared-three") { config.sharedThree = true; continue; }
    if (arg === "--src-game") { config.srcGame = argv[++index] || ""; continue; }
    if (arg === "--prebake") { config.prebake = true; continue; }
    if (arg === "--no-prebake") { config.prebake = false; continue; }
    if (arg.startsWith("--")) throw new Error("[wx-build] 未知参数 " + arg);
    rest.push(arg);
  }
  config.game = rest[0] || "";
  return config;
}

const config = parseArgs(process.argv.slice(2));
if (!config.game) {
  console.error("用法: node tools/build-wx.mjs <game> [--out <web 产物目录>] [--dist <输出目录>] [--remote <cdn 前缀>] [--subpackage] [--minify] [--wasm-br] [--shared-three] [--src-game <游戏源码目录>]");
  process.exit(2);
}
// PREBAKE-1 B1b：prebake 数据严禁进主包（微信主包 4MB 上限纪律），非分包单包强开直接拒绝。
if (config.prebake && !config.subpackage) {
  console.error("[wx-build] --prebake 仅允许 --subpackage 分包构建：非分包单包会使 prebake.bin.gz 落入主包根目录，违反主包 4MB 上限纪律（prebake 数据严禁进主包）");
  process.exit(2);
}
const prebakeEngineHash = config.prebake ? computeEngineHash(root) : "";
const wxPrebakeDefine = config.prebake ? { __TYPORA_PREBAKE_ENGINE_HASH__: JSON.stringify(prebakeEngineHash) } : {};
const outDir = config.out ? path.resolve(config.out) : path.join(root, "..", "site", "typora", config.game);
const distDir = config.dist ? path.resolve(config.dist) : path.join(root, "..", "site", "wx", config.game);
if (!existsSync(path.join(outDir, "compiled.json"))) {
  console.error("[wx-build] 找不到 " + path.join(outDir, "compiled.json") + "（先构建网页适配版）");
  process.exit(2);
}

mkdirSync(distDir, { recursive: true });
const subRoot = config.subpackage ? `games/${config.game}` : "";
if (config.subpackage && config.remote) throw new Error("[wx-build] --subpackage 模式不使用远程资源（本地分包）");
if (subRoot) mkdirSync(path.join(distDir, subRoot), { recursive: true });
// 微信 WXWebAssembly 可直接实例化 .wasm.br（基础库 ≥2.14.0）；正式分包推荐开启。
const wasmAssetName = config.wasmBr ? "layout_kernel.wasm.br" : "layout_kernel.wasm";
const assetBase = config.remote || ".";
const assetUrl = (name) => {
  if (config.remote) return assetBase + "/" + name;
  // 分包模式：每款游戏的 compiled.json 与 assets 位于自己的根目录；共享 wasm 留在主包根目录只放一份。
  if (config.subpackage && name === "compiled.json.gz") return `./${subRoot}/${name}`;
  return `./${name}`;
};

/** compiled.json 词典编码：键换短码（字母前缀保序）、重复长字符串换标记对象。boot.js 的 decodeCompiled 还原。 */
function encodeCompiled(obj) {
  const keyFreq = new Map();
  const strFreq = new Map();
  const walkCount = (value) => {
    if (Array.isArray(value)) return value.forEach(walkCount);
    if (value && typeof value === 'object') {
      for (const [key, val] of Object.entries(value)) {
        keyFreq.set(key, (keyFreq.get(key) || 0) + 1);
        walkCount(val);
      }
    } else if (typeof value === 'string' && value.length >= 6) {
      strFreq.set(value, (strFreq.get(value) || 0) + 1);
    }
  };
  walkCount(obj);
  const keys = [...keyFreq.entries()].sort((a, b) => b[1] - a[1]).map(([key]) => key);
  const keyCode = new Map(keys.map((key, i) => [key, "_" + i.toString(36)]));
  const strings = [...strFreq.entries()]
    .filter(([, n]) => n >= 3)
    .sort((a, b) => b[1] * b[0].length - a[1] * a[0].length)
    .map(([text]) => text);
  const strCode = new Map(strings.map((text, i) => [text, i]));
  const mark = ["$", "$s", "$v", "$t"].find((candidate) => !keyFreq.has(candidate)) || "$x";
  const encode = (value) => {
    if (Array.isArray(value)) return value.map(encode);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, val] of Object.entries(value)) out[keyCode.get(key)] = encode(val);
      return out;
    }
    if (typeof value === 'string' && strCode.has(value)) return { [mark]: strCode.get(value) };
    return value;
  };
  return { __typora_compiled_dict__: 1, m: mark, keys, strings, data: encode(obj) };
}

/** 去掉 wasm 的 name 自定义段（调试符号，约占 9% 体积）；其余段原样保留。 */
function stripWasmNameSection(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf[0] !== 0 || buf[1] !== 0x61 || buf[2] !== 0x73 || buf[3] !== 0x6d) return buf;
  const parts = [buf.subarray(0, 8)];
  let offset = 8;
  while (offset < buf.length) {
    const start = offset;
    const id = buf[offset++];
    let size = 0;
    let shift = 0;
    while (offset < buf.length) {
      const byte = buf[offset++];
      size |= (byte & 127) << shift;
      shift += 7;
      if (!(byte & 128)) break;
    }
    const payloadStart = offset;
    let drop = false;
    if (id === 0) {
      let nameLen = 0;
      let nameShift = 0;
      let p = payloadStart;
      while (p < buf.length) {
        const byte = buf[p++];
        nameLen |= (byte & 127) << nameShift;
        nameShift += 7;
        if (!(byte & 128)) break;
      }
      if (buf.toString("utf8", p, p + nameLen) === "name") drop = true;
    }
    if (!drop) parts.push(buf.subarray(start, payloadStart + size));
    offset = payloadStart + size;
  }
  return Buffer.concat(parts);
}

// ---- 1) 打 IIFE 包（生成静态入口：游戏源码内联为 runGame）----
// 真机/模拟器实测：包内 .js 用文件系统读不到（permission denied），且 JSVM 禁用
// Function/eval，字符串执行不可行。所以不再运行时取脚本文本，而是构建期生成一个
// 临时入口，把 game.iife.js 源码原样嵌进 __runGameInner 函数体——参数即兼容层
// 作用域（命名与 compat shim 的 globals 别名表保持一致），与网页版 Function 作用域
// 执行等价，且能被模拟器 SWC 转译成普通小游戏代码。
// 微信包统一 target es2018：开发者工具关闭「将 JS 编译成 ES5」后，预览校验按
// ES2018 语法检查，ES2020 的 ?. / ?? 会报 Unexpected token；由 esbuild 在打包时
// 编译掉这部分，其余 ES2015-2018 语法保持不变。
const { build, buildSync, transformSync } = requireFromTypora("esbuild");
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
  "IntersectionObserver", "devicePixelRatio", "URLSearchParams", "HTMLCanvasElement",
  // innerWidth/innerHeight：boot 在 wx 时按实时视口注入作用域；缺了它们游戏读到
  // realm 全局（模拟器哨兵值 1），three 按 1x1 建画布会整屏黑且无报错。
  "innerWidth", "innerHeight",
  // AbortController/AbortSignal：JSVM 无此全局（盒子头开局构造即 ReferenceError），
  // wx-globals 的 shim 同时经全局与本形参两条路径注入。
  "AbortController", "AbortSignal",
  // 裸 addEventListener 三件套：boot 注入 shim 窗口版本（支持 {signal}）；
  // 不注入时落到 realm 全局，NW 宿主会对 shim AbortSignal 做品牌检查抛错。
  "addEventListener", "removeEventListener", "dispatchEvent",
  // history：wx 无此全局，boot 注入 no-op 形状（盒子头开局 replaceState 用）。
  "history",
  // Path2D：真机 JSVM 无此全局（random-dice 画图标崩溃），boot 注入原生或 shim。
  "Path2D"
];
const bundleFile = config.subpackage ? path.join(distDir, subRoot, "game.js") : path.join(distDir, "game.js");
const sharedFile = path.join(distDir, "shared", "typora.js");
const gameBodyLines = (sourceText) => [
  // async：部分游戏入口带顶层 await（如 metro-dash），内联进普通函数会语法错误；
  // boot 以 await runGame(scope) 方式调用，async 内层函数天然兼容。
  "async function __typoraRunGameInner(" + GAME_SCOPE_NAMES.join(", ") + ") {",
  ...(config.prebake ? [WX_RUNGAME_SEG_BEGIN + ";"] : []),
  sourceText != null ? sourceText : readFileSync(gameScriptPath, "utf8"),
  ...(config.prebake ? [WX_RUNGAME_SEG_END + ";"] : []),
  "}",
  "function __typoraRunGame(scope) {",
  "  return __typoraRunGameInner(" + GAME_SCOPE_NAMES.map((name) => "scope[" + JSON.stringify(name) + "]").join(", ") + ");",
  "}",
  "startWxGame({",
  "  wasmUrl: " + JSON.stringify(assetUrl(wasmAssetName)) + ",",
  "  compiledUrl: " + JSON.stringify(assetUrl("compiled.json.gz")) + ",",
  "  scriptUrl: " + JSON.stringify(assetUrl("game.iife.js")) + ",",
  "  packageRoot: " + JSON.stringify(subRoot) + ",",
  ...(config.prebake ? ["  prebakeUrl: " + JSON.stringify("./" + subRoot + "/prebake.bin.gz") + ","] : []),
  "  runGame: __typoraRunGame",
  "}).catch((error) => { console.error('[typora-wx] 启动失败', error); });"
];
const sharedThreeFile = path.join(distDir, "shared", "three.js");
const gameWrapper = (requirePath, sourceText, prelude = []) => [
  "// 由 typora/tools/build-wx.mjs 生成（游戏分包入口），不要手改。",
  "// 共享 typora runtime 位于主包，只 require 一次；本文件只含游戏源码与启动参数。",
  "const { startWxGame } = require(" + JSON.stringify(requirePath) + ");",
  ...prelude,
  ...gameBodyLines(sourceText),
  ""
].join("\n");

if (config.subpackage) {
  // 分包模式：runtime 只打一份放主包 shared/，分包入口 require 它。
  // 这样 100 款游戏不重复携带 runtime/three；每包只剩游戏代码、compiled 与本游戏资源。
  mkdirSync(path.dirname(sharedFile), { recursive: true });
  buildSync({
    entryPoints: [path.join(root, "src/page/wx-entry.js")],
    outfile: sharedFile,
    bundle: true,
    format: "cjs",
    platform: "neutral",
    target: "es2018",
    logLevel: "warning",
    legalComments: "none",
    external: ["taffy-layout"],
    minify: config.minify,
    banner: { js: banner },
    define: { "process.env.NODE_ENV": '"production"', ...wxPrebakeDefine }
  });
  let gameSourceText = null;
  let threePrelude = [];
  if (config.sharedThree) {
    // 共享 three：从游戏源码重打 bundle（three 走插件 stub 指向主包 shared/three.js），
    // 分包内不再内嵌 three 副本。前提：该游戏 three 版本与共享模块一致（当前全线 0.160.0）。
    const srcGameDir = config.srcGame ? path.resolve(config.srcGame) : path.join(root, "..", "games", config.game);
    const threeModulePath = path.join(srcGameDir, "node_modules", "three", "build", "three.module.js");
    if (!existsSync(threeModulePath)) throw new Error("[wx-build] --shared-three 找不到 three 模块: " + threeModulePath);
    const srcDir = path.join(srcGameDir, "src");
    const addonSpecs = new Set();
    const scanDir = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) scanDir(full);
        else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
          const text = readFileSync(full, "utf8");
          for (const match of text.matchAll(/(?:from\s+|import\s+)['"](three(?:\/[^'"]*)?)['"]/g)) {
            if (match[1] !== "three") addonSpecs.add(match[1]);
          }
        }
      }
    };
    scanDir(srcDir);
    const entryFile = ["main.ts", "main.tsx", "main.js", "main.jsx", "index.ts", "index.tsx", "index.js", "index.jsx"]
      .map((name) => path.join(srcDir, name)).find((candidate) => existsSync(candidate));
    if (!entryFile) throw new Error("[wx-build] --shared-three 找不到游戏入口（src/main.* 或 src/index.*）: " + srcDir);
    const genThreeDir = path.join(root, "out");
    mkdirSync(genThreeDir, { recursive: true });
    const relImport = (target) => {
      const rel = path.relative(genThreeDir, target).split(path.sep).join("/");
      return rel.startsWith(".") ? rel : "./" + rel;
    };
    const addonFiles = new Map();
    const threeEntry = path.join(genThreeDir, ".wx-three-entry.js");
    writeFileSync(threeEntry, [
      `export * from ${JSON.stringify(relImport(threeModulePath))};`,
      ...[...addonSpecs].map((spec) => {
        const addonPath = path.join(srcGameDir, "node_modules", "three", ...spec.slice("three/".length).split("/"));
        addonFiles.set(spec, addonPath);
        return `export * from ${JSON.stringify(relImport(addonPath))};`;
      }),
      ""
    ].join("\n"), "utf8");
    await build({
      entryPoints: [threeEntry],
      outfile: sharedThreeFile,
      bundle: true,
      format: "cjs",
      platform: "browser",
      target: "es2018",
      minify: config.minify,
      logLevel: "warning",
      legalComments: "none"
    });
    try { unlinkSync(threeEntry); } catch { /* 临时文件残留不挡构建 */ }
    const addonExportNames = (file) => {
      if (!existsSync(file)) return [];
      const text = readFileSync(file, "utf8");
      const names = new Set();
      for (const match of text.matchAll(/export\s*\{([^}]+)\}/g)) {
        for (const part of match[1].split(",")) {
          const item = part.trim().replace(/\/\/.*$/, "").trim();
          if (!item) continue;
          names.add(item.split(/\s+as\s+/).pop().trim());
        }
      }
      for (const match of text.matchAll(/export\s+(?:class|function|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
      return [...names].filter((name) => name !== "default");
    };
    const stubContents = (spec) => {
      if (spec === "three") return "module.exports = globalThis.__typoraSharedThree;";
      const props = addonExportNames(addonFiles.get(spec) || "").map((name) => `${name}: T.${name}`).join(", ");
      return `const T = globalThis.__typoraSharedThree; module.exports = {${props}};`;
    };
    const sharedThreePlugin = {
      name: "typora-shared-three",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^three(\/.*)?$/ }, (args) => ({ path: args.path, namespace: "typora-shared-three" }));
        pluginBuild.onLoad({ filter: /.*/, namespace: "typora-shared-three" }, (args) => ({ contents: stubContents(args.path), loader: "js" }));
      }
    };
    const gameBundleTmp = path.join(genThreeDir, ".wx-game-bundle.js");
    await build({
      entryPoints: [entryFile],
      outfile: gameBundleTmp,
      bundle: true,
      // esm 保留顶层 await（metro-dash）；内联进 async 函数后由 wrapper 的 es2018 transform 收尾
      format: "esm",
      platform: "browser",
      target: "esnext",
      minify: false,
      logLevel: "warning",
      legalComments: "none",
      plugins: [sharedThreePlugin]
    });
    gameSourceText = readFileSync(gameBundleTmp, "utf8");
    try { unlinkSync(gameBundleTmp); } catch { /* 临时文件残留不挡构建 */ }
    threePrelude = ["globalThis.__typoraSharedThree = require(\"../../shared/three.js\");"];
  }
  const wrapperText = gameWrapper("../../shared/typora.js", gameSourceText, threePrelude);
  writeFileSync(bundleFile, config.minify
    ? transformSync(wrapperText, { minify: true, target: "es2018", legalComments: "none" }).code + "\n"
    : wrapperText, "utf8");
} else {
  const genDir = path.join(root, "out");
  mkdirSync(genDir, { recursive: true });
  const genEntry = path.join(genDir, ".wx-entry-gen.js");
  writeFileSync(genEntry, [
    "// 由 typora/tools/build-wx.mjs 生成的临时入口，构建后即删除。",
    'import { startWxGame } from "../src/page/wx-entry.js";',
    ...gameBodyLines(),
    ""
  ].join("\n"), "utf8");
  try {
    buildSync({
      entryPoints: [genEntry],
      outfile: bundleFile,
      bundle: true,
      // 小游戏没有 ESM：打成 IIFE，生成的入口自己调用 startWxGame。
      format: "iife",
      platform: "neutral",
      target: "es2018",
      logLevel: "warning",
      legalComments: "none",
      // 兼容层里可选的 taffy 后端是运行时 try/catch 的动态 import，保持外部引用。
      external: ["taffy-layout"],
      minify: config.minify,
      banner: { js: banner },
      define: { "process.env.NODE_ENV": '"production"', ...wxPrebakeDefine }
    });
  } finally {
    try { unlinkSync(genEntry); } catch { /* 生成文件残留只是本地产物 */ }
  }
}

// ---- 2) 复制资源 ----
// game.iife.js 不再单独打进包：源码已静态内联进 game.js（见上方生成入口）。
// 分包模式：compiled.json 归游戏分包；layout_kernel.wasm 是 100 款共用的主包单例。
const assets = [
  ["compiled.json", config.subpackage ? path.join(subRoot, "compiled.json.gz") : "compiled.json.gz"],
  ["../layout_kernel.wasm", wasmAssetName]
];
for (const [from, to] of assets) {
  const source = path.join(outDir, from);
  if (!existsSync(source)) {
    console.warn("[wx-build] 缺少 " + source + "（跳过）");
    continue;
  }
  if (config.remote) continue; // 旧单包模式：资源留在远端，不打进包
  const target = path.join(distDir, to);
  mkdirSync(path.dirname(target), { recursive: true });
  if (path.basename(to) === "compiled.json.gz") {
    // 网页产物是带缩进的 JSON；进包做词典编码（键短码 + 重复字符串表）再 gzip 一层，
    // boot.js 用内置 inflate 解压后走 decodeCompiled。网页版仍读明文 compiled.json。
    const encodedText = JSON.stringify(encodeCompiled(JSON.parse(readFileSync(source, "utf8"))));
    writeFileSync(target, gzipSync(Buffer.from(encodedText, "utf8"), { level: 9 }));
  } else if (to.endsWith(".wasm") || to.endsWith(".wasm.br")) {
    const wasm = stripWasmNameSection(readFileSync(source));
    // 打包时间可接受：Brotli 11 预压缩，运行时由 WXWebAssembly 原生解压实例化。
    writeFileSync(target, to.endsWith(".wasm.br")
      ? brotliCompressSync(wasm, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } })
      : wasm);
  } else {
    copyFileSync(source, target);
  }
}

// ---- 2.5) 游戏静态资源（图片/音频/关卡数据）----
// 网页版的 assets/ 同时是游戏的运行时资源目录；小游戏里也要能按相对路径读到。
// 压缩工作流（docs 4.20）：与 build-collection 一致，assets 可压缩类型 gzip 入包，
// 运行时由 wx-globals 的 fetch 透明解压；已压缩格式（PNG/JPG/MP3/WebP）保持原样。
const COMPRESSIBLE_ASSET = /\.(glb|gltf|json|bin|svg|txt)$/i;
function copyDir(from, to) {
  if (!existsSync(from)) return;
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(source, target);
    else if (COMPRESSIBLE_ASSET.test(entry.name)) writeFileSync(target + ".gz", gzipSync(readFileSync(source), { level: 9 }));
    else copyFileSync(source, target);
  }
}
copyDir(path.join(outDir, "assets"), path.join(distDir, subRoot || ".", "assets"));
// 运行时数据目录（switch-lab 的 data/report.json 等）：与集合构建一致，存在才拷。
if (existsSync(path.join(outDir, "data"))) copyDir(path.join(outDir, "data"), path.join(distDir, subRoot || ".", "data"));

// ---- 2.6) 分包模式根启动器 ----
// 主包只负责触发分包加载；分包根目录的 game.js 会在 loadSubpackage 成功时自动执行。
if (config.subpackage) {
  writeFileSync(path.join(distDir, "game.js"), [
    "// 由 typora/tools/build-wx.mjs 生成（主包启动器），不要手改。",
    "(function () {",
    "  var subpackageName = " + JSON.stringify(config.game) + ";",
    "  if (typeof wx === 'undefined' || typeof wx.loadSubpackage !== 'function') {",
    "    console.error('[typora] 当前环境不支持 wx.loadSubpackage');",
    "    return;",
    "  }",
    "  console.log('[typora] 加载分包 ' + subpackageName);",
    "  var task = wx.loadSubpackage({",
    "    name: subpackageName,",
    "    success: function () { console.log('[typora] 分包加载完成 ' + subpackageName); },",
    "    fail: function (error) { console.error('[typora] 分包加载失败 ' + subpackageName, error); }",
    "  });",
    "  if (task && typeof task.onProgressUpdate === 'function') {",
    "    task.onProgressUpdate(function (res) {",
    "      if (res && res.progress >= 100) console.log('[typora] 分包下载完成 ' + subpackageName);",
    "    });",
    "  }",
    "})();",
    ""
  ].join("\n"), "utf8");
  // 微信官方深度保护配置（Level 3）：正式发布时由开发者工具插件/CLI 读取执行；
  // 密钥文件 id_rsa.conf 不进包、不进仓库，见 docs/WX-MINIGAME.md 4.16。
  writeFileSync(path.join(distDir, "code.fortify.config.json"), JSON.stringify({
    watermark: { name: "水印保护", files: [`${subRoot}/game.js`] },
    obfuscation: {
      name: "代码混淆",
      tasks: [{ level: 3, files: [`${subRoot}/game.js`, "shared/typora.js"] }]
    }
  }, null, 2) + "\n", "utf8");
}

// ---- 3) 配置 ----
const gameConfig = {
  deviceOrientation: "portrait",
  showStatusBar: false,
  networkTimeout: { request: 20000 }
};
if (config.subpackage) {
  gameConfig.subpackages = [{ name: config.game, root: `${subRoot}/` }];
}
writeFileSync(path.join(distDir, "game.json"), JSON.stringify(gameConfig, null, 2) + "\n", "utf8");

writeFileSync(path.join(distDir, "project.config.json"), JSON.stringify({
  description: "typora 适配版 · " + config.game,
  appid: "touristappid",
  projectname: "typora-" + config.game,
  setting: { urlCheck: false, es6: true, minified: false }
}, null, 2) + "\n", "utf8");

// PREBAKE-1 B1b：分包 prebake.bin.gz 生成（gzip level 9）+ 零进包/主包落位扫描硬门（off 时整段不执行）
if (config.prebake) {
  try {
    const { runPrebake } = await import("./prebake/run-prebake.mjs");
    const pbTarget = path.join(distDir, subRoot, "prebake.bin.gz");
    const pb = await runPrebake({
      game: config.game,
      webOutDir: outDir,
      out: pbTarget,
      gzip: true,
      engineHash: prebakeEngineHash,
    });
    if (pb.prebakeRequestsDuringCollection !== 0) throw new Error("采集期意外请求 prebake.json");
    const scan = scanWxPrebakePackage(distDir);
    if (!scan.ok) {
      console.error("[wx-build] prebake 扫描/主包落位硬门失败: " + JSON.stringify({ hits: scan.hits.slice(0, 5), placementErrors: scan.placementErrors }));
      process.exit(1);
    }
    console.log("[wx-build] prebake.bin.gz entries=" + pb.entries + " onDiskGzip=" + pb.onDiskBytes + "B nonExemptHits=" + scan.hitCount + " exemptSegHits=" + scan.exemptSegmentHits);
  } catch (error) {
    console.error("[wx-build] prebake 失败（硬失败拒绝静默出包）: " + (error && error.stack ? error.stack : error));
    process.exit(1);
  }
}

const kb = (file) => Math.round(statSync(file).size / 1024);
const dirKb = (dir) => {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? dirKb(full) : statSync(full).size;
  }
  return Math.round(total / 1024);
};
console.log("[wx-build] " + config.game + " → " + distDir);
console.log("  game.js   " + kb(bundleFile) + " KB");
for (const [, to] of assets) {
  const file = path.join(distDir, to);
  if (existsSync(file)) console.log("  " + to.padEnd(28) + kb(file) + " KB");
}
if (config.subpackage) {
  const mainKb = kb(path.join(distDir, "game.js")) + kb(sharedFile) + (existsSync(sharedThreeFile) ? kb(sharedThreeFile) : 0) + kb(path.join(distDir, wasmAssetName)) + kb(path.join(distDir, "game.json"));
  console.log("  main      " + mainKb + " KB (launcher + shared runtime/wasm)");
  console.log("  subpackage" + dirKb(path.join(distDir, subRoot)) + " KB (" + subRoot + ")");
  console.log("  mode      subpackage (no remote assets)");
} else {
  console.log("  remote    " + (config.remote || "(资源打进包)"));
}
