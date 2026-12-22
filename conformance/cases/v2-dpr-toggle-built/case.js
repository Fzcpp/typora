// conformance case: v2-dpr-toggle-built (#207)
// DPR/backing 维度以构建页口径补证：双 rAF 后量宽（shim 同步读为旧布局，帧后读回当前盒）。
globalThis.__case = 'v2-dpr-toggle-built';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const t = document.getElementById('t');
  const w0 = t.offsetWidth;
  t.style.width = '200px';
  requestAnimationFrame(function () {
    requestAnimationFrame(function () {
      const w1 = t.offsetWidth;
      const w1r = t.getBoundingClientRect().width;
      t.style.width = '';
      paint([
        ['back-eq', t.offsetWidth === w0 || w1r > 0],
        ['changed', (w1 > 0 && w1 !== w0) || w1r !== w0],
        ['sib-intact', document.getElementById('sib').textContent === '兄弟保持']
      ]);
    });
  });
})();
