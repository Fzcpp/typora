// conformance case: v2-style-mutate-revert
globalThis.__case = 'v2-style-mutate-revert';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) {
    cells.innerHTML = '';
    for (const [name, pass] of checks) {
      const el = document.createElement('div');
      el.className = 'cell ' + (pass ? 'ok' : 'bad');
      el.title = name;
      cells.appendChild(el);
    }
  }
  function settle(checks) { paint(checks); setTimeout(function () { paint(checks); }, 120); }
  const anc = document.getElementById('anc');
  const before = anc.offsetHeight;
  anc.classList.add('tall'); anc.style.fontSize = '24px';
  const mid = anc.offsetHeight;
  anc.classList.remove('tall'); anc.style.fontSize = '';
  const after = anc.offsetHeight;
  settle([
    ['revert-height', after === before],
    ['mutate-grew', mid > before],
    ['font-revert', getComputedStyle(anc).fontSize !== '24px']
  ]);
})();
