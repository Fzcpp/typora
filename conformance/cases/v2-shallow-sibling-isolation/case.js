// conformance case: v2-shallow-sibling-isolation
globalThis.__case = 'v2-shallow-sibling-isolation';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  function settle(checks) { paint(checks); setTimeout(function(){paint(checks);},120); }
  const ancA = document.getElementById('ancA'); const sibB = document.getElementById('sibB'); const leafB = document.getElementById('leafB');
  const b0 = sibB.offsetHeight; const lb0 = leafB.offsetHeight;
  ancA.classList.add('tall');
  const b1 = sibB.offsetHeight;
  ancA.classList.remove('tall');
  const b2 = sibB.offsetHeight;
  settle([
    ['sib-stable', b1 === b0 && b2 === b0],
    ['leaf-stable', leafB.offsetHeight === lb0],
    ['anc-revert', ancA.classList.contains('tall') === false]
  ]);
})();
