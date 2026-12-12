import test from 'node:test';
import assert from 'node:assert/strict';
import { variantOf, variantKeyOf, NORMAL_VARIANT } from '../src/text/measure.js';
import { styleFor } from '../src/layout/rust-backend.js';
import { IMPLEMENTED, IGNORED } from '../compat/src/css/properties.js';
import { INHERITED_PROPS, INITIAL_STYLE } from '../compat/src/ui/tree.js';

test('variantOf：默认值归一为空', () => {
  assert.equal(variantOf({}), NORMAL_VARIANT);
  assert.equal(variantKeyOf({ fontVariantNumeric: 'normal', fontFeatureSettings: 'normal', fontKerning: 'auto' }), '');
  assert.equal(variantKeyOf(null), '');
  assert.equal(variantKeyOf(undefined), '');
});

test('variantOf：tabular-nums / feature settings / kerning none 各自成键且可区分', () => {
  const tabular = variantOf({ fontVariantNumeric: 'tabular-nums' });
  assert.equal(tabular.numeric, 'tabular-nums');
  assert.equal(tabular.key, 'tabular-nums');

  const features = variantOf({ fontFeatureSettings: '"tnum" 1, "liga" 0' });
  assert.equal(features.features, '"tnum" 1, "liga" 0');
  assert.equal(features.key, '"tnum" 1, "liga" 0');

  const kern = variantOf({ fontKerning: 'none' });
  assert.equal(kern.kerning, 'none');
  assert.equal(kern.key, 'none');

  const all = variantOf({ fontVariantNumeric: 'oldstyle-nums', fontKerning: 'normal' });
  assert.equal(all.key, 'oldstyle-nums|normal');
  assert.notEqual(all.key, tabular.key);
  assert.notEqual(all.key, kern.key);
});

test('编译层把三条字体长属性归入 IMPLEMENTED', () => {
  for (const key of ['fontVariantNumeric', 'fontFeatureSettings', 'fontKerning']) {
    assert.ok(IMPLEMENTED.has(key), key + ' 应在 IMPLEMENTED');
    assert.ok(!IGNORED.has(key), key + ' 不应在 IGNORED');
  }
});

test('三条属性可继承且有初始值', () => {
  for (const key of ['fontVariantNumeric', 'fontFeatureSettings', 'fontKerning']) {
    assert.ok(INHERITED_PROPS.has(key), key + ' 应在 INHERITED_PROPS');
    assert.ok(key in INITIAL_STYLE, key + ' 应在 INITIAL_STYLE');
  }
  assert.equal(INITIAL_STYLE.fontVariantNumeric, 'normal');
  assert.equal(INITIAL_STYLE.fontKerning, 'auto');
});

test('textFillOf：-webkit-text-fill-color 覆盖 color，但不压过 background-clip:text', async () => {
  const { textFillOf } = await import('../src/text/glyphs.js');
  assert.equal(textFillOf({ color: '#3ec6ff', WebkitTextFillColor: '#ff5a6e' }), '#ff5a6e');
  assert.equal(textFillOf({ color: '#3ec6ff', webkitTextFillColor: '#ff5a6e' }), '#ff5a6e');
  assert.equal(textFillOf({ color: '#3ec6ff', textFillColor: '#ff5a6e' }), '#ff5a6e', '无前缀别名');
  assert.equal(textFillOf({ color: '#3ec6ff' }), '#3ec6ff', '未设置时回退 color');
  assert.equal(textFillOf({ color: '#3ec6ff', WebkitTextFillColor: 'transparent' }), 'transparent', '透明 fill 只剩描边');
  assert.equal(
    textFillOf({ color: 'transparent', WebkitTextFillColor: 'transparent', backgroundClip: 'text' }),
    '#ffffff',
    'clip:text 时字形只作遮罩，必须不透明'
  );
});

test('textFillOf：clip:text 遮罩色取背景（纯色直用、渐变取平均、图片回退白）', async () => {
  const { clipPaintColor } = await import('../src/text/glyphs.js');
  assert.equal(clipPaintColor({ backgroundColor: '#7fd4a8' }), '#7fd4a8');
  assert.equal(clipPaintColor({ backgroundColor: 'rgba(0,0,0,0)', backgroundImage: 'linear-gradient(90deg, rgb(166, 225, 92), rgb(62, 198, 255))' }), 'rgb(114,211,174)');
  assert.equal(clipPaintColor({ background: 'url(x.png)' }), '#ffffff', '图片背景无代表色');
  assert.equal(clipPaintColor({}), '#ffffff');
  assert.equal(clipPaintColor({ backgroundColor: 'rgba(0,0,0,0)' }), '#ffffff', '透明背景色不算');
});

test('编译层保留 -webkit-text-fill-color（IMPLEMENTED）', () => {
  assert.ok(IMPLEMENTED.has('WebkitTextFillColor'));
  assert.ok(IMPLEMENTED.has('webkitTextFillColor'));
  assert.ok(!IGNORED.has('WebkitTextFillColor'));
});

test('内核请求样式表带上三条属性（度量在请求侧读它们）', () => {
  const out = styleFor({
    fontVariantNumeric: 'tabular-nums',
    fontFeatureSettings: '"liga" 0',
    fontKerning: 'none',
    fontSize: 16
  });
  assert.equal(out.fontVariantNumeric, 'tabular-nums');
  assert.equal(out.fontFeatureSettings, '"liga" 0');
  assert.equal(out.fontKerning, 'none');
});
