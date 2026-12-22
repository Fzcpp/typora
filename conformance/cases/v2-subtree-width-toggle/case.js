// conformance case: v2-subtree-width-toggle
globalThis.__case = 'v2-subtree-width-toggle';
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
  const t = document.getElementById('t');
  t.classList.add('wide'); const wWide = t.offsetWidth; const hWide = t.offsetHeight;
  t.classList.remove('wide'); t.classList.add('narrow'); const wNarrow = t.offsetWidth; const hNarrow = t.offsetHeight;
  t.classList.remove('narrow'); t.classList.add('wide');
  const backW = t.offsetWidth; const backH = t.offsetHeight;
  settle([
    ['back-to-wide', backW === wWide && backH === hWide],
    ['narrow-differs', wNarrow !== wWide],
    ['wide-width', wWide === 320]
  ]);
})();
