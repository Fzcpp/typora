import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRequest, applyBoxes, createRustBackend } from '../src/layout/rust-backend.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance } = await WebAssembly.instantiate(bytes, {});
const api = instance.exports;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function call(fnName, payload) {
  const input = encoder.encode(JSON.stringify(payload));
  const pointer = api.alloc(input.length);
  new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
  const length = api[fnName](pointer, input.length);
  return JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, api.result_ptr(), length)));
}
const sentPayloads = [];
const kernel = {
  layout: (req) => call('layout_len', req),
  layoutDelta: (delta) => {
    sentPayloads.push(delta);
    return call('layout_delta_len', delta);
  }
};
const measure = (style, text) => {
  const value = text == null ? "" : String(text);
  const width = Array.from(value).length * 10;
  return {
    width, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, xHeight: 7,
    trimWidth: value.trim() === value ? width : Array.from(value.trim()).length * 10,
    spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20
  };
};
const advances = (style, text) => Array.from(String(text || "")).map(() => 10);

const node = (tag, style, children = [], textNode = null) => ({
  tagName: tag, tag, style, _children: children, children,
  childNodes: textNode ? [textNode, ...children] : children, text: ''
});
const textOf = (text) => ({ tagName: '#text', tag: '#text', nodeType: 3, text, textContent: text, children: [], childNodes: [], style: {} });

function buildTree() {
  const numText = textOf('0');
  const num = node('div', { fontSize: '14px', lineHeight: '20px' }, [], numText);
  const labelText = textOf('SCORE');
  const label = node('div', { fontSize: '14px', lineHeight: '20px' }, [], labelText);
  const hud = node('div', { display: 'block', padding: '8px' }, [label, num]);
  const body = node('body', { width: '800px', margin: '0px', fontSize: '14px', lineHeight: '20px' }, [hud]);
  return { body, hud, label, num, numText, labelText };
}

function collectBoxes(root) {
  const out = [];
  const walk = (n) => {
    if (n.layout) out.push([n.tag, n.layout.x, n.layout.y, n.layout.w, n.layout.h]);
    for (const c of n.children || []) walk(c);
  };
  walk(root);
  return out;
}

function freshLayout(root) {
  const response = kernel.layout(buildRequest(root, { width: 800, height: 600 }, { measure, advances }));
  applyBoxes(root, response);
}

test('持久 session：无变化时增量负载为空', () => {
  const t = buildTree();
  const backend = createRustBackend({ kernel, measure, advances });
  backend.mount(t.body);
  backend.compute({ width: 800, height: 600 });
  const firstCount = sentPayloads[sentPayloads.length - 1].upsert.length;
  assert.ok(firstCount > 0, '首帧应全量发送');
  backend.compute({ width: 800, height: 600 });
  const second = sentPayloads[sentPayloads.length - 1];
  assert.equal(second.upsert.length, 0, '无变化不应重发任何节点');
  assert.equal(second.remove.length, 0);
});

test('持久 session：文本变宽与样式变化后增量结果与全量一致', () => {
  const t = buildTree();
  const backend = createRustBackend({ kernel, measure, advances });
  backend.mount(t.body);
  backend.compute({ width: 800, height: 600 });

  // 文本 0 → 100（宽度真的变），larger HUD 样式换新对象（模拟 class 切换后的级联新对象）。
  // 替身节点没有兼容层的变更标记路径，按生产语义手动打布局源（textContent setter /
// 级联失效在真实树上都会在变更节点上置 dirty.layout + _paintSource）。
  t.numText.text = '100';
  t.numText.textContent = '100';
  t.num.style = { ...t.num.style, marginTop: '12px' };
  t.num.dirty = { layout: true };
  t.num._paintSource = true;
  backend.compute({ width: 800, height: 600 });

  const fresh = buildTree();
  fresh.numText.text = '100';
  fresh.numText.textContent = '100';
  fresh.num.style = { ...fresh.num.style, marginTop: '12px' };
  freshLayout(fresh.body);
  assert.deepEqual(collectBoxes(t.body), collectBoxes(fresh.body));
});

