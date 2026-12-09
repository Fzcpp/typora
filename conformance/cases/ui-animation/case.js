// conformance case: ui-animation
// UI 动画的声明与帧：keyframes 用 animation-play-state: paused + 负 delay 钉在 0.5s，
// 参考会渲染那一帧（pulse 缩到 0.7、slide 位移 60px）。断言同时看「声明」与「渲染结果」，
// 后者是判定这个机制有没有真的跑起来的唯一办法。
globalThis.__case = 'ui-animation';
(function run() {
  const cells = document.getElementById('cells');
  const stage = document.querySelector('.stage');
  const pulse = document.getElementById('pulse');
  const slide = document.getElementById('slide');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);

  // 1-3：声明本身（两侧的计算样式应当一致）。
  const pulseStyle = getComputedStyle(pulse);
  check('1 animation-name', pulseStyle.animationName === 'pulse');
  check('2 play-state', pulseStyle.animationPlayState === 'paused');
  check('3 delay', pulseStyle.animationDelay === '-0.5s');

  // 4-5：帧是否真的应用（这一条才是机制本身）。
  const stageBox = stage.getBoundingClientRect();
  const slideBox = slide.getBoundingClientRect();
  check('4 keyframe-transform', Math.round(slideBox.left - stageBox.left) === 160);
  check('5 keyframe-scale', Math.round(pulse.getBoundingClientRect().width) === 28);

  for (let index = 0; index < checks.length; index++) {
    const [name, pass] = checks[index];
    const cell = document.createElement('div');
    cell.className = 'cell ' + (pass ? 'ok' : 'bad');
    cell.textContent = String(index + 1);
    cell.title = name;
    cells.appendChild(cell);
  }
})();
