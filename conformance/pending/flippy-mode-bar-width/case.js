// conformance case: flippy-mode-bar-width (#214 预留, pending)
// 顶态只读断言：不改被测几何，只画固定角落状态格。
// 原版真值（390x844 Flippy play 态）：#mode-bar 宽 203（4×44 钮 + 3×5 gap + 2×5 padding + 2×1 border = 203），
// translateX(-50%) 后 x=93.5（父宽 390 居中）；Typora 错版宽 195（少 8 = 2×(padding5−1)？实得 border-box 195）、x=97.5。
globalThis.__case = 'flippy-mode-bar-width';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const bar = document.getElementById('mode-bar');
  const btns = bar ? [...bar.querySelectorAll('button')] : [];
  if (!bar || btns.length < 4) { paint([['has-nodes', false]]); return; }
  const bw = bar.getBoundingClientRect().width;
  const bx = bar.getBoundingClientRect().x;
  // 对照格：首钮宽与按钮数（两引擎均应 44px，证字体/内容宽无漂移；真差在容器合宽）。
  const firstW = btns[0].getBoundingClientRect().width;
  paint([
    ['bar-width-203', Math.abs(bw - 203) <= 2],
    ['bar-centered', Math.abs(bx - 93.5) <= 2],
    ['btn-width-44', Math.abs(firstW - 44) <= 2]
  ]);
})();
