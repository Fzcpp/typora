// conformance case: v2-structure-mutate-revert
globalThis.__case = 'v2-structure-mutate-revert';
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
  const mid = document.createElement('div'); mid.className = 'item'; mid.id = 'mid'; mid.textContent = '中插';
  const before = host.children.length;
  host.insertBefore(mid, host.children[1]);
  const midCount = host.children.length;
  mid.remove();
  const after = host.children.length;
  settle([
    ['revert-count', after === before && before === 3],
    ['mutate-added', midCount === 4],
    ['order-keep', host.children[0].id === 'n1' && host.children[1].id === 'n2' && host.children[2].id === 'n3']
  ]);
})();
