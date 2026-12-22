// conformance case: doc-query-root-self (#188 pending)
// 运行时给 html 加类后断言文档查询能命中根自身；matches 为对照。四格：qs 非空 / qsAll 长度1 / byClass 长度1 / matches 真。
// 真实面：games/boxhead html.has-stage 就绪信号——Typora 臂类名在场、matches 为真，但文档查询查无
// （876c22a 双构建同口径实测：真实页与浏览器构建页同为三查无一真，harness 全绿为空转，详见 README）。
globalThis.__case = 'doc-query-root-self';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  document.documentElement.classList.add('probe-root');
  const checks = [
    ['qs', document.querySelector('.probe-root') === document.documentElement],
    ['qsAll', document.querySelectorAll('.probe-root').length === 1],
    ['byClass', document.getElementsByClassName('probe-root').length === 1],
    ['matches', document.documentElement.matches('.probe-root') === true]
  ];
  for (const [name, pass] of checks) {
    const cell = document.createElement('div');
    cell.className = 'cell ' + (pass ? 'ok' : 'bad');
    cell.title = name;
    cells.appendChild(cell);
  }
})();
