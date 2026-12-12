import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { layoutStyleOf, setContainerSize } from '../src/ui/tree.js';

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

const el = (tag, id, classes = [], children = []) => ({ tag, id, classes, attrs: {}, text: null, style: {}, children });

function booted() {
  return boot({
    platform: fakePlatform(),
    installGlobals: false,
    compiled: {
      version: 1,
      game: 'container-query',
      viewport: { width: 800, height: 600 },
      html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
      root: {
        tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
          el('div', 'host', ['host'], [el('span', 'inner', ['inner'])]),
          el('div', 'namedHost', ['host', 'named'], [el('span', 'namedInner', ['inner'])])
        ]
      },
      rules: [
        { selector: '.host', specificity: [0, 1, 0], order: 1, style: { containerType: 'size' } },
        { selector: '.named', specificity: [0, 1, 0], order: 2, style: { containerName: 'sidebar' } },
        { selector: '.inner', specificity: [0, 1, 0], order: 3, style: { color: 'rgb(1, 1, 1)' } },
        {
          selector: '.inner', specificity: [0, 1, 0], order: 4,
          container: { name: null, conditions: [{ feature: 'min-width', value: '400px' }] },
          style: { color: 'rgb(255, 0, 0)' }
        },
        {
          selector: '.inner', specificity: [0, 1, 0], order: 5,
          container: { name: 'sidebar', conditions: [{ feature: 'min-width', value: '400px' }] },
          style: { backgroundColor: 'rgb(0, 255, 0)' }
        }
      ],
      unsupported: [],
      scripts: [],
      assets: []
    }
  });
}

test('@container 未登记尺寸时不生效，登记后按宽度翻转', () => {
  const { root } = booted();
  const host = root.querySelector('#host');
  const inner = root.querySelector('#inner');
  assert.notEqual(layoutStyleOf(inner).color, 'rgb(255, 0, 0)', '无尺寸登记不命中');

  assert.equal(setContainerSize(host, 300, 100), true, '首次登记算变化');
  root.invalidateComputed();
  assert.notEqual(layoutStyleOf(inner).color, 'rgb(255, 0, 0)', '300px 小于 400px 不命中');

  assert.equal(setContainerSize(host, 500, 100), true);
  root.invalidateComputed();
  assert.equal(layoutStyleOf(inner).color, 'rgb(255, 0, 0)', '500px 命中 min-width:400px');

  assert.equal(setContainerSize(host, 500, 100), false, '同尺寸重复登记不变');
});

test('@container 具名查询只认对应名字的容器', () => {
  const { root } = booted();
  const host = root.querySelector('#host');
  const namedHost = root.querySelector('#namedHost');
  setContainerSize(host, 500, 100);
  setContainerSize(namedHost, 500, 100);
  root.invalidateComputed();
  assert.notEqual(layoutStyleOf(root.querySelector('#inner')).backgroundColor, 'rgb(0, 255, 0)', '未命名容器不吃具名查询');
  assert.equal(layoutStyleOf(root.querySelector('#namedInner')).backgroundColor, 'rgb(0, 255, 0)', '具名容器命中');
});
