import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeTextBundleBytes } from '../../src/layout/wasm-kernel.js';
import { createTextRegistry, styleCompactKeyOf, viewportBitsOf } from '../../src/layout/text-registry.js';
import { gzipSync } from 'node:zlib';
import { readFileSync as readFileSyncNode } from 'node:fs';
import { installWxGlobals, readPackaged } from '../../src/page/wx-globals.js';
import { startWxCollection } from '../../src/page/wx-entry.js';
import { prefetchWarmManifest } from '../../src/page/boot.js';
import { createWxPlatform } from '../src/platform/wx.js';
import { boot } from '../src/boot.js';

// installWxGlobals 会改写一批全局；每个用例先拍下描述符，结束后原样还原，
// 避免污染同进程的其他用例与测试框架自身（timer、fetch、performance 等）。
const TOUCHED_GLOBALS = [
  'window', 'document', 'fetch', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Image', 'Audio', 'localStorage',
  'Headers', 'Request', 'Response', 'AbortSignal', 'AbortController', 'Path2D',
  'TextEncoder', 'TextDecoder', 'WebAssembly', '__typoraResolveImageSrc',
  '__typoraDisableGlyphAtlasPartialUpload'
];

function snapshotGlobals() {
  const saved = new Map();
  for (const key of TOUCHED_GLOBALS) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  return saved;
}

function restoreGlobals(saved) {
  for (const key of TOUCHED_GLOBALS) {
    const desc = saved.get(key);
    try {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    } catch { /* 宿主非可配置属性保持原样 */ }
  }
}

const fakeWx = () => ({
  getSystemInfoSync: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 3 })
});

// 复刻微信开发者工具模拟器（NW 宿主）的 globalThis：window / document 是 getter-only
// 访问器，ESM 严格模式下赋值抛
// "Cannot set property window of #<Window> which has only a getter"。
// configurable 仅为了让用例能在结束后清理，赋值抛错的语义与真实宿主一致。
function armHostWindowGlobals() {
  const hostWindow = { __host: 'window' };
  const hostDocument = { __host: 'document' };
  Object.defineProperty(globalThis, 'window', {
    configurable: true, enumerable: false, get() { return hostWindow; }
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true, enumerable: false, get() { return hostDocument; }
  });
  return { hostWindow, hostDocument };
}

test('getter-only window/document 宿主下安装不抛错：保留宿主原值并返回完整 shim 形状', () => {
  const saved = snapshotGlobals();
  try {
    const { hostWindow, hostDocument } = armHostWindowGlobals();
    let out;
    assert.doesNotThrow(() => { out = installWxGlobals(fakeWx()); });
    assert.equal(out.window.innerWidth, 390);
    assert.equal(out.window.innerHeight, 844);
    assert.equal(out.window.devicePixelRatio, 3);
    assert.equal(typeof out.window.fetch, 'function');
    assert.equal(typeof out.window.addEventListener, 'function');
    assert.equal(typeof out.document.createElement, 'function');
    assert.equal(typeof out.Path2D, 'function');
    // 写不进的宿主全局静默退化：保持原值，不因异常中断安装
    assert.equal(globalThis.window, hostWindow);
    assert.equal(globalThis.document, hostDocument);
    assert.equal(typeof globalThis.__typoraResolveImageSrc, 'function');
    assert.equal(typeof globalThis.setTimeout, 'function');
  } finally {
    restoreGlobals(saved);
  }
});

test('getter-only Window 宿主 + 合集同进程页面切换：连续两代安装都成功，旧代停用不误伤新代', async () => {
  const saved = snapshotGlobals();
  try {
    const { hostWindow } = armHostWindowGlobals();
    // 第一代：大厅启动
    const gen1Token = { stopped: false };
    const gen1 = installWxGlobals(fakeWx(), { bootToken: gen1Token });
    assert.equal(typeof gen1.window.setTimeout, 'function');
    // 页面切换：拆除第一代（令牌置停），第一代的包装定时器不再受理
    gen1Token.stopped = true;
    assert.equal(gen1.window.setTimeout(() => { throw new Error('stopped gen must not run'); }, 0), 0);
    // 第二代：在同一 getter-only 宿主上进入游戏/返回大厅，再次安装不抛错
    const gen2Token = { stopped: false };
    let gen2;
    assert.doesNotThrow(() => { gen2 = installWxGlobals(fakeWx(), { bootToken: gen2Token }); });
    assert.notEqual(gen2.window, gen1.window);
    assert.equal(gen2.window.innerWidth, 390);
    assert.equal(globalThis.window, hostWindow, '两代安装后宿主 window 仍保持原值');
    // 新代定时器仍可用：安排的回调真的会执行（不被旧代 stopped 连带杀死）
    let fired = false;
    await new Promise((resolve) => { gen2.window.setTimeout(() => { fired = true; resolve(); }, 0); });
    assert.equal(fired, true);
  } finally {
    restoreGlobals(saved);
  }
});

