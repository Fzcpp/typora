#!/usr/bin/env node
/**
 * 把多款 typora 适配版游戏打成一个微信小游戏集合（N 合 1）：
 * 主包只有根启动器（大厅）+ 共享 runtime/three/wasm 单例；每款游戏一个普通分包，
 * 分包内只放本游戏代码、词典+gzip 的 compiled 与本游戏 assets。不走 CDN。
 *
 *   node tools/build-collection.mjs --games sheep-sheep,brick-breaker \
 *     --dist out/wx-collection
 *
 * 默认开启正式压缩组合：JS minify、wasm Brotli(.br)、共享 three。
 * --no-minify / --no-wasm-br / --no-shared-three 可逐项关闭。
 * 游戏源码只读：本脚本只读 games/<id>/src 与 site/typora/<id> 网页产物。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, copyFileSync, writeFileSync, rmSync, statSync } from "node:fs";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { createRequire } from "node:module";
import { scanWxPrebakePackage, WX_RUNGAME_SEG_BEGIN, WX_RUNGAME_SEG_END } from "./prebake/scan-package.mjs";
import { computeEngineHash } from "./prebake/engine-hash.mjs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromTypora = createRequire(import.meta.url);
const { build, buildSync, transformSync } = requireFromTypora("esbuild");

function parseArgs(argv) {
  const config = { games: "", dist: "", minify: true, wasmBr: true, sharedThree: true, siteBundleGames: "", prebake: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--games") config.games = argv[++i] || "";
    else if (arg === "--dist") config.dist = argv[++i] || "";
    else if (arg === "--minify") config.minify = true;
    else if (arg === "--no-minify") config.minify = false;
    else if (arg === "--wasm-br") config.wasmBr = true;
    else if (arg === "--no-wasm-br") config.wasmBr = false;
    else if (arg === "--shared-three") config.sharedThree = true;
    else if (arg === "--no-shared-three") config.sharedThree = false;
    else if (arg === "--site-bundle-games") config.siteBundleGames = argv[++i] || "";
    else if (arg === "--prebake") config.prebake = true;
    else if (arg === "--no-prebake") config.prebake = false;
    else if (arg.startsWith("--")) throw new Error("[collection] 未知参数 " + arg);
  }
  return config;
}

const config = parseArgs(process.argv.slice(2));
// switch-lab 是适配层测试工程而非正式游戏，默认不进正式集合（--games 显式指定时仍可构建）。
const COLLECTION_EXCLUDE = new Set(["switch-lab"]);
const gamesRoot = path.join(root, "..", "games");
const webRoot = path.join(root, "..", "site", "typora");
const distDir = config.dist ? path.resolve(config.dist) : path.join(root, "out", "wx-collection");
const gameIds = (config.games
  ? config.games.split(",").map((s) => s.trim()).filter(Boolean)
  : readdirSync(gamesRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort())
  // 显式 --games 指定时不排除（单测单个分包仍可），默认全量构建排除非正式游戏。
  .filter((id) => !!config.games || !COLLECTION_EXCLUDE.has(id));
if (!gameIds.length) { console.error("[collection] 没有游戏"); process.exit(2); }

const banner = [
  "// 由 typora/tools/build-collection.mjs 生成，不要手改。",
  "// 共享 typora runtime 位于主包 shared/typora.js；JSVM 无 Function/eval，游戏代码构建期静态内联。"
].join("\n");
const GAME_SCOPE_NAMES = [
  "document", "window", "location", "navigator", "localStorage", "sessionStorage",
  "requestAnimationFrame", "cancelAnimationFrame", "requestIdleCallback", "cancelIdleCallback",
  "matchMedia", "getComputedStyle", "Image", "Audio", "AudioContext", "webkitAudioContext",
  "CustomEvent", "Event", "KeyboardEvent", "MouseEvent", "PointerEvent", "TouchEvent",
  "FocusEvent", "MessageEvent", "HTMLElement", "Element", "Node", "ResizeObserver",
  "IntersectionObserver", "devicePixelRatio", "URLSearchParams", "HTMLCanvasElement",
  // 与 build-wx.mjs 保持一致：boot 在 wx 时按实时视口注入 innerWidth/innerHeight。
  "innerWidth", "innerHeight",
  // 与 build-wx.mjs 保持一致：AbortController/AbortSignal shim（JSVM 无此全局）。
  "AbortController", "AbortSignal",
  // 与 build-wx.mjs 保持一致：裸 addEventListener 三件套注入 shim 窗口（支持 {signal}）。
  "addEventListener", "removeEventListener", "dispatchEvent",
  // 与 build-wx.mjs 保持一致：history no-op 形状（wx 无此全局）。
  "history",
  // 与 build-wx.mjs 保持一致：Path2D（原生或 wx-globals shim，JSVM 无此全局）。
  "Path2D"
];
const wasmAssetName = config.wasmBr ? "layout_kernel.wasm.br" : "layout_kernel.wasm";

/** compiled.json 词典编码（与 build-wx.mjs 同格式，boot.js decodeCompiled 还原）。 */
function encodeCompiled(obj) {
  const keyFreq = new Map();
  const strFreq = new Map();
  const walkCount = (value) => {
    if (Array.isArray(value)) return value.forEach(walkCount);
    if (value && typeof value === 'object') {
      for (const [key, val] of Object.entries(value)) { keyFreq.set(key, (keyFreq.get(key) || 0) + 1); walkCount(val); }
    } else if (typeof value === 'string' && value.length >= 6) {
      strFreq.set(value, (strFreq.get(value) || 0) + 1);
    }
  };
  walkCount(obj);
  const keys = [...keyFreq.entries()].sort((a, b) => b[1] - a[1]).map(([key]) => key);
  const keyCode = new Map(keys.map((key, i) => [key, "_" + i.toString(36)]));
  const strings = [...strFreq.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] * b[0].length - a[1] * a[0].length).map(([t]) => t);
  const strCode = new Map(strings.map((text, i) => [text, i]));
  const mark = ["$", "$s", "$v", "$t"].find((c) => !keyFreq.has(c)) || "$x";
  const encode = (value) => {
    if (Array.isArray(value)) return value.map(encode);
    if (value && typeof value === 'object') { const out = {}; for (const [k, v] of Object.entries(value)) out[keyCode.get(k)] = encode(v); return out; }
    if (typeof value === 'string' && strCode.has(value)) return { [mark]: strCode.get(value) };
    return value;
  };
  return { __typora_compiled_dict__: 1, m: mark, keys, strings, data: encode(obj) };
}

