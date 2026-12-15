import test from 'node:test';
import assert from 'node:assert/strict';
import { UINode } from '../src/ui/tree.js';

// querySelector 简单选择器缓存（tag/#id/.class + 后代/子组合器）必须随 DOM API 变化失效。
// 这里直接用 UINode 构造树，避免启动完整兼容层；布局/渲染对拍另见动态门。
function node(tag, options = {}) { return new UINode(tag, options); }
function rootWith(child) { const root = node('body'); root.appendChild(child); return { root, child }; }

test('简单选择器缓存随 classList / className / id / attr 变化失效', () => {
  const el = node('div', { id: 'a', class: 'one', text: 'x' });
  const { root } = rootWith(el);
  assert.equal(root.querySelector('.one'), el);
  el.classList.add('two');
  assert.equal(root.querySelector('.two'), el);
  el.className = 'three';
  assert.equal(root.querySelector('.one'), null);
  assert.equal(root.querySelector('.three'), el);
  el.id = 'b';
  assert.equal(root.querySelector('#a'), null);
  assert.equal(root.querySelector('#b'), el);
  el.setAttribute('class', 'four five');
  assert.equal(root.querySelector('.three'), null);
  assert.deepEqual([...root.querySelectorAll('.four.five')], [el]);
  el.setAttribute('id', 'c');
  assert.equal(root.querySelector('#b'), null);
  assert.equal(root.querySelector('#c'), el);
  el.removeAttribute('id');
  assert.equal(root.querySelector('#c'), null);
  el.removeAttribute('class');
  assert.equal(root.querySelector('.four'), null);
});

test('简单选择器缓存随 classList.value / toggle / replace 变化失效', () => {
  const el = node('div', { id: 'a', class: 'one' });
  const { root } = rootWith(el);
  assert.equal(root.querySelector('.one'), el);
  el.classList.value = 'two three';
  assert.equal(root.querySelector('.one'), null);
  assert.equal(root.querySelector('.two.three'), el);
  el.classList.toggle('three', false);
  assert.equal(root.querySelector('.two.three'), null);
  el.classList.toggle('three', true);
  assert.equal(root.querySelector('.two.three'), el);
  el.classList.replace('two', 'four');
  assert.equal(root.querySelector('.two'), null);
  assert.equal(root.querySelector('.four.three'), el);
});

test('简单选择器缓存随 append / insertBefore / remove / replaceChildren 失效', () => {
  const list = node('ul');
  const a = node('li', { class: 'item', text: 'a' });
  const b = node('li', { class: 'item', text: 'b' });
  list.appendChild(a); list.appendChild(b);
  const root = node('body'); root.appendChild(list);
  assert.equal(root.querySelectorAll('.item').length, 2);
  const c = node('li', { class: 'item', text: 'c' });
  list.appendChild(c);
  assert.equal(root.querySelectorAll('.item').length, 3);
  const first = node('li', { class: 'first', text: 'f' });
  list.insertBefore(first, a);
  assert.equal(root.querySelector('.first'), first);
  list.removeChild(b);
  assert.equal(root.querySelectorAll('.item').length, 2);
  list.replaceChildren(node('li', { class: 'only', text: 'o' }));
  assert.equal(root.querySelectorAll('.item').length, 0);
  assert.equal(root.querySelectorAll('.only').length, 1);
});

test('textContent / innerHTML 清除或替换元素后代时缓存失效', () => {
  const holder = node('div');
  const child = node('span', { class: 'child', text: 'c' });
  holder.appendChild(child);
  const root = node('body'); root.appendChild(holder);
  assert.equal(root.querySelector('.child'), child);
  holder.textContent = 'text only';
  assert.equal(root.querySelector('.child'), null);
  holder.innerHTML = '<i class="inner">i</i><b class="inner">b</b>';
  assert.equal(root.querySelectorAll('.inner').length, 2);
  assert.equal(holder.querySelector('.inner').tagName, 'I');
});

test('detached scope 内的查询与缓存保持正确', () => {
  const holder = node('div');
  const child = node('span', { class: 'a' });
  holder.appendChild(child);
  assert.equal(holder.querySelector('.a'), child);
  const another = node('span', { class: 'b' });
  holder.appendChild(another);
  assert.equal(holder.querySelector('.b'), another);
  holder.removeChild(child);
  assert.equal(holder.querySelector('.a'), null);
  assert.equal(holder.querySelectorAll('.b').length, 1);
});

test('querySelectorAll 返回独立数组，调用方修改不污染缓存', () => {
  const a = node('span', { class: 'item' });
  const b = node('span', { class: 'item' });
  const root = node('body'); root.appendChild(a); root.appendChild(b);
  const first = root.querySelectorAll('.item');
  assert.equal(first.length, 2);
  first.length = 0;
  assert.equal(root.querySelectorAll('.item').length, 2);
  first.push('junk');
  assert.equal(root.querySelectorAll('.item')[0], a);
});

test('复杂选择器仍走完整匹配，不受简单缓存影响', () => {
  const list = node('ul');
  const a = node('li', { class: 'item on' });
  const b = node('li', { class: 'item' });
  list.appendChild(a); list.appendChild(b);
  const root = node('body'); root.appendChild(list);
  assert.deepEqual([...root.querySelectorAll('.item + .item')], [b]);
  assert.deepEqual([...root.querySelectorAll('.item:nth-child(1)')], [a]);
  a.classList.remove('on');
  assert.deepEqual([...root.querySelectorAll('.item + .item')], [b]);
  assert.deepEqual([...root.querySelectorAll('.item:nth-child(2)')], [b]);
});
