// conformance case: v2-flex-reorder-revert
globalThis.__case = 'v2-flex-reorder-revert';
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
  const flex = document.getElementById('flex');
  const order0 = [...flex.children].map(e => e.id);
  flex.appendChild(flex.children[0]);
  const order1 = [...flex.children].map(e => e.id);
  flex.insertBefore(flex.children[2], flex.children[0]);
  const order2 = [...flex.children].map(e => e.id);
  settle([
    ['revert-order', JSON.stringify(order2) === JSON.stringify(order0)],
    ['moved', order1[2] === 'f1'],
    ['count-keep', flex.children.length === 3]
  ]);
})();
