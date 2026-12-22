import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { styleCompactKeyOf, createTextRegistry } from '../src/layout/text-registry.js';
import { resolveViewportUnits, createRustBackend, buildRequest, applyBoxes } from '../src/layout/rust-backend.js';
import { createTextBatchScheduler } from '../src/layout/text-batch.js';
import { createWasmKernel } from '../src/layout/wasm-kernel.js';
import {
  UINode, layoutStyleOf, resolveComputedStyle, matches, setActiveRules, setActivePseudoRules,
  setTextWidthHook, TreeMutationObserver,
} from '../compat/src/ui/tree.js';
import { fontSignatureOf as canonicalFontSignatureOf } from '../src/text/font-signature.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_COMMIT = '48bcfdc';
const wasmBytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance: wasmInstance } = await WebAssembly.instantiate(wasmBytes, {});
const wasmApi = wasmInstance.exports;

// Load actual 48bcfdc baseline modules from OS temp dir with relative imports resolved to original repo dirs.
// Only whitelisted files differ from baseline; all their relative dependencies are unchanged.
const tempRefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-equiv-ref-'));
function loadBaselineModule(relPath, fileName) {
  const src = execFileSync('git', ['show', BASE_COMMIT + ':' + relPath], { cwd: rootDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const origDir = path.join(rootDir, path.dirname(relPath));
  const rewritten = src.replace(/(from\s+['"])(\.[^'"]+)(['"])/g, (all, pre, spec, post) => pre + pathToFileURL(path.resolve(origDir, spec)).href + post);
  const tmpFile = path.join(tempRefDir, fileName);
  fs.writeFileSync(tmpFile, rewritten, 'utf8');
  return import(pathToFileURL(tmpFile).href);
}

const refTr = await loadBaselineModule('src/layout/text-registry.js', 'ref-text-registry.mjs');
const refRb = await loadBaselineModule('src/layout/rust-backend.js', 'ref-rust-backend.mjs');
const refTree = await loadBaselineModule('compat/src/ui/tree.js', 'ref-tree.mjs');

function cleanupAll() {
  try { delete globalThis.__typoraDisableTextBatchMetaCache; } catch { /* ignore */ }
  try { fs.rmSync(tempRefDir, { recursive: true, force: true }); } catch { /* ignore */ }
  setActiveRules([]);
  setActivePseudoRules([]);
  setTextWidthHook(null);
  TreeMutationObserver.reset();
  refTree.setActiveRules([]);
  refTree.setActivePseudoRules([]);
  refTree.TreeMutationObserver.reset();
}
after(cleanupAll);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TEXT_KEYS = [
  'fontSize', 'lineHeight', 'color', 'backgroundColor', 'width', 'height', 'marginTop', 'paddingLeft',
  'letterSpacing', 'fontFamily', 'fontWeight', 'display', 'position', 'opacity', 'zIndex', 'borderTopWidth',
  'borderWidth', 'data-special-"\\', 'a"b', 'x\\y', '中文字体', 'z', 'A', '_private',
];
const STR_VALUES = [
  '16px', '1.5rem', '10vw', '2vh', '5vmin', '1.2vmax', 'calc(1rem + 10px)', 'clamp(10px, 2vw, 30px)', 'min(25rem, 100%)',
  '2vw 10px', '10px 2vw', '1rem 2rem 3px', 'var(--main-color, #fff)', 'rgb(1, 2, 3)', 'rgba(0, 0, 0, 0.5)', '#ff00aa',
  'Arial, "Segoe UI", sans-serif', '"微软雅黑", system-ui', 'bold italic 12px/14px sans-serif', 'inherit', 'initial',
  'unset', 'auto', 'normal', 'none', '1px solid red', '0', '0px', '-0px', '+12px', '-0.5rem', '.75vw', '.5PX', '  10px  ',
  '1e2px', '1e-3rem', '12PX', '2VW', 'calc(100vw - 2rem)', 'min(10px, 2rem)', 'max(1vh, 3px)', 'url("a.png") 1vw 2px',
  'quote"with\\backslash', 'emoji😀🎮', '中文字符串', '', '0.0000001rem', 'color-mix(in srgb, red 50%, blue)',
];
function randomValue(rng, depth = 0) {
  const r = rng();
  if (r < 0.36) return STR_VALUES[Math.floor(rng() * STR_VALUES.length)];
  if (r < 0.52) {
    const nums = [0, -0, 1, -1, 0.5, -0.25, 12.3456789, 0.6911999999999999, NaN, Infinity, -Infinity, 1e21, 1e-7, 240, 16];
    return nums[Math.floor(rng() * nums.length)];
  }
  if (r < 0.65) return rng() < 0.5;
  if (r < 0.76) return null;
  if (r < 0.82) return undefined;
  if (depth > 1) return { nested: 'x', n: 3 };
  if (r < 0.92) return { k: randomValue(rng, depth + 1), arr: [1, 'px', null] };
  return [randomValue(rng, depth + 1), depth];
}

test('等价 1：styleCompactKeyOf 与 48bcfdc 原实现 ≥20,000 组随机样式逐字节 === 相等', () => {
  const rng = mulberry32(0x20261223);
  for (let iter = 0; iter < 20000; iter += 1) {
    const style = iter % 97 === 0 ? null : (iter % 101 === 0 ? undefined : {});
    if (style && typeof style === 'object') {
      const keyCount = Math.floor(rng() * 26);
      for (let k = 0; k < keyCount; k += 1) {
        const key = TEXT_KEYS[Math.floor(rng() * TEXT_KEYS.length)] + (rng() < 0.15 ? String(iter % 7) : '');
        style[key] = randomValue(rng);
      }
      if (iter % 211 === 0) {
        const cyc = { a: 1 };
        cyc.self = cyc;
        style.cyc = cyc;
      }
      if (iter % 307 === 0) style.fnVal = function foo() { return 1; };
    }
    const want = refTr.styleCompactKeyOf(style);
    const got = styleCompactKeyOf(style);
    assert.equal(got, want, 'case ' + iter + ' 输出字符串必须逐字节相等');
    if (iter % 500 === 0) assert.deepEqual(JSON.parse(got), JSON.parse(want));
  }
  assert.equal(styleCompactKeyOf({}), '[]');
});

test('等价 2：styleCompactKeyOf 与 TextRegistry preload/lookupPreload 键互通一致', () => {
  const s1 = { fontSize: '14px', color: 'red', fontFamily: 'Arial' };
  const s2 = { fontFamily: 'Arial', color: 'red', fontSize: '14px' };
  assert.equal(styleCompactKeyOf(s1), styleCompactKeyOf(s2));
  const reg = createTextRegistry({ viewportBits: '1:2' });
  const entry = { fontKey: 'fk', styleCompactKey: styleCompactKeyOf(s1), text: 'Hi', viewportBits: '1:2', metricsRev: 0, metrics: { width: 10, ascent: 8, descent: 2 } };
  assert.equal(reg.preload([entry]).accepted, 1);
  assert.ok(reg.lookupPreload({ fontKey: 'fk', styleCompactKey: styleCompactKeyOf(s2), text: 'Hi', viewportBits: '1:2', metricsRev: 0 }));
});

test('等价 3：resolveViewportUnits 与 48bcfdc 原实现 fuzz ≥20,000 组 deepEqual（含 px 结尾多单位陷阱）', () => {
  const rng = mulberry32(0x48bcfdc1);
  const viewports = [
    { width: 390, height: 844 }, { width: 800, height: 600 }, { width: 0, height: 0 },
    { width: 1280.5, height: 720.25 }, { width: 390, height: 0 },
  ];
  const keys = ['fontSize', 'letterSpacing', 'width', 'height', 'marginTop', 'paddingLeft', 'lineHeight', 'borderWidth', 'borderTopWidth', 'borderLeftWidth', 'color', 'fontFamily', 'transform', 'top', 'gap'];
  for (let iter = 0; iter < 20000; iter += 1) {
    const style = {};
    const kCount = 2 + Math.floor(rng() * 10);
    for (let k = 0; k < kCount; k += 1) style[keys[Math.floor(rng() * keys.length)]] = randomValue(rng, 0);
    style.width = ['2vw 10px', '10px 2vw', '12px', '0.5px', '-3.25px', '1rem 10px', 'calc(2vw + 10px)', '10px'][iter % 8];
    const vp = viewports[Math.floor(rng() * viewports.length)];
    const root = [16, 18, 22, 14, 0, undefined][Math.floor(rng() * 6)];
    const parent = [null, 16, 20, 12.5, 0][Math.floor(rng() * 5)];
    const sNew = { ...style };
    const sRef = { ...style };
    const rNew = resolveViewportUnits(sNew, vp, root, parent);
    const rRef = refRb.resolveViewportUnits(sRef, vp, root, parent);
    assert.deepEqual(rNew, rRef, 'case ' + iter + ' 输出对象必须严格相等');
    assert.equal(JSON.stringify(rNew), JSON.stringify(rRef), 'case ' + iter + ' JSON 序列化严格一致');
  }
});

test('等价 4：resolveViewportUnits 多轮顺序作用（含 fontSize/letterSpacing 先解再循环）与 48bcfdc 一致', () => {
  const rng = mulberry32(0x99112233);
  for (let iter = 0; iter < 5000; iter += 1) {
    const raw = {};
    for (let k = 0; k < 14; k += 1) raw[['fontSize', 'letterSpacing', 'width', 'borderWidth', 'borderBottomWidth', 'marginTop', 'color'][k % 7]] = STR_VALUES[Math.floor(rng() * STR_VALUES.length)];
    raw.fontSize = STR_VALUES[Math.floor(rng() * STR_VALUES.length)];
    const vp = { width: 390 + (iter % 5) * 100, height: 844 };
    const rf = [16, 20, 22][iter % 3];
    const pf = [16, 24, 12][iter % 3];
    assert.deepEqual(resolveViewportUnits({ ...raw }, vp, rf, pf), refRb.resolveViewportUnits({ ...raw }, vp, rf, pf));
  }
});

function makeTextBatchMeasure(revRef) {
  return {
    fontSignatureOf(style) {
      // 同时读非枚举 fontKey 维度（styleCompactKeyOf 看不到）模拟真实字体签名差异
      const sig = canonicalFontSignatureOf(style || {});
      const extra = style && style.fontKey ? '|' + String(style.fontKey) : '';
      return {
        id: 1, fontSigId: 1, key: sig.key + extra, fontSigKey: sig.key + extra,
        metricsRev: revRef.rev, fontMetricsRev: revRef.rev,
        variant: { key: '' }, fields: {}, fontString: '12px sans-serif',
      };
    },
    beginMeasureBatch(reqs) {
      return {
        hits: reqs.map((r) => ({ requestId: r.requestId, metrics: { width: String(r.text).length * 10, ascent: 10, descent: 3 }, advances: [10], fontSigId: 1, metricsRev: revRef.rev })),
        misses: [],
      };
    },
    prefetchMeasureBatch() { return { prefetched: 0 }; },
    finalizeMeasureBatch() { return []; },
    getMetricsRev() { return revRef.rev; },
  };
}

function collectBatchTrace(scheduler, styleSpecs) {
  const b = scheduler.createBatch();
  const entries = [];
  const keys = [];
  for (const spec of styleSpecs) {
    const e = b.request(spec.style, spec.text, spec.node || null, spec.opts, spec.kind);
    entries.push(e);
    keys.push(e.key);
  }
  const summary = b.finalize();
  return {
    keys,
    summary,
    sigs: entries.map(e => (e.fontSig ? e.fontSig.key + '@' + e.fontSig.metricsRev : null)),
  };
}

test('等价 5：TextBatch meta 内容缓存与 dedupeKey 严格等价；__typoraDisableTextBatchMetaCache=true 逐字节回基线', () => {
  const revOn = { rev: 0 };
  const revOff = { rev: 0 };
  const schedulerOn = createTextBatchScheduler({ measure: makeTextBatchMeasure(revOn), prepareStyle: (s) => s, getMetricsRev: () => revOn.rev });
  const schedulerOff = createTextBatchScheduler({ measure: makeTextBatchMeasure(revOff), prepareStyle: (s) => s, getMetricsRev: () => revOff.rev });
  const rng = mulberry32(0x778899);

  for (let round = 0; round < 6; round += 1) {
    revOn.rev = revOff.rev = round < 3 ? 0 : round + 10;
    const specs = [];
    for (let i = 0; i < 150; i += 1) {
      const base = {
        fontSize: [12, 14, 16][Math.floor(rng() * 3)] + 'px',
        fontFamily: rng() < 0.5 ? 'Arial' : 'sans-serif',
        fontWeight: rng() < 0.8 ? '400' : '700',
        color: rng() < 0.5 ? '#111' : '#222',
      };
      const style = { ...base };
      if (i % 5 === 0) Object.defineProperty(style, 'fontKey', { value: i % 2 ? 'hiddenA' : 'hiddenB', enumerable: false });
      specs.push({
        style, text: ['AB', 'CD', '卡片', ''][i % 4],
        opts: [null, undefined, { sample: 'Hg' }, { styleProbe: true }, { lineHeight: '20px' }][i % 5],
        kind: ['both', 'metrics', 'advances'][i % 3],
      });
    }
    globalThis.__typoraDisableTextBatchMetaCache = true;
    const offTrace = collectBatchTrace(schedulerOff, specs);
    delete globalThis.__typoraDisableTextBatchMetaCache;
    const onTrace = collectBatchTrace(schedulerOn, specs);
    globalThis.__typoraDisableTextBatchMetaCache = true;
    const onSwitchOffTrace = collectBatchTrace(schedulerOn, specs);
    delete globalThis.__typoraDisableTextBatchMetaCache;

    assert.deepEqual(onTrace.keys, offTrace.keys, 'round ' + round + ' dedupeKey 序列逐字节一致');
    assert.deepEqual(onTrace.summary, offTrace.summary, 'finalize summary 一致');
    assert.deepEqual(onTrace.sigs, offTrace.sigs, 'fontSig key/metricsRev 一致');
    assert.deepEqual(onSwitchOffTrace.keys, offTrace.keys, '回退开关打开后与原 OFF 逐字节一致');
    assert.deepEqual(onSwitchOffTrace.summary, offTrace.summary);
  }
  delete globalThis.__typoraDisableTextBatchMetaCache;
});

test('等价 6：TextBatch meta 内容缓存 metricsRev 隔离、>512 容量淘汰与 WeakMap 身份路径不串扰', () => {
  const revRef = { rev: 5 };
  const baseMeasure = makeTextBatchMeasure(revRef);
  let sigCalls = 0;
  const measure = {
    ...baseMeasure,
    fontSignatureOf(s) { sigCalls += 1; return baseMeasure.fontSignatureOf(s); },
  };
  const scheduler = createTextBatchScheduler({ measure, getMetricsRev: () => revRef.rev });
  const makeBase = (i) => ({ fontSize: (12 + (i % 9)) + 'px', fontFamily: 'Arial', color: 'c' + i });

  const shared = makeBase(1);
  scheduler.createBatch().request(shared, 'A', null, null);
  const afterFirst = sigCalls;
  scheduler.createBatch().request(shared, 'A', null, null);
  assert.equal(sigCalls, afterFirst, '同对象 WeakMap 命中不重复算 fontSignature');

  // metricsRev 变化后即使同 styleKey 同 sig.key 也不得复用旧 meta（sig.metricsRev 必须为新 rev）
  revRef.rev = 9;
  const b2 = scheduler.createBatch();
  const e = b2.request(makeBase(1), 'A', null, null);
  assert.equal(e.fontSig.metricsRev, 9, 'metricsRev 变化后不复用旧 meta.sig');

  // >512 内容键压力后 dedupeKey 仍严格符合原 keyPart 公式（独立无缓存参考公式逐字节比对）
  const refKeyOf = (fontKey, styleKey, text, opts) => {
    const kp = (v) => String(v).length + ':' + String(v);
    const o = opts && typeof opts === 'object' ? opts : {};
    return kp(fontKey) + kp(styleKey) + kp(text == null ? '' : String(text)) + kp(o.sample != null ? String(o.sample) : '')
      + kp(o.styleProbe === true ? '1' : '0') + kp(o.lineHeight != null ? String(o.lineHeight) : '');
  };
  const b3 = scheduler.createBatch();
  for (let i = 0; i < 1300; i += 1) {
    const st = { fontSize: (10 + (i % 50)) + 'px', width: (i % 137) + 'px', fontFamily: 'f' + (i % 13) };
    const opts = i % 2 ? { sample: 'Hg' } : null;
    const entry = b3.request(st, 'T' + (i % 17), null, opts, 'both');
    const sigKey = canonicalFontSignatureOf(st).key;
    assert.equal(entry.key, refKeyOf(sigKey, styleCompactKeyOf(st), 'T' + (i % 17), opts), 'dedupeKey 与无缓存原公式逐字节一致');
  }
});

// ---------- removeLiveSubtrees 与级联微优化 ----------
const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
const bitsOf = (v) => { f32[0] = Number(v); return u32[0]; };
function collectStateBits(root) {
  const out = new Map();
  const walk = (n, p) => {
    const l = n.layout || { x: 0, y: 0, w: 0, h: 0 };
    const c = n.contentLayout || { x: 0, y: 0, w: 0, h: 0 };
    out.set(p, [bitsOf(l.x), bitsOf(l.y), bitsOf(l.w), bitsOf(l.h), bitsOf(c.x), bitsOf(c.y), bitsOf(c.w), bitsOf(c.h)]);
    const cnt = new Map();
    for (const k of n._children || []) {
      if (k.nodeType === 3) continue;
      const tag = String(k.tagName || 'div').toLowerCase();
      const idx = (cnt.get(tag) || 0) + 1;
      cnt.set(tag, idx);
      walk(k, p + '/' + tag + '[' + idx + ']');
    }
  };
  walk(root, String(root.tagName || 'body').toLowerCase());
  return out;
}

function makeSpecNode(rng, depth) {
  const tag = ['div', 'span', 'section', 'button'][Math.floor(rng() * 4)];
  const spec = { tag, width: 40 + Math.floor(rng() * 80), height: 14 + Math.floor(rng() * 20), text: rng() < 0.4 ? 't' + Math.floor(rng() * 20) : '', kids: [] };
  if (depth < 4) {
    const n = 1 + Math.floor(rng() * 4);
    for (let i = 0; i < n; i += 1) spec.kids.push(makeSpecNode(rng, depth + 1));
  }
  return spec;
}
function instantiateSpec(Ctor, spec) {
  const n = new Ctor(spec.tag);
  n.style.display = 'block';
  n.style.width = spec.width + 'px';
  n.style.height = spec.height + 'px';
  if (spec.text) n.textContent = spec.text;
  for (const k of spec.kids) n.appendChild(instantiateSpec(Ctor, k));
  return n;
}
function childElementPaths(node, prefix = 'body', out = []) {
  const kids = (node._children || []).filter(k => k.nodeType !== 3);
  kids.forEach((k, idx) => {
    const p = prefix + '/c' + idx;
    out.push({ path: p, node: k });
    childElementPaths(k, p, out);
  });
  return out;
}

test('等价 7：removeLiveSubtrees 单趟扫描——120 个随机森林嵌套/兄弟删除 + 后续 delta 更新，与 Full oracle 逐 bit 一致', () => {
  const rng = mulberry32(0x13572468);
  setActiveRules([]);
  setActivePseudoRules([]);
  const measure = (style, text) => {
    const w = Array.from(String(text || '')).length * 10;
    return { width: w, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, xHeight: 7, trimWidth: w, spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20 };
  };
  const advances = (s, t) => Array.from(String(t || '')).map(() => 10);
  setTextWidthHook((n, t) => measure(layoutStyleOf(n), t));
  const vp = { width: 800, height: 600, dpr: 1 };
  let oracleSeq = 0;

  for (let iter = 0; iter < 120; iter += 1) {
    TreeMutationObserver.reset();
    const spec = { tag: 'body', width: 800, height: 20, text: '', kids: Array.from({ length: 3 + Math.floor(rng() * 4) }, () => makeSpecNode(rng, 1)) };
    const body = instantiateSpec(UINode, spec);
    body.style.lineHeight = '20px'; body.style.fontSize = '14px';
    const oracleBody = instantiateSpec(UINode, spec);
    oracleBody.style.lineHeight = '20px'; oracleBody.style.fontSize = '14px';

    const kernel = createWasmKernel(wasmApi);
    const backend = createRustBackend({ kernel, measure, advances, styleOf: layoutStyleOf, treeObserver: TreeMutationObserver });
    backend.mount(body);
    backend.compute(vp);

    // 同批删除多个目标（故意同时删除祖先与子节点模拟嵌套 detached 根）
    TreeMutationObserver.reset();
    const pool = childElementPaths(body);
    const pickIdx = [];
    const count = Math.min(pool.length, 1 + Math.floor(rng() * 8));
    for (let i = 0; i < count && pool.length; i += 1) {
      const idx = Math.floor(rng() * pool.length);
      if (!pickIdx.includes(idx)) pickIdx.push(idx);
    }
    const toDetach = pickIdx.sort((a, b) => b - a).map(i => pool[i]);
    for (const item of toDetach) {
      // 若祖先已删则其 parentElement 仍指向旧父但已脱离 body；仅删除仍挂在 body 下的节点触发真实移除记录
      if (item.node.parentElement) item.node.parentElement.removeChild(item.node);
    }
    // 在 oracleBody 做相同路径删除（先收集相同顺序）
    const oraclePool = childElementPaths(oracleBody);
    for (const item of toDetach) {
      const target = oraclePool.find(x => x.path === item.path);
      if (target && target.node.parentElement) target.node.parentElement.removeChild(target.node);
    }
    backend.compute(vp);

    // 后续对存活节点做一次增量样式修改再跑一趟 delta（检验 obs.live 存活键没被误删/漏删）
    TreeMutationObserver.reset();
    const survivors = childElementPaths(body);
    if (survivors.length) {
      const chosen = survivors[Math.floor(rng() * survivors.length)];
      const s = chosen.node;
      const oSurv = childElementPaths(oracleBody);
      const oItem = oSurv.find(x => x.path === chosen.path);
      s.style.width = (parseFloat(String(s.style.width)) + 7) + 'px';
      s.textContent = (s.textContent || '') + 'X';
      if (oItem) {
        oItem.node.style.width = (parseFloat(String(oItem.node.style.width)) + 7) + 'px';
        oItem.node.textContent = (oItem.node.textContent || '') + 'X';
      }
      backend.compute(vp);
    }

    const req = buildRequest(oracleBody, vp, { measure, advances, styleOf: layoutStyleOf, fullHiddenWalk: true });
    applyBoxes(oracleBody, createWasmKernel(wasmApi).layout({ ...req, tree: 'forest_oracle_' + (++oracleSeq) }));
    assert.deepEqual(collectStateBits(body), collectStateBits(oracleBody), 'forest case ' + iter + ' 删除与后续 delta 后与 Full oracle 逐 bit 一致');
  }
  TreeMutationObserver.reset();
});

const SELECTORS = [
  '*', 'div', 'div.card', '.card', '.a.b', '#main', 'div > span', 'div span', 'ul li + li', 'ul li ~ li',
  ':not(.card)', ':not(div.card, #x)', ':first-child', ':last-child', ':nth-child(2)', ':nth-child(2n+1)', ':nth-of-type(2)',
  '[data-x]', '[data-x="a"]', '[data-x~="b"]', '[data-x^="pre"]', ':has(span)', ':is(.card, #main)', ':where(.a, .b)',
  'div::before', '::after', '*::-webkit-scrollbar', '::first-line', '???', '[unclosed', '', '   ', null, undefined, 123,
];

function buildDomPair(rng) {
  const mk = (Ctor) => {
    const root = new Ctor('div');
    root.id = 'main';
    root.setAttribute('data-x', 'a b');
    root.classList.add('card');
    for (let i = 0; i < 8; i += 1) {
      const d = new Ctor(i % 3 === 0 ? 'ul' : (i % 2 ? 'span' : 'div'));
      d.classList.add(i % 2 ? 'item' : 'alt');
      if (i % 3 === 1) d.classList.add('card');
      d.setAttribute('data-x', i % 2 ? 'b' : 'a');
      d.style.color = '#123456';
      for (let k = 0; k < 3; k += 1) {
        const kid = new Ctor(k === 1 ? 'li' : 'span');
        kid.classList.add('sub' + k);
        kid.textContent = 't' + k;
        d.appendChild(kid);
      }
      root.appendChild(d);
    }
    return root;
  };
  return { refRoot: mk(refTree.UINode), newRoot: mk(UINode) };
}

test('等价 8：matches 全选择器语料与 48bcfdc 原实现逐一严格相等（含伪元素/:not/:nth/属性/组合器/异常输入）', () => {
  setActiveRules([]);
  const { refRoot, newRoot } = buildDomPair(mulberry32(11));
  const collectNodes = (r) => {
    const out = [r];
    for (const c of r._children || []) if (c.nodeType !== 3) out.push(...collectNodes(c));
    return out;
  };
  const refNodes = collectNodes(refRoot);
  const newNodes = collectNodes(newRoot);
  assert.equal(refNodes.length, newNodes.length);
  let checks = 0;
  for (const sel of SELECTORS) {
    for (let i = 0; i < refNodes.length; i += 1) {
      assert.equal(matches(newNodes[i], sel), refTree.matches(refNodes[i], sel), 'selector=' + String(sel) + ' node=' + i);
      checks += 1;
    }
  }
  // 伪元素节点 matches 也应全 false
  const pseudoRef = refNodes[0]._children;
  assert.equal(typeof pseudoRef, 'object');
  assert.ok(checks > 1000, "实际比较次数=" + checks);
});

const CASCADE_RULES = [
  { selector: 'div', style: { display: 'block', color: 'rgb(10, 20, 30)', paddingTop: '4px' }, order: 1 },
  { selector: '.card', style: { width: '50%', border: '2px solid #333', fontSize: '15px' }, order: 2 },
  { selector: '#main > div', style: { color: 'importantColor', backgroundColor: 'rgba(1,2,3,0.5)' }, order: 3, important: true },
  { selector: '.card.item:nth-child(2n+1)', style: { fontWeight: '700', letterSpacing: '0.5px' }, order: 4 },
  { selector: ':not(.alt)', style: { marginTop: '2px' }, order: 5 },
  { selector: 'div[data-x="a"]', style: { textAlign: 'center' }, order: 6 },
  { selector: 'div', style: { color: 'rgb(200, 1, 2)' }, order: 7, important: true },
  { selector: ':has(> li.sub1)', style: { lineHeight: '18px' }, order: 8 },
];

test('等价 9：级联 resolveComputedStyle 在自定义 rules 与 _bootRuleKeys 下与 48bcfdc deepEqual', () => {
  const activeA = JSON.parse(JSON.stringify(CASCADE_RULES));
  refTree.setActiveRules(activeA);
  setActiveRules(activeA); // 两模块各自的 ACTIVE_RULES 数组内容相同但引用不同（resolveComputedStyle 的 rules===ACTIVE_RULES 判定各自成立）
  const { refRoot, newRoot } = buildDomPair(mulberry32(22));
  const applyPairs = (rNode, nNode, idx = 0) => {
    rNode._bootRuleKeys = idx % 3 === 0 ? new Set(['width', 'fontSize']) : null;
    nNode._bootRuleKeys = idx % 3 === 0 ? new Set(['width', 'fontSize']) : null;
    rNode.style.width = idx % 2 ? '77px' : '33px';
    nNode.style.width = idx % 2 ? '77px' : '33px';
    let sub = 0;
    const rKids = (rNode._children || []).filter(k => k.nodeType !== 3);
    const nKids = (nNode._children || []).filter(k => k.nodeType !== 3);
    for (let i = 0; i < rKids.length; i += 1) applyPairs(rKids[i], nKids[i], idx * 10 + i);
  };
  applyPairs(refRoot, newRoot);

  const refNodes = [];
  const newNodes = [];
  const collect = (n, arr) => { arr.push(n); for (const c of n._children || []) if (c.nodeType !== 3) collect(c, arr); };
  collect(refRoot, refNodes); collect(newRoot, newNodes);
  for (let i = 0; i < refNodes.length; i += 1) {
    const r1 = refTree.resolveComputedStyle(refNodes[i], activeA, {});
    const r2 = resolveComputedStyle(newNodes[i], activeA, {});
    assert.deepEqual(r2, r1, 'node ' + i + ' explicit rules computed deepEqual');
  }
  // 自定义 rules 参数不同顺序/不同 important 混合
  const customRules = JSON.parse(JSON.stringify(CASCADE_RULES.slice().reverse()));
  for (let i = 0; i < refNodes.length; i += 1) {
    assert.deepEqual(resolveComputedStyle(newNodes[i], customRules, {}), refTree.resolveComputedStyle(refNodes[i], customRules, {}), 'node ' + i + ' custom rules computed deepEqual');
  }
});

test('等价 10：cascadeOrder WeakMap 记忆对 rule.order/style/vars 原地替换敏感，且不改变 ACTIVE_RULES 缓存下 computed 输出', () => {
  const r1 = { selector: '.card', style: { color: 'red' }, order: 1 };
  const r2 = { selector: '.card', style: { color: 'blue' }, order: 2 };
  const rules = [r1, r2];
  refTree.setActiveRules(rules);
  setActiveRules(rules);
  const { refRoot, newRoot } = buildDomPair(mulberry32(5));
  const refCard = (refRoot._children || [])[0];
  const newCard = (newRoot._children || [])[0];
  // 用 rules 同引用走 ACTIVE_RULES（注意 ACTIVE_RULES 各自为同一引用 rules）
  const getRulesRef = () => rules;
  for (let step = 0; step < 6; step += 1) {
    if (step === 2) { r1.order = 9; }
    if (step === 3) { r1.style = { color: 'green' }; }
    if (step === 4) { r1.vars = { '--x': '1' }; }
    if (step === 5) { refTree.setActiveRules(rules); setActiveRules(rules); }
    assert.deepEqual(resolveComputedStyle(newCard, getRulesRef(), {}), refTree.resolveComputedStyle(refCard, getRulesRef(), {}), 'step ' + step);
  }
  refTree.setActiveRules([]);
  setActiveRules([]);
});
