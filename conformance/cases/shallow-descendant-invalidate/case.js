// conformance case: shallow-descendant-invalidate
// 后代自身变化（class+文本）后，祖先浅构建命中缓存也不得把后代冻结；盒由运行时门验，格子只承载绿/红结论。
globalThis.__case = 'shallow-descendant-invalidate';
(function run() {
  const a = document.getElementById('leaf-a');
  const b = document.getElementById('leaf-b');
  const cells = document.getElementById('cells');
  if (!a || !b || !cells) return;
  b.classList.add('wide');
  a.classList.add('tall');
  a.textContent = '浅层后代甲行已变更加长';
  function paint() {
    const checks = [
      ['wide', b.classList.contains('wide')],
      ['tall', a.classList.contains('tall')],
      ['text', a.textContent.indexOf('已变更') >= 0]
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
