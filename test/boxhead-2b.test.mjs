import test from 'node:test';
import assert from 'node:assert/strict';
import { UINode, rootFontSizeOf, resolvedFontPxOf, setMediaEnvironment, uaStyleFor, layoutStyleOf } from '../compat/src/ui/tree.js';
import { readFileSync } from 'node:fs';
import { buildRequest, applyBoxes, nativeInputIntrinsicSizing } from '../src/layout/rust-backend.js';
import { createWasmKernel } from '../src/layout/wasm-kernel.js';
import { parseFontShorthand } from '../compat/src/ui/text.js';
import { parseBorderShorthand } from '../compat/src/css/values.js';
import { resolveViewportUnits, compactStyle } from '../src/layout/rust-backend.js';
import { nativeControlVisualFor, nativeControlStateKey, nativePartTransform, isNativeControlAppearance } from '../src/page/range.js';

test('root font size evaluates calc(clamp(...vh...)) with the live viewport', () => {
  setMediaEnvironment({ width: 1000, height: 900 }, {});
  const html = new UINode('html');
  html.style.fontSize = 'calc(clamp(12px, 1.6vh, 36px) * 1)';
  const body = new UINode('body');
  body.style.fontSize = '1rem';
  html.appendChild(body);
  assert.equal(rootFontSizeOf(html), 14.4);
  assert.equal(resolvedFontPxOf(html), 14.4);
  assert.equal(resolvedFontPxOf(body), 14.4);
  const child = new UINode('div');
  child.style.fontSize = '0.8em';
  body.appendChild(child);
  assert.ok(Math.abs(resolvedFontPxOf(child) - 11.52) < 1e-6);
  setMediaEnvironment({ width: 390, height: 844 }, {});
  assert.equal(rootFontSizeOf(html), 13.504);
  assert.equal(resolvedFontPxOf(html), 13.504);
  assert.equal(resolvedFontPxOf(body), 13.504);
});

test('rem lengths and font shorthand resolve against the real root font size', () => {
  const viewport = { width: 390, height: 844 };
  const rootPx = 13.504;
  const resolved = resolveViewportUnits({
    width: '12rem',
    height: '1.5rem',
    fontSize: 'calc(clamp(12px, 1.6vh, 36px) * 1)'
  }, viewport, rootPx, rootPx);
  assert.equal(resolved.width, '162.048px');
  assert.equal(resolved.height, '20.256px');
  assert.equal(resolved.fontSize, '13.504px');
  const compact = compactStyle({ fontSize: '1rem', width: '12rem' }, viewport, rootPx, rootPx);
  assert.equal(compact.fontSize, '13.504px');
  assert.equal(compact.width, '162.048px');
  const remShorthand = parseFontShorthand('700 1.2rem "Microsoft YaHei"', { keepRelative: true });
  assert.equal(remShorthand.fontSize, '1.2rem');
  const runtimeShorthand = parseFontShorthand('700 1.2rem "Microsoft YaHei"', { rootFontSize: 14.4, fontSize: 14.4 });
  assert.ok(Math.abs(runtimeShorthand.fontSize - 17.28) < 1e-6);
  const emShorthand = parseFontShorthand('400 0.8em sans-serif', { rootFontSize: 14.4, fontSize: 20 });
  assert.ok(Math.abs(emShorthand.fontSize - 16) < 1e-6);
});

test('UINode type reflects attrs and marks style/layout dirty', () => {
  const input = new UINode('input');
  assert.equal(input.type, 'text');
  assert.equal(input.getAttribute('type'), undefined);
  const dirty = { style: 0, layout: 0 };
  input.markDirty = (kind) => { if (kind in dirty) dirty[kind] += 1; };
  input.type = 'RANGE';
  assert.equal(input.type, 'range');
  assert.equal(input.getAttribute('type'), 'range');
  assert.equal(input.attrs.type, 'range');
  assert.deepEqual(dirty, { style: 1, layout: 1 });
  input.type = 'range';
  assert.deepEqual(dirty, { style: 1, layout: 1 });
  assert.equal(new UINode('button').type, 'submit');
});

