import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRequest, compactStyle, applyBoxes } from '../src/layout/rust-backend.js';
import { createWasmKernel } from '../src/layout/wasm-kernel.js';

const FLAG = '__typoraDisableFlexBaselineAlign';
const VIEWPORT = { width: 400, height: 300 };

function withFallback(value, fn) {
  const previous = globalThis[FLAG];
  if (value === undefined) delete globalThis[FLAG];
  else globalThis[FLAG] = value;
  try { return fn(); } finally {
    if (previous === undefined) delete globalThis[FLAG];
    else globalThis[FLAG] = previous;
  }
}

const el = (tag, style, children = []) => ({
  nodeType: 1,
  tagName: tag,
  tag,
  style,
  _children: children,
  children,
  childNodes: children,
  text: '',
});

function tree() {
  const child = el('span', { alignSelf: 'baseline' });
  const flex = el('div', { display: 'flex', alignItems: 'baseline', justifyContent: 'center' }, [child]);
  const body = el('body', { display: 'block', width: '400px', height: '300px' }, [flex]);
  return { body, flex, child };
}

function pickEntries(entries) {
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const flex = [...byPath.values()].find((entry) => entry.tag === 'div');
  const child = [...byPath.values()].find((entry) => entry.tag === 'span');
  return { flex, child };
}

function emptyDelta() {
  return { cache: new Map(), upserts: [], visited: new Set(), oldKeys: new Set() };
}

const measure = () => null;

test('__typoraDisableFlexBaselineAlign 在请求侧把 alignItems/alignSelf baseline 降级，且不碰其他值', () => {
  const source = { display: 'flex', alignItems: 'baseline', alignSelf: ' BASELINE ', justifyContent: 'center' };
  const normal = withFallback(undefined, () => compactStyle({ ...source }, VIEWPORT, 16, 16));
  assert.equal(normal.alignItems, 'baseline');
  assert.equal(normal.alignSelf, ' BASELINE ');
  assert.equal(normal.justifyContent, 'center');
  const fallback = withFallback(true, () => compactStyle({ ...source }, VIEWPORT, 16, 16));
  assert.equal(fallback.alignItems, 'flex-start');
  assert.equal(fallback.alignSelf, 'flex-start');
  assert.equal(fallback.justifyContent, 'center');
  const centered = withFallback(true, () => compactStyle({ alignItems: 'center', alignSelf: 'flex-end' }, VIEWPORT, 16, 16));
  assert.equal(centered.alignItems, 'center');
  assert.equal(centered.alignSelf, 'flex-end');
});

test('COMPACT_STYLE_CACHE 键包含 baseline 回退开关，切换开关不返回旧值', () => {
  const source = { display: 'flex', alignItems: 'baseline', alignSelf: 'baseline' };
  const normal = withFallback(false, () => compactStyle(source, VIEWPORT, 16, 16));
  assert.equal(normal.alignItems, 'baseline');
  assert.equal(normal.alignSelf, 'baseline');
  const fallback = withFallback(true, () => compactStyle(source, VIEWPORT, 16, 16));
  assert.equal(fallback.alignItems, 'flex-start');
  assert.equal(fallback.alignSelf, 'flex-start');
  const again = withFallback(false, () => compactStyle(source, VIEWPORT, 16, 16));
  assert.equal(again.alignItems, 'baseline');
  assert.equal(again.alignSelf, 'baseline');
});

test('full 与普通/批量探针 walk 都遵守 __typoraDisableFlexBaselineAlign', () => {
  for (const mode of ['full', 'full-batched']) {
    const { body } = tree();
    const options = { measure };
    if (mode.endsWith('batched')) options.prefetchMeasures = () => {};
    const fallbackEntries = withFallback(true, () => buildRequest(body, VIEWPORT, options).nodes);
    const fallback = pickEntries(fallbackEntries);
    assert.ok(fallback.flex && fallback.child, mode + ': 两个节点都应产出');
    assert.equal(fallback.flex.style.alignItems, 'flex-start', mode + ': flex alignItems');
    assert.equal(fallback.child.style.alignSelf, 'flex-start', mode + ': child alignSelf');

    const baselineTree = tree();
    const baselineOptions = { measure };
    if (mode.endsWith('batched')) baselineOptions.prefetchMeasures = () => {};
    const baselineEntries = withFallback(undefined, () => buildRequest(baselineTree.body, VIEWPORT, baselineOptions).nodes);
    const baseline = pickEntries(baselineEntries);
    assert.ok(baseline.flex && baseline.child, mode + ': 基线模式节点完整');
    assert.equal(baseline.flex.style.alignItems, 'baseline', mode + ': 默认保留 alignItems');
    assert.equal(baseline.child.style.alignSelf, 'baseline', mode + ': 默认保留 alignSelf');
  }
});


// ---- PM-HUD-1（#211）列向 nowrap width:auto 非 stretch 交叉宽 fit-content 夹取（真实 dist wasm） ----
const fcBytes = readFileSync(new URL('../layout-kernel/dist/layout_kernel.wasm', import.meta.url));
const fcKernel = createWasmKernel((await WebAssembly.instantiate(fcBytes, {})).instance.exports);
const fcNode = (tag, style, children = [], text = '') => {
  const kids = text ? [{ tagName: '#text', tag: '#text', nodeType: 3, text, style: {}, _children: [], children: [] }] : children;
  return { tagName: tag, tag, style, _children: kids, children: kids, text };
};
const fcMeasure = (style, text) => {
  const lh = Number.parseFloat(String((style && style.lineHeight) || '14px')) || 14;
  const str = String(text || '');
  return { width: Array.from(str).length * 10, height: str ? lh : 0, lineHeight: lh, normalLineHeight: lh, ascent: lh * 0.8, descent: lh * 0.2, trimWidth: Array.from(str).length * 10 };
};
const fcRun = (colStyle, kids) => {
  const body = fcNode('body', { margin: '0px', width: '400px', height: '600px' }, [fcNode('div', { display: 'flex', flexDirection: 'column', ...colStyle }, kids)]);
  const resp = fcKernel.layout(buildRequest(body, { width: 400, height: 600 }, { measure: fcMeasure }));
  applyBoxes(body, resp);
  return body.children[0];
};

