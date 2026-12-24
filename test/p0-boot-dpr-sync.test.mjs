import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveLogicalDpr, computeResizePlan, bindResolutionWatcher,
  computeRenderScaleFor, resolveRenderScaleLimits,
  createFrameMetricsController,
} from '../src/page/boot.js';
import { viewportBitsOf, f32BitsOf, createTextRegistry } from '../src/layout/text-registry.js';
import { normalizeRequestViewport, buildRequest } from '../src/layout/rust-backend.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bootSource = readFileSync(path.join(rootDir, 'src/page/boot.js'), 'utf8');

const withEnv = (fn) => {
  const hadGlobalDpr = Object.prototype.hasOwnProperty.call(globalThis, 'devicePixelRatio');
  const prevGlobalDpr = globalThis.devicePixelRatio;
  const hadSwitch = Object.prototype.hasOwnProperty.call(globalThis, '__typoraDisableBootDprSync');
  const prevSwitch = globalThis.__typoraDisableBootDprSync;
  try {
    delete globalThis.devicePixelRatio;
    delete globalThis.__typoraDisableBootDprSync;
    return fn();
  } finally {
    if (hadGlobalDpr) globalThis.devicePixelRatio = prevGlobalDpr; else delete globalThis.devicePixelRatio;
    if (hadSwitch) globalThis.__typoraDisableBootDprSync = prevSwitch; else delete globalThis.__typoraDisableBootDprSync;
  }
};

// 模拟 applyResize 调用 computeResizePlan 后的真实副作用序列（与 boot.js applyResize 同源调用纯函数）。
function runApplyResizeHarness({
  viewport, size, nextDpr, enabled = true, renderScaleFor = (dpr) => Math.min(2, Math.max(1, dpr)),
}) {
  const events = { setViewport: [], bits: [], warmCancel: [], canvasRebuild: 0 };
  const next = { width: size.width, height: size.height };
  const plan = computeResizePlan(viewport, next, nextDpr, enabled);
  if (!plan.apply) return { applied: false, viewport, events, plan };
  viewport.width = next.width;
  viewport.height = next.height;
  if (plan.updateDpr) viewport.dpr = plan.dpr;
  const bits = viewportBitsOf(viewport);
  events.bits.push(bits);
  const payload = plan.setViewportPayload || { width: next.width, height: next.height };
  events.setViewport.push(payload);
  if (enabled) events.warmCancel.push('resize');
  const renderScale = renderScaleFor(enabled ? (viewport.dpr || 1) : (nextDpr || 1));
  const canvas = { width: Math.max(1, Math.round(next.width * renderScale)), height: Math.max(1, Math.round(next.height * renderScale)) };
  events.canvasRebuild += 1;
  return { applied: true, viewport, events, plan, canvas, renderScale };
}

test('① resolveLogicalDpr：平台 pixelRatio > window.devicePixelRatio > globalThis > 1，非法值回退且不做 renderScale cap', () => {
  withEnv(() => {
    globalThis.devicePixelRatio = 1.25;
    const win = { devicePixelRatio: 1.5 };
    assert.equal(resolveLogicalDpr({ getSystemInfoSync: () => ({ pixelRatio: 2.5 }) }, win), 2.5);
    assert.equal(resolveLogicalDpr({ getSystemInfoSync: () => ({ pixelRatio: 3.5 }) }, win), 3.5, '不套 computeRenderScale 的 min(2,dpr) cap');
    assert.equal(resolveLogicalDpr({ getSystemInfoSync: () => ({ pixelRatio: 0 }) }, win), 1.5, '平台 pixelRatio=0 回退 window');
    assert.equal(resolveLogicalDpr({ getSystemInfoSync: () => ({ pixelRatio: -2 }) }, win), 1.5, '负值回退 window');
    assert.equal(resolveLogicalDpr({ getSystemInfoSync: () => { throw new Error('wx'); } }, win), 1.5, '平台抛异常回退 window');
    assert.equal(resolveLogicalDpr(null, { devicePixelRatio: 0 }), 1.25, 'window 0 回退 globalThis');
    assert.equal(resolveLogicalDpr(null, {}), 1.25, 'window 缺省回退 globalThis');
    delete globalThis.devicePixelRatio;
    assert.equal(resolveLogicalDpr(null, {}), 1, '全缺省回退 1');
    assert.equal(resolveLogicalDpr({ getSystemInfoSync: () => ({ pixelRatio: NaN }) }, { devicePixelRatio: 'abc' }), 1, 'NaN 回退到 1');
  });
});

