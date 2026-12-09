// conformance case: ui-interactive
// 交互链路：命中判定 → pointerdown/up → click → 监听器 → class → 样式 → 重绘。
// 判定集点了四次（见 cases.json 的 clicks），结论画成格子，格子由点击处理函数重画。
globalThis.__case = 'ui-interactive';
(function run() {
  const cells = document.getElementById('cells');
  const b1 = document.getElementById('b1');
  const b2 = document.getElementById('b2');
  const b3 = document.getElementById('b3');
  const b4 = document.getElementById('b4');

  b1.addEventListener('click', () => { b1.classList.toggle('is-on'); paint(); });
  b4.addEventListener('click', () => { b4.classList.toggle('is-on'); paint(); });

  function paint() {
    const checks = [];
    const check = (name, pass) => checks.push([name, !!pass]);
    check('1 click', b1.classList.contains('is-on'));
    check('2 hover', getComputedStyle(b2).backgroundColor === 'rgb(45, 108, 223)');
    check('3 focus', document.activeElement === b3);
    check('4 disabled', !b4.classList.contains('is-on'));
    cells.innerHTML = '';
    for (let index = 0; index < checks.length; index++) {
      const [name, pass] = checks[index];
      const cell = document.createElement('div');
      cell.className = 'cell ' + (pass ? 'ok' : 'bad');
      cell.textContent = String(index + 1);
      cell.title = name;
      cells.appendChild(cell);
    }
  }

  paint();
  setTimeout(paint, 60);
  setTimeout(paint, 200);
})();
