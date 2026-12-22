#!/usr/bin/env node
/**
 * PREBAKE-1 B1 独立预烘 CLI（纯开发/Editor 期工具，运行时代码绝不 import 本文件）。
 *
 * 用法：
 *   node tools/prebake/run-prebake.mjs --game <id> --web-out <适配产物目录> [--out <prebake.json>] [--viewport 390x844]
 *
 * 在构建机无头 Chrome 跑真实游戏页（运行用 typora-runtime.js / typora-compat.js 由当前源码内存现打，防旧 bundle 缓存）：
 *   - 包装页面真实 textBatch.createBatch 录制 buildRequest 实际传给 batch.request 的 rawStyle（与 metaOf 输入严格同源）；
 *   - 结合 compat UINode layoutStyleOf 遍历 + warm-manifest 样式字典，在 Node 侧用当前源码原函数计算并全量自校写 prebake.json。
 */
import { createServer } from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GAMES_ROOT } from "../../compat/tools/paths.mjs";
import { PREBAKE_ENGINE_FILES } from "../../src/layout/prebake-table.js";
import { viewportBitsOf } from "../../src/layout/text-registry.js";
import { compactStyle } from "../../src/layout/rust-backend.js";
import { computeEngineHash } from "./engine-hash.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
function headerRootFontPx(t) { return t.header.partition.rootFontPx; }

export function parsePrebakeArgs(argv) {
  const out = { game: "", site: "", webOut: "", out: "", viewport: "", seed: 1592594996, budgetGzip: 2 * 1024 * 1024, engineHash: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--game") out.game = argv[++i] || out.game;
    else if (a === "--site") out.site = argv[++i] || "";
    else if (a === "--web-out") out.webOut = argv[++i] || "";
    else if (a === "--out") out.out = argv[++i] || "";
    else if (a === "--viewport") out.viewport = argv[++i] || "";
    else if (a === "--seed") out.seed = Number(argv[++i]) || out.seed;
    else if (a === "--budget-gzip") out.budgetGzip = Number(argv[++i]) || out.budgetGzip;
    else if (a === "--engine-hash") out.engineHash = argv[++i] || "";
  }
  return out;
}

function buildFreshBundlesInMemory() {
  const requireFromRoot = createRequire(path.join(ROOT, "package.json"));
  const { buildSync } = requireFromRoot("esbuild");
  const compatDir = path.join(ROOT, "compat");
  const compatEntry = [
    'export { boot } from ' + JSON.stringify(path.join(compatDir, "src", "boot.js").replace(/\\/g, "/")) + ';',
    'export { createBrowserPlatform } from ' + JSON.stringify(path.join(compatDir, "src", "platform", "browser.js").replace(/\\/g, "/")) + ';',
    'export { registerBackend, setDefaultBackend, layout } from ' + JSON.stringify(path.join(compatDir, "src", "layout", "index.js").replace(/\\/g, "/")) + ';',
    'export { setLayoutHost } from ' + JSON.stringify(path.join(compatDir, "src", "ui", "layout-host.js").replace(/\\/g, "/")) + ';',
    'export { isDirty } from ' + JSON.stringify(path.join(compatDir, "src", "ui", "painter.js").replace(/\\/g, "/")) + ';',
    'export { layoutStyleOf, baseLayoutStyleOf, firstLineStyleOf, clearLayoutSources, layoutVersion, layoutPlan, setTextWidthHook, takePaintSources, peekPaintSources, clearDirtyNodes, rootFontSizeOf, resolvedFontPxOf, mediaViewportOf, TreeMutationObserver, takeInvalidations, pendingInvalidationCount, recordViewportInvalidation } from ' + JSON.stringify(path.join(compatDir, "src", "ui", "tree.js").replace(/\\/g, "/")) + ';',
    'export { createInput } from ' + JSON.stringify(path.join(compatDir, "src", "ui", "events.js").replace(/\\/g, "/")) + ';',
    'export { transformMatrix, transformOrigin } from ' + JSON.stringify(path.join(compatDir, "src", "css", "transform.js").replace(/\\/g, "/")) + ';',
    'export { tickAnimations } from ' + JSON.stringify(path.join(compatDir, "src", "ui", "animation.js").replace(/\\/g, "/")) + ';',
    "",
  ].join("\n");
  const runtime = buildSync({
    entryPoints: [path.join(ROOT, "src", "page", "boot.js")],
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
    logLevel: "silent", legalComments: "none", external: ["taffy-layout"],
  }).outputFiles[0].text;
  const compat = buildSync({
    stdin: { contents: compatEntry, resolveDir: ROOT, loader: "js" },
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
    logLevel: "silent", legalComments: "none", external: ["taffy-layout"],
  }).outputFiles[0].text;
  return { runtime, compat };
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json", ".wasm": "application/wasm", ".css": "text/css; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml",
  ".glb": "model/gltf-binary", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
};