test('PM-HUD-1 列向 flex-start width:auto wrap 子项按父可用交叉宽收窄并折行；窄自然宽子项保持原宽不拉伸', () => {
  const wrapKid = fcNode('div', { display: 'flex', flexWrap: 'wrap', columnGap: '6px', fontSize: '10px', lineHeight: '14px' }, [
    fcNode('span', { fontSize: '10px', lineHeight: '14px' }, [], 'abcdefghij'),   // 10 字 ×10px = 100px（含前缀更高）
    fcNode('span', { fontSize: '10px', lineHeight: '14px' }, [], 'klmno')            // 50px
  ]);
  const narrowKid = fcNode('div', { height: '20px', width: '40px' }, []); // 用显式宽对照 stretch 不影响
  const autoNarrow = fcNode('div', { fontSize: '10px', lineHeight: '14px' }, [], 'abc'); // max-content 30px < avail 110
  const col = fcRun({ width: '110px', alignItems: 'flex-start' }, [wrapKid, autoNarrow, narrowKid]);
  const [wL, aL, nL] = col.children;
  assert.ok(Math.abs(wL.layout.w - 110) < 1, 'wrap 子项应被夹到父内容宽 110，实际 ' + wL.layout.w);
  const inner0 = wL.children[0].layout, inner1 = wL.children[1].layout;
  assert.ok(inner1.y >= inner0.y + 10 || inner1.x < inner0.x + inner0.w, '内部 flex-wrap 应换行或子项不在超宽单行');
  assert.ok(Math.abs(aL.layout.w - 30) < 2, '自然宽 30 < 可用 110 的子项保持自然宽不撑满，实际 ' + aL.layout.w);

  // 未超宽 fit-start 自然宽 ~120 在可用 110 内不缩（对照）
  const okCol = fcRun({ width: '200px', alignItems: 'flex-start' }, [
    fcNode('div', { display: 'flex', flexWrap: 'wrap', columnGap: '6px', fontSize: '10px', lineHeight: '14px' }, [
      fcNode('span', { fontSize: '10px', lineHeight: '14px' }, [], 'abcdefghij'),
      fcNode('span', { fontSize: '10px', lineHeight: '14px' }, [], 'klmno')
    ])
  ]);
  const okW = okCol.children[0].layout.w;
  assert.ok(okW < 190, '可用 200 充足时子项保持自然 max-content 宽（<190）而不撑满 200，实际 ' + okW);
});

test('PM-HUD-1 min-content / min-width 下限不压破，flex-end 负偏移对齐与显式 width / stretch 不受影响', () => {
  // 显式 min-width:60px + 小内块 20px，父可用宽仅 40px → Chrome fit-content 下限停在 60，且 flex-end 左偏移为 40-60=-20
  const mW = fcNode('div', { minWidth: '60px' }, [fcNode('div', { width: '20px', height: '12px' })]);
  const endCol = fcRun({ width: '40px', alignItems: 'flex-end' }, [mW]);
  const wBox = endCol.children[0];
  assert.ok(Math.abs(wBox.layout.w - 60) < 0.5, 'min-width 60 下限不得压破，实际 w=' + wBox.layout.w);
  assert.ok(Math.abs(wBox.layout.x - (endCol.layout.x - 20)) < 1, 'flex-end 负偏移应对齐右缘，x=' + wBox.layout.x + ' 父左=' + endCol.layout.x);

  // 长不可断词（white-space:nowrap 使 min-content = 150px）在 40px 父列中保持 min-content 150px，flex-start 贴左不缩成 40
  const word = fcNode('div', { whiteSpace: 'nowrap', fontSize: '10px', lineHeight: '14px' }, [], 'abcdefghijklmno');
  const wordCol = fcRun({ width: '40px', alignItems: 'flex-start' }, [word]);
  assert.ok(Math.abs(wordCol.children[0].layout.w - 150) < 2, 'min-content 150 下限不压破，实际 w=' + wordCol.children[0].layout.w);
  assert.ok(Math.abs(wordCol.children[0].layout.x - wordCol.layout.x) < 0.5, 'flex-start 左缘贴父内容左');

  // 显式 width:200px 在 100px 父列 flex-start 下保持 200 不缩
  const expCol = fcRun({ width: '100px', alignItems: 'flex-start' }, [fcNode('div', { width: '200px', height: '20px' })]);
  assert.ok(Math.abs(expCol.children[0].layout.w - 200) < 0.5, '显式 width 不走进新分支，实际 w=' + expCol.children[0].layout.w);

  // stretch 保持父宽 110
  const stCol = fcRun({ width: '110px', alignItems: 'stretch' }, [fcNode('div', {}, [fcNode('div', { width: '30px', height: '10px' })])]);
  assert.ok(Math.abs(stCol.children[0].layout.w - 110) < 0.5, 'stretch 子项仍填满父交叉宽 110');
});

