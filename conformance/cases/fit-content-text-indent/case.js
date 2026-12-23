// conformance case: fit-content-text-indent (#217 预留, pending)
// 顶态只读断言。真值：fit/max 两格一行高 35.72（h<40）；无 indent 对照格亦一行。
// Typora 错版：fit 格折两行高 71.44（漏算 text-indent 5.59px 入 fit-content 宽）；max 格与对照格应绿。
globalThis.__case = 'fit-content-text-indent';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const fit = document.getElementById('t-fit');
  const maxw = document.getElementById('t-max');
  const plain = document.getElementById('t-plain');
  if (!fit || !maxw || !plain) { paint([['has-nodes', false]]); return; }
  const fh = fit.getBoundingClientRect().height;
  const mh = maxw.getBoundingClientRect().height;
  const ph = plain.getBoundingClientRect().height;
  paint([
    ['fit-one-line', fh < 40],
    ['max-one-line', mh < 40],
    ['plain-one-line', ph < 40]
  ]);
})();