test('mixed rem/percent math resolves rem against real root and leaves percent to kernel', () => {
  const v1000 = { width: 1000, height: 900 };
  const r1000 = resolveViewportUnits({
    width: 'min(25rem, 100%)',
    maxWidth: 'min(19rem, 100%)',
    flexBasis: 'calc(100% - 2rem)'
  }, v1000, 14.4, 14.4);
  assert.equal(r1000.width, 'min(360px, 100%)');
  assert.equal(r1000.maxWidth, 'min(273.6px, 100%)');
  assert.equal(r1000.flexBasis, 'calc(100% - 28.8px)');
  const v390 = { width: 390, height: 844 };
  const r390 = resolveViewportUnits({
    width: 'min(25rem, 100%)',
    maxWidth: 'clamp(1rem, 25%, 19rem)',
    height: 'calc(100% - 1.6vh - 2rem)'
  }, v390, 13.504, 13.504);
  assert.equal(r390.width, 'min(337.6px, 100%)');
  assert.equal(r390.maxWidth, 'clamp(13.504px, 25%, 256.576px)');
  assert.equal(r390.height, 'calc(100% - 13.504px - 27.008px)');
  const compact = compactStyle({ fontSize: '1rem', width: 'min(25rem, 100%)' }, v1000, 14.4, 14.4);
  assert.equal(compact.width, 'min(360px, 100%)');
  // 不含 % 的表达式保持整串求值的老路径。
  const full = resolveViewportUnits({ width: 'min(25rem, 100vw)' }, v1000, 14.4, 14.4);
  assert.equal(full.width, '360px');
});

test('border shorthand keeps runtime units and snaps border width like Chrome', () => {
  const parsed = parseBorderShorthand('0.22rem solid transparent', {});
  assert.equal(parsed.width, '0.22rem');
  assert.equal(parsed.style, 'solid');
  assert.equal(parseBorderShorthand('2px dashed rgb(1, 2, 3)', {}).width, 2);
  const v1000 = { width: 1000, height: 900 };
  const r1000 = resolveViewportUnits({
    borderLeftWidth: '0.22rem',
    borderTopWidth: '0.2rem',
    borderRightWidth: '0.05rem',
    borderBottomWidth: '2.592rem',
    borderWidth: '0px'
  }, v1000, 14.4, 14.4);
  assert.equal(r1000.borderLeftWidth, '3px');
  assert.equal(r1000.borderTopWidth, '2px');
  assert.equal(r1000.borderRightWidth, '1px');
  assert.equal(r1000.borderBottomWidth, '37px');
  assert.equal(r1000.borderWidth, '0px');
  const r390 = resolveViewportUnits({
    borderLeftWidth: '0.22rem',
    borderTopWidth: '0.2rem',
    borderRightWidth: '0.14rem',
    borderBottomWidth: '0.25rem'
  }, { width: 390, height: 844 }, 13.504, 13.504);
  assert.equal(r390.borderLeftWidth, '2px');
  assert.equal(r390.borderTopWidth, '2px');
  assert.equal(r390.borderRightWidth, '1px');
  assert.equal(r390.borderBottomWidth, '3px');
  const rPx = resolveViewportUnits({ borderLeftWidth: '0.5px', borderTopWidth: '3.9px' }, v1000, 14.4, 14.4);
  assert.equal(rPx.borderLeftWidth, '1px');
  assert.equal(rPx.borderTopWidth, '3px');
  const compact = compactStyle({ fontSize: '1rem', borderLeftWidth: '0.22rem', borderTopWidth: '0.2rem' }, v1000, 14.4, 14.4);
  assert.equal(compact.borderLeftWidth, '3px');
  assert.equal(compact.borderTopWidth, '2px');
});


// ---- #215 input UA 默认几何（纯 UA CSS 层解决，不改 Rust 内核；真实 dist wasm 验证） ----
const inputUaWasm = createWasmKernel((await WebAssembly.instantiate(readFileSync(new URL('../layout-kernel/dist/layout_kernel.wasm', import.meta.url)), {})).instance.exports);
const inputUaMeasure = (style, text) => {
  const fs = Number.parseFloat(String((style && style.fontSize) || '16')) || 16;
  return { width: String(text || '').length * fs * 0.5, height: text ? 18 : 0, lineHeight: 18, normalLineHeight: 18, ascent: 14, descent: 4, trimWidth: String(text || '').length * fs * 0.5 };
};
const makeUaInput = (type, inlineStyle = {}, extraAttrs = {}) => {
  const n = new UINode('input');
  n.attrs = { type, ...extraAttrs };
  for (const [k, v] of Object.entries(inlineStyle)) n.style[k] = v;
  return n;
};

