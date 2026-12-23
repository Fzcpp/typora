// conformance case: mode-copy-wrap-width (#213 预留, pending)
// 顶态只读断言：不改被测几何，只画状态格。真实 Flippy 巡检：copy 内宽 152(原版2行) vs 154(Typora1行)。
// 本夹具卡内宽由 grid 轨道决定（原版152/Typora154）；梯度档位直接钉临界点（152必2行、154必1行）。
globalThis.__case = 'mode-copy-wrap-width';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const card = document.querySelector('.mode-card');
  const small = card ? card.querySelector('small') : null;
  const grid = document.getElementById('mode-grid');
  const tiers = [...document.querySelectorAll('.tier-small')];
  if (!card || !small || !grid || tiers.length < 4) { paint([['has-nodes', false]]); return; }
  const sh = small.getBoundingClientRect().height;
  const gh = grid.getBoundingClientRect().height;
  const th = tiers.map(e => Math.round(e.getBoundingClientRect().height * 100) / 100);
  // th[0]=150px档 th[1]=152px档 th[2]=154px档 th[3]=156px档；line-height 16.5，2行=33、1行=16.5。
  paint([
    ['card-two-lines', sh >= 30],
    ['grid-height-fit', gh >= 240],
    ['tier-152-two', th[1] >= 30],
    ['tier-154-one', th[2] === 16.5]
  ]);
})();
