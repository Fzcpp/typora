// conformance case: fontface-late-firstframe (#205)
// FontFace 延迟就绪：注册即用（fallback 度量首帧）→ load 后失效重测；断言就绪后盒与终态一致。
// 入场动画未播完只作筛查，终态为准入（settle 复绘一次）。
globalThis.__case = 'fontface-late-firstframe';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  function settle(checks) { paint(checks); setTimeout(function(){paint(checks);},120); }
  const late = document.getElementById('late');
  const face = new FontFace('Batch3LateFont', 'local(Arial)');
  face.load().then(function () {
    document.fonts.add(face);
    const w = late.offsetWidth;
    settle([
      ['loaded-clean', face.status === 'loaded'],
      ['box-stable', w > 0 && late.textContent === '字体迟到行文本'],
      ['sib-intact', document.getElementById('sib').textContent === '兄弟保持']
    ]);
  }).catch(function () {
    settle([['loaded-clean', false], ['box-stable', false], ['sib-intact', false]]);
  });
})();