// ---- ABS-SHRINK-1（#214）绝对定位 width:auto shrink-to-fit = min(max(min-content, available), max-content) 真实 dist wasm ----
const absEdge = (t, r, b, l) => ({
  paddingTop: t + "px", paddingRight: r + "px", paddingBottom: b + "px", paddingLeft: l + "px",
});
const absBorder = (w) => ({
  borderTopWidth: w + "px", borderRightWidth: w + "px", borderBottomWidth: w + "px", borderLeftWidth: w + "px",
});
const absBtn = (label, extra = {}) => fcNode("button", {
  boxSizing: "border-box", minWidth: "44px", fontSize: "10px", lineHeight: "14px",
  ...absEdge(6, 8, 6, 8), ...absBorder(1), ...extra,
}, [], label);
const runAbs = (barStyle, kids) => {
  const bar = fcNode("nav", {
    position: "absolute", display: "flex", boxSizing: "border-box",
    columnGap: "5px", gap: "5px", ...absEdge(5, 5, 5, 5), ...absBorder(1),
    ...barStyle,
  }, kids || [absBtn("连击"), absBtn("靶心"), absBtn("闯关"), absBtn("攀爬")]);
  const host = fcNode("div", { position: "relative", width: "390px", height: "844px", boxSizing: "border-box" }, [bar]);
  const body = fcNode("body", { margin: "0px", width: "390px", height: "844px", boxSizing: "border-box" }, [host]);
  const resp = fcKernel.layout(buildRequest(body, { width: 390, height: 844 }, { measure: fcMeasure }));
  applyBoxes(body, resp);
  return body.children[0].children[0];
};

test("abs-shrink-to-fit #214：left:50% flex 栏 4 个 min-width:44 按钮 min-content 下限托底得外宽 203（不压成 195）", () => {
  for (const transform of ["translateX(-50%)", "none"]) {
    const bar = runAbs({ left: "50%", transform });
    assert.ok(Math.abs(bar.layout.w - 203) < 0.5, "left:50% " + transform + " 外宽应 203，实际 " + bar.layout.w);
    assert.ok(Math.abs(bar.contentLayout.w - 191) < 0.5, "内容宽应 191（4×44+3×5），实际 " + bar.contentLayout.w);
    assert.ok(Math.abs(bar.layout.x - 195) < 0.5, "left:50% 静态定位左缘 195（transform 视觉位移另算），实际 " + bar.layout.x);
  }
});

test("abs-shrink-to-fit #214：right 单侧与 left/right 双 inset 拉伸公式不误改", () => {
  const rightBar = runAbs({ left: "auto", right: "20px" });
  assert.ok(Math.abs(rightBar.layout.w - 203) < 0.5, "right:20px 外宽仍应 203，实际 " + rightBar.layout.w);
  assert.ok(Math.abs(rightBar.layout.x - (390 - 20 - rightBar.layout.w)) < 0.5, "right:20px 贴右 x 应由含外宽反推，实际 x=" + rightBar.layout.x);
  const left20 = runAbs({ left: "20px" });
  assert.ok(Math.abs(left20.layout.w - 203) < 0.5, "left:20px available 充足时按 max-content 203，实际 " + left20.layout.w);
  const stretched = runAbs({ left: "10px", right: "10px" });
  assert.ok(Math.abs(stretched.layout.w - (390 - 20)) < 0.5, "left/right 均非 auto 时仍按两侧 inset 拉伸外宽 370，实际 " + stretched.layout.w);
});

test("abs-shrink-to-fit #214：通用 min/max 公式（宽按钮 min-content 合宽 617 不压破、长文本超 available 收缩折行）", () => {
  const wide = runAbs({ left: "50%" }, [absBtn("宽按钮一", { width: "300px" }), absBtn("宽按钮二", { width: "300px" })]);
  assert.ok(Math.abs(wide.layout.w - 617) < 1, "两个 300px 按钮 flex min-content 下限外宽应为 300+300+5+10+2=617（原生实测一致），实际 " + wide.layout.w);
  const longText = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥".repeat(2); // 60 字 ×10px = 600 max-content 内容宽
  const textBar = fcNode("div", { position: "absolute", left: "100px", fontSize: "14px", lineHeight: "20px", boxSizing: "border-box", ...absEdge(4, 4, 4, 4), ...absBorder(1) }, [], longText);
  const host = fcNode("div", { position: "relative", width: "390px", height: "800px" }, [textBar]);
  const body = fcNode("body", { margin: "0px", width: "390px", height: "800px" }, [host]);
  const resp = fcKernel.layout(buildRequest(body, { width: 390, height: 800 }, { measure: fcMeasure, advances: (st, t) => Array.from(String(t || '')).map(() => 10) }));
  applyBoxes(body, resp);
  const tb = body.children[0].children[0];
  // available 内容宽 = 390 - left 100 - chrome 10 = 280；max-content 300 被 available 夹到 280，外宽 290
  assert.ok(Math.abs(tb.layout.w - 290) < 1, "长文本超 available 应按 available 收至外宽 290，实际 " + tb.layout.w);
});

test("abs-shrink-to-fit #214：box-sizing:content-box 容器同样按内容 min-content 191 得外宽 203 不双扣 chrome", () => {
  const bar = runAbs({ left: "50%", boxSizing: "content-box" });
  assert.ok(Math.abs(bar.layout.w - 203) < 0.5, "content-box 容器外宽应 191 内容 + 12 chrome = 203，实际 " + bar.layout.w);
  assert.ok(Math.abs(bar.contentLayout.w - 191) < 0.5);
});

