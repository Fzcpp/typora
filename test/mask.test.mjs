import test from 'node:test';
import assert from 'node:assert/strict';
import { maskImageOf, parseMaskGradient, fillStopOffsets, resolveMaskTile, maskOriginInsets } from '../src/page/mask.js';
import { IMPLEMENTED } from '../compat/src/css/properties.js';

test('maskImageOf：长属性、简写与无前缀回退', () => {
  assert.deepEqual(maskImageOf({ maskImage: 'linear-gradient(90deg, #000, transparent)' }),
    { kind: 'gradient', css: 'linear-gradient(90deg, #000, transparent)' });
  assert.deepEqual(maskImageOf({ WebkitMaskImage: 'url("a.png")' }), { kind: 'url', url: 'a.png' });
  assert.deepEqual(maskImageOf({ mask: 'url(b.svg) no-repeat center' }), { kind: 'url', url: 'b.svg' });
  assert.equal(maskImageOf({ maskImage: 'none' }), null);
  assert.equal(maskImageOf({}), null);
  assert.equal(maskImageOf({ maskImage: '' }), null);
});

test('parseMaskGradient：角度、关键字方向与色标', () => {
  const a = parseMaskGradient('linear-gradient(90deg, #000 0%, #fff 100%)');
  assert.equal(a.type, 'linear');
  assert.equal(a.angle, 90);
  assert.deepEqual(a.stops, [{ offset: 0, color: '#000' }, { offset: 1, color: '#fff' }]);

  const b = parseMaskGradient('linear-gradient(to right, black, transparent)');
  assert.equal(b.angle, 90);
  assert.equal(b.stops.length, 2);

  const c = parseMaskGradient('linear-gradient(#000, #fff)');
  assert.equal(c.angle, 180, '缺省朝下');

  const r = parseMaskGradient('radial-gradient(circle at 25% 75%, #000 0%, transparent 70%)');
  assert.equal(r.type, 'radial');
  assert.equal(r.shape, 'circle');
  assert.equal(r.center, '25% 75%');

  assert.equal(parseMaskGradient('url(x.png)'), null);
});

test('fillStopOffsets：缺省位置均分且单调不减', () => {
  const stops = fillStopOffsets([
    { offset: null, color: '#000' },
    { offset: null, color: '#111' },
    { offset: null, color: '#222' },
    { offset: 0.9, color: '#fff' }
  ], 100);
  assert.deepEqual(stops.map((s) => s.offset), [0, 0.3, 0.6, 0.9]);
});

test('resolveMaskTile：auto/cover/contain 与 position', () => {
  const nat = [100, 50];
  assert.deepEqual(resolveMaskTile({}, [200, 100], null), { x: 0, y: 0, w: 200, h: 100, repeat: true });
  const cover = resolveMaskTile({ maskSize: 'cover' }, [200, 100], nat);
  assert.deepEqual([cover.w, cover.h], [200, 100]);
  const contain = resolveMaskTile({ maskSize: 'contain' }, [200, 100], nat);
  assert.deepEqual([contain.w, contain.h], [200, 100]);
  const px = resolveMaskTile({ maskSize: '50px 25px', maskPosition: 'center', maskRepeat: 'no-repeat' }, [200, 100], nat);
  assert.deepEqual([px.x, px.y, px.w, px.h, px.repeat], [75, 37.5, 50, 25, false]);
});

test('maskOriginInsets：border-box 默认零内缩', () => {
  const style = { borderLeftWidth: '2px', paddingLeft: '10px', borderTopWidth: '3px', paddingTop: '5px' };
  assert.deepEqual(maskOriginInsets(style), [0, 0, 0, 0]);
  assert.deepEqual(maskOriginInsets({ ...style, maskOrigin: 'padding-box' }), [2, 3, 0, 0]);
  assert.deepEqual(maskOriginInsets({ ...style, maskOrigin: 'content-box' }), [12, 8, 0, 0]);
});

test('编译层把 mask 家族归入 IMPLEMENTED', () => {
  for (const key of ['mask', 'maskImage', 'WebkitMaskImage', 'maskSize', 'maskPosition', 'maskRepeat', 'maskMode', 'maskOrigin']) {
    assert.ok(IMPLEMENTED.has(key), key);
  }
});