/** 去掉 wasm 的 name 自定义段（与 build-wx.mjs 同逻辑）。 */
function stripWasmNameSection(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf[0] !== 0 || buf[1] !== 0x61 || buf[2] !== 0x73 || buf[3] !== 0x6d) return buf;
  const parts = [buf.subarray(0, 8)];
  let offset = 8;
  while (offset < buf.length) {
    const start = offset;
    const id = buf[offset++];
    let size = 0; let shift = 0;
    while (offset < buf.length) { const byte = buf[offset++]; size |= (byte & 127) << shift; shift += 7; if (!(byte & 128)) break; }
    const payloadStart = offset;
    let drop = false;
    if (id === 0) {
      let nameLen = 0; let nameShift = 0; let p = payloadStart;
      while (p < buf.length) { const byte = buf[p++]; nameLen |= (byte & 127) << nameShift; nameShift += 7; if (!(byte & 128)) break; }
      if (buf.toString("utf8", p, p + nameLen) === "name") drop = true;
    }
    if (!drop) parts.push(buf.subarray(start, payloadStart + size));
    offset = payloadStart + size;
  }
  return Buffer.concat(parts);
}

function threeVersionOf(gameDir) {
  const pkgPath = path.join(gameDir, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    return (pkg.devDependencies && pkg.devDependencies.three) || (pkg.dependencies && pkg.dependencies.three) || null;
  } catch { return null; }
}

function scanGameSource(gameDir) {
  const srcDir = path.join(gameDir, "src");
  const result = { entryFile: null, usesThree: false, addonSpecs: new Set(), preludeScripts: [] };
  const candidates = ["main.ts", "main.tsx", "main.js", "main.jsx", "index.ts", "index.tsx", "index.js", "index.jsx", path.join("demo", "gameDemo.ts")];
  for (const name of candidates) { const p = path.join(srcDir, name); if (existsSync(p)) { result.entryFile = p; break; } }
  // boxhead 的入口是 src/demo/gameDemo.ts（非标准 main.*），UI 是独立经典脚本：
  // ui/*.js 按 game.html 顺序先执行并挂 window.BH，demo 再取用。共享重打时必须把
  // 它们作为前置 side-effect imports 一起打进同一个 bundle，否则菜单逻辑整块缺失。
  if (result.entryFile && result.entryFile.endsWith(path.join("demo", "gameDemo.ts"))) {
    for (const rel of ["ui/core.js", "ui/audio.js", "ui/menu.js", "ui/hud.js", "ui/touch-controls.js"]) {
      const p = path.join(gameDir, rel);
      if (existsSync(p)) result.preludeScripts.push(p);
    }
  }
  if (!existsSync(srcDir)) return result;
  const scanDir = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) scanDir(full);
      else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
        const text = readFileSync(full, "utf8");
        for (const match of text.matchAll(/(?:from\s+|import\s+)['"](three(?:\/[^'"]*)?)['"]/g)) {
          result.usesThree = true;
          if (match[1] !== "three") result.addonSpecs.add(match[1]);
        }
      }
    }
  };
  scanDir(srcDir);
  return result;
}

function addonExportNames(file) {
  if (!file || !existsSync(file)) return [];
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
  return [...names].filter((n) => n !== "default");
}

function copyDirRecursive(from, to) {
  if (!existsSync(from)) return 0;
  mkdirSync(to, { recursive: true });
  let total = 0;
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) total += copyDirRecursive(source, target);
    else { copyFileSync(source, target); total += statSync(source).size; }
  }
  return total;
}

// 压缩工作流（docs 4.20）：assets 里的可压缩类型一律 gzip 入包（只存 .gz），
// 运行时由 wx-globals 的 fetch 透明解压，游戏仍按原路径请求。
// PNG/JPG/MP3/WebP 等已压缩格式、以及走原生图片/音频直读路径的资源保持原样。
const COMPRESSIBLE_ASSET = /\.(glb|gltf|json|bin|svg|txt)$/i;
function copyAssetsCompressed(from, to) {
  if (!existsSync(from)) return 0;
  mkdirSync(to, { recursive: true });
  let total = 0;
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) total += copyAssetsCompressed(source, target);
    else if (COMPRESSIBLE_ASSET.test(entry.name)) {
      writeFileSync(target + ".gz", gzipSync(readFileSync(source), { level: 9 }));
      total += statSync(target + ".gz").size;
    } else { copyFileSync(source, target); total += statSync(source).size; }
  }
  return total;
}

