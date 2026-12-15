#!/usr/bin/env node
/**
 * 压力夹具 A/B：同一份确定性页面，在原生 Chrome 和 typora 适配版里各跑一遍，
 * 比较 rAF 帧间隔与回调耗时，找引擎的流畅度极限。
 *
 *   node tools/stress-check.mjs
 *   node tools/stress-check.mjs --count 400 --backdrop --anim --text
 *   node tools/stress-check.mjs --count 300 --anim-all --text --rounds 2   # 全部卡片动画
 *   node tools/stress-check.mjs --count 160 --width 1920 --height 1080 --dpr 2 --throttle 4 --rounds 5
 *   node tools/stress-check.mjs --json out/stress.json
 *
 * 流程（与 tools/layer-check.mjs 相同）：
 *   1. 把 tools/fixtures/stress/index.html 的内联脚本抽到 out/stress-src/stress.js，
 *      生成「原生就能打开」的未编译页；
 *   2. spawnSync 调 compat/tools/build-game.mjs 编译同一份源，产物在 out/stress/；
 *   3. 自起静态服务，用 Playwright + 本机 Chrome（$env:CHROME）分别打开
 *      /out/stress-src/index.html（original）和 /out/stress/index.html（typora）；
 *   4. 每条路径每轮在 fonts.ready + 稳定 2 秒后采样 180 个 rAF 间隔，并包装
 *      requestAnimationFrame 统计每帧回调自身耗时。
 *
 * 判据：typora.p99 <= original.p99 * 1.15 + 2（跨轮汇总，单位 ms）。
 * 退出码：0 通过，1 不满足判据，2 用法/构建/测量错误。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromTypora = createRequire(path.join(root, "package.json"));
const { chromium } = requireFromTypora("playwright");

const CASE = "stress";
const FIXTURE_DIR = path.join(root, "tools", "fixtures", CASE);
const SRC_DIR = path.join(root, "out", "stress-src");
const PAGE_DIR = path.join(root, "out", CASE);
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const SRC_URL = "/out/stress-src/index.html";
const PAGE_URL = "/out/stress/index.html";
const SAMPLE_FRAMES = 180;
const SETTLE_MS = 2000;
const SAMPLE_TIMEOUT_MS = 180000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".glb": "model/gltf-binary",
  ".mp3": "audio/mpeg"
};

const USAGE = [
  "用法: node tools/stress-check.mjs [选项]",
  "",
  "  --count <n>       卡片数量，默认 160，范围 1..800",
  "  --width <n>       视口宽，默认 1440",
  "  --height <n>      视口高，默认 900",
  "  --dpr <n>         设备像素比，默认 1",
  "  --throttle <n>    CDP CPU 降速倍数，默认 1",
  "  --anim            8 张卡片加 CSS 动画",
  "  --anim-all        所有卡片都加 CSS 动画（大量 UI 同屏动画压测）",
  "  --backdrop        覆盖视口的 backdrop-filter: blur(8px) 面板",
  "  --text            每张卡片加中英混排文字",
  "  --rounds <n>      每路径重复轮数，默认 3",
  "  --json <path>     把完整结果写进 JSON",
  "  --help, -h        显示本帮助"
].join("\n");

const usage = (message) => {
  if (message) console.error("[stress] ✗ " + message);
  console.error(USAGE);
  process.exit(message ? 2 : 0);
};

const numberArg = (name, raw, min, max, integer) => {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    usage(name + " 需要 " + min + ".." + max + (integer ? " 的整数" : " 的数值") + "，收到 " + JSON.stringify(raw));
  }
  return value;
};

// 1) 参数。
let count = 160;
let width = 1440;
let height = 900;
let dpr = 1;
let throttle = 1;
let rounds = 3;
let anim = false;
let animAll = false;
let backdrop = false;
let text = false;
let jsonPath = "";
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === "--count") count = numberArg(arg, argv[++index], 1, 800, true);
  else if (arg === "--width") width = numberArg(arg, argv[++index], 320, 7680, true);
  else if (arg === "--height") height = numberArg(arg, argv[++index], 240, 4320, true);
  else if (arg === "--dpr") dpr = numberArg(arg, argv[++index], 0.5, 4, false);
  else if (arg === "--throttle") throttle = numberArg(arg, argv[++index], 1, 20, true);
  else if (arg === "--rounds") rounds = numberArg(arg, argv[++index], 1, 20, true);
  else if (arg === "--anim") anim = true;
  else if (arg === "--anim-all") { anim = true; animAll = true; }
  else if (arg === "--backdrop") backdrop = true;
  else if (arg === "--text") text = true;
  else if (arg === "--json") {
    const raw = argv[++index];
    if (raw === undefined) usage("--json 缺少路径");
    jsonPath = raw;
  } else if (arg === "--help" || arg === "-h") usage();
  else usage("未知参数 " + JSON.stringify(arg));
}

const search = (() => {
  const params = new URLSearchParams();
  params.set("n", String(count));
  if (animAll) params.set("anim", "all");
  else if (anim) params.set("anim", "1");
  if (backdrop) params.set("backdrop", "1");
  if (text) params.set("text", "1");
  return "?" + params.toString();
})();

const configLabel = "n=" + count + " · " + width + "×" + height
  + " · dpr=" + dpr + " · cpu=" + throttle
  + " · " + (animAll ? "anim-all" : (anim ? "anim" : "static"))
  + "/" + (backdrop ? "backdrop" : "flat")
  + "/" + (text ? "text" : "plain");

const round2 = (value) => (Number.isFinite(value) ? +value.toFixed(2) : null);

/**
 * 统计一列原始值。p99 与 frame-budget 一样用排序后按 q*(n-1) 取整；
 * 跨轮汇总时样本量是 rounds*180，p99 不会每次都退化成最大值。
 */
