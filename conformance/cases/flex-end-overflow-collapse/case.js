// conformance case: flex-end-overflow-collapse (#187)
// 静态溢出收起：自检只看结构存在，盒 x/w 一致性由运行时门+像素门判；格子只用绿/红承载结论。
globalThis.__case = 'flex-end-overflow-collapse';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  const checks = [
    ['bar1-wave', !!document.querySelector('#bar1 .wtext')],
    ['bar1-pause', !!document.querySelector('#bar1 .pause')],
    ['bar2-nosuch', !document.querySelector('#bar2 .wtext')]
  ];
  for (const [name, pass] of checks) {
    const cell = document.createElement('div');
    cell.className = 'cell ' + (pass ? 'ok' : 'bad');
    cell.title = name;
    cells.appendChild(cell);
  }
})();
