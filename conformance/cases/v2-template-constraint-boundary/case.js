// conformance case: v2-template-constraint-boundary
globalThis.__case = 'v2-template-constraint-boundary';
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
  const a = document.getElementById('a'); const b = document.getElementById('b'); const c = document.getElementById('c');
  settle([
    ['wide-eq', a.offsetWidth === c.offsetWidth && a.offsetWidth === 270],
    ['narrow-diff', b.offsetWidth === 120 && b.offsetWidth !== a.offsetWidth],
    ['height-stable', a.offsetHeight === c.offsetHeight]
  ]);
})();