// ---- #217 flex item / shrink-to-fit 固有宽含 text-indent（真实 dist wasm，Chrome 实测口径） ----
const tiMeasure = (style, text) => {
  const fs = Number.parseFloat(String((style && style.fontSize) || '20')) || 20;
  const lh = Number.parseFloat(String((style && style.lineHeight) || '28')) || 28;
  const str = String(text || '');
  const w = Array.from(str).reduce((sum, ch) => sum + (ch === ' ' ? fs * 0.5 : fs), 0);
  return { width: w, height: str ? lh : 0, lineHeight: lh, normalLineHeight: lh, ascent: lh * 0.8, descent: lh * 0.2, trimWidth: w };
};
const tiAdvances = (style, text) => {
  const fs = Number.parseFloat(String((style && style.fontSize) || '20')) || 20;
  return Array.from(String(text || '')).map((ch) => (ch === ' ' ? fs * 0.5 : fs));
};
const runTi = (parentStyle, kidStyle, text, tag = 'div') => {
  const kid = fcNode(tag, { fontSize: '20px', lineHeight: '28px', ...kidStyle }, [], text);
  const parent = fcNode('div', { position: 'relative', width: '390px', height: '300px', ...parentStyle }, [kid]);
  const body = fcNode('body', { margin: '0px', width: '390px', height: '300px' }, [parent]);
  const resp = fcKernel.layout(buildRequest(body, { width: 390, height: 300 }, { measure: tiMeasure, advances: tiAdvances }));
  applyBoxes(body, resp);
  return parent.children[0];
};

test('text-indent #217：列 flex align-items:center 下 fit-content 固有宽含 text-indent，首行不折行且居中', () => {
  const colStyle = { display: 'flex', flexDirection: 'column', alignItems: 'center', width: '390px' };
  const kidStyle = { margin: '0px', fontSize: '31.0592px', lineHeight: '35.72px', textIndent: '5.5907px', fontWeight: '900' };
  const kid = runTi(colStyle, kidStyle, '你已死亡', 'h1');
  assert.ok(Math.abs(kid.layout.w - 129.8275) < 0.5, 'fit-content 宽应约 129.83（含 5.59 缩进），实际 ' + kid.layout.w);
  assert.ok(Math.abs(kid.layout.h - 35.72) < 0.5, '应单行高 35.72 而非两行 71.44，实际 h=' + kid.layout.h);
  const expectedX = 195 - kid.layout.w / 2;
  assert.ok(Math.abs(kid.layout.x - expectedX) < 0.6, '居中左缘应 ' + expectedX.toFixed(2) + '，实际 ' + kid.layout.x);

  const plain = runTi(colStyle, { margin: '0px', fontSize: '31.0592px', lineHeight: '35.72px', fontWeight: '900' }, '你已死亡', 'h1');
  assert.ok(Math.abs(plain.layout.w - 124.2368) < 0.5, '无 text-indent 基线宽仍 124.24，实际 ' + plain.layout.w);
  assert.ok(Math.abs(plain.layout.h - 35.72) < 0.5, '无 text-indent 仍单行');
});

test('text-indent #217：abs shrink-to-fit 的 max-content 固有宽加一次 text-indent（px/em），百分比与 hanging 按 0 贡献', () => {
  const base = { position: 'absolute', left: '0px', fontSize: '20px', lineHeight: '28px' };
  const px = runTi({ width: '600px' }, { ...base, textIndent: '20px' }, 'hello world');
  assert.ok(Math.abs(px.layout.w - 230) < 0.5, 'max-content = 210+20 = 230，实际 ' + px.layout.w);
  assert.ok(Math.abs(px.layout.h - 28) < 0.5, '含缩进后单行不折行，实际 h=' + px.layout.h);

  const em = runTi({ width: '600px' }, { ...base, textIndent: '0.5em' }, 'hello world');
  assert.ok(Math.abs(em.layout.w - 220) < 0.5, '0.5em=10px 缩进时 max-content = 220，实际 ' + em.layout.w);

  const pct = runTi({ width: '600px' }, { ...base, textIndent: '10%' }, 'hello world');
  assert.ok(Math.abs(pct.layout.w - 210) < 0.5, '10% 百分比缩进 max-content 仍按字宽 210，实际 ' + pct.layout.w);

  const hanging = runTi({ width: '600px' }, { ...base, textIndent: '20px hanging' }, 'hello world');
  assert.ok(Math.abs(hanging.layout.w - 210) < 0.5, 'hanging 缩进 Chrome 固有宽贡献为 0，实际 ' + hanging.layout.w);
});

test('text-indent #217：min-content 固有宽加一次正 text-indent，窄 available 下 shrink-to-fit 按新 min-content 托底', () => {
  const child = runTi({ width: '60px' }, { position: 'absolute', left: '0px', fontSize: '20px', lineHeight: '28px', textIndent: '20px' }, 'hello world');
  assert.ok(Math.abs(child.layout.w - 120) < 0.5, '窄 available(60) 下应被含缩进 min-content 120 托底，实际 ' + child.layout.w);
});

test('text-indent #217：负 text-indent 结果钳制不小于 0，零缩进与显式 width 行为不变', () => {
  const base = { position: 'absolute', left: '0px', fontSize: '20px', lineHeight: '28px' };
  const neg = runTi({ width: '600px' }, { ...base, textIndent: '-20px' }, 'hello world');
  assert.ok(Math.abs(neg.layout.w - 190) < 0.5, 'max-content 210−20=190（available 充足），实际 ' + neg.layout.w);

  const negHuge = runTi({ width: '600px' }, { ...base, textIndent: '-500px' }, 'hello world');
  assert.ok(Number.isFinite(negHuge.layout.w) && negHuge.layout.w >= 0, '超大负缩进宽度有限且不小于 0，实际 ' + negHuge.layout.w);

  const explicit = runTi({ width: '600px' }, { ...base, width: '100px', textIndent: '20px' }, 'hello world');
  assert.ok(Math.abs(explicit.layout.w - 100) < 0.01, '显式 width:100 不受 text-indent 影响，实际 ' + explicit.layout.w);
});

