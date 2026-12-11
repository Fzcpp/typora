// 开局后重建关卡卡：旧实现把 `color: inherit` 留成字面量，重绘时
// canvas fillStyle 被忽略，文字会沿用上一个图形的黑色。
globalThis.__case = 'css-wide-keywords';
globalThis.__checks = ['inherit / initial / unset', 'button font+color inherit', 'rebuild 后文字仍为浅色'];
setTimeout(() => {
  const card = document.getElementById('card');
  if (!card) return;
  const clone = card.cloneNode(false);
  clone.className = 'card rebuilt';
  clone.innerHTML = '<strong>第一关</strong><small>点击选择</small>';
  card.replaceWith(clone);
}, 220);
