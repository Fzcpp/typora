// conformance case: v2-pseudo-content-toggle
globalThis.__case = 'v2-pseudo-content-toggle';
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
  const host = document.getElementById('host');
  const h0 = host.offsetHeight;
  host.classList.add('pseudo-on');
  const h1 = host.offsetHeight;
  host.classList.remove('pseudo-on');
  const h2 = host.offsetHeight;
  settle([
    ['revert-height', h2 === h0],
    ['pseudo-text', getComputedStyle(host, '::before').content !== 'none' && getComputedStyle(host, '::before').content !== 'normal'],
    ['host-text', host.textContent === '宿主文本']
  ]);
})();