// ---- flex 主轴 F6 row-reverse 与 F5 justify-content:center 溢出对齐（真实 dist wasm） ----
const fmaRun = (boxStyle, kids, parentW = 600, parentH = 500) => {
  const box = fcNode('div', { display: 'flex', ...boxStyle }, kids);
  const body = fcNode('body', { margin: '0px', width: parentW + 'px', height: parentH + 'px' }, [box]);
  const resp = fcKernel.layout(buildRequest(body, { width: parentW, height: parentH }, { measure: fcMeasure }));
  applyBoxes(body, resp);
  return { box: box.layout, rel: kids.map((k) => [+(k.layout.x - box.layout.x).toFixed(2), +(k.layout.y - box.layout.y).toFixed(2), +k.layout.w.toFixed(2), +k.layout.h.toFixed(2)]) };
};
const fmaBox = (w, h, extra = {}) => fcNode('div', { width: w + 'px', height: h + 'px', ...extra }, [], '');

test('row-reverse #F6：LTR 下默认 flex-start 贴右排布（首 DOM 子项在最右），flex-end 与 space-between 落点同 Chrome', () => {
  const kids = () => [fmaBox(30, 20), fmaBox(57, 20)];
  const def = fmaRun({ flexDirection: 'row-reverse', width: '160px' }, kids());
  assert.deepEqual(def.rel, [[130, 0, 30, 20], [73, 0, 57, 20]], 'row-reverse 默认 a 在 x=130、b 在 x=73，实际 ' + JSON.stringify(def.rel));
  assert.ok(def.rel[0][0] > def.rel[1][0], '首 DOM 子 a 视觉 x 必须大于 b');

  const fe = fmaRun({ flexDirection: 'row-reverse', justifyContent: 'flex-end', width: '160px' }, kids());
  assert.deepEqual(fe.rel, [[57, 0, 30, 20], [0, 0, 57, 20]], 'row-reverse flex-end 贴左，a=57、b=0');

  const sb = fmaRun({ flexDirection: 'row-reverse', justifyContent: 'space-between', width: '160px' }, kids());
  assert.deepEqual(sb.rel, [[130, 0, 30, 20], [0, 0, 57, 20]], 'row-reverse space-between a 贴右 130、b 贴左 0');
});

test('row-reverse #F6：justify-content:center 居中落点、gap 间距、RTL direction 与 width:auto 收缩宽下位置正确', () => {
  const c = fmaRun({ flexDirection: 'row-reverse', justifyContent: 'center', width: '160px' }, [fmaBox(30, 20), fmaBox(57, 20)]);
  assert.deepEqual(c.rel, [[93.5, 0, 30, 20], [36.5, 0, 57, 20]], 'row-reverse center 应 93.5 / 36.5');

  const g = fmaRun({ flexDirection: 'row-reverse', columnGap: '10px', width: '160px' }, [fmaBox(30, 20), fmaBox(57, 20)]);
  assert.deepEqual(g.rel, [[130, 0, 30, 20], [63, 0, 57, 20]], 'gap 10 下 a=130、b=63');

  const rtlRev = fmaRun({ direction: 'rtl', flexDirection: 'row-reverse', width: '160px' }, [fmaBox(30, 20), fmaBox(57, 20)]);
  assert.deepEqual(rtlRev.rel, [[0, 0, 30, 20], [30, 0, 57, 20]], 'direction:rtl 下 row-reverse 贴左（a=0,b=30）');

  const shrink = fmaRun({ position: 'absolute', left: '0px', top: '0px', flexDirection: 'row-reverse' }, [fmaBox(30, 20), fmaBox(57, 20)]);
  assert.ok(Math.abs(shrink.box.w - 87) < 0.5, 'width:auto 收缩宽应为 30+57=87，实际 ' + shrink.box.w);
  assert.deepEqual(shrink.rel, [[57, 0, 30, 20], [0, 0, 57, 20]], '收缩盒内 a 在右 57、b 在左 0');
});

test('flex reverse 补充：column-reverse 首 DOM 子项在底部、row 在 direction:rtl 下贴右', () => {
  const cr = fmaRun({ flexDirection: 'column-reverse', height: '120px' }, [fmaBox(30, 20), fmaBox(57, 30)]);
  assert.deepEqual(cr.rel, [[0, 100, 30, 20], [0, 70, 57, 30]], 'column-reverse a.y=100、b.y=70');

  const rtlRow = fmaRun({ direction: 'rtl', flexDirection: 'row', width: '160px' }, [fmaBox(30, 20), fmaBox(57, 20)]);
  assert.deepEqual(rtlRow.rel, [[130, 0, 30, 20], [73, 0, 57, 20]], 'direction:rtl row 应贴右（a=130,b=73）');
});

