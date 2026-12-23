// conformance case: abs-left50-margin-auto-coord (#216 预留, pending)
// 判定口径：golden layout（剥 transform 的内部盒）与 runtime node.layout 同层比对；
// case.js 以 elementFromPoint(视觉中心) 断言命中是同一内部坐标错位的用户可见面（原版命中按钮本身）。
// 真值（390 真实页）：bottombar 视觉 x=6、layout.x=6；按钮视觉 [196,704.81,179,51.19] 且中心点命中按钮。
// Typora 错版：layout.x 比视觉大 +189（底栏 195 vs 6、按钮 385 vs 196），elementFromPoint 落左侧 sp-box 子元素。
globalThis.__case = 'abs-left50-margin-auto-coord';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const bar = document.getElementById('bottombar');
  const btn = document.getElementById('summon');
  if (!bar || !btn) { paint([['has-bar', false]]); return; }
  const br = btn.getBoundingClientRect();
  const cx = br.x + br.width / 2, cy = br.y + br.height / 2;
  let hitOk = false;
  try { const hit = document.elementFromPoint(cx, cy); hitOk = !!hit && (hit === btn || btn.contains(hit)); } catch (e) { hitOk = false; }
  const barW = bar.getBoundingClientRect().width;
  paint([
    ['hit-center', hitOk],
    ['bar-width-fit', barW > 300 && barW <= 380]
  ]);
})();
