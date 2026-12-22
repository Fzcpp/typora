// conformance case: v2-grid-columns-toggle
globalThis.__case = 'v2-grid-columns-toggle';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  function settle(checks) { paint(checks); setTimeout(function(){paint(checks);},120); }
  const grid = document.getElementById('grid');
  const w0 = grid.children[0].offsetWidth;
  grid.classList.remove('grid3'); grid.classList.add('grid2');
  const w2 = grid.children[0].offsetWidth;
  grid.classList.remove('grid2'); grid.classList.add('grid3');
  const wBack = grid.children[0].offsetWidth;
  settle([
    ['back-eq', wBack === w0],
    ['two-col-wider', w2 > w0],
    ['count-keep', grid.children.length === 6]
  ]);
})();
