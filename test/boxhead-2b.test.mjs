import test from 'node:test';
import assert from 'node:assert/strict';
import { UINode, rootFontSizeOf, resolvedFontPxOf, setMediaEnvironment } from '../compat/src/ui/tree.js';
import { parseFontShorthand } from '../compat/src/ui/text.js';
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
