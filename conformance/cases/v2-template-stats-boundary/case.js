// conformance case: v2-template-stats-boundary
globalThis.__case = 'v2-template-stats-boundary';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  function settle(checks) { paint(checks); setTimeout(function(){paint(checks);},120); }
  const a = document.getElementById('a'); const b = document.getElementById('b'); const c = document.getElementById('c');
  settle([
    ['same-constraint-eq', a.offsetWidth === c.offsetWidth],
    ['diff-constraint-ne', a.offsetWidth !== b.offsetWidth],
    ['height-eq', a.offsetHeight === c.offsetHeight]
  ]);
})();
