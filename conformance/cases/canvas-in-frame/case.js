// conformance case: canvas-in-frame
// 画布内容本身是确定性的：四色象限 + 对角条 + 中心方块，位置/缩放错了立刻可见。
globalThis.__case = 'canvas-in-frame';
(function draw() {
  const canvas = document.getElementById('cv');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.fillStyle = '#0f1520';
  ctx.fillRect(0, 0, 120, 80);
  ctx.fillStyle = '#ff9f43';
  ctx.fillRect(0, 0, 60, 40);
  ctx.fillStyle = '#2d6cdf';
  ctx.fillRect(60, 0, 60, 40);
  ctx.fillStyle = '#2fbf71';
  ctx.fillRect(0, 40, 60, 40);
  ctx.fillStyle = '#b18cff';
  ctx.fillRect(60, 40, 60, 40);
  ctx.strokeStyle = '#e8eef6';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(0, 80);
  ctx.lineTo(120, 0);
  ctx.stroke();
  ctx.fillStyle = '#0f1520';
  ctx.fillRect(48, 32, 24, 16);
})();
