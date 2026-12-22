// conformance case: v2-timer-settext-sequence
globalThis.__case = 'v2-timer-settext-sequence';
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
  const c = document.getElementById('counter');
  let n = 0;
  const id = setInterval(function () {
    n += 1; c.textContent = String(n);
    if (n >= 10) { clearInterval(id);
      settle([
        ['final-ten', c.textContent === '10'],
        ['monotonic-end', n === 10],
        ['sib-intact', document.getElementById('sib').textContent === '兄弟保持']
      ]);
    }
  }, 16);
})();
