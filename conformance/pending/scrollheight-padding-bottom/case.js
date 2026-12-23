// conformance case: scrollheight-padding-bottom
globalThis.__case = 'scrollheight-padding-bottom';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  function settle(checks) { paint(checks); setTimeout(function(){paint(checks);},120); }
  // harness 原生 DOM 采样下 scrollHeight 恒正确（空转面）；真判据在构建页 __typora.dom.document（见 README）。
  const sc = document.getElementById('scroller');
  const sh = sc.scrollHeight;
  sc.scrollTop = 99999;
  const st = sc.scrollTop;
  settle([
    ['has-padding', sh >= 500 + 36],
    ['clamp-ok', st > 150]
  ]);
})();