const stats = (values) => {
  if (!values.length) return { n: 0, p50: null, p90: null, p99: null, max: null, over25: 0, over30: 0 };
  const sorted = [...values].sort((left, right) => left - right);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
  let over25 = 0;
  let over30 = 0;
  for (const value of values) {
    if (value > 25) over25 += 1;
    if (value > 30) over30 += 1;
  }
  return {
    n: sorted.length,
    p50: round2(at(0.5)),
    p90: round2(at(0.9)),
    p99: round2(at(0.99)),
    max: round2(sorted[sorted.length - 1]),
    over25,
    over30
  };
};

// 2) 夹具：抽内联脚本，生成未编译源；再走真实兼容层构建链路。
const stageFixture = () => {
  const fixtureHtml = readFileSync(path.join(FIXTURE_DIR, "index.html"), "utf8");
  const inlineScripts = [...fixtureHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
    .map((match) => match[1])
    .filter((code) => code.trim());
  if (!inlineScripts.length) throw new Error("夹具里没有内联脚本，画布和卡片不会初始化");

  rmSync(SRC_DIR, { recursive: true, force: true });
  mkdirSync(SRC_DIR, { recursive: true });
  const stagedHtml = fixtureHtml
    .replace(/<script(?:\s[^>]*)?>[\s\S]*?<\/script>/gi, "")
    .replace(/<\/body>/i, '<script src="./stress.js" defer></script>\n</body>');
  writeFileSync(path.join(SRC_DIR, "index.html"), stagedHtml);
  writeFileSync(path.join(SRC_DIR, "stress.js"), inlineScripts.join("\n") + "\n");
};

const buildFixture = () => {
  rmSync(PAGE_DIR, { recursive: true, force: true });
  mkdirSync(PAGE_DIR, { recursive: true });
  const build = spawnSync(process.execPath, [
    path.join(root, "compat", "tools", "build-game.mjs"), CASE,
    "--src", SRC_DIR,
    "--out", PAGE_DIR,
    "--viewport", width + "x" + height
  ], { cwd: root, stdio: "inherit" });
  if (build.status !== 0) throw new Error("夹具构建失败（build-game 退出码 " + build.status + "）");
  for (const file of ["index.html", "compiled.json", "game.iife.js"]) {
    if (!existsSync(path.join(PAGE_DIR, file))) throw new Error("构建产物缺少 " + file);
  }
};

const writeTyporaPage = () => {
  writeFileSync(path.join(PAGE_DIR, "typora-boot.js"), [
    'import { startTypora } from "../../src/page/boot.js";',
    "await startTypora({",
    '  compatBase: "../../compat/src",',
    '  wasmUrl: "../../layout-kernel/dist/layout_kernel.wasm",',
    '  compiledUrl: "./compiled.json",',
    '  scriptUrl: "./game.iife.js"',
    "});",
    ""
  ].join("\n"));
  writeFileSync(path.join(PAGE_DIR, "index.html"), [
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
};

// 3) 静态服务：根在 typora 仓库，out/、src/、compat/、layout-kernel/ 都能取到。
const startServer = () => new Promise((resolve, reject) => {
  const server = createServer((request, response) => {
    let url = decodeURIComponent(String(request.url || "/").split("?")[0]);
    if (url === "/favicon.ico") {
      response.statusCode = 204;
      response.end();
      return;
    }
    if (url.endsWith("/")) url += "index.html";
    const file = path.join(root, url);
    if (!file.startsWith(root + path.sep) || !existsSync(file) || statSync(file).isDirectory()) {
      response.statusCode = 404;
      response.end("nf");
      return;
    }
    response.setHeader("content-type", MIME[path.extname(file)] || "application/octet-stream");
    response.end(readFileSync(file));
  });
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => resolve(server));
});

// 页面内探针：只包装 requestAnimationFrame；回调耗时按「同一帧的多个回调相加」，
// 因为 typora 一帧里既有引擎主循环也有游戏自己的画布循环。
const installProbe = () => {
  if (globalThis.__stressProbe) return true;
  const state = globalThis.__stressProbe = {
    frameDurations: new Map(),
    sampling: false
  };
  const nativeRaf = globalThis.requestAnimationFrame.bind(globalThis);
  const wrapped = (callback) => nativeRaf((timestamp) => {
    const started = performance.now();
    try {
      callback(timestamp);
    } finally {
      const ended = performance.now();
      if (state.sampling && !callback.__stressSampler) {
        state.frameDurations.set(timestamp, (state.frameDurations.get(timestamp) || 0) + (ended - started));
      }
    }
  });
  // 必须换掉真实的全局 rAF：typora 的引擎主循环直接查这个全局，
  // 兼容层里游戏拿到的 requestAnimationFrame 最终也会落到这里。
  globalThis.requestAnimationFrame = wrapped;
  return true;
};

const sampleFrames = async (options) => {
  const intervals = options.intervals;
  const probe = globalThis.__stressProbe;
  if (!probe) throw new Error("探针未安装");
  probe.sampling = true;
  probe.frameDurations = new Map();
  const times = [];
  const seen = new Set();
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("采样超时：" + intervals + " 帧")), options.timeout);
      const tick = (timestamp) => {
        if (!seen.has(timestamp)) {
          seen.add(timestamp);
          times.push(timestamp);
        }
        if (times.length >= intervals + 1) {
          clearTimeout(timer);
          resolve();
          return;
        }
        globalThis.requestAnimationFrame(tick);
      };
      tick.__stressSampler = true;
      globalThis.requestAnimationFrame(tick);
    });
  } finally {
    probe.sampling = false;
  }
  return {
    times,
    durations: [...probe.frameDurations.values()]
  };
};