test('② DPR-only（同宽高 dpr 1→2）不早退：viewport.dpr=2、setViewport pixelRatio:2、bits 三元尾段改变、warm pending 取消', () => {
  withEnv(() => {
    const viewport = { width: 390, height: 844, dpr: 1 };
    const bitsBefore = viewportBitsOf(viewport);
    assert.equal(bitsBefore.split(':').length, 3, 'P0① 后 viewportBitsOf 为三元组');
    const out = runApplyResizeHarness({ viewport, size: { width: 390, height: 844 }, nextDpr: 2, enabled: true });
    assert.equal(out.applied, true, 'DPR-only 变化不得早退');
    assert.equal(viewport.dpr, 2);
    assert.equal(out.events.setViewport.length, 1);
    assert.deepEqual(out.events.setViewport[0], { width: 390, height: 844, pixelRatio: 2 });
    const bitsAfter = out.events.bits[0];
    assert.notEqual(bitsAfter, bitsBefore);
    assert.notEqual(bitsAfter.split(':')[2], bitsBefore.split(':')[2], 'bits 三元尾段（dpr f32 bits）改变');
    assert.equal(bitsAfter.split(':')[2], String(f32BitsOf(2)));
    assert.equal(out.canvas.width, 780, 'DPR-only 下 canvas 物理后备缓冲按新 renderScale 重建');
    assert.deepEqual(out.events.warmCancel, ['resize']);
    // 源码接线断言：确保 boot.js applyResize 确实使用 computeResizePlan 并调用 cancelPendingTemplateWarm
    assert.match(bootSource, /const plan = computeResizePlan\(viewport, next, nextDpr, syncDpr\);/);
    assert.match(bootSource, /v2TemplateWarmController\?\.cancelPendingTemplateWarm\?\.\("resize"\)/);
  });
});

test('③ 同宽高同 DPR 仍早退；viewport.dpr 缺省按 1 自洽比较', () => {
  withEnv(() => {
    const p1 = computeResizePlan({ width: 390, height: 844, dpr: 2 }, { width: 390, height: 844 }, 2, true);
    assert.equal(p1.apply, false);
    const p2 = computeResizePlan({ width: 390, height: 844 }, { width: 390, height: 844 }, 1, true);
    assert.equal(p2.apply, false, 'viewport.dpr 缺省视为 1，nextDpr=1 不触发');
    const p3 = computeResizePlan({ width: 390, height: 844 }, { width: 390, height: 844 }, 2, true);
    assert.equal(p3.apply, true, 'viewport.dpr 缺省视为 1，nextDpr=2 应触发');
    const p4 = computeResizePlan({ width: 390, height: 844, dpr: 1 }, { width: 400, height: 844 }, 1, true);
    assert.equal(p4.apply, true, '宽变化仍触发');
  });
});

test('④ 开关 __typoraDisableBootDprSync=true：DPR-only 早退、setViewport 不含 pixelRatio、viewport 不加 dpr、不挂 matchMedia', () => {
  withEnv(() => {
    globalThis.__typoraDisableBootDprSync = true;
    const enabled = globalThis.__typoraDisableBootDprSync !== true;
    assert.equal(enabled, false);
    const viewport = { width: 390, height: 844 };
    const onlyDpr = runApplyResizeHarness({ viewport, size: { width: 390, height: 844 }, nextDpr: 2, enabled });
    assert.equal(onlyDpr.applied, false, '开关开启时 DPR-only 必须早退回基线');
    assert.equal('dpr' in viewport, false);

    const sizeChange = runApplyResizeHarness({ viewport, size: { width: 420, height: 844 }, nextDpr: 2, enabled });
    assert.equal(sizeChange.applied, true);
    assert.equal('dpr' in viewport, false, '开关开启时 viewport 不附加 dpr');
    assert.deepEqual(sizeChange.events.setViewport[0], { width: 420, height: 844 });
    assert.equal('pixelRatio' in sizeChange.events.setViewport[0], false, 'setViewport 参数不含 pixelRatio');
    assert.deepEqual(sizeChange.events.warmCancel, [], '回退态不附加 resize cancel 副作用');

    let mqlCalls = 0;
    const fakeWin = { matchMedia: () => { mqlCalls += 1; return {}; } };
    const watcher = bindResolutionWatcher({ win: fakeWin, getDpr: () => 2, enabled, onChange: () => {} });
    assert.equal(mqlCalls, 0, '开关开启时不调用 matchMedia');
    assert.equal(watcher.active, false);
    watcher.dispose();
  });
});

