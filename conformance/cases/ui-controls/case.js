// conformance case: ui-controls
// 控件外观靠 CSS（两侧逐像素比），状态语义靠断言画格子：:checked / :disabled 的
// 属性反射、显式状态类、标签页的 aria 状态。
globalThis.__case = 'ui-controls';
(function run() {
  const cells = document.getElementById('cells');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  const c1 = document.getElementById('c1');
  const c2 = document.getElementById('c2');
  const disabled = document.querySelector('button[disabled]');

  check('1 checked-attr', c1.hasAttribute('checked') && c1.getAttribute('checked') !== null);
  check('2 checked-prop', c1.checked === true);
  check('3 unchecked', c2.checked === false && !c2.hasAttribute('checked'));
  check('4 disabled', !!disabled && disabled.disabled === true && disabled.hasAttribute('disabled'));
  check('5 switch-class', !!document.querySelector('.switch.is-on'));
  check('6 tabs', document.querySelectorAll('.tab').length === 2
    && document.querySelector('.tab.is-active').textContent === '排行');
  check('7 progress', Math.round(document.querySelector('.bar .fill').getBoundingClientRect().width) === 149);
  check('8 toggle', (function () { c2.checked = true; return c2.checked === true && c2.hasAttribute('checked'); })());

  for (let index = 0; index < checks.length; index++) {
    const [name, pass] = checks[index];
    const cell = document.createElement('div');
    cell.className = 'cell ' + (pass ? 'ok' : 'bad');
    cell.textContent = String(index + 1);
    cell.title = name;
    cells.appendChild(cell);
  }
})();