function safeJoin(baseDir, rel) {
  const base = path.resolve(baseDir);
  const f = path.resolve(base, rel);
  return (f === base || f.startsWith(base + path.sep)) ? f : null;
}

export async function runPrebake(options = {}) {
  const game = options.game || "";
  if (!game) throw new Error("[prebake] --game is required");
  const siteRoot = options.site ? path.resolve(options.site) : path.resolve(ROOT, "out/performance-fixtures/site");
  const adapterDir = options.webOutDir ? path.resolve(options.webOutDir) : path.join(siteRoot, "typora", game);
  const pageRel = "/typora/" + game + "/index.html";
  if (!fs.existsSync(path.join(adapterDir, "index.html"))) {
    throw new Error("[prebake] missing adapter index.html: " + path.join(adapterDir, "index.html"));
  }
  let bakedViewport = null;
  const compiledPath = path.join(adapterDir, "compiled.json");
  if (fs.existsSync(compiledPath)) {
    try { bakedViewport = JSON.parse(fs.readFileSync(compiledPath, "utf8")).viewport || null; } catch { bakedViewport = null; }
  }
  let width = 800;
  let height = 997;
  if (options.viewport) {
    const [vw, vh] = String(options.viewport).split("x").map(Number);
    width = vw || width; height = vh || height;
  } else if (bakedViewport && Number(bakedViewport.width) > 0 && Number(bakedViewport.height) > 0) {
    width = Number(bakedViewport.width); height = Number(bakedViewport.height);
  }

  const fresh = buildFreshBundlesInMemory();
  const engineHash = options.engineHash || computeEngineHash(ROOT);

  const server = createServer((req, res) => {
    try {
      const rawUrl = decodeURIComponent(String(req.url || "/").split("?")[0]);
      let url = rawUrl.endsWith("/") ? rawUrl + "index.html" : rawUrl;
      const normalized = path.posix.normalize(url);
      const send = (status, body, type) => {
        res.statusCode = status;
        if (type) res.setHeader("content-type", type);
        res.setHeader("cache-control", "no-store");
        if (req.method === "HEAD") return res.end();
        res.end(body);
      };
      if (normalized.endsWith("/typora-runtime.js")) return send(200, fresh.runtime, "text/javascript; charset=utf-8");
      if (normalized.endsWith("/typora-compat.js")) return send(200, fresh.compat, "text/javascript; charset=utf-8");
      if (normalized.endsWith("layout_kernel.wasm")) {
        const wasm = path.join(ROOT, "layout-kernel", "dist", "layout_kernel.wasm");
        if (fs.existsSync(wasm)) return send(200, fs.readFileSync(wasm), "application/wasm");
      }
      const srcMap = [
        ["/typora/src/", path.join(ROOT, "src")],
        ["/src/", path.join(ROOT, "src")],
        ["/typora/compat/src/", path.join(ROOT, "compat", "src")],
        ["/compat/src/", path.join(ROOT, "compat", "src")],
      ];
      for (const [prefix, baseDir] of srcMap) {
        if (normalized.startsWith(prefix)) {
          const f = safeJoin(baseDir, normalized.slice(prefix.length));
          if (f && fs.existsSync(f) && fs.statSync(f).isFile()) return send(200, fs.readFileSync(f), MIME[path.extname(f)] || "application/octet-stream");
        }
      }
      const relInGame = normalized.startsWith("/typora/" + game + "/")
        ? normalized.slice(("/typora/" + game + "/").length)
        : normalized.replace(/^\//, "");
      const candidates = [
        safeJoin(adapterDir, relInGame),
        safeJoin(path.join(GAMES_ROOT, game, "site"), relInGame),
        safeJoin(siteRoot, normalized.replace(/^\//, "")),
      ].filter(Boolean);
      for (const f of candidates) {
        if (fs.existsSync(f) && fs.statSync(f).isFile()) return send(200, fs.readFileSync(f), MIME[path.extname(f)] || "application/octet-stream");
      }
      return send(404, "not found", "text/plain");
    } catch (e) {
      res.statusCode = 500; res.end(String((e && e.message) || e));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const requireFromRoot = createRequire(path.join(ROOT, "package.json"));
  const { chromium } = requireFromRoot("playwright");
  let browser = null;
  let collected = null;
  let hasTypora = false;
  const pageErrors = [];
  const consoleErrors = [];
  try {
    const chromePath = process.env.CHROME || (fs.existsSync("C:/Program Files/Google/Chrome/Application/chrome.exe") ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : undefined);
    browser = await chromium.launch({ headless: true, ...(chromePath ? { executablePath: chromePath } : {}) });
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.on("pageerror", (err) => { if (pageErrors.length < 20) pageErrors.push(String((err && err.message) || err)); });
    page.on("console", (msg) => { if (msg.type() === "error" && consoleErrors.length < 20) consoleErrors.push(msg.text().slice(0, 200)); });
    await page.addInitScript(({ seed }) => {
      let st = seed >>> 0;
      Math.random = () => { st = (Math.imul(st, 1664525) + 1013904223) >>> 0; return st / 0x100000000; };
      // 采集期显式关闭预烘查表：0 查表、0 请求
      delete globalThis.__typoraEnablePrebakeTable;
      globalThis.__typoraDisablePrebakeTable = true;
    }, { seed: options.seed || 1592594996 });
    const prebakeRequests = [];
    page.on("request", (r) => { if (r.url().endsWith("/prebake.json")) prebakeRequests.push(r.url()); });

    await page.goto("http://127.0.0.1:" + port + pageRel, { waitUntil: "load", timeout: 60000 });
    try {
      await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 45000 });
      hasTypora = true;
    } catch { hasTypora = false; }
    if (!hasTypora) {
      throw new Error("[prebake] page did not boot typora app within timeout; pageErrors=" + JSON.stringify(pageErrors) + " consoleErrors=" + JSON.stringify(consoleErrors));
    }
    await page.evaluate(async () => { if (document.fonts && document.fonts.ready) await document.fonts.ready; });
    await page.waitForTimeout(400);

    // 安装录制钩子：包装真实 textBatch.createBatch，录制 batch.request 收到的 rawStyle（metaOf 的直接输入）
    const setup = await page.evaluate(async () => {
      const app = globalThis.__typora;
      const rec = [];
      const seen = new Set();
      window.__b1CollectedRaw = rec;
      window.__b1CollectedSeen = seen;
      window.__b1OrigCreateBatch = app.textBatch.createBatch;
      app.textBatch.createBatch = function createBatchWrapped() {
        const b = window.__b1OrigCreateBatch.call(app.textBatch);
        const origReq = b.request;
        b.request = function requestWrapped(rawStyle, text, node, opts, kind) {
          try {
            if (rawStyle && typeof rawStyle === "object") {
              const copy = JSON.parse(JSON.stringify(rawStyle));
              const j = JSON.stringify(copy);
              if (j && !seen.has(j)) { seen.add(j); rec.push(copy); }
            }
          } catch { /* 忽略不可序列化样式 */ }
          return origReq.call(b, rawStyle, text, node, opts, kind);
        };
        return b;
      };
      // 同时收集 UINode layoutStyleOf 作为补充候选
      const layoutStyles = [];
      const layoutSeen = new Set();
      try {
        const treeMod = await import(new URL("./typora-compat.js", document.baseURI).href);
        const layoutOf = treeMod.layoutStyleOf;
        const walk = (n) => {
          if (!n || n.nodeType !== 1) return;
          try {
            const s = layoutOf(n);
            const j = JSON.stringify(s);
            if (s && j && !layoutSeen.has(j)) { layoutSeen.add(j); layoutStyles.push(JSON.parse(j)); }
          } catch { /* ignore */ }
          const kids = n._children || n.children || [];
          for (const k of kids) walk(k);
        };
        if (app.root) walk(app.root);
      } catch { /* 非 bundle 或模块重载失败时跳过 */ }
      window.__b1LayoutStyles = layoutStyles;
      window.__b1RootFontPx = 16;
      try {
        const documentRoot = app.dom && app.dom.document ? app.dom.document.documentElement : null;
        if (documentRoot && typeof treeMod.rootFontSizeOf === "function") {
          const rpx = Number(treeMod.rootFontSizeOf(documentRoot));
          if (Number.isFinite(rpx) && rpx > 0) window.__b1RootFontPx = rpx;
        }
      } catch { window.__b1RootFontPx = 16; }
      // 收集可点击元素屏幕坐标供 Playwright 真实鼠标点击
      const clickPoints = [];
      try {
        const els = app.root && app.root.querySelectorAll ? app.root.querySelectorAll("button, [role='button']") : [];
        for (const el of els || []) {
          if (clickPoints.length >= 4) break;
          try {
            const r = el.getBoundingClientRect();
            if (r && r.width > 10 && r.height > 10) clickPoints.push({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
      return { clickPoints };
    });

    // 视口 ±1px 扰动触发真实全量/增量排版批次（随后恢复原视口）
    await page.setViewportSize({ width: width + 1, height });
    await page.waitForTimeout(260);
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(320);
    for (const pt of (setup && setup.clickPoints) || []) {
      try {
        await page.mouse.click(pt.x, pt.y);
        await page.waitForTimeout(180);
      } catch { /* ignore */ }
    }
    await page.waitForTimeout(250);

    collected = await page.evaluate(() => {
      const app = globalThis.__typora;
      if (app.textBatch && window.__b1OrigCreateBatch) app.textBatch.createBatch = window.__b1OrigCreateBatch;
      const vp = { width: Number(app.viewport.width), height: Number(app.viewport.height), dpr: Number(app.viewport.dpr) || 1 };
      return {
        rawStyles: window.__b1CollectedRaw || [],
        layoutStyles: window.__b1LayoutStyles || [],
        viewport: vp,
        metricsRev: app.measure && typeof app.measure.getMetricsRev === "function" ? Number(app.measure.getMetricsRev()) || 0 : 0,
        rootFontPx: Number(window.__b1RootFontPx) || 16,
      };
    });
    collected.prebakeRequestsDuringOff = prebakeRequests.length;
  } finally {
    if (browser) await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }

  const { buildPrebakeTable } = await import("./build-table.mjs");
  const manifestPath = options.manifestPath
    ? path.resolve(options.manifestPath)
    : path.join(ROOT, "tools", "warm-manifests", game + ".json");
  const vp = collected.viewport || { width, height, dpr: 1 };
  const compactVp = { width: vp.width || width, height: vp.height || height, dpr: vp.dpr || 1 };
  const candidates = [...(collected.rawStyles || [])];
  const recordedCount = candidates.length;
  let layoutCompactCount = 0;
  for (const s of collected.layoutStyles || []) {
    try {
      const c = compactStyle(s, compactVp, Number(s && s.fontSize && parseFloat(s.fontSize)) || 16, 16);
      candidates.push(c);
      layoutCompactCount += 1;
    } catch { /* ignore */ }
  }
  const layoutCount = candidates.length - recordedCount;
  let manifestCount = 0;
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const styles = manifest.styles || {};
    for (const k of Object.keys(styles)) { candidates.push(styles[k]); manifestCount += 1; }
  }
  let compiledRules = [];
  if (fs.existsSync(compiledPath)) {
    const compiled = JSON.parse(fs.readFileSync(compiledPath, "utf8"));
    if (Array.isArray(compiled.rules)) compiledRules = compiled.rules;
  }
  const budgetGzip = options.budgetGzip || 2 * 1024 * 1024;
  const vpBits = viewportBitsOf(compactVp);
  const built = buildPrebakeTable({
    candidates,
    compiledRules,
    engineHash,
    metricsRev: Number(collected.metricsRev) || 0,
    viewportBits: vpBits,
    parentFontPx: 0,
    rootFontPx: Number(collected.rootFontPx) || 16,
    budgetGzip,
    minEntries: options.minEntries || 0,
  });
  const table = built.table;

  const outFile = options.out ? path.resolve(options.out) : path.join(adapterDir, "prebake.json");
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const writeGzip = options.gzip === true || String(outFile).endsWith(".gz");
  if (writeGzip) fs.writeFileSync(outFile, zlib.gzipSync(Buffer.from(built.rawJson, "utf8"), { level: 9 }));
  else fs.writeFileSync(outFile, built.rawJson, "utf8");

  return {
    ok: true,
    game,
    outFile,
    entries: built.entries,
    rawBytes: built.rawBytes,
    gzipBytes: built.gzipBytes,
    brotliBytes: built.brotliBytes,
    budgetGzip,
    onDiskGzip: writeGzip,
    onDiskBytes: fs.statSync(outFile).size,
    rootFontPx: headerRootFontPx(table),
    header: table.header,
    recordedBatchStyles: recordedCount,
    layoutCandidates: layoutCount || layoutCompactCount,
    manifestCandidates: manifestCount,
    droppedAmbiguous: built.stats.droppedAmbiguous,
    selfCheckFailures: built.stats.selfCheckFailures,
    prebakeRequestsDuringCollection: collected.prebakeRequestsDuringOff || 0,
    engineFilesCount: PREBAKE_ENGINE_FILES.length,
    pageErrors: pageErrors.slice(0, 5),
    consoleErrors: consoleErrors.slice(0, 5),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    const args = parsePrebakeArgs(process.argv.slice(2));
    const res = await runPrebake({
      game: args.game,
      site: args.site || undefined,
      webOutDir: args.webOut || undefined,
      out: args.out || undefined,
      viewport: args.viewport || undefined,
      seed: args.seed,
      budgetGzip: args.budgetGzip,
      engineHash: args.engineHash || undefined,
    });
    console.log(JSON.stringify(res, null, 2));
  } catch (e) {
    console.error("[prebake] FAILED:", e && e.stack ? e.stack : String(e));
    process.exit(1);
  }
}