const readState = () => {
  const stress = globalThis.__stressState || null;
  const app = globalThis.__typora || null;
  let cards = null;
  try {
    cards = app && app.root
      ? app.root.querySelectorAll(".card").length
      : globalThis.document.querySelectorAll(".card").length;
  } catch {
    cards = null;
  }
  return {
    cards,
    stressFrames: stress ? stress.frames : null,
    layouts: app ? app.stats.layouts : null,
    paints: app ? app.stats.paints : null,
    lastFrame: app && app.lastFrame
      ? {
          drawn: app.lastFrame.drawn,
          items: app.lastFrame.items,
          dynamic: app.lastFrame.dynamic,
          layer: app.lastFrame.layer
        }
      : null
  };
};

const measure = async (browser, base, label, pageUrl) => {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: dpr,
    // 系统开了「减少动态效果」时别把 CSS 动画静音，否则 anim 配置测的是另一件事。
    reducedMotion: "no-preference"
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error && error.stack ? error.stack : error)));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push("[console] " + message.text());
  });
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
    const url = base + pageUrl + search;
    await page.goto(url, { waitUntil: "load", timeout: 120000 });

    if (label === "typora") {
      await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 120000 });
      const bootError = await page.evaluate(() => (
        globalThis.__typoraError ? String(globalThis.__typoraError.stack || globalThis.__typoraError) : null
      ));
      if (bootError) throw new Error("typora 启动失败：" + bootError);
    }

    // 卡片是脚本运行时创建的：先确认规模，再等画布真的出帧。
    await page.waitForFunction((expected) => {
      const app = globalThis.__typora;
      if (app && app.root) return app.root.querySelectorAll(".card").length === expected;
      return globalThis.document.querySelectorAll(".card").length === expected;
    }, count, { timeout: 120000 });
    await page.waitForFunction(() => globalThis.__stressState && globalThis.__stressState.frames > 0, null, { timeout: 120000 });

    await page.evaluate(async () => {
      try { await document.fonts.ready; } catch { /* 字体接口不是所有宿主都有 */ }
      return true;
    });
    await page.evaluate(installProbe);
    await page.waitForTimeout(SETTLE_MS);

    const before = await page.evaluate(readState);
    if (before.cards !== count) throw new Error("卡片数不匹配：期望 " + count + "，实际 " + before.cards);
    const sample = await page.evaluate(sampleFrames, { intervals: SAMPLE_FRAMES, timeout: SAMPLE_TIMEOUT_MS });
    const after = await page.evaluate(readState);

    if (sample.times.length < SAMPLE_FRAMES + 1) {
      throw new Error("采样帧数不足：" + sample.times.length + " / " + (SAMPLE_FRAMES + 1));
    }
    if (!Number.isFinite(after.stressFrames) || after.stressFrames <= before.stressFrames) {
      throw new Error("画布没有继续出帧（__stressState.frames " + before.stressFrames + " → " + after.stressFrames + "）");
    }
    if (label === "typora") {
      if (!after.lastFrame || after.lastFrame.dynamic !== true) {
        throw new Error("typora 没有把 <canvas> 认成动态项");
      }
      if (after.paints <= before.paints) {
        throw new Error("typora 采样期间没有重绘（paints " + before.paints + " → " + after.paints + "）");
      }
    }
    if (pageErrors.length) throw new Error("页面报错：" + pageErrors[0]);

    const intervals = [];
    for (let index = 1; index < sample.times.length; index += 1) {
      intervals.push(sample.times[index] - sample.times[index - 1]);
    }
    return {
      label,
      url,
      frames: intervals,
      callbacks: sample.durations,
      frameStats: stats(intervals),
      callbackStats: stats(sample.durations),
      before,
      after,
      pageErrors,
      consoleErrors
    };
  } finally {
    await context.close().catch(() => {});
  }
};

