// conformance case: grid-row-fr-minmax
globalThis.__case = 'grid-row-fr-minmax';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  function settle(checks) { paint(checks); setTimeout(function(){paint(checks);},120); }
  const row1 = document.getElementById('row1'); const colA = document.getElementById('colA'); const panelA = document.getElementById('panelA');
  const r1 = row1.getBoundingClientRect(); const ca = colA.getBoundingClientRect(); const pa = panelA.getBoundingClientRect();
  settle([
    ['row1-min', r1.height >= 144],
    ['row1-fr', r1.height > 200],
    ['panel-pos', Math.abs(pa.y - ca.y) <= 2]
  ]);
})();