test('justify-content:center 溢出 #F5：默认 unsafe 对称溢出居中（首子 y=容器顶-30），row 轴同规则', () => {
  const col = fmaRun({ flexDirection: 'column', justifyContent: 'center', height: '200px', width: '150px' }, [
    fmaBox(50, 130, { flexShrink: 0 }), fmaBox(50, 130, { flexShrink: 0 }),
  ]);
  assert.deepEqual(col.rel, [[0, -30, 50, 130], [0, 100, 50, 130]], 'column 溢出 center 首子 y=-30、次子 y=100');

  const row = fmaRun({ flexDirection: 'row', justifyContent: 'center', width: '100px', height: '50px' }, [
    fmaBox(80, 20, { flexShrink: 0 }), fmaBox(80, 20, { flexShrink: 0 }),
  ]);
  assert.deepEqual(row.rel, [[-30, 0, 80, 20], [50, 0, 80, 20]], 'row 溢出 center 首子 x=-30、次子 x=50');

  const revOver = fmaRun({ flexDirection: 'row-reverse', justifyContent: 'center', width: '100px', height: '50px' }, [
    fmaBox(80, 20, { flexShrink: 0 }), fmaBox(80, 20, { flexShrink: 0 }),
  ]);
  assert.deepEqual(revOver.rel, [[50, 0, 80, 20], [-30, 0, 80, 20]], 'row-reverse 溢出 center 对称位置 a=50、b=-30');
});

test('justify-content:center 不溢出基线与 safe/unsafe center 边界不变', () => {
  const nonOver = fmaRun({ flexDirection: 'column', justifyContent: 'center', height: '200px', width: '150px' }, [
    fmaBox(50, 40), fmaBox(50, 40),
  ]);
  assert.deepEqual(nonOver.rel, [[0, 60, 50, 40], [0, 100, 50, 40]], '不溢出时 center 仍居中（首子 y=60）');

  const safeOver = fmaRun({ flexDirection: 'column', justifyContent: 'safe center', height: '200px', width: '150px' }, [
    fmaBox(50, 130, { flexShrink: 0 }), fmaBox(50, 130, { flexShrink: 0 }),
  ]);
  assert.deepEqual(safeOver.rel, [[0, 0, 50, 130], [0, 130, 50, 130]], 'safe center 溢出回退起点（首子 y=0）');

  const unsafeOver = fmaRun({ flexDirection: 'column', justifyContent: 'unsafe center', height: '200px', width: '150px' }, [
    fmaBox(50, 130, { flexShrink: 0 }), fmaBox(50, 130, { flexShrink: 0 }),
  ]);
  assert.deepEqual(unsafeOver.rel, [[0, -30, 50, 130], [0, 100, 50, 130]], 'unsafe center 溢出对称（首子 y=-30）');
});

// ---- row/column flex 交叉轴 stretch 与 max/min cross size 钳制（对齐 Chrome 矩阵） ----
const smRun = (contStyle, items) => {
  const body = fcNode('body', { margin: '0px', width: '800px', height: '900px' }, [
    fcNode('div', { display: 'flex', width: '600px', height: '300px', boxSizing: 'border-box', ...contStyle }, items)
  ]);
  const resp = fcKernel.layout(buildRequest(body, { width: 800, height: 900 }, { measure: () => null }));
  applyBoxes(body, resp);
  const cont = body.children[0];
  return cont.children.map((it) => ({ x: +(it.layout.x - cont.layout.x).toFixed(3), y: +(it.layout.y - cont.layout.y).toFixed(3), w: +it.layout.w.toFixed(3), h: +it.layout.h.toFixed(3) }));
};
const smItem = (st = {}, innerH = 20) => fcNode('div', { width: '80px', boxSizing: 'border-box', ...st }, [
  fcNode('div', { height: innerH + 'px', width: '10px' })
]);

test('flex stretch + max-height 被截断到上限且贴 cross-start（含 border-box padding/border 不双扣）', () => {
  const plain = smRun({ height: '300px', alignItems: 'stretch' }, [smItem({ maxHeight: '150px' })]);
  assert.deepEqual(plain, [{ x: 0, y: 0, w: 80, h: 150 }], 'stretch 子项高应夹到 150 且 y=0');

  const selfStretch = smRun({ height: '300px', alignItems: 'flex-start' }, [smItem({ alignSelf: 'stretch', maxHeight: '150px' })]);
  assert.deepEqual(selfStretch, [{ x: 0, y: 0, w: 80, h: 150 }], 'align-self:stretch 同样夹到 150');

  const bb = smRun({ height: '300px', alignItems: 'stretch' }, [
    fcNode('div', { width: '80px', boxSizing: 'border-box', paddingTop: '10px', paddingBottom: '10px', borderTopWidth: '2px', borderBottomWidth: '2px', maxHeight: '150px' }, [fcNode('div', { height: '20px', width: '10px' })])
  ]);
  assert.equal(bb[0].h, 150, 'border-box 外高 150（内容 cross 夹到 150-24=126）');
  assert.equal(bb[0].y, 0);
});

test('flex 普通 stretch（无 max-height）行为与数值 100% 不变', () => {
  const out = smRun({ height: '200px', alignItems: 'stretch' }, [
    fcNode('div', { width: '50px' }, [fcNode('div', { height: '30px', width: '10px' })]),
    fcNode('div', { width: '60px', height: '40px' })
  ]);
  assert.deepEqual(out[0], { x: 0, y: 0, w: 50, h: 200 }, '无约束子项仍拉伸到 200');
  assert.deepEqual(out[1], { x: 50, y: 0, w: 60, h: 40 }, '显式 height 子项不受影响');
});