test('PAT-29-WX：wx-globals 的 win.parent 是宿主父窗口桥（postMessage 委托平台/hooks，不再等于 window）', () => {
  const saved = snapshotGlobals();
  try {
    const delegated = [];
    const out = installWxGlobals(fakeWx(), {
      hostPostMessage: (message, targetOrigin) => { delegated.push([message, targetOrigin]); return true; }
    });
    assert.notEqual(out.window.parent, out.window, 'win.parent 不得等于 win（否则游戏走顶层 toast 分支）');
    assert.equal(out.window.parent.top, out.window.parent);
    assert.equal(out.window.parent.window, out.window.parent);
    assert.equal(out.window.parent.parent, out.window.parent);
    assert.equal(out.window.window, out.window);
    assert.equal(out.window.parent.postMessage({ type: 'lowpoly:exit' }, '*'), true);
    assert.equal(delegated.length, 1);
    assert.equal(delegated[0][0].type, 'lowpoly:exit');
    assert.equal(delegated[0][1], '*');

    // wx-entry 未注入 hostPostMessage 时：直接接 platformHooks 的退回大厅/进房入口
    const events = [];
    const hooked = installWxGlobals(fakeWx(), {
      platformHooks: {
        onExitToLobby: () => events.push('exit'),
        onLaunchGame: (id) => events.push('launch:' + id)
      }
    });
    assert.equal(hooked.window.parent.postMessage({ type: 'lowpoly:exit' }, '*'), true);
    assert.equal(hooked.window.parent.postMessage({ type: 'typora:launch-game', game: 'brick-breaker' }, '*'), true);
    assert.equal(hooked.window.parent.postMessage({ type: 'unknown' }, '*'), false);
    assert.deepEqual(events, ['exit', 'launch:brick-breaker']);
  } finally {
    restoreGlobals(saved);
  }
});

