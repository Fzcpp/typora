// conformance case: bitmap-scale-bake-text (#204)
// 删 SDF 后位图缩放烘焙：同字号(32px)文本纵向堆叠 scale 1.5/2/4（并排会溢出重叠、属误置），盒由运行时门验。
globalThis.__case = 'bitmap-scale-bake-text';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  function settle(checks) { paint(checks); setTimeout(function(){paint(checks);},120); }
  const t15 = document.getElementById('t15'); const t2 = document.getElementById('t2'); const t4 = document.getElementById('t4');
  const r15 = t15.getBoundingClientRect(); const r2 = t2.getBoundingClientRect(); const r4 = t4.getBoundingClientRect();
  settle([
    ['grow-order', r4.width > r2.width && r2.width > r15.width],
    ['texts', t15.textContent === '缩放字' && t2.textContent === '缩放字' && t4.textContent === '缩放字'],
    ['big-size', getComputedStyle(t2).fontSize === '32px']
  ]);
})();
