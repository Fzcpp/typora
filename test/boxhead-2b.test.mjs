import test from 'node:test';
import assert from 'node:assert/strict';
import { UINode, rootFontSizeOf, resolvedFontPxOf, setMediaEnvironment } from '../compat/src/ui/tree.js';
import { parseFontShorthand } from '../compat/src/ui/text.js';
import { parseBorderShorthand } from '../compat/src/css/values.js';
import { resolveViewportUnits, compactStyle } from '../src/layout/rust-backend.js';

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
