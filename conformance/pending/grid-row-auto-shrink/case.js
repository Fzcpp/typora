// conformance case: grid-row-auto-shrink (#212 预留, pending)
// 顶态只读断言：不改被测 Grid 几何，只画固定角落状态格。
// 原版真值（本夹具 Chrome 实测）：轨道 144/218/218，maps 轨道 y=402（页坐标，含 body 顶 0）。
// Typora 旧 wasm 错版：auto 行按内容 301/249 不收缩，maps y 远超 402 必 FAIL。
globalThis.__case = 'grid-row-auto-shrink';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const stage = document.getElementById('stage');
  const cast = document.getElementById('cast');
  const maps = document.getElementById('maps');
  if (!stage || !cast || !maps) { paint([['has-cols', false]]); return; }
  const sh = stage.getBoundingClientRect().height;
  const ch = cast.getBoundingClientRect().height;
  const mh = maps.getBoundingClientRect().height;
  const my = maps.getBoundingClientRect().top;
  // cols 自身 rect 顶为轨道顶（col 为 grid 项 stretch），与轨道高一致。
  paint([
    ['auto-equal', Math.abs(ch - mh) <= 4],
    ['auto-fit', ch >= 200 && ch <= 236],
    ['maps-y-fit', Math.abs(my - 402) <= 4]
  ]);
})();
