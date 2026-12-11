// 祖先 translateX(-50%) 下的背景图：切图 / stencil 蒙版必须用同一世界矩阵，
// 否则图片留在布局盒、边框落在视觉盒，换图后整块图案会裁掉或错位。
globalThis.__case = 'background-image-transform';
globalThis.__checks = ['祖先 transform 下的背景图位置', '运行时换图仍然对齐'];
setTimeout(() => {
  const target = document.getElementById('target');
  if (target) target.classList.add('on');
}, 250);
