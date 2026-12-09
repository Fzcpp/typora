// conformance case: raf-timing
// 帧循环：同一帧里 rAF 按注册顺序执行、cancelAnimationFrame 不再触发、
// 回调里再排的一帧不在本帧执行、时间戳与 id 都是数字。
// 断言全部在第一帧内用微任务收尾——不依赖「第二帧一定会来」，长跑也不抖。
globalThis.__case = 'raf-timing';
(function run() {
  const cells = document.getElementById('cells');
  const order = [];
  const stamps = [];
  let cancelledRan = false;
  let nestedRan = false;
  let finished = false;

  function finish() {
    if (finished) return;
    finished = true;
    const checks = [];
    const check = (name, pass) => checks.push([name, !!pass]);
    check('1 order', order.length === 2 && order[0] === 'a' && order[1] === 'b');
    check('2 cancel', cancelledRan === false);
    check('3 nested-not-same-frame', nestedRan === false);
    check('4 timestamp', stamps.length === 2 && stamps.every((value) => typeof value === 'number' && value >= 0));
    check('5 id', typeof id === 'number' && id > 0);
    for (let index = 0; index < checks.length; index++) {
      const [name, pass] = checks[index];
      const cell = document.createElement('div');
      cell.className = 'cell ' + (pass ? 'ok' : 'bad');
      cell.textContent = String(index + 1);
      cell.title = name;
      cells.appendChild(cell);
    }
  }

  requestAnimationFrame((stamp) => {
    order.push('a');
    stamps.push(stamp);
    requestAnimationFrame(() => { nestedRan = true; });
  });
  requestAnimationFrame((stamp) => {
    order.push('b');
    stamps.push(stamp);
    // 本帧的最后一个回调：微任务仍在同一帧内，'a' 与 'b' 都已跑过，
    // 嵌套排的那一帧还没到。
    Promise.resolve().then(finish);
  });
  const id = requestAnimationFrame(() => { cancelledRan = true; });
  cancelAnimationFrame(id);
  // 兜底：万一 rAF 一帧都没来（隐藏页），也要在截图之前给出结论。
  setTimeout(finish, 300);
})();
