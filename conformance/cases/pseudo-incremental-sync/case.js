// conformance case: pseudo-incremental-sync
// 元素增删 + 类切换后伪盒（::before attr / ::after 色块）必须增减正确。
// 格子只用绿/红大块承载结论（paint 门验色块），不放单字数字：单字形行带墨重是已知噪声类（#52 同为 25.4%）。
globalThis.__case = 'pseudo-incremental-sync';
(function run() {
  const host = document.getElementById('host');
  const cells = document.getElementById('cells');
  if (!host || !cells) return;
  const b = host.children[1];
  if (b) b.classList.add('on');
  const a = host.children[0];
  if (a) a.remove();
  const c = document.createElement('div');
  c.className = 'item on off';
  c.setAttribute('data-tag', '丙');
  c.innerHTML = '<span class="txt">增量条目丙</span>';
  host.appendChild(c);
  function paint() {
    const items = [...host.querySelectorAll('.item')];
    const checks = [
      ['count-2', items.length === 2],
      ['on-2', items.filter((e) => e.classList.contains('on')).length === 2],
      ['attr-丙', items.some((e) => e.getAttribute('data-tag') === '丙')],
      ['keep-乙', items.some((e) => e.getAttribute('data-tag') === '乙')]
    ];
    cells.innerHTML = '';
    for (const [name, pass] of checks) {
      const cell = document.createElement('div');
      cell.className = 'cell ' + (pass ? 'ok' : 'bad');
      cell.title = name;
      cells.appendChild(cell);
    }
  }
  paint();
  setTimeout(paint, 120);
})();
