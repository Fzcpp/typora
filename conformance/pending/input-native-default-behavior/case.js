// conformance case: input-native-default-behavior (#215 预留, pending)
// 顶态只读几何断言（动态 checked 翻转靠真实鼠标，静态夹具无法表达，见 README）。
// 原版真值：checkbox 13x13、range 160x16；Typora 错版：checkbox 0x0、range 高 0。
globalThis.__case = 'input-native-default-behavior';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const cb = document.getElementById('cb');
  const rg = document.getElementById('rg');
  if (!cb || !rg) { paint([['has-inputs', false]]); return; }
  const cbr = cb.getBoundingClientRect();
  const rgr = rg.getBoundingClientRect();
  paint([
    ['checkbox-box', cbr.width > 0 && cbr.height > 0],
    ['range-height', rgr.height > 0],
    ['range-width', Math.abs(rgr.width - 160) <= 2]
  ]);
})();
