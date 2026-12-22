// conformance case: v2-viewport-resize-toggle
globalThis.__case = 'v2-viewport-resize-toggle';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  function settle(checks) { paint(checks); setTimeout(function(){paint(checks);},120); }
  const vp = document.getElementById('vp');
  const w0 = vp.offsetWidth;
  vp.style.width = '320px'; const wNarrow = vp.offsetWidth;
  vp.style.width = '';
  const wBack = vp.offsetWidth;
  settle([
    ['back-eq', wBack === w0],
    ['narrow-diff', wNarrow !== w0 && wNarrow < w0],
    ['sib-intact', document.getElementById('sib').textContent === '兄弟保持']
  ]);
})();
