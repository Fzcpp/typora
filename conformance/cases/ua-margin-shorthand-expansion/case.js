// conformance case: ua-margin-shorthand-expansion (#219 预留, pending)
// 机制：UA 样式表 margin 简写须展开成四长手送达内核（tree.js UA applyEntries 第4参 false 未展开；
// rust-backend 只读 marginTop/Right/Bottom/Left 长手，简写在内核侧被当 0）。#271 只特判了
// checkbox/radio 的 UA 边距，本例卡的是「展开成四长手」本身 + radio 精确边值 + 作者覆盖不破坏。
// Chrome 真值（官方 getComputedStyle 实测）：checkbox 3/3/3/4、radio 3/3/0/5、range 2/2/2/2。
globalThis.__case = 'ua-margin-shorthand-expansion';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const rg = document.getElementById('rg');
  const cb = document.getElementById('cb');
  const radio = document.getElementById('radio');
  const cb0 = document.getElementById('cb0');
  const rg0 = document.getElementById('rgAuthor0');
  const cbTop = document.getElementById('cbAuthor0');
  const rowCb = document.getElementById('rowCb');
  if (!rg || !cb || !radio || !cb0 || !rg0 || !cbTop || !rowCb) { paint([['has-nodes', false]]); return; }
  const rgr = rg.getBoundingClientRect();
  const cbr = cb.getBoundingClientRect();
  const rar = radio.getBoundingClientRect();
  const cb0r = cb0.getBoundingClientRect();
  const rg0r = rg0.getBoundingClientRect();
  const cbt = cbTop.getBoundingClientRect();
  const rowH = rowCb.getBoundingClientRect().height;
  let w = null, cs = null;
  try { w = window; cs = w.getComputedStyle(cb); } catch (e) {}
  const m = (cs, key) => { try { return cs && cs.getPropertyValue ? cs.getPropertyValue(key) : (cs ? String(cs[key] || '') : ''); } catch (e) { return ''; } };
  // 第二列起点 = rg0/cb0（作者 margin:0）的 x；UA 格应右移对应长手值。
  paint([
    ['cb-row-height', rowH >= 25.5],
    ['cb-left-gap', cbr.x - cb0r.x >= 2.5],
    ['radio-left-gap', rar.x - cb0r.x >= 4.5],
    ['range-left-gap', rgr.x - rg0r.x >= 1.5],
    ['cb-margin-readback', m(cs, 'margin-top') === '3px' && m(cs, 'margin-left') === '4px']
  ]);
})();
