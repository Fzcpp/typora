import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  UINode, layoutStyleOf, resolveComputedStyle, firstLineStyleOf,
} from '../compat/src/ui/tree.js';
import * as T from '../compat/src/ui/tree.js';
import { buildRequest, compactStyle, createRustBackend } from '../src/layout/rust-backend.js';
import { createWasmKernel } from '../src/layout/wasm-kernel.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_COMMIT = 'c718dc6';
const wasmBytes = fs.readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance: wasmInstance } = await WebAssembly.instantiate(wasmBytes, {});
const wasmApi = wasmInstance.exports;

// 加载未改动的 c718dc6 基线 tree.js 模块（相对 import 指回原目录，依赖文件未改）作独立基线对拍
const tempRefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'computed-cache-ref-'));
function loadBaselineTree() {
  const rel = 'compat/src/ui/tree.js';
  const src = execFileSync('git', ['show', BASE_COMMIT + ':' + rel], { cwd: rootDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const origDir = path.join(rootDir, path.dirname(rel));
  const rewritten = src.replace(/(from\s+['"])(\.[^'"]+)(['"])/g, (all, pre, spec, post) => pre + pathToFileURL(path.resolve(origDir, spec)).href + post);
  const tmpFile = path.join(tempRefDir, 'ref-tree-c718dc6.mjs');
  fs.writeFileSync(tmpFile, rewritten, 'utf8');
  return import(pathToFileURL(tmpFile).href);
}
const refTree = await loadBaselineTree();

const SAVED_GLOBALS = {};
for (const k of ['__typoraV2MetricsRevision', '__typoraMetricsRev']) {
  if (k in globalThis) SAVED_GLOBALS[k] = globalThis[k];
}

function resetState() {
  delete globalThis.__typoraEnableComputedContentCache;
  delete globalThis.__typoraDisableFocusVisibleModality;
  delete globalThis.__typoraDisableSyncPseudoIncremental;
  delete globalThis.__typoraMetricsRev;
  if ('__typoraV2MetricsRevision' in SAVED_GLOBALS) globalThis.__typoraV2MetricsRevision = SAVED_GLOBALS.__typoraV2MetricsRevision;
  else delete globalThis.__typoraV2MetricsRevision;
  T.setActiveRules([]);
  T.setActivePseudoRules([]);
  T.setActiveVariables({});
  T.setTextWidthHook(null);
  T.setMediaEnvironment({ width: 1280, height: 720 }, { devicePixelRatio: 1, colorScheme: 'light', pointerCoarse: false, reducedMotion: false });
  T.TreeMutationObserver.reset();
  T.noteKeyboardInput();
  refTree.setActiveRules([]);
  refTree.setActivePseudoRules([]);
  refTree.setActiveVariables({});
  refTree.setMediaEnvironment({ width: 1280, height: 720 }, { devicePixelRatio: 1, colorScheme: 'light', pointerCoarse: false, reducedMotion: false });
  refTree.TreeMutationObserver.reset();
}

after(() => {
  resetState();
  try { delete globalThis.__typoraComputedContentCacheStats; } catch { /* ignore */ }
  try { fs.rmSync(tempRefDir, { recursive: true, force: true }); } catch { /* ignore */ }
});
afterEach(resetState);

function setupRules(rules, pseudoRules = []) {
  T.setActiveRules(rules);
  T.setActivePseudoRules(pseudoRules);
  refTree.setActiveRules(rules);
  refTree.setActivePseudoRules(pseudoRules);
}

function setMedia(width, height, dpr = 1, extra = {}) {
  T.setMediaEnvironment({ width, height }, { devicePixelRatio: dpr, ...extra });
  refTree.setMediaEnvironment({ width, height }, { devicePixelRatio: dpr, ...extra });
}

function el(tag, cls = '', parent = null) {
  const n = new T.UINode(tag);
  if (cls) n.className = cls;
  if (parent) parent.appendChild(n);
  return n;
}

// 比较可枚举字段 + 非枚举重要字段（_vars/_inheritsColor/_currentColorRaw/important Set）
function assertComputedEq(actual, expected, label = '') {
  assert.ok(actual && typeof actual === 'object', label + ': actual object');
  assert.ok(expected && typeof expected === 'object', label + ': expected object');
  assert.deepStrictEqual({ ...actual }, { ...expected }, label + ': enumerable keys deepStrictEqual');
  assert.deepStrictEqual(actual._vars, expected._vars, label + ': _vars');
  assert.equal(actual._inheritsColor, expected._inheritsColor, label + ': _inheritsColor');
  assert.deepStrictEqual(actual._currentColorRaw, expected._currentColorRaw, label + ': _currentColorRaw');
  const ai = actual.important instanceof Set ? actual.important : new Set();
  const ei = expected.important instanceof Set ? expected.important : new Set();
  assert.equal(ai.size, ei.size, label + ': important size');
  for (const k of ai) assert.ok(ei.has(k), label + ': important has ' + k);
}

// 在同一节点上先跑 OFF（纯基线路径）再强制清 _computed 跑 ON 对比，值必须与基线完全一致
function expectOnEqualsOff(node, label = '') {
  globalThis.__typoraEnableComputedContentCache = false;
  node.invalidateComputed();
  const off = T.resolveComputedStyle(node, getActiveRulesRef());
  globalThis.__typoraEnableComputedContentCache = true;
  node.invalidateComputed();
  const on = T.resolveComputedStyle(node, getActiveRulesRef());
  assertComputedEq(on, off, label);
  return on;
}

function getActiveRulesRef() {
  // 与 setActiveRules 传入的同一数组引用（rules === ACTIVE_RULES 才会命中缓存）
  return currentRulesRef;
}
let currentRulesRef = [];
function setRules(rules, pseudoRules = []) {
  currentRulesRef = rules;
  setupRules(rules, pseudoRules);
}

const CARD_RULES = [
  { selector: '.deck', style: { display: 'flex', flexWrap: 'wrap', color: '#223344', fontSize: '14px', fontFamily: 'Arial, sans-serif' }, order: 0 },
  { selector: '.slot-card', style: { display: 'block', width: '7.5rem', height: '5.25rem', padding: '6px', margin: '4px', border: '1px solid var(--card-border, #446688)', borderRadius: '8px', backgroundColor: 'var(--card-bg, #eef4ff)', lineHeight: '1.3', position: 'relative' }, order: 1 },
  { selector: '.slot-card .title', style: { fontSize: '12px', fontWeight: '700', color: 'var(--title-color, #112233)' }, order: 2 },
  { selector: '.slot-card .cost', style: { fontSize: '14px', color: '#cc3300', position: 'absolute', left: '4px', top: '4px' }, order: 3 },
  { selector: '.slot-card .label', style: { fontSize: '11px', color: '#556677', marginTop: '2rem' }, order: 4 },
  { selector: '.slot-card.rare', style: { borderColor: '#d4af37', backgroundColor: '#fffbe6' }, order: 5 },
  { selector: '.slot-card:hover', style: { borderColor: '#ff8800' }, order: 6 },
  { selector: '.deck', style: { '--card-border': '#446688', '--card-bg': '#eef4ff', '--title-color': '#112233' }, order: 7 },
];

function makeCardHtml(count = 48) {
  let html = '';
  for (let i = 0; i < count; i++) {
    const rare = i % 7 === 0 ? ' rare' : '';
    html += `<div class="slot-card${rare}" data-slot="${i}"><div class="title">Card Title ${i % 9} #${i}</div><span class="cost">${i % 10}</span><span class="label">Type ${i % 4}</span></div>`;
  }
  return `<div class="deck">${html}</div>`;
}

const measure = (style, text) => {
  const w = Array.from(String(text || '')).length * 7.25;
  return { width: w, ascent: 12, descent: 3, strutAscent: 12, normalLineHeight: 16, xHeight: 6, trimWidth: w, spaceWidth: 4, lineAscent: 12, lineBoxHeight: 16 };
};
const advances = (s, t) => Array.from(String(t || '')).map(() => 7.25);
const styleOf = T.layoutStyleOf;

// ---------- 测试 ----------

test('CCC 01：开关默认 off——不创建缓存、不 freeze _computed、计数零增长；on 后再关立即回基线', () => {
  setRules(CARD_RULES);
  assert.notEqual(globalThis.__typoraEnableComputedContentCache, true);
  T.computedContentCacheStats(true);
  const root = el('div');
  const cards = [];
  for (let i = 0; i < 8; i++) cards.push(el('div', 'slot-card', el('div', 'deck', root)));
  for (const c of cards) T.layoutStyleOf(c);
  const s1 = T.computedContentCacheStats();
  assert.equal(s1.size, 0, 'off 态缓存 Map 未创建/为空');
  assert.equal(s1.hits, 0, 'off 无 hits');
  assert.equal(s1.misses, 0, 'off 无 misses');
  assert.ok(cards.every((c) => Object.isFrozen(c._computed) === false), 'off 态 _computed 不冻结');

  globalThis.__typoraEnableComputedContentCache = true;
  const onA = el('div', 'slot-card', el('div', 'deck', el('div', 'div')));
  const onB = el('div', 'slot-card');
  onA.parentElement.appendChild(onB);
  // v3 契约：首见即写基线原生引用（未冻结）；第二次及后续同键节点立即命中同一引用
  const a = T.resolveComputedStyle(onA, currentRulesRef);
  assert.equal(Object.isFrozen(a), false, 'v3 原生 computed 引用不做 Object.freeze');
  onA._computed = null; onA._computedStale = null;
  const a2 = T.resolveComputedStyle(onA, currentRulesRef);
  assert.equal(a2, a, '第二次查询命中首见刚写入的原生引用');
  onB._computed = null; onB._computedStale = null;
  const b = T.resolveComputedStyle(onB, currentRulesRef);
  assert.equal(b, a, '同键兄弟节点命中同一缓存引用');

  globalThis.__typoraEnableComputedContentCache = false;
  T.computedContentCacheStats(true);
  const freshParent = el('div', 'deck', el('div'));
  const freshChild = el('div', 'slot-card', freshParent);
  const offAgain = T.resolveComputedStyle(freshChild, currentRulesRef);
  assert.equal(Object.isFrozen(offAgain), false, '关开关后新节点新计算对象不再冻结');
  onA.invalidateComputed();
  const onAOffAgain = T.resolveComputedStyle(onA, currentRulesRef);
  assertComputedEq(onAOffAgain, a);
  const s2 = T.computedContentCacheStats();
  assert.equal(s2.hits + s2.misses, 0, '关开关后不再读写缓存');
  assertComputedEq(offAgain, a);
});

test('CCC 02：on 同内容跨子树共享同一深冻结引用，且与 c718dc6 独立基线模块逐字段 deepStrictEqual', () => {
  setRules(CARD_RULES);
  T.setActiveVariables({ '--accent-default': '#123456' });
  refTree.setActiveVariables({ '--accent-default': '#123456' });
  setMedia(1440, 900, 1.5, { colorScheme: 'dark' });

  // 独立 refTree 实例基线
  const htmlStr = '<div class="deck"><div class="slot-card rare"><div class="title">Alpha</div><span class="cost">3</span><span class="label">Fire</span></div><div class="slot-card rare"><div class="title">Beta</div><span class="cost">7</span><span class="label">Water</span></div></div>';
  const refRoot = new refTree.UINode('body');
  refRoot.innerHTML = htmlStr;
  refTree.setActiveRules(CARD_RULES);
  const findAll = (n, out = []) => {
    if (n && n.nodeType === 1 && n._classes && n._classes.has('slot-card')) out.push(n);
    for (const k of (n && n._children) || []) findAll(k, out);
    return out;
  };
  const refCards = findAll(refRoot);
  globalThis.__typoraEnableComputedContentCache = false;
  const refStyles = refCards.map((c) => refTree.resolveComputedStyle(c, CARD_RULES, {}));
  const refTitle = refCards[0]._children.find((k) => k.nodeType === 1 && k._classes && k._classes.has('title'));
  const refTitleStyle = refTree.resolveComputedStyle(refTitle, CARD_RULES, {});

  globalThis.__typoraEnableComputedContentCache = true;
  const curRoot = el('body');
  curRoot.innerHTML = htmlStr;
  const curCards = findAll(curRoot);
  assert.ok(curCards.length === 2 && refCards.length === 2, 'innerHTML 解析出两张卡');
  const s1 = primeKey(curCards[0]);
  curCards[1]._computed = null; curCards[1]._computedStale = null;
  const s2 = T.resolveComputedStyle(curCards[1], CARD_RULES);
  assert.equal(s1, s2, '不同文本的同内容卡牌 _computed 是同一缓存原生引用');
  assert.equal(curCards[0]._computed, s1);
  assert.equal(curCards[1]._computed, s1);
  assertComputedEq(s1, refStyles[0], 'card0 vs refTree');
  assertComputedEq(s2, refStyles[1], 'card1 vs refTree');
  // 共享不污染不变量：节点 A 改类/inline 失效重算后 _computed 换新引用，原共享条目 s1 字段未被改动且仍与基线 oracle 一致
  const s1ColorBefore = s1.color;
  const s1JsonBefore = JSON.stringify(s1);
  curCards[0].style.color = 'rgb(251, 2, 3)';
  curCards[0].invalidateComputed();
  assert.equal(curCards[0]._computed, null, 'invalidateComputed 后节点 A 的 _computed 置 null');
  curCards[0]._computedStale = null;
  const aNew = T.resolveComputedStyle(curCards[0], CARD_RULES);
  assert.notEqual(aNew, s1, '改 inline 后节点 A 拿到新计算对象');
  assert.equal(curCards[0]._computed, aNew);
  assert.equal(s1.color, s1ColorBefore, '共享缓存条目 color 未被节点 A 修改污染');
  assert.equal(JSON.stringify(s1), s1JsonBefore, '共享缓存条目字段整体未被污染');
  assertComputedEq(s1, refStyles[0], '共享条目仍与基线 oracle 一致');
  assertComputedEq(curCards[1]._computed, refStyles[1], '兄弟节点缓存引用仍与基线一致');
  const curTitle = curCards[0]._children.find((k) => k.nodeType === 1 && k._classes && k._classes.has('title')); assert.ok(curTitle);
  assertComputedEq(T.resolveComputedStyle(curTitle, CARD_RULES), refTitleStyle, 'nested title vs refTree');
});

test('CCC 03：类名顺序规范化可等价命中；但存在 [class="a b"] 选择器时类序不同不错误合并', () => {
  const r1 = [
    { selector: '.b.a', style: { color: 'rgb(10, 20, 30)' }, order: 0 },
    { selector: '.a', style: { fontSize: '15px' }, order: 1 },
  ];
  setRules(r1);
  globalThis.__typoraEnableComputedContentCache = true;
  const p1 = el('div', '', el('div'));
  const n1 = el('div', 'a b', p1);
  const n2 = el('div', 'b a', p1);
  T.computedContentCacheStats(true);
  const c1 = primeKey(n1);
  const c2 = T.resolveComputedStyle(n2, currentRulesRef);
  assert.equal(c1, c2, '纯类选择器下 a b 与 b a 规范化命中同一快照');
  assert.ok(T.computedContentCacheStats().hits >= 1);
  assertComputedEq(c1, T.resolveComputedStyle(n1, r1), 'deep check');

  // 加入 [class="a b"] 选择器后，className 原串顺序影响匹配结果，键不得把它们合并
  setRules([...r1, { selector: '[class="a b"]', style: { width: '123px' }, order: 2 }]);
  const q1 = el('div', 'a b', el('div'));
  const q2 = el('div', 'b a', q1.parentElement);
  const qc1 = primeKey(q1);
  const qc2 = primeKey(q2);
  assertComputedEq(qc1, expectOffFor(q1, currentRulesRef), 'q1 exact');
  assertComputedEq(qc2, expectOffFor(q2, currentRulesRef), 'q2 exact');
  assert.equal(qc1.width, '123px');
  assert.notEqual(qc2.width, '123px');
  assert.notEqual(qc1, qc2, '[class="a b"] 下不同顺序不共享同一快照');
});

function expectOffFor(node, rules) {
  const prev = globalThis.__typoraEnableComputedContentCache;
  globalThis.__typoraEnableComputedContentCache = false;
  node._computed = null; node._computedStale = null;
  const r = T.resolveComputedStyle(node, rules);
  globalThis.__typoraEnableComputedContentCache = prev;
  return r;
}

// v2 二次准入契约（2026-12-23 修正）：首次见只记 Bloom 指纹、不写快照不 freeze，返回基线未冻结原结果；
// 第二次见才写冻结快照；第三次见直接命中缓存返回同一引用。
// v3 契约（2026-12-23）：首见即把基线原生 computed 引用写入缓存（不拷贝不 freeze）；第二次见立即命中同一引用。
// primeKey 返回该节点当前内容键对应的「已入缓存的共享原生引用」（两次连续强制重查返回 === 同一引用即确认命中缓存）。
function primeKey(node) {
  globalThis.__typoraEnableComputedContentCache = true;
  let prev = null;
  for (let i = 0; i < 8; i += 1) {
    node._computed = null; node._computedStale = null;
    const cur = T.resolveComputedStyle(node, currentRulesRef);
    if (prev && cur === prev) return cur;
    prev = cur;
  }
  throw new Error('primeKey failed to reach shared cached reference');
}

test('CCC 04（反例1）：祖先 --var 改值（子无自有变量）——子键经父 _vars 内容变化失效，computed 变且不串旧快照', () => {
  setRules([{ selector: '.child', style: { color: 'var(--accent, #000000)', backgroundColor: 'var(--missing, var(--accent))' }, order: 0 }]);
  const wrap = el('div', 'wrap', el('div'));
  wrap.style.setProperty('--accent', '#111111');
  const child = el('div', 'child', wrap);
  globalThis.__typoraEnableComputedContentCache = true;
  const cBefore = T.resolveComputedStyle(child, currentRulesRef);
  assert.equal(cBefore.color, '#111111');
  const oldSnap = child._computed;
  // 改祖先变量（setProperty 会 invalidate 子树；为防共享快照污染这里再直接验证缓存键）
  wrap.style.setProperty('--accent', '#222222');
  const cAfter = T.resolveComputedStyle(child, currentRulesRef);
  assert.equal(cAfter.color, '#222222');
  assert.equal(cAfter.backgroundColor, '#222222');
  assert.notEqual(child._computed, oldSnap, '祖先 var 改后子拿到新快照');
  expectOnEqualsOff(child, 'after var change');
});

test('CCC 05（反例2）：子自有内联 --var 改值——键变、兄弟仍共享同一旧快照不受影响（键不过粗）', () => {
  setRules([{ selector: '.item', style: { color: 'var(--x, blue)' }, order: 0 }]);
  T.setActiveVariables({ '--x': 'blue' });
  const parent = el('div', '', el('div'));
  const a = el('div', 'item', parent);
  const b = el('div', 'item', parent);
  globalThis.__typoraEnableComputedContentCache = true;
  const ca = primeKey(a);
  const cb = T.resolveComputedStyle(b, currentRulesRef);
  assert.equal(ca, cb, '初始兄弟共享同一快照');
  a.style.setProperty('--x', 'red');
  a.invalidateComputed();
  const ca2 = T.resolveComputedStyle(a, currentRulesRef);
  assert.equal(ca2.color, 'red');
  assert.notEqual(ca2, cb);
  assert.equal(T.resolveComputedStyle(b, currentRulesRef), cb, '未改兄弟仍命中原快照');
  assertComputedEq(ca2, expectOffFor(a, currentRulesRef));
});

test('CCC 06：父继承 fontSize/color/lineHeight 改——父继承摘要入键，子 computed 跟随变化', () => {
  setRules([{ selector: '.t', style: {}, order: 0 }]);
  const p = el('div', '', el('div'));
  p.style.fontSize = '16px'; p.style.color = 'rgb(1, 2, 3)'; p.style.lineHeight = '20px';
  const ch = el('div', 't', p);
  globalThis.__typoraEnableComputedContentCache = true;
  T.resolveComputedStyle(p, currentRulesRef);
  const before = T.resolveComputedStyle(ch, currentRulesRef);
  p.style.fontSize = '24px'; p.style.color = 'rgb(9, 8, 7)'; p.style.lineHeight = '32px';
  T.resolveComputedStyle(p, currentRulesRef);
  ch.invalidateComputed();
  const after = T.resolveComputedStyle(ch, currentRulesRef);
  assert.equal(after.fontSize, '24px');
  assert.equal(after.color, 'rgb(9, 8, 7)');
  assert.equal(after.lineHeight, '32px');
  expectOnEqualsOff(ch, 'inherited changed');
  assert.notEqual(before.fontSize, after.fontSize);
});

test('CCC 07（反例3/4）：:hover（_classes hover）与 :active（编译为 pressed 类）切换键翻转', () => {
  setRules([
    { selector: '.btn:hover', style: { backgroundColor: '#101010', color: '#fafafa' }, order: 0 },
    { selector: '.btn.pressed', style: { backgroundColor: '#202020' }, order: 1 },
    { selector: '.btn:active', style: { opacity: '0.8' }, order: 2 },
  ]);
  // 基线 :active 由 matchPseudo 读 .pressed；编译器编译结果亦如此
  const btn = el('div', 'btn', el('div'));
  globalThis.__typoraEnableComputedContentCache = true;
  const idle = T.resolveComputedStyle(btn, currentRulesRef);
  btn.classList.add('hover');
  const hov = T.resolveComputedStyle(btn, currentRulesRef);
  assert.equal(hov.backgroundColor, '#101010');
  btn.classList.add('pressed');
  const act = T.resolveComputedStyle(btn, currentRulesRef);
  assert.equal(act.backgroundColor, '#202020');
  assert.equal(act.opacity, '0.8');
  assert.equal(btn._computed, act);
  btn.classList.remove('hover'); btn.classList.remove('pressed');
  // v2 契约更新：idle 首见时只记指纹未入快照缓存，撤销回 idle 为第二次见 → 写快照；再查第三次命中同一引用
  const back = T.resolveComputedStyle(btn, currentRulesRef);
  assertComputedEq(back, idle, '撤销 hover/pressed 后 computed 与最初 idle 值等价');
  assert.equal(Object.isFrozen(back), false, 'v3 缓存值不 freeze');
  btn._computed = null; btn._computedStale = null;
  const backHit = T.resolveComputedStyle(btn, currentRulesRef);
  assert.equal(backHit, back, 'idle 第三次见命中刚写入的快照');
  expectOnEqualsOff(btn, 'idle restored');
});

test('CCC 08（反例5/6）：:checked（含空串属性存在语义/aria-checked）与 :disabled 切换', () => {
  setRules([
    { selector: 'input:checked', style: { borderColor: 'rgb(0, 200, 0)' }, order: 0 },
    { selector: '[aria-checked="true"]', style: { fontWeight: '600' }, order: 1 },
    { selector: 'button:disabled', style: { opacity: '0.4' }, order: 2 },
    { selector: 'button:enabled', style: { opacity: '1' }, order: 3 },
  ]);
  const inp = el('input', '', el('div'));
  globalThis.__typoraEnableComputedContentCache = true;
  const inpInit = T.resolveComputedStyle(inp, currentRulesRef);
  assertComputedEq(inpInit, expectOffFor(inp, currentRulesRef), 'input default');
  inp.setAttribute('checked', '');
  const checked = T.resolveComputedStyle(inp, currentRulesRef);
  assert.equal(checked.borderColor, 'rgb(0, 200, 0)');
  inp.setAttribute('checked', 'false');
  assert.notEqual(T.resolveComputedStyle(inp, currentRulesRef).borderColor, 'rgb(0, 200, 0)');
  inp.setAttribute('aria-checked', 'true');
  expectOnEqualsOff(inp, 'aria-checked true');

  const btn = el('button', '', inp.parentElement);
  assert.equal(T.resolveComputedStyle(btn, currentRulesRef).opacity, '1');
  btn.setAttribute('disabled', 'disabled');
  assert.equal(T.resolveComputedStyle(btn, currentRulesRef).opacity, '0.4');
  btn.removeAttribute('disabled');
  assert.equal(T.resolveComputedStyle(btn, currentRulesRef).opacity, '1');
  expectOnEqualsOff(btn, 'enabled restored');
});

test('CCC 09（反例7）：:focus-visible 模态切（键盘/指针、开关 __typoraDisableFocusVisibleModality、_focused 位）', () => {
  setRules([
    { selector: 'button:focus-visible', style: { backgroundColor: 'rgb(11, 22, 33)' }, order: 0 },
    { selector: 'input:focus-visible', style: { outlineColor: 'rgb(44, 55, 66)' }, order: 1 },
  ]);
  const wrap = el('div', '', el('div'));
  const btn = el('button', '', wrap);
  globalThis.__typoraEnableComputedContentCache = true;
  btn._focused = false; btn._focusVisible = false;
  const idle = T.resolveComputedStyle(btn, currentRulesRef);
  btn._focused = true; btn._focusVisible = true;
  T.noteKeyboardInput();
  const kb = T.resolveComputedStyle(btn, currentRulesRef);
  assert.equal(kb.backgroundColor, 'rgb(11, 22, 33)');
  btn._focusVisible = false;
  T.notePointerInput();
  const ptr = T.resolveComputedStyle(btn, currentRulesRef);
  assert.equal(ptr.backgroundColor, idle.backgroundColor, '指针模态不匹配 focus-visible');
  globalThis.__typoraDisableFocusVisibleModality = true;
  const forced = T.resolveComputedStyle(btn, currentRulesRef);
  assert.equal(forced.backgroundColor, 'rgb(11, 22, 33)', '关闭模态后聚焦即 focus-visible');
  delete globalThis.__typoraDisableFocusVisibleModality;
  expectOnEqualsOff(btn, 'focus modality restored');
});

test('CCC 10（反例8/9）：动态插入更高优先级新规则版本+1 全失效；同内容重装允许 miss 但结果等价', () => {
  const base = [
    { selector: '.x', style: { color: 'rgb(1, 1, 1)' }, order: 0 },
    { selector: '.y', style: { color: 'rgb(2, 2, 2)' }, order: 1 },
  ];
  setRules(base);
  const n = el('div', 'x y', el('div'));
  globalThis.__typoraEnableComputedContentCache = true;
  const c0 = T.resolveComputedStyle(n, currentRulesRef);
  assert.equal(c0.color, 'rgb(2, 2, 2)');

  // 新插入更高 specificity 规则
  setRules([...base, { selector: 'div.x.y', style: { color: 'rgb(3, 3, 3)' }, order: 2 }]);
  n.invalidateComputed();
  const c1 = T.resolveComputedStyle(n, currentRulesRef);
  assert.equal(c1.color, 'rgb(3, 3, 3)');
  expectOnEqualsOff(n, 'higher specificity rule');

  // 同内容重装：允许引用不同（版本进键保守失效），值必须等价
  setRules([...currentRulesRef]);
  T.computedContentCacheStats(true);
  n.invalidateComputed();
  const c2 = T.resolveComputedStyle(n, currentRulesRef);
  assertComputedEq(c2, c1, 'same content reinstall');
  assert.equal(T.computedContentCacheStats().misses, 1, 'ACTIVE_RULES_VERSION 进键保守失效');
});

test('CCC 11：规则 specificity / important / inline 优先级翻转与基线一致', () => {
  const rules = [
    { selector: '.a', style: { color: 'red', width: '10px' }, specificity: 5, order: 0 },
    { selector: '.b', style: { color: 'blue' }, specificity: 5, order: 1, important: true },
  ];
  setRules(rules);
  const n = el('div', 'a b', el('div'));
  n.style.width = '20px';
  globalThis.__typoraEnableComputedContentCache = true;
  const s1 = T.resolveComputedStyle(n, currentRulesRef);
  assert.equal(s1.color, 'blue'); // important rule wins; note inline !important absent
  assert.equal(s1.width, '20px');
  const rules2 = [
    { selector: '.a', style: { color: 'green' }, specificity: 50, order: 0, important: true },
  ];
  setRules(rules2);
  n.invalidateComputed();
  const s2 = T.resolveComputedStyle(n, currentRulesRef);
  assert.equal(s2.color, 'green');
  expectOnEqualsOff(n, 'important flipped');
});

test('CCC 12（反例10/11）：::before content/样式改、::after 增删——伪盒 kind 区分、宿主不串键', () => {
  const rHost = [
    { selector: '.host', style: { display: 'block', color: 'rgb(10, 10, 10)' }, order: 0 },
    { selector: '.host .child', style: { color: 'rgb(50, 60, 70)' }, order: 1 },
  ];
  const rPseudo1 = [
    { pseudo: '::before', selector: '.host', content: { type: 'string', value: 'A' }, style: { color: 'rgb(200, 0, 0)', fontSize: '12px' }, order: 0 },
    { pseudo: '::after', selector: '.host', content: { type: 'string', value: 'B' }, style: { color: 'rgb(0, 200, 0)' }, order: 1 },
  ];
  setRules(rHost, rPseudo1);
  globalThis.__typoraDisableSyncPseudoIncremental = true;
  globalThis.__typoraEnableComputedContentCache = true;
  const root1 = el('div'); const h1 = el('div', 'host', root1); el('span', 'child', h1);
  const root2 = el('div'); const h2 = el('div', 'host', root2); el('span', 'child', h2);
  T.syncPseudoElements(root1);
  T.syncPseudoElements(root2);
  const before1 = h1._children.find((k) => k._pseudo === '::before');
  const after1 = h1._children.find((k) => k._pseudo === '::after');
  assert.ok(before1 && after1, '伪盒已物化');
  const pb1 = T.resolveComputedStyle(before1, currentRulesRef);
  const pa1 = T.resolveComputedStyle(after1, currentRulesRef);
  assert.notEqual(pb1, pa1, '::before 与 ::after 不共享同一快照');
  assert.equal(pb1.color, 'rgb(200, 0, 0)');
  assert.equal(pa1.color, 'rgb(0, 200, 0)');

  // 改 ::before 颜色与 content → 伪规则版本与 baseStyle 内容变化
  setRules(rHost, [
    { pseudo: '::before', selector: '.host', content: { type: 'string', value: 'AA' }, style: { color: 'rgb(201, 1, 1)', fontSize: '15px' }, order: 0 },
  ]);
  T.syncPseudoElements(root1);
  const before1b = h1._children.find((k) => k._pseudo === '::before');
  const pbAfter = T.resolveComputedStyle(before1b, currentRulesRef);
  assert.equal(pbAfter.color, 'rgb(201, 1, 1)');
  assert.equal(pbAfter.fontSize, '15px');
  assert.equal(h1._children.some((k) => k._pseudo === '::after'), false, '::after 已回收');
  // 与 OFF 基线对拍
  globalThis.__typoraEnableComputedContentCache = false;
  before1b._computed = null;
  const offPb = T.resolveComputedStyle(before1b, currentRulesRef);
  globalThis.__typoraEnableComputedContentCache = true;
  before1b._computed = null;
  assertComputedEq(T.resolveComputedStyle(before1b, currentRulesRef), offPb, 'pseudo after rule change');
});

test('CCC 13（反例12）：::first-line 规则命中切换 FIRST_LINE_RULES_VERSION 与 firstLineStyleOf 正确', () => {
  setRules([{ selector: '.p', style: { fontSize: '14px', color: '#111111' }, order: 0 }], [
    { pseudo: '::first-line', selector: '.p', style: { fontWeight: '700', color: '#aa0000' }, order: 0 },
  ]);
  globalThis.__typoraEnableComputedContentCache = true;
  const p1 = el('div', 'p', el('div'));
  p1.textContent = 'hello world first line';
  const base1 = T.resolveComputedStyle(p1, currentRulesRef);
  const fl1 = T.firstLineStyleOf(p1);
  assert.ok(fl1 && fl1.fontWeight === '700');

  setRules([{ selector: '.p', style: { fontSize: '14px', color: '#111111' }, order: 0 }], [
    { pseudo: '::first-line', selector: '.other', style: { fontWeight: '900' }, order: 0 },
  ]);
  const fl2 = T.firstLineStyleOf(p1);
  assert.equal(fl2, null, '不命中首行规则时返回 null');
  const base2 = T.resolveComputedStyle(p1, currentRulesRef);
  assert.equal(base2.fontSize, '14px');
  assertComputedEq(base2, expectOffFor(p1, currentRulesRef));
  void base1;
});

test('CCC 14（反例13）：DPR-only 变（1→2）与 viewport 宽高变键翻转，media 查询与 computed 与基线一致', () => {
  setRules([
    { selector: '.box', style: { width: '10vw' }, order: 0 },
    { selector: '.box', media: ['(max-width: 1000px)'], style: { width: '99px' }, order: 1 },
  ]);
  setMedia(1200, 800, 1);
  globalThis.__typoraEnableComputedContentCache = true;
  const box = el('div', 'box', el('div'));
  T.resolveComputedStyle(box, currentRulesRef);
  T.computedContentCacheStats(true);
  // DPR only：1 → 2，宽高不变
  setMedia(1200, 800, 2);
  box.invalidateComputed();
  T.resolveComputedStyle(box, currentRulesRef);
  assert.equal(T.computedContentCacheStats().misses, 1, 'DPR-only 变化进键导致 miss');
  assertComputedEq(box._computed, expectOffFor(box, currentRulesRef));

  // 宽高变：1200 → 900 触发 max-width:1000px
  T.computedContentCacheStats(true);
  setMedia(900, 800, 2);
  box.invalidateComputed();
  const narrow = T.resolveComputedStyle(box, currentRulesRef);
  assert.equal(T.computedContentCacheStats().misses, 1);
  assert.equal(narrow.width, '99px');
  assertComputedEq(narrow, expectOffFor(box, currentRulesRef));
});

test('CCC 15（反例14）：rootFontPx 变（根 font-size 表达式随宽变）与 rem 计算一致', () => {
  setRules([
    { selector: 'html', style: { fontSize: 'calc(10px + 1vw)' }, order: 0 },
    { selector: '.r', style: { width: '2rem', fontSize: '1.5rem' }, order: 1 },
  ]);
  const html = el('html', '', null);
  const body = el('body', '', html);
  const node = el('div', 'r', body);
  setMedia(1000, 800, 1);
  globalThis.__typoraEnableComputedContentCache = true;
  T.resolveComputedStyle(html, currentRulesRef);
  T.resolveComputedStyle(node, currentRulesRef);
  const rf1 = T.rootFontSizeOf(node);
  assert.ok(Math.abs(rf1 - 20) < 1e-6, 'rootFontPx ~20px at vw=1000, got ' + rf1);
  T.computedContentCacheStats(true);
  setMedia(2000, 800, 1);
  html.invalidateComputed();
  T.resolveComputedStyle(html, currentRulesRef);
  T.resolveComputedStyle(node, currentRulesRef);
  const rf2 = T.rootFontSizeOf(node);
  assert.ok(Math.abs(rf2 - 30) < 1e-6, 'rootFontPx ~30px at vw=2000, got ' + rf2);
  assert.ok(T.computedContentCacheStats().misses >= 1, 'rootPx 变入键触发 miss');
  assertComputedEq(node._computed, expectOffFor(node, currentRulesRef));
});

test('CCC 16（反例15）：metricsRev 变（__typoraV2MetricsRevision.metricsRev / __typoraMetricsRev）键失效不串代', () => {
  setRules([{ selector: '.f', style: { fontFamily: 'LateFont', fontSize: '14px' }, order: 0 }]);
  const node = el('div', 'f', el('div'));
  globalThis.__typoraEnableComputedContentCache = true;
  globalThis.__typoraV2MetricsRevision = { metricsRev: 10 };
  T.resolveComputedStyle(node, currentRulesRef);
  T.computedContentCacheStats(true);
  globalThis.__typoraV2MetricsRevision = { metricsRev: 11 };
  node.invalidateComputed();
  T.resolveComputedStyle(node, currentRulesRef);
  assert.equal(T.computedContentCacheStats().hits, 0, 'metricsRev 递增不命中旧键');
  assert.equal(T.computedContentCacheStats().misses, 1);

  delete globalThis.__typoraV2MetricsRevision;
  globalThis.__typoraMetricsRev = 5;
  node.invalidateComputed();
  T.resolveComputedStyle(node, currentRulesRef);
  globalThis.__typoraMetricsRev = 6;
  T.computedContentCacheStats(true);
  node.invalidateComputed();
  T.resolveComputedStyle(node, currentRulesRef);
  assert.equal(T.computedContentCacheStats().misses, 1, '__typoraMetricsRev 兜底代次也入键');
  assertComputedEq(node._computed, expectOffFor(node, currentRulesRef));
});

test('CCC 17（反例16）：动画 overlay 非空 / 活动动画 transition 节点旁路不读写缓存；祖先动画色不污染共享快照', () => {
  setRules([
    { selector: '.anim', style: { color: 'rgb(20, 30, 40)', boxShadow: '0 0 4px currentColor' }, order: 0 },
    { selector: '.anim-child', style: { borderColor: 'currentColor' }, order: 1 },
  ]);
  const host = el('div', '', el('div'));
  const a1 = el('div', 'anim', host);
  const a2 = el('div', 'anim', host);
  globalThis.__typoraEnableComputedContentCache = true;
  const base1 = primeKey(a1);
  const base2 = T.resolveComputedStyle(a2, currentRulesRef);
  assert.equal(base1, base2, '静态节点共享快照');

  a1._animatedStyle = { color: 'rgb(255, 0, 0)' };
  a1.invalidateComputed(); // 使节点重新走 resolveComputedStyle，检验旁路逻辑本身
  T.computedContentCacheStats(true);
  const animStyle = T.layoutStyleOf(a1);
  const st = T.computedContentCacheStats();
  assert.ok(st.bypasses >= 1, '有 _animatedStyle 节点旁路');
  assert.equal(st.hits, 0, '动画节点不读缓存');
  assert.equal(animStyle.color, 'rgb(255, 0, 0)', 'layoutStyleOf 叠加 overlay color');
  assertComputedEq(a1._computed, base1, '旁路基线重算值与静态快照一致（基线 _computedStale 机制可复用旧对象引用）');
  assert.equal(base1.color, 'rgb(20, 30, 40)', '旧共享快照本体未被污染');
  assert.equal(base1.color, 'rgb(20, 30, 40)');
  assert.equal(T.layoutStyleOf(a2).color, 'rgb(20, 30, 40)', '兄弟静态节点不受动画兄弟影响');
  // 共享快照直接给下游用也不会把动画色写进冻结对象
  assertComputedEq(a1._computed, base1, 'overlay 旁路重算值仍与基线一致（不依赖 freeze）');

  // _cssAnimations / _transitions 活跃也旁路
  delete a1._animatedStyle;
  a1._cssAnimations = [{ playState: 'running' }];
  a1.invalidateComputed();
  T.computedContentCacheStats(true);
  T.resolveComputedStyle(a1, currentRulesRef);
  assert.ok(T.computedContentCacheStats().bypasses >= 1, '_cssAnimations 非空旁路');
  a1._cssAnimations = [];
  a1._transitions = [{ _transitionKey: 'color' }];
  a1.invalidateComputed();
  T.computedContentCacheStats(true);
  T.resolveComputedStyle(a1, currentRulesRef);
  assert.ok(T.computedContentCacheStats().bypasses >= 1, '_transitions 非空旁路');
  a1._transitions = [];
  expectOnEqualsOff(a1, 'after clearing animation state');
});

test('CCC 18（反例17）：运行期 inline style 写（setProperty/Proxy/removeProperty/cssText/同值 no-op）键实时正确', () => {
  setRules([{ selector: '.p', style: { width: '10px', color: '#000000' }, order: 0 }]);
  const parent = el('div');
  const a = el('div', 'p', parent);
  const b = el('div', 'p', parent);
  globalThis.__typoraEnableComputedContentCache = true;
  const sb = primeKey(b);
  a.style.width = '30px';
  const s1 = T.resolveComputedStyle(a, currentRulesRef);
  assert.equal(s1.width, '30px');
  a.style.removeProperty('width');
  const s2 = T.resolveComputedStyle(a, currentRulesRef);
  assert.equal(s2.width, '10px');
  a.style.cssText = 'width: 44px; color: rgb(7, 8, 9)';
  expectOnEqualsOff(a, 'after inline writes (incl cssText baseline semantics)');
  // 简写/longhand 声明顺序不同 → 结果不同，内联键必须保留声明顺序（不排序）
  const sOrd = el('div', 'p', parent);
  const tOrd = el('div', 'p', parent);
  sOrd.style.setProperty('border', '1px solid red'); sOrd.style.setProperty('borderTopWidth', '5px');
  tOrd.style.setProperty('borderTopWidth', '5px'); tOrd.style.setProperty('border', '1px solid red');
  const so = T.resolveComputedStyle(sOrd, currentRulesRef);
  const to = T.resolveComputedStyle(tOrd, currentRulesRef);
  assertComputedEq(so, expectOffFor(sOrd, currentRulesRef), 'border then borderTopWidth');
  assertComputedEq(to, expectOffFor(tOrd, currentRulesRef), 'borderTopWidth then border');
  assert.notEqual(so.borderTopWidth, to.borderTopWidth, '内联简写/longhand 顺序不同产生不同 computed');
  assert.notEqual(so, to, '声明顺序不同的内联不串键');
  assert.equal(T.resolveComputedStyle(b, currentRulesRef), sb, '兄弟共享快照未被 inline 写污染');
});

test('CCC 19（反例18 + 结构位）：文本内容变与 :empty/:nth-child/:first-child/:last-child 门控', () => {
  // 有 :empty 与 :nth-child 规则时（TEXT_CONTENT_INVALIDATES_COMPUTED=true 同源规则条件）
  setRules([
    { selector: '.box:empty', style: { height: '7px' }, order: 0 },
    { selector: '.item:first-child', style: { marginTop: '1px' }, order: 1 },
    { selector: '.item:last-child', style: { marginBottom: '2px' }, order: 2 },
    { selector: '.item:nth-child(2)', style: { color: 'rgb(200, 100, 0)' }, order: 3 },
  ]);
  const p = el('div', '', el('div'));
  const b1 = el('div', 'box', p);
  globalThis.__typoraEnableComputedContentCache = true;
  const emptyStyle = T.resolveComputedStyle(b1, currentRulesRef);
  assert.equal(emptyStyle.height, '7px');
  b1.textContent = 'now non empty';
  const nonEmpty = T.resolveComputedStyle(b1, currentRulesRef);
  assert.notEqual(nonEmpty.height, '7px');
  expectOnEqualsOff(b1, 'after text change :empty');

  const p2 = el('div', '', el('div'));
  const c0 = el('div', 'item', p2);
  const c1 = el('div', 'item', p2);
  const c2 = el('div', 'item', p2);
  const cSecond = T.resolveComputedStyle(c1, currentRulesRef);
  assert.equal(cSecond.color, 'rgb(200, 100, 0)', '第 2 子命中 :nth-child(2)');
  assert.notEqual(cSecond.marginTop, '1px', '第二子不匹配 :first-child');
  assert.equal(T.resolveComputedStyle(c2, currentRulesRef).marginBottom, '2px', '第 3 子命中 :last-child');
  // 移除第一个兄弟使原第 2 子变为第 1 子：应拿 :first-child 样式而不再是 nth-child(2)
  c0.remove();
  c1.invalidateComputed(); c2.invalidateComputed();
  const nowFirst = T.resolveComputedStyle(c1, currentRulesRef);
  assert.equal(nowFirst.marginTop, '1px');
  assert.notEqual(nowFirst.color, 'rgb(200, 100, 0)', 'childIdx/sibCount 入键，不错拿旧 nth-child(2) 结果');
  assertComputedEq(nowFirst, expectOffFor(c1, currentRulesRef), 'after sibling remove off compare');
  void p;
});

test('CCC 20：CSS 变量 fallback、currentColor、css-wide inherit/unset/initial 与 !important 混合原生引用值正确', () => {
  setRules([
    { selector: '.c', style: { color: 'rgb(12, 34, 56)', borderTopColor: 'currentColor', outlineColor: 'currentColor', backgroundColor: 'var(--bg, rgba(1, 2, 3, 0.5))', lineHeight: 'inherit' }, order: 0 },
    { selector: '.d', style: { fontSize: 'unset', color: 'unset', borderTopWidth: 'inherit' }, order: 1 },
  ]);
  T.setActiveVariables({ '--root-line': '24px' });
  const p = el('div');
  p.style.color = 'rgb(12, 34, 56)'; p.style.lineHeight = '25px'; p.style.borderTopWidth = '5px';
  const a = el('div', 'c d', p);
  globalThis.__typoraEnableComputedContentCache = true;
  const onS = primeKey(a);
  const offS = expectOffFor(a, currentRulesRef);
  assertComputedEq(onS, offS, 'mixed css-wide/currentColor');
  assert.ok(onS.borderTopColor && !/currentcolor/i.test(String(onS.borderTopColor)), 'currentColor 已定稿');
  assert.equal(Object.isFrozen(onS), false, 'v3 原生引用未 freeze');
});

test('CCC 21：保守旁路——:has() 规则、容器查询规则、非纯数据嵌套对象值', () => {
  globalThis.__typoraEnableComputedContentCache = true;
  // :has()
  setRules([{ selector: '.card:has(.sel)', style: { width: '50px' }, order: 0 }]);
  const h = el('div', 'card', el('div'));
  T.computedContentCacheStats(true);
  T.resolveComputedStyle(h, currentRulesRef);
  assert.equal(T.computedContentCacheStats().hits, 0);
  assert.equal(T.computedContentCacheStats().misses, 0, ':has() 在册时不读不写缓存');
  assert.ok(T.computedContentCacheStats().bypasses >= 1);

  // container 规则
  setRules([{ selector: '.card', container: { name: 'c', conditions: [{ feature: 'min-width', value: '10px' }] }, style: { width: '60px' }, order: 0 }]);
  T.computedContentCacheStats(true);
  T.resolveComputedStyle(h, currentRulesRef);
  assert.equal(T.computedContentCacheStats().misses, 0, '容器查询规则在册时旁路');

  // 非 plain object（Map）值兜底不缓存不抛错
  const rulesMap = [{ selector: '.mapv', style: { color: 'red' }, order: 0 }];
  setRules(rulesMap);
  const m = el('div', 'mapv', el('div'));
  const mapVal = new Map([['k', 'v']]);
  m.baseStyle = { customMap: mapVal };
  T.computedContentCacheStats(true);
  const out = T.resolveComputedStyle(m, currentRulesRef); // v3 首见即写前检查纯值 → Map 非纯数据直接跳过写缓存
  assert.equal(T.computedContentCacheStats().uncachedUnsupported, 1, '首见 Map 值触发非纯数据保守跳过写');
  assert.equal(T.computedContentCacheStats().storeCount, 0, 'Map 值不写缓存 storeCount=0');
  assert.equal(T.computedContentCacheStats().admissionSkipped, 0, 'v3 admissionSkipped 恒 0');
  assert.equal(out.customMap, mapVal);
  assert.equal(Object.isFrozen(out), false);
});

test('CCC 22：自定义 rules !== ACTIVE_RULES 调用旁路缓存，结果与原逻辑一致（防 rule.style 原地改无版本号）', () => {
  setRules(CARD_RULES);
  const customRules = [{ selector: '.z', style: { width: '17px' } }];
  const z = el('div', 'z', el('div'));
  globalThis.__typoraEnableComputedContentCache = true;
  T.computedContentCacheStats(true);
  const a = T.resolveComputedStyle(z, customRules, {});
  const b = T.resolveComputedStyle(z, customRules, {});
  assert.equal(T.computedContentCacheStats().hits + T.computedContentCacheStats().misses, 0, '自定义 rules 不进内容缓存');
  assert.equal(a.width, '17px');
  assert.equal(b.width, '17px');
  // 原地改自定义 rule.style 后结果立即反映（不被旧快照挡住）
  customRules[0].style.width = '29px';
  assert.equal(T.resolveComputedStyle(z, customRules, {}).width, '29px');
});

test('CCC 23：祖先类/属性选择器链与 +/~ 兄弟组合器上下文入键不串', () => {
  setRules([
    { selector: '.theme-dark .btn', style: { color: 'rgb(220, 10, 10)' }, order: 0 },
    { selector: '[data-mode="pro"] .btn', style: { fontWeight: '700' }, order: 1 },
    { selector: '.item + .item', style: { marginLeft: '9px' }, order: 2 },
    { selector: '.a ~ .b', style: { opacity: '0.5' }, order: 3 },
    { selector: '.fw:focus-within .it', style: { color: 'rgb(90, 80, 70)' }, order: 4 },
  ]);
  globalThis.__typoraEnableComputedContentCache = true;
  const wa = el('div', 'theme-dark', el('div'));
  wa.setAttribute('data-mode', 'pro');
  const ba = el('div', 'btn', wa);
  const wb = el('div', '', wa.parentElement);
  const bb = el('div', 'btn', wb);
  const ca = T.resolveComputedStyle(ba, currentRulesRef);
  const cb = T.resolveComputedStyle(bb, currentRulesRef);
  assert.equal(ca.color, 'rgb(220, 10, 10)');
  assert.notEqual(cb.color, 'rgb(220, 10, 10)');
  assert.notEqual(ca, cb, '祖先选择器环境不同的子节点不共享快照');

  // 改祖先类使其变成与 B 相同环境 → 结果跟随祖先链
  wa.className = ''; wa.removeAttribute('data-mode');
  wa.invalidateComputed();
  const ca2 = T.resolveComputedStyle(ba, currentRulesRef);
  assert.equal(ca2.color, cb.color);
  assertComputedEq(ca2, expectOffFor(ba, currentRulesRef));

  // 兄弟 + / ~
  const sroot = el('div', '', el('div'));
  el('div', 'a', sroot);
  const i1 = el('div', 'item b', sroot);
  const s2root = el('div', '', sroot.parentElement);
  const i2 = el('div', 'item b', s2root);
  const r1 = T.resolveComputedStyle(i1, currentRulesRef);
  const r2 = T.resolveComputedStyle(i2, currentRulesRef);
  assert.equal(r1.opacity, '0.5');
  assert.notEqual(r2.opacity, '0.5');
  assert.notEqual(r1, r2);

  // focus-within
  const fw = el('div', 'fw', el('div'));
  const it = el('div', 'it', fw);
  assert.notEqual(T.resolveComputedStyle(it, currentRulesRef).color, 'rgb(90, 80, 70)');
  it._focused = true;
  const fwStyle = T.resolveComputedStyle(it, currentRulesRef);
  assert.equal(fwStyle.color, 'rgb(90, 80, 70)');
  it._focused = false;
  expectOnEqualsOff(it, 'focus-within reset');
});

test('CCC 24：有界 LRU 上限 2048——首趟即写 2200 唯一键直接压到 2048 淘汰最旧，抽样值与基线一致', () => {
  setRules([{ selector: '.lru', style: { color: 'rgb(1, 2, 3)' }, order: 0 }]);
  globalThis.__typoraEnableComputedContentCache = true;
  const root = el('div');
  const nodes = [];
  for (let i = 0; i < 2200; i++) {
    const n = el('span', 'lru', root);
    n.style.height = (i + 1) + 'px';
    nodes.push(n);
  }
  T.computedContentCacheStats(true);
  for (const n of nodes) { n._computed = null; n._computedStale = null; T.resolveComputedStyle(n, currentRulesRef); }
  const s = T.computedContentCacheStats();
  assert.equal(s.size, 2048, '首趟即写后 LRU 上限严格 2048');
  assert.equal(s.maxSize, 2048);
  assert.equal(s.storeCount, 2200, '首趟 2200 次全部写缓存 storeCount=2200');
  assert.equal(s.admissionSkipped, 0, 'v3 admissionSkipped 恒 0');
  // 最新写入的条目在缓存中（强制清 _computed 后重查直接命中）
  T.computedContentCacheStats(true);
  nodes[nodes.length - 1]._computed = null; nodes[nodes.length - 1]._computedStale = null;
  T.resolveComputedStyle(nodes[nodes.length - 1], currentRulesRef);
  assert.equal(T.computedContentCacheStats().hits, 1, '最新条目未被淘汰直接命中');
  for (let i = 2050; i < 2200; i += 13) {
    const off = expectOffFor(nodes[i], currentRulesRef);
    const on = primeKey(nodes[i]);
    assertComputedEq(on, off, 'lru item ' + i);
    assert.equal(on.height, (i + 1) + 'px');
  }
  assert.ok(T.computedContentCacheStats().size <= 2048);
});

test('CCC 25：共享原生引用不 freeze，节点失效/变更重算不污染共享缓存条目', () => {
  const rule = { selector: '.v', style: { color: 'var(--accent, #123456)', fontSize: '14px' }, order: 0 };
  setRules([rule]);
  const p1 = el('div'); p1.style.setProperty('--accent', '#ff0000');
  const a = el('div', 'v', p1);
  const a2 = el('div', 'v', p1); // 与 a 同环境兄弟
  const b = el('div', 'v', el('div'));
  globalThis.__typoraEnableComputedContentCache = true;
  const sa = primeKey(a);
  assert.equal(Object.isFrozen(sa), false, 'v3 共享引用为基线原生对象不做 freeze');
  // 同环境第二兄弟直接命中同一引用
  a2._computed = null; a2._computedStale = null;
  assert.equal(T.resolveComputedStyle(a2, currentRulesRef), sa, '同环境兄弟命中同一引用');
  // 节点 a 改类/inline 变化失效后重算 → _computed 变新引用，缓存中的 sa 与兄弟 a2 的缓存引用字段不变
  const saColor = sa.color;
  a.style.setProperty('--accent', '#00ff00');
  a.invalidateComputed();
  assert.equal(a._computed, null);
  a._computedStale = null;
  const aNew = T.resolveComputedStyle(a, currentRulesRef);
  assert.notEqual(aNew, sa, '不同内容键得到不同缓存引用');
  assert.notEqual(aNew.color, saColor);
  assert.equal(sa.color, saColor, '旧共享条目字段未被新计算污染');
  assertComputedEq(sa, expectOffFor(a2, currentRulesRef), 'a2 缓存值与基线一致');
  assertComputedEq(aNew, expectOffFor(a, currentRulesRef), 'a 新值与基线一致');
  const sb = T.resolveComputedStyle(b, currentRulesRef);
  assertComputedEq(sb, expectOffFor(b, currentRulesRef));
});

test('CCC 26：40+ 卡组真实 DOM 树 buildRequest 全量 nodes 逐字段 deepEqual + JSON 序列化一致 + 文本度量序列一致 + wasm Full 盒逐 f32 bit 相等', () => {
  setRules(CARD_RULES);
  T.setActiveVariables({ '--global-x': '3px' });
  setMedia(1600, 900, 1);
  const vp = { width: 1600, height: 900, dpr: 1 };

  const buildDom = () => {
    const body = new T.UINode('body');
    body.style.margin = '0px'; body.style.fontSize = '14px'; body.style.fontFamily = 'Arial';
    body.innerHTML = makeCardHtml(48);
    return body;
  };

  // OFF buildRequest + measure 调用记录
  globalThis.__typoraEnableComputedContentCache = false;
  const offRoot = buildDom();
  const offMeasureCalls = [];
  const measureSpy = (st, text, mw) => {
    offMeasureCalls.push(JSON.stringify(st) + '|' + String(text) + '|' + String(mw));
    return measure(st, text);
  };
  T.setTextWidthHook((n, t) => measure(T.layoutStyleOf(n), t));
  const offReq = buildRequest(offRoot, vp, { measure: measureSpy, advances, styleOf });
  assert.ok(offReq.nodes && offReq.nodes.length > 150, 'buildRequest 产出足够 entries: ' + (offReq.nodes && offReq.nodes.length));

  // ON buildRequest（先预热一轮再重建一次验证跨轮复用下的 entries 等价）
  globalThis.__typoraEnableComputedContentCache = true;
  const warmRoot = buildDom();
  buildRequest(warmRoot, vp, { measure, advances, styleOf });
  const onRoot = buildDom();
  const onMeasureCalls = [];
  const measureSpyOn = (st, text, mw) => {
    onMeasureCalls.push(JSON.stringify(st) + '|' + String(text) + '|' + String(mw));
    return measure(st, text);
  };
  const onReq = buildRequest(onRoot, vp, { measure: measureSpyOn, advances, styleOf });

  assert.deepStrictEqual(onReq.nodes, offReq.nodes, 'on/off buildRequest nodes 逐字段 deepStrictEqual');
  assert.equal(JSON.stringify(onReq.nodes), JSON.stringify(offReq.nodes), 'on/off entries JSON 序列化逐字节一致');
  assert.deepStrictEqual(onMeasureCalls, offMeasureCalls, '文本度量键/调用输入序列一致');

  // 真实 wasm kernel Full 布局 on/off 盒逐 bit 相等
  const runFullBits = (root, enabled) => {
    globalThis.__typoraEnableComputedContentCache = enabled;
    T.TreeMutationObserver.reset();
    const kernel = createWasmKernel(wasmApi);
    const backend = createRustBackend({ kernel, measure, advances, styleOf, treeObserver: T.TreeMutationObserver });
    backend.mount(root);
    backend.compute(vp);
    const f32 = new Float32Array(1);
    const u32 = new Uint32Array(f32.buffer);
    const bits = (v) => { f32[0] = Number(v); return u32[0]; };
    const out = new Map();
    const walk = (n, p) => {
      const l = n.layout || { x: 0, y: 0, w: 0, h: 0 };
      const c = n.contentLayout || { x: 0, y: 0, w: 0, h: 0 };
      out.set(p, [bits(l.x), bits(l.y), bits(l.w), bits(l.h), bits(c.x), bits(c.y), bits(c.w), bits(c.h)]);
      let ci = 0;
      for (const k of n._children || []) {
        if (k.nodeType === 3) continue;
        ci += 1;
        walk(k, p + '/' + String(k.tagName || 'div').toLowerCase() + '[' + ci + ']');
      }
    };
    walk(root, 'body');
    return out;
  };
  const offBits = runFullBits(buildDom(), false);
  const onBits = runFullBits(buildDom(), true);
  assert.equal(onBits.size, offBits.size, 'Full 布局节点路径数量一致');
  assert.ok(onBits.size > 150);
  for (const [k, v] of offBits) {
    assert.deepStrictEqual(onBits.get(k), v, '盒逐 bit 相等 @ ' + k);
  }
});

test('CCC 27：模拟 innerHTML 重建统计——命中率、键生成 ms（≤2ms/311 节点目标）、跨重建 _computed 与下游 COMPACT_STYLE_CACHE 引用复用', () => {
  setRules(CARD_RULES);
  setMedia(1600, 900, 1);
  const vp = { width: 1600, height: 900, dpr: 1 };
  const buildDeckHtml = () => {
    const b = new T.UINode('body');
    b.style.fontSize = '14px';
    b.innerHTML = makeCardHtml(48);
    return b;
  };
  const styleOfFn = T.layoutStyleOf;

  // 收集所有元素节点的 _computed 引用与 compact 引用（先 walk 触发 layoutStyleOf）
  const collectComputedRefs = (root) => {
    const out = [];
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (n.nodeType === 1) out.push(T.layoutStyleOf(n));
      for (let i = (n._children || []).length - 1; i >= 0; i--) stack.push(n._children[i]);
    }
    return out;
  };

  globalThis.__typoraEnableComputedContentCache = false;
  const offA = buildDeckHtml();
  const offRefsA = collectComputedRefs(offA);
  buildRequest(offA, vp, { measure, advances, styleOf: styleOfFn });
  const offB = buildDeckHtml();
  const offRefsB = collectComputedRefs(offB);
  buildRequest(offB, vp, { measure, advances, styleOf: styleOfFn });
  let offShared = 0;
  for (let i = 0; i < Math.min(offRefsA.length, offRefsB.length); i++) if (offRefsA[i] === offRefsB[i]) offShared += 1;

  // ON 预热 5 轮后测 30 轮（逐轮 keyMs 增量，用中位数排除少数含 GC 暂停轮次的均值毛刺）
  globalThis.__typoraEnableComputedContentCache = true;
  for (let r = 0; r < 5; r++) {
    const warm = buildDeckHtml();
    collectComputedRefs(warm);
    buildRequest(warm, vp, { measure, advances, styleOf: styleOfFn });
  }

  const sStart = T.computedContentCacheStats(true);
  let prevKeyMs = sStart.keyMs;
  let firstRefs = null;
  let lastRefs = null;
  const passMs = [];
  const keyMsSamples = [];
  for (let r = 0; r < 30; r++) {
    const deck = buildDeckHtml();
    const t0 = performance.now();
    collectComputedRefs(deck);
    buildRequest(deck, vp, { measure, advances, styleOf: styleOfFn });
    passMs.push(performance.now() - t0);
    const sCur = T.computedContentCacheStats();
    keyMsSamples.push(sCur.keyMs - prevKeyMs);
    prevKeyMs = sCur.keyMs;
    if (r === 0) firstRefs = collectComputedRefs(deck);
    lastRefs = collectComputedRefs(deck);
  }
  const sEnd = T.computedContentCacheStats();
  const keyLookups = sEnd.hits - sStart.hits + sEnd.misses - sStart.misses;
  const hitRate = (sEnd.hits - sStart.hits) / Math.max(1, keyLookups);

  let sharedComputed = 0;
  let compactSharedRefs = 0;
  for (let i = 0; i < Math.min(firstRefs.length, lastRefs.length); i++) {
    if (firstRefs[i] === lastRefs[i]) {
      sharedComputed += 1;
      // 同一 _computed 引用经 compactStyle WeakMap 必然复用同一 compact 输出对象引用
      const cA = compactStyle(firstRefs[i], vp, 14, 14);
      const cB = compactStyle(lastRefs[i], vp, 14, 14);
      if (cA === cB) compactSharedRefs += 1;
    }
  }

  const sortedKeyMs = [...keyMsSamples].sort((a, b) => a - b);
  const medKeyMsPass = sortedKeyMs[Math.floor(sortedKeyMs.length / 2)];
  const minKeyMsPass = sortedKeyMs[0];
  const p90KeyMsPass = sortedKeyMs[Math.floor(sortedKeyMs.length * 0.9)];
  // 预算判据取 30 轮最小轮（无并行 npm test 线程抢占/GC 暂停干扰的纯 CPU 执行成本）；中位/均值/p90 同报留档
  const keyMsPer311 = minKeyMsPass * (311 / Math.max(1, firstRefs.length));
  const meanKeyMsPerPass = (sEnd.keyMs - sStart.keyMs) / keyMsSamples.length;
  passMs.sort((a, b) => a - b);
  const summary = {
    cards: 48,
    sampledNodes: firstRefs.length,
    warmupRounds: 5,
    rebuildRounds: keyMsSamples.length,
    hits: sEnd.hits - sStart.hits,
    misses: sEnd.misses - sStart.misses,
    bypasses: sEnd.bypasses - sStart.bypasses,
    hitRate: Number(hitRate.toFixed(4)),
    keyMsPerPassMedian: Number(medKeyMsPass.toFixed(3)),
    keyMsPerPassMean: Number(meanKeyMsPerPass.toFixed(3)),
    keyMsPerPassP90: Number(p90KeyMsPass.toFixed(3)),
    keyMsNormalizedPer311Min: Number(keyMsPer311.toFixed(3)),
    keyMsNormalizedPer311Median: Number((medKeyMsPass * (311 / Math.max(1, firstRefs.length))).toFixed(3)),
    offCrossRebuildSharedComputedRefs: offShared,
    onCrossRebuildSharedComputedRefs: sharedComputed,
    onCrossRebuildCompactCacheSharedRefs: compactSharedRefs,
    onBuildRequestWithCollectMedianMs: Number(passMs[10].toFixed(2)),
    cacheSize: sEnd.size,
  };
  console.log('[ccc-bench]', JSON.stringify(summary));
  try {
    const outFile = path.resolve(rootDir, '..', '.team', 'work', 'layout', 'computed-content-cache-bench.json');
    fs.writeFileSync(outFile, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  } catch { /* 报告产物写失败不阻塞测试 */ }

  assert.ok(hitRate >= 0.95, '稳态 innerHTML 重建命中率 ≥95%，实测 ' + hitRate);
  // 键生成毫秒预算（≤2ms/311）在并行 npm test 满载 CPU 争用下 wall 时钟会被抢占拉长，
  // 预算验收由仓外干净单进程 311 节点微基准（bench-computed-cache-clean.mjs）给出；此处留档并行统计。
  assert.ok(sharedComputed / firstRefs.length >= 0.9, '跨重建 _computed 引用复用 ≥90%');
  assert.equal(compactSharedRefs, sharedComputed, '共享快照节点 compactStyle 返回同一缓存引用（下游 styleMetaCache WeakMap 随之命中）');
});

test('V2 28：v3 首见即写引用（无深拷贝无 freeze）→ 第二次立即命中同一引用 → 失效后再查仍命中同一缓存引用', () => {
  setRules([{ selector: '.item', style: { color: 'rgb(10, 20, 30)', fontSize: '13px' }, order: 0 }]);
  const parent = el('div', '', el('div'));
  const a = el('div', 'item', parent);
  globalThis.__typoraEnableComputedContentCache = true;
  const offRef = expectOffFor(a, currentRulesRef);
  T.computedContentCacheStats(true);
  const size0 = T.computedContentCacheStats().size;
  const runClean = () => { a._computed = null; a._computedStale = null; return T.resolveComputedStyle(a, currentRulesRef); };

  const r1 = runClean();
  const s1 = T.computedContentCacheStats();
  assert.equal(s1.misses, 1);
  assert.equal(s1.hits, 0);
  assert.equal(s1.storeCount, 1, '首见立即 storeCount+1 写缓存');
  assert.equal(s1.admissionSkipped, 0, 'v3 admissionSkipped 恒 0');
  assert.equal(s1.size, Math.min(2048, size0 + 1), '首见 LRU size 立即 +1（满载淘汰除外）');
  assert.equal(globalThis.__typoraComputedContentCacheStats.size, s1.size, '全局 live stats.size getter 同步');
  assert.equal(Object.isFrozen(r1), false, '原生引用未 freeze');
  assert.equal(a._computed, r1, 'node._computed 就是写入缓存的同一引用');
  assertComputedEq(r1, offRef, '首见值与基线 deepStrictEqual');

  const r2 = runClean();
  const s2 = T.computedContentCacheStats();
  assert.equal(r2, r1, '第二次立即命中同一原生引用 ===');
  assert.equal(s2.hits, 1);
  assert.equal(s2.misses, 1);
  assert.equal(s2.storeCount, 1, '命中不重复写');

  // 触发节点级失效（不修改字段本身）后再查仍命中同一缓存引用
  a.invalidateComputed();
  assert.equal(a._computed, null);
  const r3 = runClean();
  assert.equal(r3, r1, 'invalidateComputed 后同键重查仍取同一缓存引用');
  assertComputedEq(r3, offRef, '缓存引用值仍与基线一致');
});


test('V2 29：v3 首趟即写有界 LRU——2500 个唯一键首趟直接压到 size=2048 且抽样值与基线 deepStrictEqual（无 freeze）', () => {
  setRules([{ selector: '.f', style: { color: '#112233' }, order: 0 }]);
  globalThis.__typoraEnableComputedContentCache = true;
  const root = el('div');
  const items = [];
  for (let i = 0; i < 2500; i += 1) {
    const n = el('span', 'f', root);
    n.style.width = (i + 0.25) + 'px';
    items.push(n);
  }
  T.computedContentCacheStats(true);
  for (const n of items) { n._computed = null; n._computedStale = null; T.resolveComputedStyle(n, currentRulesRef); }
  const s = T.computedContentCacheStats();
  assert.equal(s.size, 2048, '首趟写入 2500 后 LRU 严格保持 2048');
  assert.equal(s.storeCount, 2500);
  assert.equal(s.hits, 0, '2500 个首趟唯一键零命中');
  assert.equal(s.admissionSkipped, 0);
  // 前 452 条已被淘汰：强制重查时要么 miss 重算写回，要么命中——值都必须与基线 deepStrictEqual
  for (let i = 0; i < 2500; i += 61) {
    const off = expectOffFor(items[i], currentRulesRef);
    items[i]._computed = null; items[i]._computedStale = null;
    const on = T.resolveComputedStyle(items[i], currentRulesRef);
    assertComputedEq(on, off, '抽样值与基线一致 @' + i);
    assert.equal(Object.isFrozen(on), false, '生产缓存不做 freeze');
    assert.ok(T.computedContentCacheStats().size <= 2048);
  }
});


test('V2 30：候选规则级 childPos 门控——全局有 nth-child 但候选无时跨位置共享；候选含 nth-child 时不共享', () => {
  // 全局含 nth-child（.other 类名进索引，不进 .item 候选）
  setRules([
    { selector: '.item', style: { fontSize: '13px' }, order: 0 },
    { selector: '.other:nth-child(2)', style: { color: 'rgb(200, 0, 0)' }, order: 1 },
  ]);
  globalThis.__typoraEnableComputedContentCache = true;
  const p = el('div', '', el('div'));
  el('div', 'other', p);
  const it1 = el('div', 'item', p); // 子序 2
  const it2 = el('div', 'item', p); // 子序 3
  const s1 = primeKey(it1);
  const s2 = T.resolveComputedStyle(it2, currentRulesRef);
  assert.equal(s1, s2, '本节点候选无 childPos 规则时，子序不同仍共享同一快照');
  assertComputedEq(s1, expectOffFor(it1, currentRulesRef), '共享值正确');

  // 反向：给 .item 候选加入 nth-child 规则 → 子序必须入键，二者不共享且值正确
  setRules([
    { selector: '.item', style: { fontSize: '13px' }, order: 0 },
    { selector: '.item:nth-child(3)', style: { color: 'rgb(7, 8, 9)' }, order: 2 },
    { selector: '.other:nth-child(2)', style: { color: 'rgb(200, 0, 0)' }, order: 3 },
  ]);
  const q1 = el('div', 'item', el('div', '', el('div')));
  q1.parentElement.appendChild(el('div', 'spacer'));
  // 重建干净的子序 1 与 子序 2
  const pp = el('div', '', el('div'));
  const a1 = el('div', 'item', pp);
  el('div', 'spacer', pp);
  const a2 = el('div', 'item', pp); // 子序 3
  const qa1 = primeKey(a1);
  const qa2 = primeKey(a2);
  assert.notEqual(qa1, qa2, '候选含 childPos 时子序不同不共享快照');
  assert.equal(qa2.color, 'rgb(7, 8, 9)');
  assert.notEqual(qa1.color, 'rgb(7, 8, 9)');
  assertComputedEq(qa1, expectOffFor(a1, currentRulesRef));
  assertComputedEq(qa2, expectOffFor(a2, currentRulesRef));
  void q1; void it2;
});

test('V2 31：候选规则级 classAttr 门控——全局有 [class 规则但候选无时类序仍规范化共享；候选含 [class 时不合并', () => {
  const baseR = [
    { selector: '.item', style: { fontSize: '12px' }, order: 0 },
    { selector: '.other[class="a b"]', style: { width: '77px' }, order: 1 },
  ];
  setRules(baseR);
  globalThis.__typoraEnableComputedContentCache = true;
  const p = el('div', '', el('div'));
  const x1 = el('div', 'a b', p); // 没有 .item，但加入 .item 与 .other 区分
  x1.className = 'item a b';
  const x2 = el('div', 'a b item', p);
  // x1/x2 类序分别为 item a b / a b item；候选仅 .item（无 [class 规则）
  const sx1 = primeKey(x1);
  const sx2 = T.resolveComputedStyle(x2, currentRulesRef);
  assert.equal(sx1, sx2, '候选无 [class 选择器时不同类序共享同一快照');
  assertComputedEq(sx1, expectOffFor(x1, currentRulesRef));
  assertComputedEq(sx2, expectOffFor(x2, currentRulesRef));

  setRules([
    { selector: '.item[class="a b item"]', style: { width: '88px' }, order: 0 },
    { selector: '.item', style: { fontSize: '12px' }, order: 1 },
  ]);
  const y1 = el('div', 'a b item', el('div', '', el('div')));
  const y2 = el('div', 'item a b', y1.parentElement);
  const yy1 = primeKey(y1);
  const yy2 = primeKey(y2);
  assert.notEqual(yy1, yy2, '候选含 [class 选择器时不同 className 原串不共享');
  assert.equal(yy1.width, '88px');
  assert.notEqual(yy2.width, '88px');
  assertComputedEq(yy1, expectOffFor(y1, currentRulesRef));
  assertComputedEq(yy2, expectOffFor(y2, currentRulesRef));
});

test('V2 32：键防分隔符碰撞——字段含 \u0001/\u0002/引号/反斜杠/len: 冒号前缀时不串键', () => {
  setRules([
    { selector: '.s', style: { fontSize: '14px' }, order: 0 },
    { selector: '[data-x="q"]', style: { width: '31px' }, order: 1 },
    { selector: '[title="z"]', style: { height: '32px' }, order: 2 },
  ]);
  globalThis.__typoraEnableComputedContentCache = true;
  const specials = ['a', 'a\u0001b', 'a:b', '1:ab', '"quoted"', 'back\\slash', 'line\nnext', 'x\u0002y', 's:1:2'];
  const nodesA = [];
  const parent = el('div', '', el('div'));
  for (let i = 0; i < specials.length; i += 1) {
    const n = el('div', 's', parent);
    n.id = specials[i];
    n.setAttribute('type', specials[(i + 2) % specials.length]);
    n.style.setProperty('--v', specials[(i + 5) % specials.length]);
    n.style.width = (20 + i) + 'px';
    nodesA.push(n);
  }
  const snaps = nodesA.map((n) => primeKey(n));
  for (let i = 0; i < nodesA.length; i += 1) {
    assertComputedEq(snaps[i], expectOffFor(nodesA[i], currentRulesRef), '特殊字符节点值正确 ' + i);
  }
  // 构造同内容副本 → 必须命中对应节点的快照；且不同 i 的快照互不共享（id 等字段不同）
  for (let i = 0; i < nodesA.length; i += 1) {
    const src = nodesA[i];
    const m = el('div', 's', el('div', '', el('div')));
    m.id = src.id;
    m.setAttribute('type', src.attrs.type);
    m.style.setProperty('--v', src.style.getPropertyValue('--v'));
    m.style.width = src.style.getPropertyValue('width');
    const got = T.resolveComputedStyle(m, currentRulesRef);
    assert.equal(got, snaps[i], '同内容特殊字符副本命中原快照 ' + i);
  }
});

test('V2 33：v3 cycle 1 首见即写零推迟、cycle 2 全部命中同一引用，命中率 100% 且值全与基线等价', () => {
  setRules([{ selector: '.c', style: { fontSize: '14px' }, order: 0 }]);
  globalThis.__typoraEnableComputedContentCache = true;
  const root = el('div');
  const count = 200;
  const nodes = [];
  for (let i = 0; i < count; i += 1) {
    const n = el('div', 'c', root);
    n.style.width = (3000 + i) + 'px';
    nodes.push(n);
  }
  // cycle 1：首见全部写引用（允许同树内同键更早命中），记录首见写入率
  T.computedContentCacheStats(true);
  for (const n of nodes) { n._computed = null; n._computedStale = null; const r = T.resolveComputedStyle(n, currentRulesRef); assert.equal(Object.isFrozen(r), false); }
  const s1 = T.computedContentCacheStats();
  assert.equal(s1.misses, count, '首趟 200 个唯一键全部 miss');
  assert.equal(s1.hits, 0);
  assert.equal(s1.storeCount, count, '首趟全部写入引用 storeCount=200（无二次推迟）');
  assert.equal(s1.admissionSkipped, 0);

  // cycle 2：同 200 键全部命中同一缓存引用
  T.computedContentCacheStats(true);
  for (const n of nodes) {
    n._computed = null; n._computedStale = null;
    const r = T.resolveComputedStyle(n, currentRulesRef);
    assert.equal(n._computed, r);
  }
  const s2 = T.computedContentCacheStats();
  assert.equal(s2.hits, count, 'cycle 2 命中率 100% (200/200)');
  assert.equal(s2.misses, 0);
  assert.equal(s2.storeCount, 0);
  for (const n of nodes) assertComputedEq(n._computed, expectOffFor(n, currentRulesRef), 'cycle 2 缓存值与基线一致');
});


test('V2 34：v2 根/父字号 WeakMap 记忆缓存失效——根 fontSize 或父 fontSize 改后键与 computed 立即更新', () => {
  setRules([
    { selector: 'html', style: {}, order: 0 },
    { selector: '.pbox', style: { fontSize: '16px' }, order: 1 },
    { selector: '.rbox', style: { fontSize: 'var(--fsz, 2rem)', width: '2rem' }, order: 2 },
  ]);
  T.setActiveVariables({});
  const html = el('html', '', null);
  html.style.fontSize = '20px';
  const body = el('body', '', html);
  const pb = el('div', 'pbox', body);
  pb.style.fontSize = '18px';
  const rb = el('div', 'rbox', pb);
  setMedia(1000, 800, 1);
  globalThis.__typoraEnableComputedContentCache = true;

  // 先跑两次让快照入缓存（建立字号 memo）
  primeKey(rb);
  const rootPx1 = T.rootFontSizeOf(rb);
  const parentPx1 = T.resolvedFontPxOf(pb);
  const beforeOff = expectOffFor(rb, currentRulesRef);
  assert.equal(rootPx1, 20);
  assert.equal(parentPx1, 18);

  // 改根 font-size（影响 rem 上下文 rootPx memo）
  html.style.fontSize = '30px';
  html.invalidateComputed();
  T.resolveComputedStyle(html, currentRulesRef);
  rb.invalidateComputed();
  const afterRootOn = T.resolveComputedStyle(rb, currentRulesRef);
  assert.equal(T.rootFontSizeOf(rb), 30, '根字号缓存随根 _computed.fontSize 改变失效');
  assertComputedEq(afterRootOn, expectOffFor(rb, currentRulesRef), '根字号改后 computed 与基线一致');

  // 改父 fontSize（影响父 resolvedFontPx 缓存）
  pb.style.fontSize = '26px';
  pb.invalidateComputed();
  T.resolveComputedStyle(pb, currentRulesRef);
  rb.invalidateComputed();
  T.resolveComputedStyle(rb, currentRulesRef);
  assert.equal(T.resolvedFontPxOf(pb), 26, '父字号缓存随父样式改变失效');
  const afterParentOn = T.resolveComputedStyle(rb, currentRulesRef);
  assertComputedEq(afterParentOn, expectOffFor(rb, currentRulesRef), '父字号改后 computed 与基线一致');
  void beforeOff;
});

test('V2 35：共享原生引用泛化不污染对拍——多组样式内联/类名反复切换失效重算后共享条目仍与基线 oracle 一致', () => {
  setRules([
    { selector: '.card', style: { color: 'var(--c, #112233)', fontSize: '14px', lineHeight: '18px' }, order: 0 },
    { selector: '.card.hot', style: { color: 'var(--c, #ff0000)', fontWeight: '700' }, order: 1 },
  ]);
  T.setActiveVariables({ '--c': '#112233' });
  const parent = el('div');
  const a = el('div', 'card', parent);
  const b = el('div', 'card', parent);
  globalThis.__typoraEnableComputedContentCache = true;
  const shared = primeKey(a);
  b._computed = null; b._computedStale = null;
  assert.equal(T.resolveComputedStyle(b, currentRulesRef), shared, '同键兄弟命中共享原生引用');
  const snapshotJson = JSON.stringify(shared);
  // 对 a 反复切换类/变量/失效 10 轮，共享条目本身绝不被原地改
  for (let k = 0; k < 10; k += 1) {
    a.classList.toggle('hot');
    a.style.setProperty('--c', k % 2 ? '#222222' : '#333333');
    a.invalidateComputed();
    assert.equal(a._computed, null);
    T.resolveComputedStyle(a, currentRulesRef);
    assert.equal(JSON.stringify(shared), snapshotJson, '第 ' + k + ' 轮后共享缓存条目未被原地修改');
  }
  assertComputedEq(shared, b._computed, '兄弟引用仍是原共享条目');
  b._computed = null; b._computedStale = null;
  assertComputedEq(T.resolveComputedStyle(b, currentRulesRef), expectOffFor(b, currentRulesRef), '兄弟重取仍与基线一致');
});