function dirBytes(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? dirBytes(full) : statSync(full).size;
  }
  return total;
}

const kb = (bytes) => Math.round(bytes / 1024) + " KB";

// ---- 收集每款游戏信息 ----
const games = [];
for (const id of gameIds) {
  const gameDir = path.join(gamesRoot, id);
  const webDir = path.join(webRoot, id);
  if (!existsSync(path.join(webDir, "compiled.json"))) {
    console.warn(`[collection] ${id}: 缺少网页产物 ${webDir}/compiled.json，跳过`);
    continue;
  }
  const compiled = JSON.parse(readFileSync(path.join(webDir, "compiled.json"), "utf8"));
  const scan = scanGameSource(gameDir);
  games.push({
    id,
    gameDir,
    webDir,
    title: (compiled.html && compiled.html.title) || compiled.title || compiled.game || id,
    scan,
    threeVersion: threeVersionOf(gameDir),
    sharedThree: false
  });
}
if (!games.length) { console.error("[collection] 没有可用游戏（先跑 tools/build-game.mjs 生成网页产物）"); process.exit(2); }

// three 版本一致性：共享 three 只接受与首款 three 游戏相同的版本
const threeGames = games.filter((g) => g.scan.usesThree);
const sharedVersion = threeGames.length ? (threeGames[0].threeVersion || "0.160.0") : null;
const siteBundleGames = new Set(config.siteBundleGames.split(",").map((s) => s.trim()).filter(Boolean));
for (const g of threeGames) {
  g.sharedThree = config.sharedThree && !!g.scan.entryFile && (g.threeVersion || "0.160.0") === sharedVersion && !siteBundleGames.has(g.id);
}
const anySharedThree = games.some((g) => g.sharedThree);
console.log("[collection] games: " + games.map((g) => `${g.id}${g.sharedThree ? "(three-shared)" : ""}`).join(", "));

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });
mkdirSync(path.join(distDir, "shared"), { recursive: true });
for (const g of games) mkdirSync(path.join(distDir, "games", g.id), { recursive: true });
const genDir = path.join(root, "out");
mkdirSync(genDir, { recursive: true });

// ---- 主包共享 runtime（单例） ----
const prebakeEngineHash = config.prebake ? computeEngineHash(root) : "";
const wxPrebakeDefine = config.prebake ? { __TYPORA_PREBAKE_ENGINE_HASH__: JSON.stringify(prebakeEngineHash) } : {};
const sharedFile = path.join(distDir, "shared", "typora.js");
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

