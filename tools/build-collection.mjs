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
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromTypora = createRequire(import.meta.url);
const { build, buildSync, transformSync } = requireFromTypora("esbuild");

function parseArgs(argv) {
  const config = { games: "", dist: "", minify: true, wasmBr: true, sharedThree: true, siteBundleGames: "" };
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
    else if (arg.startsWith("--")) throw new Error("[collection] 未知参数 " + arg);
  }
  return config;
}

const config = parseArgs(process.argv.slice(2));
const gamesRoot = path.join(root, "..", "games");
const webRoot = path.join(root, "..", "site", "typora");
const distDir = config.dist ? path.resolve(config.dist) : path.join(root, "out", "wx-collection");
const gameIds = config.games
  ? config.games.split(",").map((s) => s.trim()).filter(Boolean)
  : readdirSync(gamesRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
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
  define: { "process.env.NODE_ENV": '"production"' }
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

function gameBodyLines(sourceText, id) {
  return [
    // async：部分游戏入口带顶层 await（如 metro-dash），内联进普通函数会语法错误；
    // boot 以 await runGame(scope) 方式调用，async 内层函数天然兼容。
    "async function __typoraRunGameInner(" + GAME_SCOPE_NAMES.join(", ") + ") {",
    sourceText,
    "}",
    "function __typoraRunGame(scope) {",
    "  return __typoraRunGameInner(" + GAME_SCOPE_NAMES.map((name) => "scope[" + JSON.stringify(name) + "]").join(", ") + ");",
    "}",
    "startWxGame({",
    "  wasmUrl: " + JSON.stringify("./" + wasmAssetName) + ",",
    "  compiledUrl: " + JSON.stringify("./games/" + id + "/compiled.json.gz") + ",",
    "  scriptUrl: " + JSON.stringify("./games/" + id + "/game.iife.js") + ",",
    "  packageRoot: " + JSON.stringify("games/" + id) + ",",
    "  runGame: __typoraRunGame",
    "}).catch((error) => { console.error('[typora-wx] 启动失败', error); });"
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
    ...gameBodyLines(sourceText, g.id),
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

// ---- 主包启动器 + 大厅（2D canvas，只在无 query 时占用；选游戏后 restart 到分包） ----
const lobbyGames = builtGames.map((g) => ({ id: g.id, title: g.title }));
writeFileSync(path.join(distDir, "game.js"), `
(function () {
  var GAMES = ${JSON.stringify(lobbyGames)};
  var query = {};
  try {
    var opts = typeof wx !== "undefined" && wx.getLaunchOptionsSync ? wx.getLaunchOptionsSync() : null;
    query = (opts && opts.query) || {};
  } catch (e) { query = {}; }
  function gameTitleOf(id) {
    for (var i = 0; i < GAMES.length; i++) if (GAMES[i].id === id) return GAMES[i].title || id;
    return id;
  }
  // 点选瞬间（旧进程）：大厅画布上画品牌加载页给即时反馈；重启后由原生 loading
  // 兜住分包加载空窗，分包起来后共享 boot 的品牌加载节点接棒到首帧。
  var lobbyCtx = null;
  var lobbyW = 0;
  var lobbyH = 0;
  function drawLoadingPage(id) {
    if (!lobbyCtx || !lobbyW || !lobbyH) return;
    try {
      var grad = lobbyCtx.createLinearGradient(0, 0, 0, lobbyH);
      grad.addColorStop(0, "#16322c");
      grad.addColorStop(1, "#0c1f1a");
      lobbyCtx.fillStyle = grad;
      lobbyCtx.fillRect(0, 0, lobbyW, lobbyH);
      lobbyCtx.fillStyle = "#ffffff";
      lobbyCtx.font = "bold 28px sans-serif";
      lobbyCtx.textAlign = "center";
      lobbyCtx.fillText(String(gameTitleOf(id)), lobbyW / 2, lobbyH * 0.42);
      lobbyCtx.font = "15px sans-serif";
      lobbyCtx.fillStyle = "rgba(255,255,255,.75)";
      lobbyCtx.fillText("正在进入，请稍候…", lobbyW / 2, lobbyH * 0.42 + 34);
      lobbyCtx.strokeStyle = "#7bc96f";
      lobbyCtx.lineWidth = 5;
      lobbyCtx.lineCap = "round";
      lobbyCtx.beginPath();
      lobbyCtx.arc(lobbyW / 2, lobbyH * 0.42 + 96, 22, -Math.PI * 0.4, Math.PI * 1.1);
      lobbyCtx.stroke();
    } catch (e) { /* 加载页绘制失败不挡重启 */ }
  }
  function loadGame(id) {
    console.log("[typora] 加载分包 " + id);
    try { if (wx.showLoading) wx.showLoading({ title: "进入" + gameTitleOf(id).replace(/\s*3D\s*$/, "").trim(), mask: true }); } catch (e) { /* 原生 loading 不可用时静默 */ }
    var task = wx.loadSubpackage({
      name: id,
      success: function () { console.log("[typora] 分包加载完成 " + id); },
      fail: function (error) { console.error("[typora] 分包加载失败 " + id, error); try { if (wx.hideLoading) wx.hideLoading(); } catch (e) { /* 忽略 */ } showLobby(); }
    });
    if (task && task.onProgressUpdate) {
      task.onProgressUpdate(function (res) { if (res && res.progress >= 100) console.log("[typora] 分包下载完成 " + id); });
    }
  }
  function startGame(id) {
    console.log("[typora] 选择游戏 " + id);
    drawLoadingPage(id);
    // query 在部分环境（模拟器重启）可能丢失，选中游戏同时写 storage 交接，启动时读后即清。
    try { wx.setStorageSync("__typora_game__", id); } catch (e) { /* 存储不可用时只靠 query */ }
    if (typeof wx !== "undefined" && wx.restartMiniProgram) {
      wx.restartMiniProgram({
        query: { game: id },
        fail: function () { loadGame(id); }
      });
    } else {
      loadGame(id);
    }
  }
  function showLobby() {
    // 回大厅路径：收掉返回时亮起的原生 loading（游戏进程的 boot 摘除只在新进程里不执行）
    try { if (typeof wx !== "undefined" && wx.hideLoading) wx.hideLoading(); } catch (e) { /* 无原生 loading 时忽略 */ }
    var info = wx.getSystemInfoSync();
    var W = info.windowWidth || 390;
    var H = info.windowHeight || 844;
    var DPR = info.pixelRatio || 1;
    var canvas = wx.createCanvas();
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    var ctx = canvas.getContext("2d");
    ctx.scale(DPR, DPR);
    lobbyCtx = ctx;
    lobbyW = W;
    lobbyH = H;
    var COLORS = ["#7bc96f", "#4f9ccb", "#ef8b4a", "#a983e8", "#e35d5d", "#f3c94f", "#62b35e", "#4f8fd0", "#caa14e", "#8fcbe8"];
    var scrollY = 0;
    var tiles = [];
    function roundRect(x, y, w, h, r) {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    }
    function layout() {
      tiles = [];
      var margin = 16;
      var gap = 12;
      var cols = 2;
      var tileW = (W - margin * 2 - gap * (cols - 1)) / cols;
      var tileH = 118;
      var top = 96;
      for (var i = 0; i < GAMES.length; i++) {
        var col = i % cols;
        var row = Math.floor(i / cols);
        tiles.push({ id: GAMES[i].id, title: GAMES[i].title, x: margin + col * (tileW + gap), y: top + row * (tileH + gap), w: tileW, h: tileH, color: COLORS[i % COLORS.length] });
      }
      return top + Math.ceil(GAMES.length / cols) * (tileH + gap);
    }
    function draw() {
      var contentH = layout();
      var grad = ctx.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, "#16322c");
      grad.addColorStop(1, "#0c1f1a");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 26px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("LOWPOLY 游戏厅", W / 2, 58);
      ctx.font = "14px sans-serif";
      ctx.fillStyle = "rgba(255,255,255,.75)";
      ctx.fillText(GAMES.length + " 款小游戏 · 点选即玩", W / 2, 82);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 92, W, H - 92);
      ctx.clip();
      ctx.translate(0, -scrollY);
      for (var i = 0; i < tiles.length; i++) {
        var t = tiles[i];
        ctx.fillStyle = t.color;
        roundRect(t.x, t.y, t.w, t.h, 14);
        ctx.fill();
        ctx.fillStyle = "rgba(0,0,0,.82)";
        var label = String(t.title || t.id);
        var fontSize = 17;
        ctx.font = "bold " + fontSize + "px sans-serif";
        while (fontSize > 11 && ctx.measureText(label).width > t.w - 16) {
          fontSize -= 1;
          ctx.font = "bold " + fontSize + "px sans-serif";
        }
        while (label.length > 1 && ctx.measureText(label).width > t.w - 16) label = label.slice(0, -1);
        ctx.textAlign = "center";
        ctx.fillText(label, t.x + t.w / 2, t.y + t.h / 2 + 6);
      }
      ctx.restore();
      if (contentH > H - 92) {
        var barH = Math.max(40, (H - 92) * (H - 92) / contentH);
        var barY = 92 + (H - 92 - barH) * (scrollY / Math.max(1, contentH - (H - 92)));
        ctx.fillStyle = "rgba(255,255,255,.35)";
        roundRect(W - 10, barY, 4, barH, 2);
        ctx.fill();
      }
    }
    function hit(x, y) {
      var yy = y + scrollY;
      for (var i = 0; i < tiles.length; i++) {
        var t = tiles[i];
        if (x >= t.x && x <= t.x + t.w && yy >= t.y && yy <= t.y + t.h) return t.id;
      }
      return null;
    }
    var lastY = 0;
    var startX = 0;
    var startY = 0;
    var moved = false;
    wx.onTouchStart(function (res) {
      var touch = res.touches && res.touches[0];
      if (!touch) return;
      startX = touch.clientX;
      startY = touch.clientY;
      lastY = touch.clientY;
      moved = false;
    });
    wx.onTouchMove(function (res) {
      var touch = res.touches && res.touches[0];
      if (!touch) return;
      var dy = touch.clientY - lastY;
      if (Math.abs(dy) > 2) moved = true;
      if (moved) {
        var contentH = layout();
        var maxScroll = Math.max(0, contentH - (H - 92));
        scrollY = Math.min(maxScroll, Math.max(0, scrollY - dy));
        lastY = touch.clientY;
        draw();
      }
    });
    wx.onTouchEnd(function (res) {
      if (moved) return;
      var touch = (res.changedTouches && res.changedTouches[0]) || (res.touches && res.touches[0]);
      var tx = touch ? touch.clientX : startX;
      var ty = touch ? touch.clientY : startY;
      var id = hit(tx, ty);
      console.log("[typora] lobby tap " + tx + "," + ty + " -> " + id);
      if (id) startGame(id);
    });
    draw();
  }
  var requested = query.game || query.target;
  if (!requested) {
    try {
      requested = wx.getStorageSync("__typora_game__") || "";
      if (requested) wx.removeStorageSync("__typora_game__");
    } catch (e) { requested = ""; }
  }
  console.log("[typora] launch game=" + (requested || "(lobby)"));
  var known = false;
  for (var i = 0; i < GAMES.length; i++) if (GAMES[i].id === requested) known = true;
  if (typeof wx === "undefined" || typeof wx.loadSubpackage !== "function") {
    console.error("[typora] 当前环境不支持 wx.loadSubpackage");
  } else if (known) {
    loadGame(requested);
  } else {
    showLobby();
  }
})();
`.trim() + "\n", "utf8");

// ---- 配置 ----
writeFileSync(path.join(distDir, "game.json"), JSON.stringify({
  deviceOrientation: "portrait",
  showStatusBar: false,
  networkTimeout: { request: 20000 },
  subpackages: builtGames.map((g) => ({ name: g.id, root: `games/${g.id}/` }))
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
    tasks: [{ level: 3, files: [...builtGames.map((g) => `games/${g.id}/game.js`), "shared/typora.js"] }]
  }
}, null, 2) + "\n", "utf8");

// ---- 体积汇报 ----
const mainBytes = statSync(path.join(distDir, "game.js")).size + statSync(sharedFile).size + (existsSync(sharedThreeFile) ? statSync(sharedThreeFile).size : 0) + statSync(path.join(distDir, wasmAssetName)).size;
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
