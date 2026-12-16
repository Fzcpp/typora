import test from 'node:test';
import assert from 'node:assert/strict';
import { compileCSS } from '../src/css/compile.js';
import { boot } from '../src/boot.js';
import { layoutStyleOf } from '../src/ui/tree.js';
import { styleFor } from '../../src/layout/rust-backend.js';

function fakePlatform() {
  const noop = () => {};
  return {
    name: 'fake', strict: false,
    createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
    getSystemInfoSync: () => ({ windowWidth: 800, windowHeight: 600, pixelRatio: 1 }),
    getLaunchQuery: () => ({}), getStorageSync: () => '', setStorageSync: noop, removeStorageSync: noop,
    onTouchStart: noop, onTouchMove: noop, onTouchEnd: noop, onShow: noop, onHide: noop,
    now: () => 0, raf: () => 1, caf: noop
  };
}

test('flex 简写省略 basis 展开为 0%（不是 0px），序列化到内核仍是 0%（PAT-06/PAT-08）', () => {
  const out = compileCSS('.a{flex:1} .b{flex:1 0} .c{flex:0 0 auto} .d{flex:0 0 70px} .e{flex:1 1 120px}');
  const bySelector = Object.fromEntries((out.rules || []).map((rule) => [rule.selector, rule.style]));

  assert.equal(bySelector['.a'].flexGrow, 1);
  assert.equal(bySelector['.a'].flexShrink, 1);
  assert.equal(bySelector['.a'].flexBasis, '0%');
  assert.equal(styleFor(bySelector['.a']).flexBasis, '0%');

  assert.equal(bySelector['.b'].flexGrow, 1);
  assert.equal(bySelector['.b'].flexShrink, 0);
  assert.equal(bySelector['.b'].flexBasis, '0%');

  assert.equal(bySelector['.c'].flexBasis, 'auto');
  assert.equal(bySelector['.d'].flexBasis, 70);
  assert.equal(bySelector['.e'].flexBasis, 120);
});

test('运行时 var() flex 简写展开也保留 0% basis', () => {
  const fixture = {
    version: 1, game: 'flex-one-auto-height', viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'div', id: 'body', classes: ['sheet-body'], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: [
      { selector: '.sheet-body', specificity: [0, 1, 0], order: 1, style: { flex: 'var(--one)' } }
    ],
    variables: { '--one': '1' },
    unsupported: [], scripts: [], assets: []
  };
  const { root } = boot({ platform: fakePlatform(), compiled: fixture, installGlobals: false });
  const el = root.querySelector('#body');
  const style = layoutStyleOf(el);
  assert.equal(String(style.flexGrow), '1');
  assert.equal(style.flexBasis, '0%');
  assert.equal(styleFor(style).flexBasis, '0%');
});
