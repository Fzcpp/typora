// conformance case: v2-timer-settext-sequence (#197 改写：确定性同步序列)
// 10 步同步推进：每步改 counter 文本后同步断言该步值（格子累积记录，不只查终值）；
// 以 offsetWidth 强制布局读推进（harness 双 rAF 窗口内必达终态，无真实计时等待）。
// 完成信号：globalThis.__caseDone = true（harness 无读取点，两臂同置、构建页可读）。
globalThis.__case = 'v2-timer-settext-sequence';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function cellEl(name, pass) {
    const el = document.createElement('div');
    el.className = 'cell ' + (pass ? 'ok' : 'bad');
    el.title = name;
    cells.appendChild(el);
    return el;
  }
  const c = document.getElementById('counter');
  const sib = document.getElementById('sib');
  let allOk = true;
  for (let n = 1; n <= 10; n += 1) {
    c.textContent = String(n);
    const w = c.offsetWidth; // 强制布局读：推进确定性序列（无 setTimeout/setInterval）。
    const stepOk = c.textContent === String(n) && w > 0;
    if (!stepOk) allOk = false;
    cellEl('step-' + n, stepOk);
  }
  cellEl('final-ten', c.textContent === '10' && allOk);
  cellEl('sib-intact', sib.textContent === '兄弟保持');
  globalThis.__caseDone = true;
})();