test('PAT-29-WX：wx 合集同进程切换 大厅→游戏→游戏内 window.parent.postMessage(lowpoly:exit)→回大厅', async () => {
  const nativeSetImmediate = setImmediate;
  const savedTimeout = globalThis.setTimeout;
  globalThis.setTimeout = () => 0;
  const events = [];
  const wx = {
    getSystemInfoSync: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 3, platform: 'devtools' }),
    getStorageSync: () => '', setStorageSync() {}, removeStorageSync() {},
    createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
    createImage: () => ({ addEventListener() {}, src: '' }),
    createInnerAudioContext: () => ({ play() {}, pause() {}, stop() {}, destroy() {} }),
    loadSubpackage: ({ success }) => { if (success) success(); },
    request() {}, onTouchStart() {}, onTouchMove() {}, onTouchEnd() {}, onTouchCancel() {},
    onShow() {}, onHide() {}, getLaunchOptionsSync: () => ({ query: {} })
  };
  const fixture = {
    version: 1, game: 'fixture', viewport: { width: 390, height: 844 },
    html: { lang: 'zh-CN', title: 'fixture', bodyClass: '' },
    root: { tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [] },
    rules: [], variables: {}, unsupported: [], scripts: [], assets: []
  };
  const scopes = [];
  try {
    const collection = startWxCollection({
      wx,
      games: [{ id: 'brick-breaker', title: '打砖块' }],
      initial: { kind: 'lobby' },
      loadStarter: (kind, id) => (opts) => {
        const platform = createWxPlatform({ wx, bootToken: opts.bootToken, hooks: opts.platformHooks, registerWxListeners: false });
        const { dom } = boot({ platform, compiled: fixture, installGlobals: false });
        events.push('boot:' + kind + (kind === 'game' ? ':' + id : ''));
        scopes.push({ kind, id, window: dom.window, platform });
        return { stop() { events.push('stop:' + kind); }, platform, showBootLoading() {}, hideBootLoading() {} };
      }
    });
    const waitFor = async (predicate) => {
      for (let i = 0; i < 40; i += 1) {
        if (predicate()) return true;
        await new Promise((resolve) => nativeSetImmediate(resolve));
      }
      return false;
    };
    assert.equal(await waitFor(() => collection.getCurrent() && collection.getCurrent().kind === 'lobby'), true);
    await collection.switchTo('game', 'brick-breaker');
    assert.equal(collection.getCurrent() && collection.getCurrent().kind, 'game');
    assert.equal(collection.getCurrent().id, 'brick-breaker');
    const gameWindow = scopes[scopes.length - 1].window;
    assert.notEqual(gameWindow.parent, gameWindow, '合集内游戏 window.parent 必须不同于 window');
    // 模拟 brick-breaker exitGame()：window.parent !== window → postMessage lowpoly:exit
    assert.equal(gameWindow.parent.postMessage({ type: 'lowpoly:exit' }, '*'), true);
    assert.equal(await waitFor(() => collection.getCurrent() && collection.getCurrent().kind === 'lobby'), true, 'lowpoly:exit 应切回大厅');
    assert.ok(events.includes('stop:game'), events.join(','));
    assert.equal(scopes[scopes.length - 1].kind, 'lobby');
  } finally {
    globalThis.setTimeout = savedTimeout;
  }
});

test('无 TextEncoder/TextDecoder：模块顶层求值不抛错，懒回退与装 shim 后编解码均与原生逐字节一致', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const urlOf = (rel) => pathToFileURL(path.join(repoRoot, rel)).href;
  const bundle = { text: '中文😀' + String.fromCharCode(0xD800) + '🚀', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };
  const expectedBundleHex = Buffer.from(encodeTextBundleBytes(bundle)).toString('hex');
  const vpBits = viewportBitsOf({ width: 320, height: 240 });
  const expectedPreload = createTextRegistry({ viewportBits: vpBits }).preload([{
    fontKey: 'font-key-a',
    styleCompactKey: styleCompactKeyOf({ fontSize: '14px', lineHeight: '20px', fontFamily: 'Arial' }),
    text: 'AB',
    variant: { numeric: '', features: '', kerning: '', key: '' },
    viewportBits: vpBits, metricsRev: 0,
    metrics: { width: 20, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, xHeight: 7, trimWidth: 20, chWidth: 8, spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20 },
    advances: [10, 10]
  }]);
  const child = spawnSync(process.execPath, [
    path.join(repoRoot, 'compat/test/fixtures/wx-no-globals-child.mjs')
  ], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      A1_WX_GLOBALS_URL: urlOf('src/page/wx-globals.js'),
      A1_WX_WASM_URL: urlOf('src/layout/wasm-kernel.js'),
      A1_WX_REGISTRY_URL: urlOf('src/layout/text-registry.js'),
      A1_WX_BOOT_URL: urlOf('src/page/boot.js')
    }
  });
  assert.equal(child.status, 0, '无全局子进程失败：' + (child.stderr || child.stdout));
  const result = JSON.parse(String(child.stdout || '').trim());
  assert.equal(result.ok, true);
  assert.equal(result.preInstallBundleHex, expectedBundleHex, 'wasm-kernel 无全局回退编码器与原生逐字节不一致');
  assert.equal(result.bundleHex, expectedBundleHex, 'wasm-kernel 懒编码器与原生逐字节不一致');
  assert.equal(result.preload.accepted, expectedPreload.accepted);
  assert.equal(result.preload.rejected, expectedPreload.rejected);
  assert.equal(result.preload.bytes, expectedPreload.bytes, 'text-registry 懒编码器字节口径与原生不一致');
});