// ---- 主包共享 three（单例） ----
const sharedThreeFile = path.join(distDir, "shared", "three.js");
const addonFilesBySpec = new Map(); // spec -> 绝对路径（取首款 three 游戏的 node_modules）
if (anySharedThree) {
  const baseGame = threeGames.find((g) => g.sharedThree);
  const threeModulePath = path.join(baseGame.gameDir, "node_modules", "three", "build", "three.module.js");
  if (!existsSync(threeModulePath)) throw new Error("[collection] 找不到 three 模块: " + threeModulePath);
  const allAddons = new Set();
  for (const g of games) if (g.sharedThree) for (const spec of g.scan.addonSpecs) allAddons.add(spec);
  const relImport = (target) => {
    const rel = path.relative(genDir, target).split(path.sep).join("/");
    return rel.startsWith(".") ? rel : "./" + rel;
  };
  const threeEntry = path.join(genDir, ".wx-collection-three-entry.js");
  writeFileSync(threeEntry, [
    `export * from ${JSON.stringify(relImport(threeModulePath))};`,
    ...[...allAddons].map((spec) => {
      // three 的包 exports 把 three/addons/* 映射到 examples/jsm/*，按实际文件路径解析
      const rest = spec.slice("three/".length).split("/");
      const addonPath = rest[0] === "addons"
        ? path.join(baseGame.gameDir, "node_modules", "three", "examples", "jsm", ...rest.slice(1))
        : path.join(baseGame.gameDir, "node_modules", "three", ...rest);
      addonFilesBySpec.set(spec, addonPath);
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
  try { rmSync(threeEntry); } catch { /* 临时文件残留不挡构建 */ }
}

async function buildGameBundleFromSource(g) {
  const stubContents = (spec) => {
    if (spec === "three") return "module.exports = globalThis.__typoraSharedThree;";
    const names = addonExportNames(addonFilesBySpec.get(spec) || "");
    const props = names.map((n) => `${n}: T.${n}`).join(", ");
    return `const T = globalThis.__typoraSharedThree; module.exports = {${props}};`;
  };
  const plugin = {
    name: "typora-shared-three",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^three(\/.*)?$/ }, (args) => ({ path: args.path, namespace: "typora-shared-three" }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "typora-shared-three" }, (args) => ({ contents: stubContents(args.path), loader: "js" }));
    }
  };
  const tmp = path.join(genDir, ".wx-collection-game-bundle.js");
  let entryPoint = g.scan.entryFile;
  let generatedEntry = null;
  if (g.scan.preludeScripts && g.scan.preludeScripts.length) {
    generatedEntry = path.join(g.gameDir, ".wx-shared-entry.js");
    const relOf = (p) => "./" + path.relative(g.gameDir, p).split(path.sep).join("/");
    const lines = [
      ...g.scan.preludeScripts.map((p) => `import ${JSON.stringify(relOf(p))};`),
      `import ${JSON.stringify(relOf(g.scan.entryFile))};`
    ];
    writeFileSync(generatedEntry, lines.join("\n") + "\n", "utf8");
    entryPoint = generatedEntry;
  }
  try {
  await build({
    entryPoints: [entryPoint],
    outfile: tmp,
    bundle: true,
    // esm 保留顶层 await（metro-dash）；内联进 async 函数后由 wrapper 的 es2018 transform 收尾
    format: "esm",
    platform: "browser",
    target: "esnext",
    minify: false,
    logLevel: "warning",
    legalComments: "none",
    plugins: [plugin]
  });
  } finally {
    if (generatedEntry) { try { rmSync(generatedEntry); } catch { /* 临时入口残留不挡构建 */ } }
  }
  const text = readFileSync(tmp, "utf8");
  try { rmSync(tmp); } catch { /* 临时文件残留不挡构建 */ }
  return text;
}


// ---- 预热清单（方案 B）：仓内 tools/warm-manifests/<id>.json 存在才 gzip 入分包并让该款在
// 微信端拿到真实清单；请求路径保持 ./warm-manifest.json（readPackaged 透明命中同名 .gz
// 并解压），绝不把数百 KB 明文塞进分包。无清单的游戏与大厅显式传 warmManifestUrl: null，
// 配合 wx-entry 的 null 直传，构建期无清单时绝不落入 boot 的默认 URL 网络请求。
function warmManifestFor(id) {
  return existsSync(path.join(root, "tools", "warm-manifests", id + ".json")) ? "./warm-manifest.json" : null;
}

function writeWarmManifestGz(id, subDir) {
  const manifestPath = path.join(root, "tools", "warm-manifests", id + ".json");
  const outPath = path.join(subDir, "warm-manifest.json.gz");
  if (!existsSync(manifestPath)) {
    try { rmSync(outPath, { force: true }); } catch { /* 清不掉也不挡构建 */ }
    return false;
  }
  const raw = readFileSync(manifestPath);
  writeFileSync(outPath, gzipSync(raw, { level: 9 }));
  return true;
}

function gameBodyLines(sourceText, id, paths) {
  return [
    // async：部分游戏入口带顶层 await（如 metro-dash），内联进普通函数会语法错误；
    // boot 以 await runGame(scope) 方式调用，async 内层函数天然兼容。
    "async function __typoraRunGameInner(" + GAME_SCOPE_NAMES.join(", ") + ") {",
    ...((paths && paths.prebakeUrl) ? [WX_RUNGAME_SEG_BEGIN + ";"] : []),
    sourceText,
    ...((paths && paths.prebakeUrl) ? [WX_RUNGAME_SEG_END + ";"] : []),
    "}",
    "function __typoraRunGame(scope) {",
    "  return __typoraRunGameInner(" + GAME_SCOPE_NAMES.map((name) => "scope[" + JSON.stringify(name) + "]").join(", ") + ");",
    "}",
    // 可重入启动器：模块只导出函数，同进程切换时每次调用都真正重启本款游戏
    // （require 缓存不会重跑顶层自动启动，所以不再在顶层自动 startWxGame）。
    "module.exports = function (typoraOpts) {",
    "  typoraOpts = typoraOpts || {};",
    "  return startWxGame({",
    "    wasmUrl: " + JSON.stringify("./" + wasmAssetName) + ",",
    "    compiledUrl: " + JSON.stringify((paths && paths.compiledUrl) || ("./games/" + id + "/compiled.json.gz")) + ",",
    "    scriptUrl: " + JSON.stringify((paths && paths.scriptUrl) || ("./games/" + id + "/game.iife.js")) + ",",
    "    packageRoot: " + JSON.stringify((paths && paths.packageRoot) || ("games/" + id)) + ",",
    "    warmManifestUrl: " + JSON.stringify(paths && paths.warmManifestUrl != null ? paths.warmManifestUrl : null) + ",",
    ...((paths && paths.prebakeUrl) ? ["    prebakeUrl: " + JSON.stringify(paths.prebakeUrl) + ","] : []),
    "    runGame: __typoraRunGame,",
    "    bootToken: typoraOpts.bootToken || null,",
    "    platformHooks: typoraOpts.platformHooks || null,",
    "    registerWxListeners: typoraOpts.registerWxListeners,",
    "    hideBootLoading: typoraOpts.hideBootLoading === true,",
    "    stickyBootLoading: typoraOpts.stickyBootLoading === true",
    "  });",
    "};"
  ];
}

// ---- 逐款游戏写分包 ----
for (const g of games) {
  const subDir = path.join(distDir, "games", g.id);
  let sourceText = null;
  let prelude = [];
  if (g.sharedThree) {
    try {
      sourceText = await buildGameBundleFromSource(g);
      prelude = ["globalThis.__typoraSharedThree = require(\"../../shared/three.js\");"];
    } catch (error) {
      console.warn(`[collection] ${g.id}: 共享 three 重打失败，回退站点 bundle（${error && error.message ? error.message : error}）`);
      sourceText = null;
      prelude = [];
      g.sharedThree = false;
    }
  }
  if (sourceText == null) {
    const siteBundle = path.join(g.webDir, "game.iife.js");
    if (!existsSync(siteBundle)) { console.warn(`[collection] ${g.id}: 无可用游戏 bundle，跳过`); continue; }
    sourceText = readFileSync(siteBundle, "utf8");
  }
  const wrapperText = [
    "// 由 typora/tools/build-collection.mjs 生成（游戏分包入口），不要手改。",
    "const { startWxGame } = require(\"../../shared/typora.js\");",
    ...prelude,
    ...gameBodyLines(sourceText, g.id, { ...(config.prebake ? { prebakeUrl: "./games/" + g.id + "/prebake.bin.gz" } : {}), warmManifestUrl: warmManifestFor(g.id) }),
    ""
  ].join("\n");
  let wrapperOut = wrapperText;
  if (config.minify) {
    try {
      wrapperOut = transformSync(wrapperText, { minify: true, target: "es2018", legalComments: "none" }).code + "\n";
    } catch (error) {
      console.warn(`[collection] ${g.id}: wrapper minify 失败，输出未压缩版本（${error && error.message ? error.message : error}）`);
    }
  }
  writeFileSync(path.join(subDir, "game.js"), wrapperOut, "utf8");
  const compiledObj = JSON.parse(readFileSync(path.join(g.webDir, "compiled.json"), "utf8"));
  const encodedText = JSON.stringify(encodeCompiled(compiledObj));
  writeFileSync(path.join(subDir, "compiled.json.gz"), gzipSync(Buffer.from(encodedText, "utf8"), { level: 9 }));
  writeWarmManifestGz(g.id, subDir);
  copyAssetsCompressed(path.join(g.webDir, "assets"), path.join(subDir, "assets"));
  // 运行时数据目录（switch-lab 的 data/report.json + 判定截图）：只拷 assets 时
  // 这些 fetch 路径在真机上全部 404。存在才拷，压缩规则与 assets 一致。
  if (existsSync(path.join(g.webDir, "data"))) copyAssetsCompressed(path.join(g.webDir, "data"), path.join(subDir, "data"));
  g.built = true;
}
const builtGames = games.filter((g) => g.built);
if (!builtGames.length) { console.error("[collection] 没有成功构建的游戏"); process.exit(2); }

// ---- 主包共享 wasm（单例） ----
const wasmSource = path.join(webRoot, "layout_kernel.wasm");
if (!existsSync(wasmSource)) { console.error("[collection] 缺少共享 wasm: " + wasmSource); process.exit(2); }
const wasmBytes = stripWasmNameSection(readFileSync(wasmSource));
writeFileSync(path.join(distDir, wasmAssetName), config.wasmBr
  ? brotliCompressSync(wasmBytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } })
  : wasmBytes);

