import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveLogicalDpr, computeResizePlan, bindResolutionWatcher,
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
