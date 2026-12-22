// conformance case: v2-inline-wrap-toggle
globalThis.__case = 'v2-inline-wrap-toggle';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  function settle(checks) { paint(checks); setTimeout(function(){paint(checks);},120); }
  const line = document.getElementById('line');
  const h0 = line.offsetHeight;
  line.textContent = '这是一段足够长的文本用以触发换行并让行数增加到两行以上继续增加';
  const h1 = line.offsetHeight;
  line.textContent = '短行';
  const h2 = line.offsetHeight;
  settle([
    ['revert-eq', h2 === h0],
    ['wrap-taller', h1 > h0],
    ['text-revert', line.textContent === '短行']
  ]);
})();