// ---- 大厅页（GL/DOM）：同进程切换要求大厅不占用主画布的 2d 上下文，大厅本身即一个 typora boot 页 ----
// 轻黏土风（休闲小游戏乐园）：奶白卡片 + 圆胖渐变图标 + 柔和双层投影，无品牌语言。
const lobbyEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const LOBBY_GAME_ART = {
  "boxhead": { name: "盒子头", genre: "射击生存", colors: ["#8b5cf6", "#6366f1"], icon: '<polygon points="24,6 40,15 24,24 8,15" fill="#ffffff"/><polygon points="8,15 24,24 24,42 8,33" fill="rgba(255,255,255,.72)"/><polygon points="40,15 40,33 24,42 24,24" fill="rgba(255,255,255,.5)"/>' },
  "brick-breaker": { name: "打砖块", genre: "街机弹球", colors: ["#38bdf8", "#2563eb"], icon: '<rect x="8" y="10" width="9" height="8" rx="2" fill="#ffffff"/><rect x="20" y="10" width="9" height="8" rx="2" fill="rgba(255,255,255,.8)"/><rect x="32" y="10" width="9" height="8" rx="2" fill="rgba(255,255,255,.6)"/><circle cx="24" cy="30" r="4" fill="#ffffff"/><rect x="13" y="40" width="22" height="4" rx="2" fill="#ffffff"/>' },
  "clash-royale": { name: "皇室战争", genre: "卡牌对战", colors: ["#f59e0b", "#f97316"], icon: '<polygon points="8,32 6,13 16,21 24,9 32,21 42,13 40,32" fill="#ffffff"/><rect x="9" y="35" width="30" height="5" rx="2" fill="rgba(255,255,255,.85)"/>' },
  "crossy-road": { name: "天天过马路", genre: "街机闪避", colors: ["#34d399", "#059669"], icon: '<rect x="6" y="8" width="36" height="32" rx="6" fill="rgba(255,255,255,.25)"/><rect x="22" y="12" width="4" height="6" fill="#ffffff"/><rect x="22" y="22" width="4" height="6" fill="#ffffff"/><rect x="22" y="32" width="4" height="6" fill="#ffffff"/>' },
  "flippy-knife": { name: "飞刀翻转", genre: "反应挑战", colors: ["#f472b6", "#db2777"], icon: '<polygon points="26,6 34,6 30,26 26,26" fill="#ffffff"/><rect x="24" y="28" width="8" height="12" rx="2" fill="rgba(255,255,255,.85)"/><circle cx="20" cy="38" r="3" fill="rgba(255,255,255,.6)"/>' },
  "fruit-ninja": { name: "水果忍者", genre: "切水果", colors: ["#fb7185", "#e11d48"], icon: '<circle cx="24" cy="24" r="16" fill="#ffffff"/><circle cx="24" cy="24" r="11" fill="rgba(0,0,0,.14)"/><circle cx="20" cy="21" r="1.6" fill="rgba(0,0,0,.4)"/><circle cx="28" cy="22" r="1.6" fill="rgba(0,0,0,.4)"/><circle cx="23" cy="29" r="1.6" fill="rgba(0,0,0,.4)"/>' },
  "metro-dash": { name: "地铁疾跑", genre: "跑酷", colors: ["#a78bfa", "#7c3aed"], icon: '<rect x="12" y="8" width="24" height="26" rx="7" fill="#ffffff"/><rect x="16" y="13" width="16" height="8" rx="2" fill="rgba(0,0,0,.18)"/><circle cx="18" cy="36" r="3" fill="#ffffff"/><circle cx="30" cy="36" r="3" fill="#ffffff"/><rect x="10" y="41" width="28" height="3" rx="1" fill="rgba(255,255,255,.7)"/>' },
  "random-dice": { name: "随机骰子", genre: "塔防合成", colors: ["#22d3ee", "#0891b2"], icon: '<rect x="8" y="8" width="32" height="32" rx="8" fill="#ffffff"/><circle cx="16" cy="16" r="2.6" fill="rgba(0,0,0,.45)"/><circle cx="32" cy="16" r="2.6" fill="rgba(0,0,0,.45)"/><circle cx="24" cy="24" r="2.6" fill="rgba(0,0,0,.45)"/><circle cx="16" cy="32" r="2.6" fill="rgba(0,0,0,.45)"/><circle cx="32" cy="32" r="2.6" fill="rgba(0,0,0,.45)"/>' },
  "sheep-sheep": { name: "羊了个羊", genre: "消除解谜", colors: ["#fbbf24", "#d97706"], icon: '<circle cx="15" cy="26" r="7" fill="#ffffff"/><circle cx="26" cy="20" r="8" fill="#ffffff"/><circle cx="35" cy="27" r="6" fill="#ffffff"/><rect x="12" y="26" width="26" height="10" rx="5" fill="#ffffff"/><circle cx="30" cy="23" r="1.8" fill="rgba(0,0,0,.4)"/>' },
  "switch-lab": { name: "判定实验室", genre: "工具实验", colors: ["#94a3b8", "#475569"], icon: '<polygon points="20,10 28,10 28,20 38,38 10,38 20,20" fill="#ffffff"/><rect x="17" y="6" width="14" height="4" rx="2" fill="rgba(255,255,255,.85)"/><circle cx="24" cy="31" r="3" fill="rgba(0,0,0,.18)"/>' }
};
const lobbyArtOf = (g) => LOBBY_GAME_ART[g.id] || { name: g.title, genre: "小游戏", colors: ["#ec4899", "#8b5cf6"], icon: '<circle cx="24" cy="24" r="14" fill="#ffffff"/>' };
function buildLobby() {
  const lobbySrcDir = path.join(distDir, ".lobby-src");
  const lobbyWebDir = path.join(distDir, ".lobby-web");
  mkdirSync(lobbySrcDir, { recursive: true });
  const tiles = builtGames.map((g) => {
    const art = lobbyArtOf(g);
    return `    <button class="tile" data-game="${g.id}" type="button"><span class="tile-icon" style="background:linear-gradient(135deg,${art.colors[0]},${art.colors[1]})"><svg class="tile-svg" viewBox="0 0 48 48">${art.icon}</svg></span><span class="tile-name">${lobbyEsc(art.name)}</span><span class="tile-genre">${lobbyEsc(art.genre)}</span></button>`;
  }).join("\n");
  writeFileSync(path.join(lobbySrcDir, "index.html"), `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>小游戏乐园</title>
<link rel="stylesheet" href="./styles.css">
</head>
<body>
<div class="lobby">
  <div class="hero">
    <div class="hero-badge"><svg viewBox="0 0 48 48" class="hero-svg"><rect x="7" y="14" width="34" height="22" rx="10" fill="#ffffff"/><rect x="13" y="21" width="10" height="3" rx="1" fill="rgba(0,0,0,.25)"/><rect x="16.5" y="17.5" width="3" height="10" rx="1" fill="rgba(0,0,0,.25)"/><circle cx="32" cy="21" r="2.4" fill="rgba(0,0,0,.25)"/><circle cx="36" cy="26" r="2.4" fill="rgba(0,0,0,.25)"/></svg></div>
    <div class="hero-title">小游戏乐园</div>
    <div class="hero-sub">${builtGames.length} 款小游戏 · 点选即玩</div>
  </div>
  <div class="tiles">
${tiles}
  </div>
  <div class="lobby-foot">随便挑一个，快乐马上开始</div>
</div>
<script src="./lobby.js"></script>
</body>
</html>
`, "utf8");
  writeFileSync(path.join(lobbySrcDir, "styles.css"), `* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: linear-gradient(165deg,#fdf2f8 0%,#eef2ff 48%,#e9fbf3 100%); }
body { font-family: sans-serif; color: #23283a; }
.lobby { padding: max(30px, env(safe-area-inset-top)) 16px 16px; }
.hero { text-align: center; margin-bottom: 16px; }
.hero-badge { width: 56px; height: 56px; margin: 0 auto 10px; border-radius: 19px; display: flex; align-items: center; justify-content: center; background: linear-gradient(135deg,#ec4899,#f59e0b); box-shadow: 0 10px 22px rgba(236,72,153,.28), 0 3px 8px rgba(236,72,153,.16); }
.hero-svg { width: 34px; height: 34px; }
.hero-title { font-size: 26px; font-weight: 800; letter-spacing: 2px; }
.hero-sub { margin-top: 6px; font-size: 11px; color: #8a8fa3; letter-spacing: 1px; }
.tiles { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.tile { display: block; text-align: left; border: 0; border-radius: 20px; padding: 12px 12px 10px; background: #ffffff; box-shadow: 0 8px 20px rgba(120,90,150,.10), 0 2px 6px rgba(120,90,150,.06); overflow: hidden; }
.tile-icon { display: flex; align-items: center; justify-content: center; width: 42px; height: 42px; border-radius: 14px; margin-bottom: 8px; box-shadow: 0 4px 10px rgba(60,50,90,.14); }
.tile-svg { width: 27px; height: 27px; }
.tile-name { display: block; font-size: 14px; font-weight: 700; color: #23283a; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tile-genre { display: block; margin-top: 3px; font-size: 10px; color: #9aa1b5; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lobby-foot { margin-top: 16px; text-align: center; font-size: 10px; color: #9aa1b5; letter-spacing: 1px; }
`, "utf8");
  writeFileSync(path.join(lobbySrcDir, "lobby.js"), `(function () {
  var tiles = document.querySelectorAll('.tile');
  for (var i = 0; i < tiles.length; i++) {
    (function (el) {
      // 按下即发切换（pointerdown 在触摸按下瞬间触发，不等抬手 click），loading 立刻出现；
      // 切换器对同目标/切换中的重复消息自动去重，pointerdown+click 不会进两次。
      var launch = function () {
        var id = el.getAttribute('data-game');
        if (id && window.parent && typeof window.parent.postMessage === 'function') {
          window.parent.postMessage({ type: 'typora:launch-game', game: id }, '*');
        }
      };
      el.addEventListener('pointerdown', launch);
      el.addEventListener('click', launch);
    })(tiles[i]);
  }
})();
`, "utf8");
  execFileSync(process.execPath, [path.join(root, "compat", "tools", "build-game.mjs"), "lobby", "--src", lobbySrcDir, "--out", lobbyWebDir, "--viewport", "390x844"], { stdio: "inherit" });
  mkdirSync(path.join(distDir, "lobby"), { recursive: true });
  const lobbyCompiled = JSON.parse(readFileSync(path.join(lobbyWebDir, "compiled.json"), "utf8"));
  writeFileSync(path.join(distDir, "lobby", "compiled.json.gz"), gzipSync(Buffer.from(JSON.stringify(encodeCompiled(lobbyCompiled)), "utf8"), { level: 9 }));
  const lobbyBundleText = readFileSync(path.join(lobbyWebDir, "game.iife.js"), "utf8");
  const lobbyWrapperText = [
    "// 由 typora/tools/build-collection.mjs 生成（大厅入口），不要手改。",
    "const { startWxGame } = require(\"../shared/typora.js\");",
    ...gameBodyLines(lobbyBundleText, "lobby", { compiledUrl: "./lobby/compiled.json.gz", scriptUrl: "./lobby/game.iife.js", packageRoot: "lobby", warmManifestUrl: null }),
    ""
  ].join("\n");
  let lobbyWrapperOut = lobbyWrapperText;
  if (config.minify) {
    try {
      lobbyWrapperOut = transformSync(lobbyWrapperText, { minify: true, target: "es2018", legalComments: "none" }).code + "\n";
    } catch (error) {
      console.warn(`[collection] lobby: wrapper minify 失败，输出未压缩版本（${error && error.message ? error.message : error}）`);
    }
  }
  writeFileSync(path.join(distDir, "lobby", "game.js"), lobbyWrapperOut, "utf8");
  rmSync(lobbySrcDir, { recursive: true, force: true });
  rmSync(lobbyWebDir, { recursive: true, force: true });
}
buildLobby();