test('持久 session：隐藏子树增量剪枝，显示后恢复并与全量一致', () => {
  const hiddenText = textOf('VAL');
  const hidden = node('div', { fontSize: '14px', lineHeight: '20px', display: 'block' }, [], hiddenText);
  const label = node('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('LBL'));
  const panel = node('div', { display: 'block', padding: '8px' }, [label, hidden]);
  const body = node('body', { width: '800px', margin: '0px', fontSize: '14px', lineHeight: '20px' }, [panel]);
  const backend = createRustBackend({ kernel, measure, advances });
  backend.mount(body);
  backend.compute({ width: 800, height: 600 });
  panel.style = { ...panel.style, display: 'none' };
  panel.dirty = { layout: true };
  panel._paintSource = true;
  backend.compute({ width: 800, height: 600 });
  const hiddenUpserts = sentPayloads[sentPayloads.length - 1].upsert.map((entry) => entry.path);
  assert.ok(hiddenUpserts.includes('body/div[1]'), '隐藏根本身要更新');
  assert.ok(!hiddenUpserts.some((p) => p.startsWith('body/div[1]/div[')), '隐藏时不发送其后代: ' + hiddenUpserts.join(','));
  panel.style = { ...panel.style, display: 'block' };
  backend.compute({ width: 800, height: 600 });
  const shownUpserts = sentPayloads[sentPayloads.length - 1].upsert.map((entry) => entry.path);
  assert.ok(shownUpserts.includes('body/div[1]/div[2]'), '显示后要重发隐藏子树后代: ' + shownUpserts.join(','));
  const freshHiddenText = textOf('VAL');
  const freshHidden = node('div', { fontSize: '14px', lineHeight: '20px', display: 'block' }, [], freshHiddenText);
  const freshLabel = node('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('LBL'));
  const freshPanel = node('div', { display: 'block', padding: '8px' }, [freshLabel, freshHidden]);
  const freshBody = node('body', { width: '800px', margin: '0px', fontSize: '14px', lineHeight: '20px' }, [freshPanel]);
  freshLayout(freshBody);
  assert.deepEqual(collectBoxes(body), collectBoxes(freshBody));
});


test('持久 session：嵌套隐藏与隐藏期间增删后代，显示后重建', () => {
  const outerLabel = node('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('OUTER'));
  const innerLabelText = textOf('INNER');
  const innerLabel = node('div', { fontSize: '14px', lineHeight: '20px' }, [], innerLabelText);
  const leaf = node('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('LEAF'));
  const inner = node('div', { display: 'block', padding: '4px' }, [innerLabel, leaf]);
  const outer = node('div', { display: 'block' }, [outerLabel, inner]);
  const body = node('body', { width: '800px', margin: '0px', fontSize: '14px', lineHeight: '20px' }, [outer]);
  const backend = createRustBackend({ kernel, measure, advances });
  backend.mount(body);
  backend.compute({ width: 800, height: 600 });

  inner.style = { ...inner.style, display: 'none' };
  backend.compute({ width: 800, height: 600 });
  const hideUpserts = sentPayloads[sentPayloads.length - 1].upsert.map((entry) => entry.path);
  assert.ok(!hideUpserts.some((p) => p.startsWith('body/div[1]/div[2]/')), '隐藏时不应发送 inner 后代: ' + hideUpserts.join(','));

  // 隐藏期间改文本、删旧子节点、加新子节点；这些都不应进入请求，直到 inner 恢复显示。
  innerLabelText.text = 'CHANGED';
  innerLabelText.textContent = 'CHANGED';
  const extra = node('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('EXTRA'));
  inner.children.push(extra);
  inner.children.splice(inner.children.indexOf(leaf), 1);
  backend.compute({ width: 800, height: 600 });
  const stillHidden = sentPayloads[sentPayloads.length - 1].upsert.map((entry) => entry.path);
  assert.ok(!stillHidden.some((p) => p.startsWith('body/div[1]/div[2]/')), '隐藏期间也不应发送后代: ' + stillHidden.join(','));

  inner.style = { ...inner.style, display: 'block' };
  backend.compute({ width: 800, height: 600 });
  const shownUpserts = sentPayloads[sentPayloads.length - 1].upsert.map((entry) => entry.path);
  assert.ok(shownUpserts.includes('body/div[1]/div[2]/div[1]'), '显示后要发送修改过的旧后代');
  assert.ok(shownUpserts.includes('body/div[1]/div[2]/div[2]'), '显示后要发送隐藏期间新增的后代');

  const freshOuterLabel = node('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('OUTER'));
  const freshInnerLabel = node('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('CHANGED'));
  const freshExtra = node('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('EXTRA'));
  const freshInner = node('div', { display: 'block', padding: '4px' }, [freshInnerLabel, freshExtra]);
  const freshOuter = node('div', { display: 'block' }, [freshOuterLabel, freshInner]);
  const freshBody = node('body', { width: '800px', margin: '0px', fontSize: '14px', lineHeight: '20px' }, [freshOuter]);
  freshLayout(freshBody);
  assert.deepEqual(collectBoxes(body), collectBoxes(freshBody));
});

test('持久 session：删节点与加节点后增量结果与全量一致', () => {
  const t = buildTree();
  const backend = createRustBackend({ kernel, measure, advances });
  backend.mount(t.body);
  backend.compute({ width: 800, height: 600 });

  // 删掉 label，加一个新徽标（结构变更在真实树上会给父节点打布局源）。
  t.hud.children = [t.num];
  t.hud.childNodes = [t.num];
  t.hud._children = t.hud.children;
  const badgeText = textOf('NEW');
  const badge = node('div', { fontSize: '14px', lineHeight: '20px' }, [], badgeText);
  t.hud.children.push(badge);
  t.hud.childNodes.push(badge);
  t.hud._children = t.hud.children;
  t.hud.dirty = { layout: true };
  t.hud._paintSource = true;
  backend.compute({ width: 800, height: 600 });

  const fresh = buildTree();
  fresh.hud.children = [fresh.num];
  fresh.hud.childNodes = [fresh.num];
  const freshBadge = node('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('NEW'));
  fresh.hud.children.push(freshBadge);
  fresh.hud.childNodes.push(freshBadge);
  freshLayout(fresh.body);
  assert.deepEqual(collectBoxes(t.body), collectBoxes(fresh.body));
});

test('浮动行盒避让：左/右 float 旁文本逐行缩进，越过底边后恢复整宽', () => {
  // 与 conformance/pending/float-inline-wrap 同几何：480px 容器、24px/32px 文本、
  // 140px 浮动块 + 16px 下/侧 margin（外盒 156×156）。
  const measure24 = (style, text) => {
    const value = text == null ? '' : String(text);
    const width = Array.from(value).length * 24;
    return {
      width, ascent: 24, descent: 8, strutAscent: 24, normalLineHeight: 32, xHeight: 12,
      trimWidth: width, spaceWidth: 12, lineAscent: 24, lineBoxHeight: 32
    };
  };
  const advances24 = (style, text) => Array.from(String(text || '')).map(() => 24);
  const layoutWith = (root) => {
    const response = kernel.layout(buildRequest(root, { width: 800, height: 600 }, { measure: measure24, advances: advances24 }));
    applyBoxes(root, response);
  };
  const text = '字'.repeat(100);
  for (const side of ['left', 'right']) {
    const para = node('p', { display: 'block', fontSize: '24px', lineHeight: '32px' }, [], textOf(text));
    const thumb = node('div', {
      display: 'block', float: side, width: '140px', height: '140px',
      marginTop: '0px',
      marginRight: side === 'left' ? '16px' : '0px',
      marginBottom: '16px',
      marginLeft: side === 'left' ? '0px' : '16px'
    });
    const tail = node('div', { display: 'block', height: '20px' });
    const wrap = node('div', {
      display: 'block', width: '480px',
      marginTop: '16px', marginRight: '16px', marginBottom: '16px', marginLeft: '16px'
    }, [thumb, para, tail]);
    const body = node('body', {
      display: 'block', marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px', fontSize: '16px'
    }, [wrap]);
    layoutWith(body);
    assert.deepEqual([para.layout.x, para.layout.y, para.layout.w, para.layout.h], [16, 16, 480, 224], side + ' float：段落应为 7 行高 224');
    assert.equal(para.lines.length, 7, side + ' float：应有 7 个行盒');
    const lineX = side === 'left' ? 172 : 16;
    for (let index = 0; index < 5; index += 1) {
      assert.equal(para.lines[index].x, lineX, side + ' float：第 ' + (index + 1) + ' 行起点应避让');
      assert.equal(para.lines[index].width, 312, side + ' float：第 ' + (index + 1) + ' 行宽应为 13 字');
    }
    assert.equal(para.lines[5].x, 16, side + ' float：第 6 行恢复整宽起点');
    assert.equal(para.lines[5].width, 480, side + ' float：第 6 行恢复整宽');
    assert.equal(para.lines[6].x, 16);
    assert.equal(para.lines[6].width, 360);
    assert.deepEqual([tail.layout.x, tail.layout.y], [16, 240], side + ' float：色条应停在段落真实底边之后');
  }
});