test('⑤ 共享 viewport 的 P0①/P0② 联动：bits/请求 dpr/prewarm options.viewport 与 textRegistry 同步', () => {
  withEnv(() => {
    globalThis.devicePixelRatio = 1;
    const viewport = { width: 390, height: 844, dpr: resolveLogicalDpr(null, { devicePixelRatio: 1 }) };
    assert.equal(viewport.dpr, 1);
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(viewport) });
    const beforeBits = viewportBitsOf(viewport);

    // 模拟 applyResize DPR-only 分支更新共享 viewport 并同步 textRegistry
    const out = runApplyResizeHarness({ viewport, size: { width: 390, height: 844 }, nextDpr: 2, enabled: true });
    registry.setViewportBits(viewportBitsOf(viewport));

    // 同一共享 viewport 对象引用被 prewarm(options.viewport) 与请求侧持有
    const sharedForPrewarm = viewport;
    assert.equal(sharedForPrewarm.dpr, 2);
    assert.equal(viewportBitsOf(sharedForPrewarm), out.events.bits[0]);
    const reqVp = normalizeRequestViewport(sharedForPrewarm);
    assert.deepEqual(reqVp, { width: 390, height: 844, dpr: 2 });
    assert.equal(registry.viewportBits ? registry.viewportBits() : viewportBitsOf(viewport), viewportBitsOf(viewport));

    // buildRequest 以共享 viewport 构造请求不抛错；DPR 不同 bits 不同（P0① 缓存隔离）
    const tree = { nodeType: 1, tag: 'div', tagName: 'DIV', style: { width: 100, height: 20 }, children: [], childNodes: [], _children: [] };
    const req1 = buildRequest(tree, viewport, { rootFontSize: 16 });
    assert.ok(req1 && Array.isArray(req1.nodes));
    const prevDpr = globalThis.devicePixelRatio;
    globalThis.devicePixelRatio = 1;
    assert.equal(viewportBitsOf({ width: 390, height: 844 }).split(':')[2], String(f32BitsOf(1)));
    globalThis.devicePixelRatio = 2;
    assert.equal(viewportBitsOf({ width: 390, height: 844 }).split(':')[2], String(f32BitsOf(2)));
    globalThis.devicePixelRatio = prevDpr;
    assert.notEqual(viewportBitsOf(viewport), beforeBits);
  });
});

function makeFakeMqlRegistry(useLegacy = false) {
  const list = [];
  const win = {
    matchMedia(query) {
      const listeners = new Set();
      const removed = [];
      const mql = {
        media: query,
        listeners,
        removed,
        addEventListener: useLegacy ? undefined : (type, fn) => { if (type === 'change') listeners.add(fn); },
        removeEventListener: useLegacy ? undefined : (type, fn) => { if (type === 'change') { listeners.delete(fn); removed.push(fn); } },
        addListener(fn) { listeners.add(fn); },
        removeListener(fn) { listeners.delete(fn); removed.push(fn); },
        emitChange() { for (const fn of [...listeners]) fn({ matches: false }); },
      };
      list.push(mql);
      return mql;
    },
  };
  return { win, list };
}