// ---- 主包启动器（同进程切换入口：大厅与各游戏依次 boot，无 restartMiniProgram）----
const lobbyGames = builtGames.map((g) => ({ id: g.id, title: g.title }));
writeFileSync(path.join(distDir, "game.js"), `
(function () {
  var GAMES = ${JSON.stringify(lobbyGames)};
  var STARTERS = {
    lobby: function () { return require("./lobby/game.js"); }${builtGames.map((g) => `,\n    ${JSON.stringify(g.id)}: function () { return require("./games/${g.id}/game.js"); }`).join("")}
  };
  var initial = { kind: "lobby", id: null };
  var query = {};
  try {
    var opts = typeof wx !== "undefined" && wx.getLaunchOptionsSync ? wx.getLaunchOptionsSync() : null;
    query = (opts && opts.query) || {};
  } catch (e) { query = {}; }
  var requested = query.game || query.target || "";
  if (!requested) {
    // 旧构建经 storage 交接的选中态只在升级首启生效一次，读后即清（同进程切换后不再写）。
    try {
      requested = wx.getStorageSync("__typora_game__") || "";
      if (requested) wx.removeStorageSync("__typora_game__");
    } catch (e) { requested = ""; }
  }
  for (var i = 0; i < GAMES.length; i++) {
    if (GAMES[i].id === requested) initial = { kind: "game", id: requested };
  }
  console.log("[typora] launch game=" + (initial.kind === "game" ? initial.id : "(lobby)"));
  var collection = require("./shared/typora.js").startWxCollection({
    games: GAMES,
    initial: initial,
    loadStarter: function (kind, id) { return kind === "lobby" ? STARTERS.lobby() : STARTERS[id](); }
  });
  if (typeof globalThis !== "undefined") globalThis.__typoraCollection = collection;
})();
`.trim() + "\n", "utf8");