const pooledResult = (runs) => {
  const frames = runs.flatMap((run) => run.frames);
  const callbacks = runs.flatMap((run) => run.callbacks);
  return {
    frames: stats(frames),
    callbacks: stats(callbacks),
    rounds: runs.map((run) => ({
      round: run.round,
      order: run.order,
      url: run.url,
      frameStats: run.frameStats,
      callbackStats: run.callbackStats,
      before: run.before,
      after: run.after,
      pageErrors: run.pageErrors,
      consoleErrors: run.consoleErrors,
      frames: run.frames.map(round2),
      callbacks: run.callbacks.map(round2)
    }))
  };
};

const formatCell = (result) => {
  const frame = result.frames;
  const callback = result.callbacks;
  return frame.p50 + "/" + frame.p90 + "/" + frame.p99 + "/" + frame.max + "ms"
    + " · >25 " + frame.over25 + "/" + frame.n
    + " · >30 " + frame.over30 + "/" + frame.n
    + " · cb " + callback.p50 + "/" + callback.p90 + "ms";
};

const run = async () => {
  console.log("[stress] 夹具 " + configLabel + " · rounds=" + rounds);
  stageFixture();
  buildFixture();
  writeTyporaPage();

  const server = await startServer();
  const base = "http://127.0.0.1:" + server.address().port;
  let browser = null;
  let exitCode = 0;
  try {
    browser = await chromium.launch({ headless: true, executablePath: CHROME });

    const results = { original: [], typora: [] };
    for (let round = 1; round <= rounds; round += 1) {
      // 交替顺序，避免固定后跑的一方吃到前一轮的 GPU/CPU 热状态。
      const order = round % 2 === 1 ? ["original", "typora"] : ["typora", "original"];
      for (const label of order) {
        const result = await measure(browser, base, label, label === "original" ? SRC_URL : PAGE_URL);
        result.round = round;
        result.order = order.indexOf(label) + 1;
        results[label].push(result);
        console.log("[stress] round " + round + "/" + rounds + " · " + label
          + " · p50 " + result.frameStats.p50 + " p90 " + result.frameStats.p90
          + " p99 " + result.frameStats.p99 + " max " + result.frameStats.max + "ms"
          + " · >25 " + result.frameStats.over25 + " >30 " + result.frameStats.over30
          + " · cb " + result.callbackStats.p50 + "/" + result.callbackStats.p90 + "ms");
        for (const message of result.consoleErrors) console.log("[stress] " + label + " " + message);
        if (label === "typora") {
          console.log("[stress] round " + round + " · typora · items " + result.after.lastFrame.items
            + " · drawn " + result.after.lastFrame.drawn
            + " · paints +" + (result.after.paints - result.before.paints)
            + " · layouts +" + (result.after.layouts - result.before.layouts));
        }
      }
    }

    const original = pooledResult(results.original);
    const typora = pooledResult(results.typora);
    const limit = original.frames.p99 * 1.15 + 2;
    const pass = typora.frames.p99 <= limit;

    console.log("");
    console.log("[stress] 判据 typora.p99 ≤ original.p99 × 1.15 + 2 ms（每条路径跨轮汇总）");
    console.log("");
    console.log("| 配置 | original (p50/p90/p99/max · >25ms · >30ms · cb p50/p90) | typora (同口径) | 判定 |");
    console.log("|---|---|---|---|");
    console.log("| " + configLabel + " | " + formatCell(original) + " | " + formatCell(typora)
      + " | " + (pass ? "PASS" : "FAIL") + "（≤ " + round2(limit) + "ms） |");
    console.log("");
    console.log("[stress] 每轮 p99 · original " + results.original.map((result) => result.frameStats.p99).join(" / ")
      + " · typora " + results.typora.map((result) => result.frameStats.p99).join(" / "));

    if (jsonPath) {
      const target = path.resolve(process.cwd(), jsonPath);
      mkdirSync(path.dirname(target), { recursive: true });
      const report = {
        tool: "stress-check",
        generatedAt: new Date().toISOString(),
        config: {
          count,
          width,
          height,
          dpr,
          throttle,
          rounds,
          anim,
          animAll,
          backdrop,
          text,
          search,
          fixture: path.relative(root, path.join(FIXTURE_DIR, "index.html")).split(path.sep).join("/")
        },
        criterion: {
          formula: "typora.p99 <= original.p99 * 1.15 + 2",
          originalP99: original.frames.p99,
          typoraP99: typora.frames.p99,
          limit: round2(limit),
          pass
        },
        paths: { original, typora }
      };
      writeFileSync(target, JSON.stringify(report, null, 2) + "\n");
      console.log("[stress] JSON → " + target);
    }

    if (!pass) {
      console.error("[stress] ✗ 流畅度不劣于原版的判据未通过：typora.p99 " + typora.frames.p99
        + "ms > " + round2(limit) + "ms（original.p99 " + original.frames.p99 + "ms）");
      exitCode = 1;
    } else {
      console.log("[stress] ✓ 流畅度不劣于原版：typora.p99 " + typora.frames.p99
        + "ms ≤ " + round2(limit) + "ms（original.p99 " + original.frames.p99 + "ms）");
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }
  process.exit(exitCode);
};

run().catch((error) => {
  console.error("[stress] ✗ " + (error && error.stack ? error.stack : String(error)));
  if (!process.env.CHROME) console.error("[stress] 启动 Chrome 失败时，可用 $env:CHROME 指定可执行文件路径。");
  process.exit(2);
});
