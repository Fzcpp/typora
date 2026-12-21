// conformance case: raf-same-frame-canvas (#186)
// 同帧画布：按帧计数同步绘制到第 12 帧并停在该帧（不用墙钟，两臂等待窗口不同也落在同一逻辑帧）；
// rAF 链随后只做时间戳单调旁路断言（违反才翻红，不改画布帧内容）。不断言绝对时间戳数值。
globalThis.__case = 'raf-same-frame-canvas';
(function run() {
  const cells = document.getElementById('cells');
  const cv = document.getElementById('cv');
  const csscell = document.getElementById('csscell');
  if (!cells || !cv || !csscell) return;
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  const TARGET = 12;
  function draw(n) {
    ctx.fillStyle = '#0f1520';
    ctx.fillRect(0, 0, 360, 200);
    ctx.fillStyle = '#ff9f43';
    ctx.fillRect(10 + n * 4, 40, 60, 60);
    ctx.fillStyle = '#2d6cdf';
    ctx.beginPath();
    ctx.arc(60 + n * 3, 140, 28, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#e8eef6';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(0, 200 - n);
    ctx.lineTo(360, n);
    ctx.stroke();
    ctx.fillStyle = '#0b0f14';
    ctx.fillRect(180 - n, 80, 24, 16);
  }
  // 同步按帧计数推进到目标帧：与墙钟无关，两臂截图窗口不同也同帧。
  let frame = 0;
  for (let i = 0; i < TARGET; i++) { frame += 1; draw(frame); }
  draw(TARGET);
  // 最终帧像素探针：橙块中心（10+12*4+30, 40+30）应为橙色。
  let pixelOk = false;
  try {
    const px = ctx.getImageData(88, 70, 1, 1).data;
    pixelOk = px[0] > 200 && px[1] > 120 && px[1] < 200 && px[2] < 120;
  } catch { pixelOk = false; }
  const checks = [
    ['frame-count', frame === TARGET],
    ['canvas-size', cv.width === 360 && cv.height === 200],
    ['final-pixel', pixelOk],
    ['css-size', csscell.offsetWidth === 120 && csscell.offsetHeight === 200]
  ];
  const cellEls = [];
  for (const [name, pass] of checks) {
    const cell = document.createElement('div');
    cell.className = 'cell ' + (pass ? 'ok' : 'bad');
    cell.title = name;
    cells.appendChild(cell);
    cellEls.push(cell);
  }
  // rAF 旁路：链式回调只验时间戳单调/数字，画布重绘同一目标帧（幂等）。
  let lastStamp = -1;
  let rafTicks = 0;
  function tick(stamp) {
    rafTicks += 1;
    if (typeof stamp !== 'number' || !Number.isFinite(stamp) || stamp < lastStamp) {
      const first = cellEls[0];
      if (first) { first.className = 'cell bad'; first.title = 'stamp-monotonic'; }
      return;
    }
    lastStamp = stamp;
    draw(TARGET);
    if (rafTicks < 3) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
})();