// ---- 配置 ----
writeFileSync(path.join(distDir, "game.json"), JSON.stringify({
  deviceOrientation: "portrait",
  showStatusBar: false,
  networkTimeout: { request: 20000 },
  subpackages: builtGames.map((g) => ({ name: g.id, root: `games/${g.id}/` })),
  // 分包预下载（官方 preloadRule 格式，key 小游戏为启动页 index）：进入即后台预载分包；
  // 与入口空闲逐个 loadSubpackage 双保险（若该键小游戏不识别，入口的空闲预载仍生效）。
  preloadRule: {
    index: { network: "all", packages: builtGames.map((g) => g.id) }
  }
}, null, 2) + "\n", "utf8");
writeFileSync(path.join(distDir, "project.config.json"), JSON.stringify({
  description: "typora 适配版 · collection",
  appid: "touristappid",
  projectname: "typora-collection",
  setting: { urlCheck: false, es6: true, minified: false },
  compileType: "game"
}, null, 2) + "\n", "utf8");
writeFileSync(path.join(distDir, "code.fortify.config.json"), JSON.stringify({
  watermark: { name: "水印保护", files: builtGames.map((g) => `games/${g.id}/game.js`) },
  obfuscation: {
    name: "代码混淆",
    tasks: [{ level: 3, files: [...builtGames.map((g) => `games/${g.id}/game.js`), "shared/typora.js", "lobby/game.js"] }]
  }
}, null, 2) + "\n", "utf8");