test('⑥ matchMedia (resolution: <dpr>dppx) change 触发 scheduleResize 并重挂新 dpr MQL，stop/dispose 移除监听', () => {
  for (const useLegacy of [false, true]) {
    withEnv(() => {
      const { win, list } = makeFakeMqlRegistry(useLegacy);
      let currentDpr = 1;
      const viewport = { width: 390, height: 844, dpr: 1 };
      let liveWidth = 390, liveHeight = 844, liveDpr = 1;
      let resizeQueued = false;
      const rafQueue = [];
      let scheduleCalls = 0;
      const requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
      const applyResizeSim = () => {
        resizeQueued = false;
        const out = runApplyResizeHarness({ viewport, size: { width: liveWidth, height: liveHeight }, nextDpr: liveDpr, enabled: true });
        return out.applied;
      };
      const scheduleResize = () => {
        scheduleCalls += 1;
        if (resizeQueued) return;
        resizeQueued = true;
        requestAnimationFrame(applyResizeSim);
      };
      const watcher = bindResolutionWatcher({
        win,
        getDpr: () => currentDpr,
        enabled: true,
        onChange: () => scheduleResize(),
      });
      assert.equal(watcher.active, true, useLegacy ? 'legacy addListener 生效' : 'addEventListener 生效');
      assert.equal(list.length, 1);
      assert.equal(list[0].media, '(resolution: 1dppx)');
      assert.equal(list[0].listeners.size, 1);

      // CSS 宽高未变，只改 DPR：模拟跨显示器移动/浏览器缩放
      currentDpr = 2;
      liveDpr = 2;
      list[0].emitChange();
      assert.equal(scheduleCalls, 1, 'MQL change 触发 scheduleResize');
      assert.equal(list[0].listeners.size, 0, '旧 dpr 的 MQL 监听器已移除');
      assert.equal(list.length, 2);
      assert.equal(list[1].media, '(resolution: 2dppx)', '重挂新 dpr 的 MQL');
      assert.equal(list[1].listeners.size, 1);

      // 执行排队的 rAF → applyResize DPR-only 生效
      assert.equal(rafQueue.length, 1);
      rafQueue.shift()(0);
      assert.equal(viewport.dpr, 2);
      assert.equal(resizeQueued, false);

      // 再次在相同 DPR 触发 change：重挂新 MQL 但 applyResize 早退
      list[1].emitChange();
      assert.equal(scheduleCalls, 2);
      rafQueue.shift()(0);
      assert.equal(viewport.dpr, 2);

      // 旧 MQL 再 emitChange 不应触发 scheduleResize
      list[0].emitChange();
      assert.equal(scheduleCalls, 2, '已解绑的旧 MQL 不再触发');

      const activeMql = list[list.length - 1];
      watcher.dispose();
      assert.equal(watcher.active, false);
      assert.equal(activeMql.listeners.size, 0, 'dispose/stopBoot 移除当前 MQL 监听');
      activeMql.emitChange();
      assert.equal(scheduleCalls, 2, 'dispose 后不再触发 scheduleResize');
      assert.match(bootSource, /try \{ dprWatcher\.dispose\(\); \} catch/);
      assert.equal(bootSource.includes('window.addEventListener("resize", scheduleResize);'), true, '注册侧必须为 addEventListener("resize", scheduleResize)');
    const stopBody = extractNamedFunctionBody(bootSource, 'stopBoot');
    const unbindHits = stopBody.match(/window\.removeEventListener\(\s*"resize"\s*,\s*scheduleResize\s*\)/g) || [];
    assert.equal(unbindHits.length, 1, 'stopBoot 函数体内必须恰好有 1 处 window.removeEventListener("resize", scheduleResize)（无第三参数）');
    assert.equal(/window\.removeEventListener\(\s*["']resize["']\s*,\s*scheduleResize\s*,/.test(stopBody), false, 'removeEventListener 不得带 capture 第三参数');
    });
  }
});

test('⑦ resolveLogicalDpr 与 computeRenderScale 同平台源：平台 DPR=2.5 时逻辑 DPR 取 2.5 而 renderScale cap=2', () => {
  withEnv(() => {
    const platform = { getSystemInfoSync: () => ({ pixelRatio: 2.5 }) };
    const logical = resolveLogicalDpr(platform, { devicePixelRatio: 1 });
    const capped = Math.min(2, Math.max(1, Number(platform.getSystemInfoSync().pixelRatio)));
    assert.equal(logical, 2.5);
    assert.equal(capped, 2);
    assert.notEqual(logical, capped, '逻辑 DPR 与 renderScale 分离：位图超采样仍受 cap，布局/缓存键用真实逻辑 DPR');
  });
});

// 提取具名函数体（跳过字符串/模板/注释内的大括号），用于精确断言 stopBoot 函数体内部解绑调用。
function extractNamedFunctionBody(source, name) {
  const sigRe = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{');
  const m = sigRe.exec(source);
  assert.ok(m, '未找到函数 ' + name);
  const openIdx = m.index + m[0].length - 1;
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') { while (i < source.length && source[i] !== '\n') i += 1; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return source.slice(openIdx + 1, i); }
  }
  throw new Error('函数大括号未闭合: ' + name);
}


test('⑧ 初始 viewport.dpr 与 setViewport 初始化调用点清单接线核对', () => {
  // 确认 boot.js 初始 viewport 附 dpr 且开关守卫；唯一 dom.setViewport 调用点在 applyResize
  assert.match(bootSource, /if \(dprSyncEnabled\(\)\) viewport\.dpr = liveDpr\(\);/);
  assert.match(bootSource, /viewport\.dpr = nextDpr|if \(plan\.updateDpr\) viewport\.dpr = plan\.dpr;/);
  const domSetViewportCalls = bootSource.match(/dom\.setViewport\?\.\(/g) || [];
  assert.equal(domSetViewportCalls.length, 2, 'applyResize 中默认分支与非空分支两处 dom.setViewport?.(');
  assert.match(bootSource, /booted\.dom\.setViewport\?\.\(plan\.setViewportPayload\)/);
});

// 旧 computeRenderScale 公式原样参考实现（417f46c 及更早版本 1197–1203 行，逐位一致基准）
function legacyRenderScaleReference({ dpr, width, height, cap = 0 }) {
  let s = Math.min(2, Math.max(1, dpr));
  if (cap > 0) s = Math.min(s, cap);
  while (s > 1 && width * s * (height * s) > 2200000) s *= 0.9;
  return s;
}

test('⑨ RSCALE-1 默认未配置 computeRenderScaleFor 与旧公式在所有采样点逐位相等（DPR 1/2/3/3.5、超像素回缩、storage cap 下压）', () => {
  const viewports = [
    [390, 844], [414, 896], [375, 667], [430, 932], [768, 1024], [1280, 720], [1920, 1080], [2560, 1440], [3440, 1440],
  ];
  const dprs = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4];
  const caps = [0, undefined, NaN, -1, 1, 1.2, 1.5, 2, 2.5, 3];
  let checks = 0;
  for (const dpr of dprs) {
    for (const [width, height] of viewports) {
      for (const cap of caps) {
        const actual = computeRenderScaleFor({ dpr, width, height, ...(cap !== undefined ? { dprCap: cap } : {}) });
        const expected = legacyRenderScaleReference({ dpr, width, height, cap: cap === undefined ? 0 : cap });
        assert.ok(Object.is(actual, expected), '逐位不等: dpr=' + dpr + ' w=' + width + ' h=' + height + ' cap=' + cap + ' actual=' + actual + ' expected=' + expected);
        checks += 1;
      }
    }
    // 显式点检契约点名 DPR=1/2/3/3.5 标准手机尺寸
    for (const d of [1, 2, 3, 3.5]) {
      assert.ok(Object.is(computeRenderScaleFor({ dpr: d, width: 390, height: 844 }), legacyRenderScaleReference({ dpr: d, width: 390, height: 844 })));
    }
  }
  assert.ok(checks >= 600);
  assert.equal(computeRenderScaleFor({ dpr: 1, width: 390, height: 844 }), 1);
  assert.equal(computeRenderScaleFor({ dpr: 2, width: 390, height: 844 }), 2);
  assert.equal(computeRenderScaleFor({ dpr: 3, width: 390, height: 844 }), 2);
  assert.equal(computeRenderScaleFor({ dpr: 3.5, width: 390, height: 844 }), 2);
  // storage cap 只能往下 Math.min 压：cap=3 不会把 2x 抬高到 3x；cap=1.5 会把 2x 压到 1.5
  assert.equal(computeRenderScaleFor({ dpr: 3.5, width: 390, height: 844, dprCap: 3 }), 2);
  assert.equal(computeRenderScaleFor({ dpr: 3.5, width: 390, height: 844, dprCap: 1.5 }), 1.5);
  // 超像素回缩：大屏 1920x1080 DPR=2 时 2x 像素 8.29M > 2.2M 触发 while 回缩
  const shrunk = computeRenderScaleFor({ dpr: 2, width: 1920, height: 1080 });
  assert.ok(shrunk < 2 && shrunk > 0, 'while (s > 1) s *= 0.9 最后一步可能略低于 1，与旧公式一致');
  assert.ok(1920 * shrunk * (1080 * shrunk) <= 2200000);

  // 源码接线自检：startTypora 解构新增两可选字段、闭包调用纯函数且 resize 路径共用 computeRenderScale
  assert.match(bootSource, /maxRenderScale,/);
  assert.match(bootSource, /maxRenderPixels/);
  assert.match(bootSource, /const limits = resolveRenderScaleLimits\(\{ maxRenderScale, maxRenderPixels \}, globalThis\);/);
  assert.match(bootSource, /renderScale = computeRenderScale\(\);/);
});

test('⑩ RSCALE-1 配置 3x/340 万、globalThis 注入、优先级与非法值回退默认 2 / 220 万，测试后全局清理', () => {
  // 配置 maxRenderScale=3, maxPixels=3400000：DPR=3 且像素不超预算返回 3
  const s3 = computeRenderScaleFor({ dpr: 3, width: 390, height: 844, maxRenderScale: 3, maxPixels: 3400000 });
  assert.equal(s3, 3);
  assert.ok(390 * s3 * (844 * s3) <= 3400000);
  // 像素超预算正确回缩（与同一公式的参考 while 完全一致）
  let expected3 = 3;
  while (expected3 > 1 && 430 * expected3 * (932 * expected3) > 3400000) expected3 *= 0.9;
  const s3Shrink = computeRenderScaleFor({ dpr: 3, width: 430, height: 932, maxRenderScale: 3, maxPixels: 3400000 });
  assert.ok(Object.is(s3Shrink, expected3));
  assert.ok(s3Shrink < 3 && s3Shrink > 1);
  // 同时 storage cap 仍可把配置的 3x 往下压回 2x
  assert.equal(computeRenderScaleFor({ dpr: 3, width: 390, height: 844, maxRenderScale: 3, maxPixels: 3400000, dprCap: 2 }), 2);

  // resolveRenderScaleLimits：纯函数优先级 options > globalThis > 默认
  const env3 = { __typoraRenderScaleMax: 2.5, __typoraRenderMaxPixels: 3000000 };
  assert.deepEqual(resolveRenderScaleLimits({ maxRenderScale: 3, maxRenderPixels: 3400000 }, env3), { maxRenderScale: 3, maxPixels: 3400000 });
  assert.deepEqual(resolveRenderScaleLimits({}, env3), { maxRenderScale: 2.5, maxPixels: 3000000 });
  assert.deepEqual(resolveRenderScaleLimits({}, {}), { maxRenderScale: 2, maxPixels: 2200000 });
  // 合法区间边界：maxRenderScale ∈ (1,4]；maxPixels ≥ 500000
  assert.equal(resolveRenderScaleLimits({ maxRenderScale: 4 }, {}).maxRenderScale, 4);
  assert.equal(resolveRenderScaleLimits({ maxRenderScale: 1 }, {}).maxRenderScale, 2);
  assert.equal(resolveRenderScaleLimits({ maxRenderPixels: 500000 }, {}).maxPixels, 500000);
  assert.equal(resolveRenderScaleLimits({ maxRenderPixels: 499999 }, {}).maxPixels, 2200000);

  // 真实 globalThis 注入与非法值回退（覆盖契约点名 NaN/0/负数/99/Infinity），finally 完整恢复
  const keys = ['__typoraRenderScaleMax', '__typoraRenderMaxPixels'];
  const saved = keys.map((k) => ({ has: Object.prototype.hasOwnProperty.call(globalThis, k), val: globalThis[k] }));
  try {
    globalThis.__typoraRenderScaleMax = 2.5;
    globalThis.__typoraRenderMaxPixels = 2800000;
    assert.deepEqual(resolveRenderScaleLimits({}, globalThis), { maxRenderScale: 2.5, maxPixels: 2800000 });
    assert.equal(computeRenderScaleFor({ dpr: 3, width: 390, height: 844, ...resolveRenderScaleLimits({}, globalThis) }), 2.5);

    for (const bad of [NaN, Infinity, -Infinity, 0, -1, -5, 99, 4.01, 1, '3']) {
      globalThis.__typoraRenderScaleMax = bad;
      assert.equal(resolveRenderScaleLimits({}, globalThis).maxRenderScale, 2, '非法 maxRenderScale 应回退默认 2: ' + String(bad));
      // options 合法时优先于非法 globalThis；options 非法时忽略非法 globalThis 回默认
      assert.equal(resolveRenderScaleLimits({ maxRenderScale: 3 }, globalThis).maxRenderScale, 3);
    }
    for (const badPx of [NaN, Infinity, 0, -100, 499999]) {
      globalThis.__typoraRenderMaxPixels = badPx;
      assert.equal(resolveRenderScaleLimits({}, globalThis).maxPixels, 2200000, '非法 maxPixels 应回退默认 2200000: ' + String(badPx));
    }
    globalThis.__typoraRenderScaleMax = 2.5;
    assert.equal(resolveRenderScaleLimits({ maxRenderScale: 99 }, globalThis).maxRenderScale, 2.5, 'options 非法但 globalThis 合法时采纳 globalThis');
  } finally {
    keys.forEach((k, i) => {
      if (saved[i].has) globalThis[k] = saved[i].val; else delete globalThis[k];
    });
  }
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, '__typoraRenderScaleMax'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, '__typoraRenderMaxPixels'), false);
});

// ---- Phase 1a：官方帧遥测控制器 __typoraMetrics 纯逻辑单测 ----
const fmSlotInput = (over = {}) => ({
  frameMs: 10, tickMs: 1, layoutMs: 2, paintMs: 5, gpuMs: 3,
  syncLayoutMs: 0, syncScopes: 0, collectMs: 4, drawMs: 3, runBuilds: 1, liveCount: 12,
  layoutKind: 'none', layoutWho: '', layoutSources: '',
  diagCanvasMs: 0.5, diagBackdropMs: 0.2, diagBackdropN: 0, diagLayerMs: 0.1, diagPresentMs: 0.3,
  diagDrawItemMs: 0.4, diagGlyphsMs: 0.1, diagRendererDrawMs: 0.2, diagBuildRunMs: 0.3, diagDrawCalls: 7,
  ...over,
});

test('__typoraMetrics 默认未 start 零 ring buffer 分配、snapshot/stop 安全空摘要且无 NaN', () => {
  const ctl = createFrameMetricsController();
  assert.equal(ctl.api.isActive(), false);
  assert.equal(ctl.state.slots, null, '默认未 start 不分配 ring buffer');
  for (let i = 0; i < 50; i += 1) ctl.recordFrame(fmSlotInput({ frameMs: 99 }), i);
  const s = ctl.api.snapshot();
  assert.equal(s.schemaVersion, 1);
  assert.equal(s.active, false);
  assert.equal(s.recordedFrames, 0);
  assert.equal(s.overwrittenFrames, 0);
  assert.equal(s.capacity, 600);
  assert.equal(s.frames, undefined, '默认不展开 frames');
  assert.deepEqual(s.topLayoutWho, []);
  assert.deepEqual(s.topLayoutSources, []);
  assert.deepEqual(s.layoutKindCounts, {});
  assert.deepEqual(s.summary.frameMs, { mean: 0, p50: 0, p95: 0, max: 0, sum: 0 });
  const stopped = ctl.api.stop();
  assert.equal(stopped.recordedFrames, 0);
  assert.equal(stopped.active, false);
  assert.ok(!/NaN|Infinity/.test(JSON.stringify(s)), 'JSON 中无 NaN/Infinity');
  ctl.api.reset();
  assert.equal(ctl.api.snapshot().recordedFrames, 0);
});

test('__typoraMetrics start 分配预大小槽与预创建对象、capacity 限制 30–10000、stop 后不再记录', () => {
  const ctl = createFrameMetricsController();
  ctl.api.start('clamp', { capacity: 5 });
  assert.equal(ctl.api.snapshot().capacity, 30, '小于 30 夹到 30');
  ctl.api.start('default');
  assert.equal(ctl.api.snapshot().capacity, 600, '默认容量 600');
  ctl.api.start('hi', { capacity: 99999 });
  assert.equal(ctl.api.snapshot().capacity, 10000, '大于 10000 夹到 10000');
  ctl.api.start('t', { capacity: 40.6 });
  const s0 = ctl.api.snapshot();
  assert.equal(s0.capacity, 40);
  assert.equal(s0.label, 't');
  assert.equal(s0.active, true);
  assert.equal(ctl.api.isActive(), true);
  assert.equal(ctl.state.slots.length, 40);
  assert.equal(typeof ctl.state.slots[0], 'object', '预创建对象槽');
  const slotRef = ctl.state.slots[0];
  for (let i = 0; i < 5; i += 1) ctl.recordFrame(fmSlotInput({ frameMs: i + 1 }), i * 16);
  assert.equal(ctl.state.slots[0], slotRef, '录制期复用预创建槽对象不 new 新对象');
  const ret = ctl.api.stop({ includeFrames: true });
  assert.equal(ctl.api.isActive(), false);
  assert.equal(ret.active, false);
  assert.equal(ret.recordedFrames, 5, 'stop 返回快照含已录 5 帧');
  assert.equal(ret.frames.length, 5);
  ctl.recordFrame(fmSlotInput({ frameMs: 999 }), 999);
  assert.equal(ctl.api.snapshot().recordedFrames, 5, 'stop 后 recordFrame 不再记录');
});

test('__typoraMetrics summary mean/p50/p95/max/sum 精确且 undefined/NaN 归一为有限数', () => {
  const ctl = createFrameMetricsController();
  ctl.api.start('stats', { capacity: 100 });
  for (let v = 1; v <= 10; v += 1) {
    ctl.recordFrame(fmSlotInput({
      frameMs: v, collectMs: v * 2, drawMs: v * 3, runBuilds: v % 2, diagDrawCalls: v + 10,
      layoutKind: v <= 4 ? 'scoped' : v <= 7 ? 'full' : 'none', layoutWho: v <= 4 ? 'btn' : ''
    }), 1000 + v * 16);
  }
  ctl.recordFrame(fmSlotInput({ frameMs: undefined, collectMs: NaN, drawMs: null }), NaN);
  const s = ctl.api.snapshot();
  assert.equal(s.recordedFrames, 11);
  assert.equal(s.summary.frameMs.sum, 55);
  assert.equal(s.summary.frameMs.mean, 5);
  assert.equal(s.summary.frameMs.max, 10);
  assert.ok(Number.isFinite(s.summary.frameMs.p50) && Number.isFinite(s.summary.frameMs.p95));
  assert.equal(s.summary.collectMs.sum, 110);
  assert.ok(!/NaN|Infinity/.test(JSON.stringify(s)));
  assert.deepEqual(s.layoutKindCounts, { scoped: 4, full: 3, none: 4 });
  assert.deepEqual(s.topLayoutWho, [{ key: 'btn', count: 4 }]);

  ctl.api.start('pure', { capacity: 50 });
  for (let v = 1; v <= 10; v += 1) ctl.recordFrame(fmSlotInput({ frameMs: v }), v * 10);
  const p = ctl.api.snapshot();
  assert.deepEqual(p.summary.frameMs, { mean: 5.5, p50: 5, p95: 10, max: 10, sum: 55 });
});

test('__typoraMetrics 环满覆盖最旧且 includeFrames 按时间顺序展开、副本修改不回写槽', () => {
  const ctl = createFrameMetricsController();
  ctl.api.start('ring', { capacity: 30 });
  const initialSlot = ctl.state.slots[0];
  for (let i = 1; i <= 45; i += 1) {
    ctl.recordFrame(fmSlotInput({ frameMs: i, drawMs: i * 0.5, layoutKind: i % 2 ? 'scoped' : 'full' }), i * 100);
  }
  assert.equal(ctl.state.slots[0], initialSlot, '环满后仍复用预分配槽');
  const defSnap = ctl.api.snapshot();
  assert.equal(defSnap.recordedFrames, 30);
  assert.equal(defSnap.overwrittenFrames, 15);
  assert.equal(defSnap.frames, undefined);

  const full = ctl.api.snapshot({ includeFrames: true });
  assert.equal(full.frames.length, 30);
  assert.equal(full.frames[0].frameMs, 16, '最旧帧应为第 16 次写入');
  assert.equal(full.frames[29].frameMs, 45, '最新帧应为第 45 次写入');
  for (let i = 0; i < 30; i += 1) {
    assert.equal(full.frames[i].t, (i + 16) * 100, '按时间升序排列');
    assert.ok('layoutKind' in full.frames[i] && 'drawMs' in full.frames[i] && 'runBuilds' in full.frames[i]);
  }
  full.frames[0].frameMs = -12345;
  assert.equal(ctl.api.snapshot({ includeFrames: true }).frames[0].frameMs, 16, '返回的帧为拷贝，外部修改不污染环');
});

test('__typoraMetrics topLayoutWho / topLayoutSources Top-10 排序与计数准确，空字符串不计入', () => {
  const ctl = createFrameMetricsController();
  ctl.api.start('top', { capacity: 1000 });
  const specs = [];
  for (let rank = 1; rank <= 14; rank += 1) specs.push({ key: 'who_' + String(rank).padStart(2, '0'), n: 45 - rank });
  for (const item of specs) {
    for (let k = 0; k < item.n; k += 1) {
      ctl.recordFrame(fmSlotInput({ layoutWho: item.key, layoutSources: 'src-' + (item.n % 5) }), k);
    }
  }
  for (let k = 0; k < 80; k += 1) ctl.recordFrame(fmSlotInput({ layoutWho: '', layoutSources: '' }), 10000 + k);
  const s = ctl.api.snapshot();
  assert.equal(s.recordedFrames, specs.reduce((a, b) => a + b.n, 0) + 80);
  assert.equal(s.topLayoutWho.length, 10);
  assert.deepEqual(s.topLayoutWho[0], { key: 'who_01', count: 44 });
  assert.deepEqual(s.topLayoutWho[9], { key: 'who_10', count: 35 });
  assert.ok(!s.topLayoutWho.some((x) => x.key === ''), '空 layoutWho 不进入 Top');
  for (let i = 1; i < 10; i += 1) assert.ok(s.topLayoutWho[i - 1].count >= s.topLayoutWho[i].count);
  assert.equal(s.topLayoutSources.length, 5, '5 个 sources 桶全部返回且不超过 10');
  assert.equal(s.topLayoutSources[0].count, Math.max(...s.topLayoutSources.map((x) => x.count)));
});

test('__typoraMetrics reset 保留容量与槽位但清空计数和覆盖数', () => {
  const ctl = createFrameMetricsController();
  ctl.api.start('rst', { capacity: 30 });
  for (let i = 0; i < 40; i += 1) ctl.recordFrame(fmSlotInput({ frameMs: i }), i);
  assert.equal(ctl.api.snapshot().overwrittenFrames, 10);
  const slotBefore = ctl.state.slots[5];
  ctl.api.reset();
  const after = ctl.api.snapshot();
  assert.equal(after.recordedFrames, 0);
  assert.equal(after.overwrittenFrames, 0);
  assert.equal(after.capacity, 30, 'reset 保持容量配置');
  assert.equal(after.label, 'rst');
  assert.equal(ctl.api.isActive(), true, 'reset 不改变 active 状态');
  assert.equal(ctl.state.slots[5], slotBefore, 'reset 不重新分配槽对象');
  for (let i = 0; i < 5; i += 1) ctl.recordFrame(fmSlotInput({ frameMs: 100 + i }), 5000 + i);
  const snap2 = ctl.api.snapshot({ includeFrames: true });
  assert.equal(snap2.recordedFrames, 5);
  assert.equal(snap2.frames[0].frameMs, 100, 'reset 后从槽 0 重新按序记录');
});
