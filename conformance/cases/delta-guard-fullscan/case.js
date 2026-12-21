// conformance case: delta-guard-fullscan
// 第二行 display:none 失效后必须整行消失（回全扫）；其余行保持。格子只承载绿/红结论，盒由运行时门验。
globalThis.__case = 'delta-guard-fullscan';
(function run() {
  const r2 = document.getElementById('r2');
  const cells = document.getElementById('cells');
  if (!r2 || !cells) return;
  r2.classList.add('gone');
  function paint() {
    const checks = [
      ['display-none', getComputedStyle(r2).display === 'none'],
      ['r1-keep', !!document.getElementById('r1')],
      ['r3-keep', !!document.getElementById('r3')]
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
