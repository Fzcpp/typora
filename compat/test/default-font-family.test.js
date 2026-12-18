import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { compileCSS } from '../src/css/compile.js';
import { fontString, measureText, resolveDefaultFontFamily } from '../src/ui/text.js';

function fakePlatform() {
  const noop = () => {};
  return {
    name: 'fake',
    strict: false,
    createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
    getSystemInfoSync: () => ({ windowWidth: 800, windowHeight: 600, pixelRatio: 1 }),
    getLaunchQuery: () => ({}),
    getStorageSync: () => '',
    setStorageSync: noop,
    removeStorageSync: noop,
    onTouchStart: noop,
    onTouchMove: noop,
    onTouchEnd: noop,
    onShow: noop,
    onHide: noop,
    now: () => 0,
    raf: () => 1,
    caf: noop
  };
}

const CSS = `
  .settings { font-size: 16.88px; font-weight: 700; letter-spacing: 5.064px; }
  .explicit { font-family: "Times New Roman"; font-size: 16.88px; font-weight: 700; }
`;

function fixture() {
  const css = compileCSS(CSS);
  return {
    version: 1,
    game: 'default-font-family',
    viewport: { width: 1000, height: 900 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'h1', id: 'settings', classes: ['settings'], attrs: {}, text: null, style: {}, children: [] },
        { tag: 'p', id: 'explicit', classes: ['explicit'], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: css.rules,
    pseudoRules: css.pseudoRules,
    variables: css.variables || {},
    dynamicVariables: css.dynamicVariables || {},
    keyframes: {},
    unsupported: [],
    scripts: [],
    assets: []
  };
}

test('zh-CN default font family resolves to the platform face instead of the computed sentinel', () => {
  // Chrome 159.0.8154.59 / Windows 10 / <html lang="zh-CN">: inherited text has computed
  // font-family "Times New Roman" but rasterizes with Microsoft YaHei (CDP platform font).
  assert.equal(resolveDefaultFontFamily({
    document: { documentElement: { lang: 'zh-CN' } },
    navigator: { platform: 'Win32', language: 'zh-CN' }
  }), '"Microsoft YaHei"');
  assert.equal(resolveDefaultFontFamily({
    document: { documentElement: { lang: 'zh-CN' } },
    navigator: { platform: 'MacIntel', language: 'zh-CN' }
  }), '"PingFang SC"');
  assert.equal(resolveDefaultFontFamily({
    document: { documentElement: { lang: 'zh-CN' } },
    navigator: { platform: 'Linux x86_64', language: 'zh-CN' }
  }), '"Noto Sans CJK SC"');
  assert.match(resolveDefaultFontFamily({
    document: { documentElement: { lang: 'en-US' } },
    navigator: { platform: 'Win32', language: 'en-US' }
  }), /Microsoft YaHei/);
  const fallback = resolveDefaultFontFamily({
    __typoraDisableUsedFontFamily: true,
    document: { documentElement: { lang: 'zh-CN' } },
    navigator: { platform: 'Win32', language: 'zh-CN' }
  });
  assert.match(fallback, /PingFang SC.*Microsoft YaHei/);
});

test('unstyled zh-CN computed fontFamily uses resolved default, explicit family is preserved', () => {
  const { root, dom } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const settings = root.querySelector('#settings');
  const explicit = root.querySelector('#explicit');
  const computed = dom.getComputedStyle(settings);
  const expected = resolveDefaultFontFamily();
  assert.equal(computed.fontFamily, expected);
  if (process.platform === 'win32') assert.equal(computed.fontFamily, '"Microsoft YaHei"');
  assert.match(dom.getComputedStyle(explicit).fontFamily, /Times New Roman/);
});

test('zh-CN default font measurement uses the resolved family and width', () => {
  const { root, dom } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const style = dom.getComputedStyle(root.querySelector('#settings'));
  const family = style.fontFamily;
  const expectedFont = '700 16.88px ' + family;
  assert.equal(fontString(style), expectedFont);
  let seen = null;
  const ctx = {
    font: '',
    measureText(text) {
      seen = { font: this.font, text };
      // Chrome 159.0.8154.59 (Windows zh-CN) canvas measureText("SETTINGS") for
      // 700 16.88px "Microsoft YaHei" = 84.40760803222656px.
      return {
        width: this.font === expectedFont ? 84.40760803222656 : 0,
        actualBoundingBoxAscent: 17,
        actualBoundingBoxDescent: 5
      };
    }
  };
  const measured = measureText('SETTINGS', style, ctx);
  assert.deepEqual(seen, { font: expectedFont, text: 'SETTINGS' });
  assert.equal(measured.width, 84.40760803222656);
  if (process.platform === 'win32') assert.equal(family, '"Microsoft YaHei"');
});

test('font string prefers usedFontFamily and rollback ignores it', () => {
  const style = { fontSize: '16.88px', fontWeight: 700, fontFamily: '"Times New Roman"', usedFontFamily: '"Microsoft YaHei"' };
  assert.equal(fontString(style), '700 16.88px "Microsoft YaHei"');
  globalThis.__typoraDisableUsedFontFamily = true;
  try {
    assert.equal(fontString(style), '700 16.88px "Times New Roman"');
  } finally {
    delete globalThis.__typoraDisableUsedFontFamily;
  }
});