test('input UA #215：checkbox 默认 13×13、range 默认 129×16，作者 CSS width/height 覆盖 UA 默认（真实 wasm）', () => {
  assert.equal(uaStyleFor('input', { type: 'checkbox' }).height, '13px');
  assert.equal(uaStyleFor('input', { type: 'checkbox' }).padding, '0px');
  assert.equal(uaStyleFor('input', { type: 'range' }).height, '16px');
  assert.equal(uaStyleFor('input', { type: 'range' }).padding, '0px');

  const cbBare = makeUaInput('checkbox', {}, { checked: '' });
  const cbCss20 = makeUaInput('checkbox', { width: '20px', height: '20px' });
  const rgW160 = makeUaInput('range', { width: '160px' }, { min: '0', max: '100', value: '80' });
  const rgBare = makeUaInput('range', {});
  const colBox = new UINode('div');
  colBox.style.width = '200px';
  const rgW100 = makeUaInput('range', { width: '100%' });
  colBox.appendChild(rgW100);

  const body = new UINode('body');
  body.style.width = '390px'; body.style.height = '400px';
  for (const n of [cbBare, cbCss20, rgW160, rgBare]) body.appendChild(n);
  body.appendChild(colBox);

  const req = buildRequest(body, { width: 390, height: 400 }, { styleOf: (n) => layoutStyleOf(n), measure: inputUaMeasure });
  applyBoxes(body, inputUaWasm.layout(req));

  assert.ok(Math.abs(cbBare.layout.w - 13) < 0.1 && Math.abs(cbBare.layout.h - 13) < 0.1, '裸 checkbox 应为 13x13，实际 ' + JSON.stringify(cbBare.layout));
  assert.ok(Math.abs(rgW160.layout.w - 160) < 0.5 && Math.abs(rgW160.layout.h - 16) < 0.1, 'range width:160 应 160x16，实际 ' + JSON.stringify(rgW160.layout));
  assert.ok(Math.abs(rgBare.layout.w - 129) < 1 && Math.abs(rgBare.layout.h - 16) < 0.1, '裸 range 默认 129x16，实际 ' + JSON.stringify(rgBare.layout));
  assert.ok(Math.abs(cbCss20.layout.w - 20) < 0.1 && Math.abs(cbCss20.layout.h - 20) < 0.1, '作者 CSS 20x20 应覆盖 UA 13x13，实际 ' + JSON.stringify(cbCss20.layout));
  assert.ok(Math.abs(rgW100.layout.h - 16) < 0.1 && rgW100.layout.w > 150, 'width:100% range 高仍 16 宽按列宽，实际 ' + JSON.stringify(rgW100.layout));
});


// ---- #215 v2 rework: native input intrinsic size in buildRequest (golden style auto path) ----
test('input intrinsic v2 #215：纯函数覆盖 13x13/129x16 默认、显式 width 不被覆盖、单轴只补 auto 轴、非目标类型不变', () => {
  const mk = (type, st = {}, attrs = {}) => ({ tagName: 'input', tag: 'input', attrs: { type, ...attrs }, style: st });
  const cb = nativeInputIntrinsicSizing(mk('checkbox', { width: 'auto', height: 'auto' }));
  assert.deepEqual(cb, { intrinsic: [13, 13], stylePatch: null });
  const rd = nativeInputIntrinsicSizing(mk('radio'));
  assert.deepEqual(rd, { intrinsic: [13, 13], stylePatch: null });
  const rg = nativeInputIntrinsicSizing(mk('range', { width: 'auto', height: 'auto' }));
  assert.deepEqual(rg, { intrinsic: [129, 16], stylePatch: null });

  const rg160 = nativeInputIntrinsicSizing(mk('range', { width: '160px', height: 'auto' }));
  assert.deepEqual(rg160, { intrinsic: null, stylePatch: { height: '16px' } });
  const rgPct = nativeInputIntrinsicSizing(mk('range', { width: '100%', height: 'auto' }));
  assert.equal(rgPct.stylePatch.width, undefined, 'width:100% 不被改写');
  assert.equal(rgPct.stylePatch.height, '16px');

  const rgH = nativeInputIntrinsicSizing(mk('range', { height: '24px', width: 'auto' }));
  assert.deepEqual(rgH, { intrinsic: null, stylePatch: { width: '129px' } });

  assert.deepEqual(nativeInputIntrinsicSizing(mk('checkbox', { width: '20px', height: '20px' })), { intrinsic: null, stylePatch: null });
  assert.equal(nativeInputIntrinsicSizing(mk('text', { width: 'auto', height: 'auto' })), null);
  assert.equal(nativeInputIntrinsicSizing({ tagName: 'div', style: {} }), null);
});

