// conformance case: flex-wrap-column-cross-clamp (PM-HUD-1, 预留 #211, pending)
// 顶态只读断言：不改被测容器几何，只画固定角落状态格。
// 原版真值（390x844，打砖块真实页）：hud-sub 宽 112.98、hud-level 落第三行 x=10。
// Typora eb90fb9 错版：hud-sub 宽 120.35（按 max-content 未夹）、hud-level 第二行 x≈53.4 必 FAIL。
globalThis.__case = 'flex-wrap-column-cross-clamp';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const sub = document.getElementById('hud-sub');
  const level = document.getElementById('hud-level');
  const left = document.querySelector('.hud-left');
  if (!sub || !level || !left) { paint([['has-nodes', false]]); return; }
  const sr = sub.getBoundingClientRect();
  const lr = level.getBoundingClientRect();
  const pr = left.getBoundingClientRect();
  paint([
    ['sub-width-clamp', sr.width <= 116],
    ['level-row', lr.top - sr.top >= 15],
    ['level-left', Math.abs(lr.left - pr.left) <= 2]
  ]);
})();