test('flex stretch 与交叉轴 margin:auto 组合：不拉伸，按钳后自然/显式尺寸居中', () => {
  const autoMargins = { marginTop: 'auto', marginBottom: 'auto', marginLeft: 'auto', marginRight: 'auto' };
  const smallContent = smRun({ height: '300px', alignItems: 'stretch' }, [smItem({ ...autoMargins, maxHeight: '150px' }, 20)]);
  assert.deepEqual(smallContent, [{ x: 260, y: 140, w: 80, h: 20 }], '自然高 20 垂直居中 y=(300-20)/2=140（左右 margin auto 同时水平居中到 260，与 Chrome 一致）');
  const h200 = smRun({ height: '300px', alignItems: 'stretch' }, [smItem({ ...autoMargins, maxHeight: '150px', height: '200px' }, 20)]);
  assert.deepEqual(h200, [{ x: 260, y: 75, w: 80, h: 150 }], '显式 200 夹到 150 后垂直居中 dy=75');
});

test('非 stretch（center/flex-start）交叉尺寸同样受 max/min 约束且偏移按钳后尺寸重算', () => {
  const center = smRun({ height: '300px', alignItems: 'stretch' }, [smItem({ alignSelf: 'center', height: '200px', maxHeight: '150px' })]);
  assert.deepEqual(center, [{ x: 0, y: 75, w: 80, h: 150 }], 'center 下夹到 150 后居中 dy=75');
  const start = smRun({ height: '300px', alignItems: 'stretch' }, [smItem({ alignSelf: 'flex-start', height: '200px', maxHeight: '150px' })]);
  assert.deepEqual(start, [{ x: 0, y: 0, w: 80, h: 150 }]);
  const minCenter = smRun({ height: '300px', alignItems: 'stretch' }, [smItem({ alignSelf: 'center', minHeight: '200px' }, 20)]);
  assert.deepEqual(minCenter, [{ x: 0, y: 50, w: 80, h: 200 }], 'min-height 200 下限生效并居中');
});

test('stretch 的 min-height 高于容器内交叉高可撑高且贴 cross-start；column stretch max-width 同理', () => {
  const minBig = smRun({ height: '300px', alignItems: 'stretch' }, [smItem({ minHeight: '360px' })]);
  assert.deepEqual(minBig, [{ x: 0, y: 0, w: 80, h: 360 }], 'min-height 360 > 拉伸 300 时取 360 且 y=0');
  const pctMax = smRun({ height: '300px', alignItems: 'stretch' }, [smItem({ maxHeight: '50%' })]);
  assert.deepEqual(pctMax, [{ x: 0, y: 0, w: 80, h: 150 }], '百分比 max-height 50% 按容器内高折 150');
  const col = smRun({ flexDirection: 'column', width: '200px', height: '300px', alignItems: 'stretch' }, [
    fcNode('div', { height: '40px', maxWidth: '120px' })
  ]);
  assert.deepEqual(col, [{ x: 0, y: 0, w: 120, h: 40 }], 'column stretch 子项 max-width 120 生效且 x=0');
});