test('input intrinsic v2 #215：按 runtime-layout 采样模式（golden 快照 auto 样式 + 默认 node.style 进 buildRequest）出精确 border-box 尺寸', () => {
  const k = inputUaWasm;
  const snap = (type, w, h, extra = {}) => {
    const n = new UINode('input');
    n.tag = 'input';
    n.attrs = { type, ...extra };
    const extraStyle = extra.styleOverride || {};
    const cleanExtra = { ...extra };
    delete cleanExtra.styleOverride;
    Object.assign(n.attrs, cleanExtra);
    n.style = {
      display: 'inline-block', position: 'static', boxSizing: 'border-box',
      width: w, height: h, minWidth: '0px', minHeight: '0px',
      marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px',
      paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px',
      borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px',
      fontSize: '13.3333px', lineHeight: 'normal', ...extraStyle
    };
    return n;
  };
  const cb = snap('checkbox', 'auto', 'auto');
  const rgBare = snap('range', 'auto', 'auto');
  const rg160 = snap('range', '160px', 'auto');
  const cb20 = snap('checkbox', '20px', '20px');
  const rg100 = snap('range', '100%', 'auto');
  const row = new UINode('div');
  row.tag = 'div';
  row.style = { display: 'block', width: '200px', height: '200px', boxSizing: 'border-box', marginLeft: '0px', marginTop: '0px' };
  for (const n of [cb, rgBare, rg160, cb20, rg100]) row.appendChild(n);
  const body = new UINode('body');
  body.tag = 'body';
  body.style = { display: 'block', width: '390px', height: '844px', boxSizing: 'border-box', marginLeft: '0px', marginTop: '0px' };
  body.appendChild(row);

  const req = buildRequest(body, { width: 390, height: 844 }, { measure: () => null });
  applyBoxes(body, k.layout(req));
  assert.ok(Math.abs(cb.layout.w - 13) < 0.05 && Math.abs(cb.layout.h - 13) < 0.05, '裸 checkbox 采样输出应 13x13，实际 ' + JSON.stringify(cb.layout));
  assert.ok(Math.abs(rgBare.layout.w - 129) < 0.05 && Math.abs(rgBare.layout.h - 16) < 0.05, '裸 range 采样输出应 129x16，实际 ' + JSON.stringify(rgBare.layout));
  assert.ok(Math.abs(rg160.layout.w - 160) < 0.05 && Math.abs(rg160.layout.h - 16) < 0.05, 'width:160 range 必须 160x16（不触发比例 19.84），实际 ' + JSON.stringify(rg160.layout));
  assert.ok(Math.abs(cb20.layout.w - 20) < 0.05 && Math.abs(cb20.layout.h - 20) < 0.05, '作者 20x20 不被覆盖，实际 ' + JSON.stringify(cb20.layout));
  assert.ok(Math.abs(rg100.layout.w - 200) < 0.5 && Math.abs(rg100.layout.h - 16) < 0.05, 'width:100% 宽度按父内容宽 200 不被改 129，实际 ' + JSON.stringify(rg100.layout));
  const inputEntries = req.nodes.filter(n => n.tag === 'input');
  assert.ok(inputEntries.length === 5, '5 个 input entry');
});

