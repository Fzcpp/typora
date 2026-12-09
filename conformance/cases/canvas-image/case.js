// conformance case: canvas-image
// 位图相关的 2D 绘制面。全部确定性：源图像由像素逐点写入，没有随机、没有文字。
globalThis.__case = 'canvas-image';
(function draw() {
  const canvas = document.getElementById('cv');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  // 4x4 源图：四色象限 + 对角透明缺口，放大后既能看采样也能看 alpha 边缘。
  const src = document.createElement('canvas');
  src.width = 4;
  src.height = 4;
  const sctx = src.getContext('2d');
  sctx.fillStyle = '#ff9f43';
  sctx.fillRect(0, 0, 2, 2);
  sctx.fillStyle = '#2d6cdf';
  sctx.fillRect(2, 0, 2, 2);
  sctx.fillStyle = '#2fbf71';
  sctx.fillRect(0, 2, 2, 2);
  sctx.fillStyle = '#b18cff';
  sctx.fillRect(2, 2, 2, 2);
  sctx.clearRect(0, 0, 1, 1);

  ctx.fillStyle = '#0f1520';
  ctx.fillRect(0, 0, 320, 240);

  // 最近邻放大：8 倍块状，色块边界必须落在整像素上。
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(src, 0, 0, 4, 4, 10, 10, 80, 80);

  // 双线性放大：同样的源画成柔和过渡。
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(src, 0, 0, 4, 4, 110, 10, 80, 80);

  // 裁切 + 状态栈：圆内的图案，圆外保持底色。
  ctx.save();
  ctx.beginPath();
  ctx.arc(260, 50, 38, 0, Math.PI * 2);
  ctx.clip();
  const pattern = ctx.createPattern(src, 'repeat');
  if (pattern) {
    ctx.fillStyle = pattern;
    ctx.fillRect(210, 0, 100, 100);
  }
  ctx.restore();

  // 合成模式：multiply / destination-out / source-atop。
  ctx.globalCompositeOperation = 'multiply';
  ctx.fillStyle = '#ffb03a';
  ctx.fillRect(10, 110, 90, 50);
  ctx.fillStyle = '#7ee081';
  ctx.fillRect(40, 130, 90, 50);
  ctx.globalCompositeOperation = 'destination-out';
  ctx.beginPath();
  ctx.arc(100, 180, 18, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalCompositeOperation = 'source-atop';
  ctx.fillStyle = 'rgba(255, 107, 107, 0.7)';
  ctx.fillRect(80, 160, 70, 40);
  ctx.globalCompositeOperation = 'source-over';

  // 阴影：偏移 + 模糊。
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
  ctx.shadowBlur = 8;
  ctx.shadowOffsetX = 6;
  ctx.shadowOffsetY = 6;
  ctx.fillStyle = '#e8eef6';
  ctx.fillRect(200, 120, 70, 40);
  ctx.restore();

  // 虚线：dash 序列 + 偏移 + 圆头。
  ctx.strokeStyle = '#e8eef6';
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';
  ctx.setLineDash([12, 8]);
  ctx.lineDashOffset = 5;
  ctx.beginPath();
  ctx.moveTo(10, 220);
  ctx.lineTo(310, 220);
  ctx.stroke();
  ctx.setLineDash([]);

  // 文字度量：条形图的宽度来自 measureText，不用字体盒。
  const label = 'MEASURE';
  ctx.font = '600 13px sans-serif';
  const width = ctx.measureText(label).width;
  ctx.fillStyle = '#22303d';
  ctx.fillRect(10, 200, Math.round(width), 8);
})();