test('方案B：包内 ./warm-manifest.json 经 resolveAgainstBase 实际形态命中同名 .gz 透明解压且零 wx.request', async () => {
  const saved = snapshotGlobals();
  const warnings = [];
  const originalWarn = console.warn;
  let requestCount = 0;
  const readPaths = [];
  try {
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const pak = path.join(repoRoot, 'tools/warm-manifests/clash-royale.json');
    const rawText = readFileSyncNode(pak, 'utf8');
    const gzBuf = gzipSync(Buffer.from(rawText, 'utf8'), { level: 9 });
    const fsMap = new Map([['games/clash-royale/warm-manifest.json.gz', gzBuf]]);
    const fsStub = {
      readFileSync(file, encoding) {
        const key = String(file);
        readPaths.push([key, encoding]);
        if (!fsMap.has(key)) throw new Error('missing ' + key);
        const buf = fsMap.get(key);
        return encoding ? buf.toString('utf8') : new Uint8Array(buf).buffer;
      },
    };
    const wx = {
      getSystemInfoSync: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 3 }),
      getFileSystemManager: () => fsStub,
      createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
      createImage: () => ({ addEventListener() {}, src: '' }),
      request(opts) { requestCount += 1; if (opts && typeof opts.fail === 'function') opts.fail({ errMsg: 'request should not be called' }); },
      getStorageSync: () => '', setStorageSync() {}, removeStorageSync() {},
      onTouchStart() {}, onTouchMove() {}, onTouchEnd() {}, onTouchCancel() {}, onShow() {}, onHide() {},
    };
    const out = installWxGlobals(wx, { packageRoot: 'games/clash-royale' });
    // boot.js 里 prefetch 的实际形态分两段：installed wx-globals doc 的 baseURI 为 wx://game/，
    // 但 startTypora 在 compat.boot 安装 DOM shim 后才调用 prefetch；compat documentObject 无 baseURI，
    // resolveAgainstBase 对 './warm-manifest.json' 会抛 Invalid URL 并原样返回相对路径。
    // 因此真实链路请求形态是相对路径本身；显式断言该形态同时覆盖绝对化失败回退。
    const resolved = (() => { try { return new URL('./warm-manifest.json', out.document.baseURI).href; } catch { return './warm-manifest.json'; } })();
    assert.equal(resolved, 'wx://game/warm-manifest.json', 'wx-globals doc 阶段的绝对化形态（供对照）');
    await assert.rejects(out.window.fetch(resolved), /fetch 失败/, 'wx://gam mit 形态在当前 readPackaged 下应未命中并回退 wx.request（已登记为路径形态缺口的最小证据）');
    assert.equal(requestCount, 1, '绝对形态未命中时才走 wx.request（现状证据）');
    requestCount = 0; warnings.length = 0; readPaths.length = 0;
    const response = await out.window.fetch('./warm-manifest.json');
    assert.equal(response.ok, true);
    const parsed = JSON.parse(await response.text());
    assert.equal(parsed.schema, 'b17-warm-manifest-v1');
    assert.equal(parsed.game, 'clash-royale');
    assert.equal(requestCount, 0, '包内命中后不得调用 wx.request');
    assert.equal(warnings.filter((w) => w.includes('包内读取未命中')).length, 0, '不得出现包内未命中警告');
    assert.ok(readPaths.some(([p]) => p.endsWith('warm-manifest.json.gz')), '应命中 gz 候选: ' + readPaths.map((x) => x[0]).join(','));
    // 直调 readPackaged 同一形态（不带 scheme 的相对路径）也应透明解压。
    const direct = readPackaged(wx, './warm-manifest.json', false, 'games/clash-royale');
    assert.equal(typeof direct, 'string');
    assert.equal(JSON.parse(direct).game, 'clash-royale');
  } finally {
    console.warn = originalWarn;
    restoreGlobals(saved);
  }
});

test('方案B：prefetchWarmManifest(null) 零 fetch 零 wx.request，undefined 同样静默', async () => {
  let fetchCount = 0;
  const fetchImpl = async () => { fetchCount += 1; throw new Error('must not fetch'); };
  assert.equal(await prefetchWarmManifest(null, fetchImpl), null);
  assert.equal(await prefetchWarmManifest(undefined, fetchImpl), null);
  assert.equal(await prefetchWarmManifest('', fetchImpl), null);
  assert.equal(fetchCount, 0);
});


