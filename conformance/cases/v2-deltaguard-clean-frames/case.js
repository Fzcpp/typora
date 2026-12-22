// conformance case: v2-deltaguard-clean-frames
globalThis.__case = 'v2-deltaguard-clean-frames';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  function settle(checks) { paint(checks); setTimeout(function(){paint(checks);},120); }
  const t = document.getElementById('t');
  // 变-不变-变-不变 交错：回退后须与初始一致，无变化帧不得产生伪脏盒（以格子+盒高断言）。
  const h0 = t.offsetHeight;
  t.textContent = '计数行变长变长变长';
  const h1 = t.offsetHeight;
  t.textContent = '计数行';
  const h2 = t.offsetHeight;
  settle([
    ['revert-eq', h2 === h0 && t.textContent === '计数行'],
    ['mutate-diff', h1 >= h0],
    ['sib-intact', document.getElementById('sib').textContent === '兄弟保持']
  ]);
})();