// ---- #215 v3 rework: native range / checkbox default appearance pure projection ----
test('原生外观 v3 #215：range 默认双段轨道+圆滑块与 stylePatch，appearance:none/作者伪规则/自定义规则守卫不误伤', () => {
  const rg = new UINode('input');
  rg.attrs = { type: 'range', min: '0', max: '100', value: '80' };
  const geom = [62, 55.5, 160, 16];
  const v = nativeControlVisualFor(rg, geom, { direction: 'ltr' }, { appearance: 'auto', authorCustomized: false });
  assert.ok(v && v.kind === 'range');
  assert.equal(v.parts.length, 2);
  assert.equal(v.stylePatch.backgroundColor, 'rgba(0, 0, 0, 0)');
  const [track, thumb] = v.parts;
  assert.ok(Math.abs(track.rect[3] - 6.5) < 1e-6, '原生轨道高约 6.5px');
  assert.match(String(track.style.backgroundImage), /linear-gradient\(90deg/);
  assert.match(String(track.style.backgroundImage), /rgb\(0, 117, 255\)/);
  assert.match(String(track.style.backgroundImage), /rgb\(239, 239, 239\)/);
  assert.equal(thumb.rect[2], 15);
  assert.equal(thumb.rect[3], 15);
  assert.equal(thumb.style.borderTopLeftRadius, '50%');
  assert.equal(thumb.style.backgroundColor, 'rgb(0, 117, 255)');
  assert.equal(nativeControlStateKey(rg, geom, { direction: 'ltr' }, { appearance: 'auto' }), v.key);

  assert.equal(nativeControlVisualFor(rg, geom, {}, { appearance: 'none' }), null, 'appearance:none 不启用');
  assert.equal(nativeControlVisualFor(rg, geom, {}, { appearance: 'auto', authorCustomized: true }), null, '作者自定义不启用');

  // 作者自定义轨道伪元素规则（compat compiled.rules 形态）命中时也不启用原生回退。
  const authored = new UINode('input');
  authored.attrs = { type: 'range', value: '50' };
  const compiled = { rules: [{ selector: 'input::-webkit-slider-runnable-track', style: { height: '6px', backgroundColor: '#35506e' }, specificity: [0, 1, 1], order: 1 }] };
  assert.equal(isNativeControlAppearance(authored, {}, { appearance: 'auto', compiled }), false);
  assert.equal(nativeControlVisualFor(authored, geom, {}, { appearance: 'auto', compiled }), null);
  // 非目标 input 类型与 range 绘制关闭开关。
  assert.equal(nativeControlVisualFor({ tagName: 'input', attrs: { type: 'text' } }, geom, {}, {}), null);
  globalThis.__typoraDisableNativeControlPaint = true;
  try {
    assert.equal(nativeControlVisualFor(rg, geom, {}, { appearance: 'auto' }), null);
  } finally {
    delete globalThis.__typoraDisableNativeControlPaint;
  }
});

test('原生外观 v3 #215：checkbox 投影读取当前 checked（attrs.checked / checked setter），翻转改变勾部件与状态键', () => {
  const cb = new UINode('input');
  cb.attrs = { type: 'checkbox', checked: '' };
  const geom = [20, 20, 13, 13];
  const v1 = nativeControlVisualFor(cb, geom, {}, { appearance: 'auto', authorCustomized: false });
  assert.ok(v1 && v1.kind === 'checkbox');
  assert.equal(v1.parts.length, 3, 'checked 时有底盒 + 2 段勾笔画');
  assert.equal(v1.parts[0].style.backgroundColor, 'rgb(0, 117, 255)');
  assert.equal(v1.parts[1].style.backgroundColor, '#ffffff');
  assert.ok(Array.isArray(v1.parts[1].matrix) && Array.isArray(v1.parts[1].origin), '勾笔画带旋转矩阵与原点');
  assert.deepEqual(v1.parts[0].rect, [20, 20, 13, 13]);

  // 直接删 attrs.checked（tree.js 翻转所写位置）后重新求值：勾消失。
  delete cb.attrs.checked;
  const v2 = nativeControlVisualFor(cb, geom, {}, { appearance: 'auto', authorCustomized: false });
  assert.equal(v2.parts.length, 1, 'unchecked 时只剩底盒');
  assert.equal(v2.parts[0].style.backgroundColor, '#ffffff');
  assert.notEqual(v2.key, v1.key);
  assert.equal(nativeControlStateKey(cb, geom, {}, { appearance: 'auto' }), v2.key);

  // 走 checked setter 再勾上：恢复 3 部件且 key 回到初始值。
  cb.checked = true;
  assert.equal(cb.attrs.checked, 'true');
  const v3 = nativeControlVisualFor(cb, geom, {}, { appearance: 'auto', authorCustomized: false });
  assert.equal(v3.parts.length, 3);
  assert.equal(v3.key, v1.key);

  // ui-controls 形态的 appearance:none + 自定义背景边框一律不启用原生外观。
  assert.equal(nativeControlVisualFor(cb, [0, 0, 14, 14], { backgroundColor: 'rgb(11, 15, 20)', borderTopWidth: '1px', borderTopStyle: 'solid' }, {}), null);
  assert.equal(nativeControlVisualFor(cb, geom, {}, { appearance: 'none' }), null);
});

test('原生外观 v3 #215：accent-color 覆盖默认蓝并解析为 rgb 渐变/填充色，auto 回落 #0075ff', () => {
  const cb = { tagName: 'input', attrs: { type: 'checkbox', checked: '' } };
  const cyan = nativeControlVisualFor(cb, [0, 0, 20, 20], {}, { appearance: 'auto', authorCustomized: false, accentColor: 'rgb(46, 230, 255)' });
  assert.equal(cyan.parts[0].style.backgroundColor, 'rgb(46, 230, 255)');
  const rg = { tagName: 'input', attrs: { type: 'range', value: '50' } };
  const rgCyan = nativeControlVisualFor(rg, [0, 0, 100, 16], {}, { appearance: 'auto', authorCustomized: false, accentColor: '#2ee6ff' });
  assert.equal(rgCyan.parts[1].style.backgroundColor, 'rgb(46, 230, 255)');
  assert.ok(String(rgCyan.parts[0].style.backgroundImage).includes('rgb(46, 230, 255)'));
  const rgAuto = nativeControlVisualFor(rg, [0, 0, 100, 16], {}, { appearance: 'auto', authorCustomized: false, accentColor: 'auto' });
  assert.equal(rgAuto.parts[1].style.backgroundColor, 'rgb(0, 117, 255)');
});

test('原生外观 v3 #215：nativePartTransform 与宿主矩阵精确复合且 nativeControl 可纯 JSON 往返', () => {
  const itemT = { matrix: [0, 1, -1, 0, 50, 20], origin: [10, 12] };
  const cb = { tagName: 'input', attrs: { type: 'checkbox', checked: 'true' } };
  const v = nativeControlVisualFor(cb, [5, 6, 13, 13], {}, { appearance: 'auto', authorCustomized: false });
  const roundTrip = JSON.parse(JSON.stringify(v));
  assert.deepEqual(roundTrip, v, 'emit 表 JSON 序列化后投影不丢字段');
  const part = roundTrip.parts[1];
  const t = nativePartTransform(itemT, part);
  const m = t.matrix, o = t.origin;
  for (const [px, py] of [[part.rect[0], part.rect[1]], [part.rect[0] + part.rect[2], part.rect[1] + part.rect[3]]]) {
    const gx = o[0] + m[0] * (px - o[0]) + m[2] * (py - o[1]) + m[4];
    const gy = o[1] + m[1] * (px - o[0]) + m[3] * (py - o[1]) + m[5];
    const lx = part.origin[0] + part.matrix[0] * (px - part.origin[0]) + part.matrix[2] * (py - part.origin[1]);
    const ly = part.origin[1] + part.matrix[1] * (px - part.origin[0]) + part.matrix[3] * (py - part.origin[1]);
    const wx = itemT.origin[0] + itemT.matrix[0] * (lx - itemT.origin[0]) + itemT.matrix[2] * (ly - itemT.origin[1]) + itemT.matrix[4];
    const wy = itemT.origin[1] + itemT.matrix[1] * (lx - itemT.origin[0]) + itemT.matrix[3] * (ly - itemT.origin[1]) + itemT.matrix[5];
    assert.ok(Math.hypot(gx - wx, gy - wy) < 1e-9, '合成矩阵逐点一致');
  }
});