// ---- #220 grid height:auto + min-height 交叉固有高不截断（真实 dist wasm） ----
const fx220Bytes = readFileSync(new URL('../layout-kernel/dist/layout_kernel.wasm', import.meta.url));
const fx220Kernel = createWasmKernel((await WebAssembly.instantiate(fx220Bytes, {})).instance.exports);
const FX220_SWITCH = '__typoraDisableFlexWrapCrossIntrinsicFix';
const fx220Node = (tag, style, children = []) => ({ tagName: tag, tag, style, _children: children, children, text: '' });
function fx220Tree() {
  const mkPower = (id, fx) => fx220Node('button', {
    display: 'grid', flexGrow: '1', flexShrink: '1', flexBasis: '0px',
    gridTemplateColumns: '1fr', gridTemplateRows: 'auto auto',
    height: 'auto', minHeight: '44px', boxSizing: 'border-box',
    paddingTop: '6px', paddingRight: '4px', paddingBottom: '6px', paddingLeft: '4px',
    borderTopWidth: '1px', borderRightWidth: '1px', borderBottomWidth: '1px', borderLeftWidth: '1px',
    alignItems: 'center', justifyItems: 'center', ...(fx ? { height: '63px' } : {})
  }, [
    fx220Node('div', { width: '28px', height: '28px', boxSizing: 'border-box' }),
    fx220Node('div', { height: '21px', lineHeight: '21px' })
  ]);
  const bb = fx220Node('div', { display: 'flex', flexWrap: 'wrap', width: '378px', height: 'auto', boxSizing: 'border-box', paddingTop: '8px', paddingRight: '8px', paddingBottom: '8px', paddingLeft: '8px', rowGap: '6px', columnGap: '6px' }, [
    fx220Node('div', { height: '51.2px', flexGrow: '1', flexShrink: '1', flexBasis: '0px' }),
    fx220Node('div', { display: 'flex', flexGrow: '1', flexShrink: '1', flexBasis: '100%', alignItems: 'flex-start', columnGap: '5px' }, [mkPower('p1', false), mkPower('p2', false)]),
    fx220Node('div', { display: 'flex', flexWrap: 'nowrap', flexGrow: '1', flexShrink: '1', flexBasis: '100%', alignItems: 'flex-start', columnGap: '5px' }, [mkPower('nw', false), mkPower('fx', true)]),
    fx220Node('div', { height: '10px', flexBasis: '100%', flexGrow: '1', flexShrink: '1' })
  ]);
  const body = fx220Node('body', { marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px', width: '800px' }, [bb]);
  return { body, bb, power: bb.children[1].children[0], cost: bb.children[1].children[0].children[1], nw: bb.children[2].children[0], fx: bb.children[2].children[1] };
}
function fx220Run(extraOpts = {}, typed = true) {
  const t = fx220Tree();
  const prevTyped = globalThis.__typoraDisableTypedCompiledStyle;
  if (!typed) globalThis.__typoraDisableTypedCompiledStyle = true;
  try {
    const req = buildRequest(t.body, { width: 800, height: 600 }, { measure: () => null, ...extraOpts });
    const resp = fx220Kernel.layout({ ...req, tree: 'fx220-' + (typed ? 't' : 'u') });
    applyBoxes(t.body, resp);
  } finally {
    if (prevTyped === undefined) delete globalThis.__typoraDisableTypedCompiledStyle;
    else globalThis.__typoraDisableTypedCompiledStyle = prevTyped;
  }
  const bottomGap = (t.cost.layout.y + t.cost.layout.h) - (t.power.layout.y + t.power.layout.h);
  return { powerH: t.power.layout.h, costBottomRel: bottomGap, nwH: t.nw.layout.h, fxH: t.fx.layout.h, bbH: t.bb.layout.h };
}

test('#220 auto-height grid 的 min-height 下限不截断内容交叉高（63/余7px/对照63），开关打开回退修前 44', () => {
  delete globalThis[FX220_SWITCH];
  const normal = fx220Run();
  assert.ok(Math.abs(normal.powerH - 63) < 0.05, 'powerH expected 63, got ' + normal.powerH);
  assert.ok(normal.costBottomRel <= 0.5, 'cost 应在按钮内，bottomRel=' + normal.costBottomRel);
  assert.ok(Math.abs(normal.costBottomRel + 7) < 0.05, 'cost 底距按钮底约 7px，实际 ' + normal.costBottomRel);
  assert.ok(Math.abs(normal.nwH - 63) < 0.05 && Math.abs(normal.fxH - 63) < 0.05, 'nowrap 与固定高对照均为 63');
  assert.ok(Math.abs(normal.bbH - 221.2) < 0.1, '容器外高应约 221.2（Chrome 221），实际 ' + normal.bbH);

  globalThis[FX220_SWITCH] = true;
  try {
    const off = fx220Run();
    assert.ok(Math.abs(off.powerH - 44) < 0.05, '开关置位后回退修前 powerH=44，实际 ' + off.powerH);
    assert.ok(Math.abs(off.costBottomRel - 12) < 0.05, '开关置位后复现溢出 12px，实际 ' + off.costBottomRel);
    assert.ok(Math.abs(off.bbH - 202.2) < 0.1, '开关置位后容器回退 202.2，实际 ' + off.bbH);
  } finally {
    delete globalThis[FX220_SWITCH];
  }
  const again = fx220Run();
  assert.ok(Math.abs(again.powerH - 63) < 0.05, '再次关闭开关恢复 63（compactStyle 缓存正确失效）');
});

test('#220 开关在非 typed StyleRecord 与 entrySigCache 增量缓存下同样生效且恢复', () => {
  delete globalThis[FX220_SWITCH];
  globalThis[FX220_SWITCH] = true;
  try {
    const untyped = fx220Run({}, false);
    assert.ok(Math.abs(untyped.powerH - 44) < 0.05, '非 typed StyleRecord 开关同样回退 44，实际 ' + untyped.powerH);
  } finally {
    delete globalThis[FX220_SWITCH];
  }
  // entrySigCache 专属同一棵树：在同一棵树对象上连续跑 Full→增量→增量 验证开关翻转即时生效
  const cache = new Map();
  const stableOpts = { entrySigCache: cache, sigCheck: true, stableKeys: true, nodeKey: (n, p) => p, measure: () => null };
  delete globalThis[FX220_SWITCH];
  const treeObj = fx220Tree();
  const runShared = () => {
    const req = buildRequest(treeObj.body, { width: 800, height: 600 }, stableOpts);
    const resp = fx220Kernel.layout({ ...req, tree: 'fx220-shared' });
    applyBoxes(treeObj.body, resp);
    return treeObj.power.layout.h;
  };
  assert.ok(Math.abs(runShared() - 63) < 0.05);
  globalThis[FX220_SWITCH] = true;
  try {
    assert.ok(Math.abs(runShared() - 44) < 0.05, 'entrySigCache 在开关翻转后不得复用旧 entry');
  } finally {
    delete globalThis[FX220_SWITCH];
  }
  assert.ok(Math.abs(runShared() - 63) < 0.05, '开关恢复后 entrySigCache 增量也回到 63');
});

test('#220 auto 高 grid 在 min-height 大于内容时仍取下限，显式定高不受内容撑开改动', () => {
  delete globalThis[FX220_SWITCH];
  // 复用 fx220Tree 结构，将按钮 minHeight 提到 80px（内容 49+chrome14=63 -> 下限 80）
  const t = fx220Tree();
  for (const row of [t.bb.children[1], t.bb.children[2]]) {
    for (const p of row.children) {
      p.style.minHeight = '80px';
      if (p.style.height !== '63px') p.style.height = 'auto';
    }
  }
  const req = buildRequest(t.body, { width: 800, height: 600 }, { measure: () => null });
  applyBoxes(t.body, fx220Kernel.layout({ ...req, tree: 'fx220-mh80' }));
  assert.ok(Math.abs(t.power.layout.h - 80) < 0.05, 'min-height 80 > 内容 63 时按钮高应为 80，实际 ' + t.power.layout.h);
  assert.ok(Math.abs(t.fx.layout.h - 80) < 0.05, 'min-height 80 > height 63 时按 min 覆盖取 80，实际 ' + t.fx.layout.h);
});
