// conformance case: v2-text-mutate-revert
globalThis.__case = 'v2-text-mutate-revert';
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
  const w0 = t.offsetWidth;
  t.textContent = '深层叶文本变长变长变长继续变长';
  const w1 = t.offsetWidth;
  t.textContent = '短';
  const w2 = t.offsetWidth;
  settle([
    ['revert-width', t.textContent === '短' && w2 === w0],
    ['mutate-grew', w1 >= w0],
    ['sib-intact', document.getElementById('sib').textContent === '兄弟保持']
  ]);
})();
