// conformance case: scrollheight-padding-bottom (#210 正式转正 2026-12-23)
// 顶态只读断言：不得写入 scrollTop（置底会使 harness 采样态与 golden 顶态差 280px）。
// 几何真值（原版 Chrome 159 / Typora 构建页双臂一致）：scrollHeight=580、clientHeight=300。
// 旧公式（未计底 padding）为 562，阈值 570 使其必 FAIL。
globalThis.__case = 'scrollheight-padding-bottom';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const sc = document.getElementById('scroller');
  const sh = sc.scrollHeight;
  const ch = sc.clientHeight;
  paint([
    ['has-padding', sh >= 570],
    ['range-ok', sh - ch >= 275],
    ['height-ok', ch === 300]
  ]);
})();