// ---- 体积汇报 ----
// PREBAKE-1 B1b：仅给成功构建的 games/<id> 分包产 prebake.bin.gz（大厅 lobby 与非分包主包均不放）
if (config.prebake) {
  try {
    const { runPrebake } = await import("./prebake/run-prebake.mjs");
    for (const g of builtGames) {
      const pb = await runPrebake({
        game: g.id,
        webOutDir: g.webDir,
        out: path.join(distDir, "games", g.id, "prebake.bin.gz"),
        gzip: true,
        engineHash: prebakeEngineHash,
      });
      if (pb.prebakeRequestsDuringCollection !== 0) throw new Error("采集期意外请求 prebake.json (" + g.id + ")");
    }
  } catch (error) {
    console.error("[collection] prebake 失败（硬失败拒绝静默出包）: " + (error && error.stack ? error.stack : error));
    process.exit(1);
  }
  const scan = scanWxPrebakePackage(distDir);
  if (!scan.ok) {
    console.error("[collection] prebake 扫描/主包落位硬门失败: " + JSON.stringify({ hits: scan.hits.slice(0, 5), placementErrors: scan.placementErrors }));
    process.exit(1);
  }
  console.log("[collection] prebake subpackages=" + builtGames.length + " scanNonExemptHits=0 exemptSegHits=" + scan.exemptSegmentHits);
}

const mainBytes = statSync(path.join(distDir, "game.js")).size + statSync(sharedFile).size + (existsSync(sharedThreeFile) ? statSync(sharedThreeFile).size : 0) + statSync(path.join(distDir, wasmAssetName)).size + dirBytes(path.join(distDir, "lobby"));
let totalBytes = mainBytes;
console.log("[collection] → " + distDir);
console.log("  main      " + kb(mainBytes) + " (launcher + shared runtime/three/wasm)");
for (const g of builtGames) {
  const bytes = dirBytes(path.join(distDir, "games", g.id));
  totalBytes += bytes;
  console.log("  " + g.id.padEnd(16) + kb(bytes) + (g.sharedThree ? " (shared-three)" : ""));
}
console.log("  total     " + totalBytes + " B (" + kb(totalBytes) + ")");
if (mainBytes > 4 * 1024 * 1024) console.warn("[collection] 警告：主包超过 4MB 平台上限");
if (totalBytes > 30 * 1024 * 1024) console.warn("[collection] 警告：总包超过 30MB 平台上限");
console.log("  mode      collection(no CDN) minify=" + config.minify + " wasmBr=" + config.wasmBr + " sharedThree=" + config.sharedThree);
