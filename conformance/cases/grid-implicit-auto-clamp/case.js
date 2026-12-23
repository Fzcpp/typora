// conformance case: grid-implicit-auto-clamp (#209)
// 原版 <p> 在 w=236 下折 3 行（h=54，阈值 >=48）；Typora 错值 2 行（h=36）须红。
// 隐式 auto 单列 + flex 子项 max-content 超定宽不收缩（巡检 N2 形态：高 300px 内含块使 max-content 更宽）。
globalThis.__case = 'grid-implicit-auto-clamp';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  function settle(checks) { paint(checks); setTimeout(function(){paint(checks);},120); }
  const step = document.getElementById('step1'); const p = step.querySelector('p');
  const sr = step.getBoundingClientRect(); const pr = p.getBoundingClientRect();
  settle([
    ['width-clamp', sr.width <= 305],
    ['p-wraps', pr.height >= 48],
    ['p-inside', pr.right <= 320]
  ]);
})();
