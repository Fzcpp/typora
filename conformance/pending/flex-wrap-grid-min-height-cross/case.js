// conformance case: flex-wrap-grid-min-height-cross (#220 预留, pending)
// 机制：flex-wrap 容器第二行内嵌 grid 按钮时，交叉轴固有外高被 min-height 截在 44，
// 不按 grid 内容（28+21+padding12+border2=63）撑开。内部行偏移两臂一致（grid 轨道已对），
// 错在外层折行交叉尺寸。对照：nowrap 第二行与固定高格在修前均应绿（非目标机制）。
globalThis.__case = 'flex-wrap-grid-min-height-cross';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const power = document.getElementById('power');
  const cost = document.getElementById('cost');
  const powerNoWrap = document.getElementById('powerNoWrap');
  const powerFx = document.getElementById('powerFx');
  if (!power || !cost || !powerNoWrap || !powerFx) { paint([['has-nodes', false]]); return; }
  const pr = power.getBoundingClientRect();
  const cr = cost.getBoundingClientRect();
  const nr = powerNoWrap.getBoundingClientRect();
  const fr = powerFx.getBoundingClientRect();
  const costBottom = cr.y + cr.height;
  const powerBottom = pr.y + pr.height;
  paint([
    ['power-height-content', pr.height >= 61],
    ['cost-inside-button', costBottom <= powerBottom + 0.5],
    ['nowrap-control-height', nr.height >= 61],
    ['fixed-height-control', Math.abs(fr.height - 63) <= 2],
    ['power-offset', Math.abs(pr.x) >= 0 && pr.width > 100]
  ]);
})();
