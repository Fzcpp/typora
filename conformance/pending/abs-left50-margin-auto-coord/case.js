// conformance case: abs-left50-margin-auto-coord (#216 预留, pending, 补牙版)
// 判定口径：node.layout 是规范预变换布局坐标（与 Chrome 未变换 left 一致，不要求等于视觉 x）；
// 错的是 compat 命中测试用未变换 layout 兜底产生幽灵命中盒（PR #256 前）。
// 几何 1:1 对齐 #256 单测 (compat/test/hit-test-visual.test.js makeCenteredBottomBarRoot)：
// hud(390x844,none) > bottombar(layout x195 w378 → 视觉 x6, PE auto, z3, translateX-50%)
//   > sp-box(layout 204,723.8,175x51.2, relative) > b.roll(layout 272.074,744.8,38.852x25.2)
//   + button.summon(layout 385,723.8,179x51.2, static) 视觉盒 [196,723.8,179,51.2]、视觉中心 (285.5,749.4)。
// 旧布局盒：roll [272..311]、btn [385..564]；视觉中心点落在 roll 旧盒范围而属 btn 视觉区——
// 修前 hitTest 用 layout 兜底命中 roll（红），修后按视觉盒命中 btn（绿）。
globalThis.__case = 'abs-left50-margin-auto-coord';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const bar = document.getElementById('bottombar');
  const btn = document.getElementById('summon');
  const roll = document.getElementById('roll');
  if (!bar || !btn || !roll) { paint([['has-nodes', false]]); return; }
  const br = btn.getBoundingClientRect();
  const cx = br.x + br.width / 2, cy = br.y + br.height / 2;
  function hitIs(el, x, y) { try { const h = document.elementFromPoint(x, y); return !!h && (h === el || el.contains(h)); } catch (e) { return false; } }
  function hitNot(el, x, y) { try { const h = document.elementFromPoint(x, y); return !(h === el || el.contains(h)); } catch (e) { return false; } }
  paint([
    ['hit-center', hitIs(btn, cx, cy)],
    ['ghost-roll-reject', hitNot(roll, cx, cy)],
    ['bar-width-fit', bar.getBoundingClientRect().width > 300 && bar.getBoundingClientRect().width <= 380]
  ]);
})();
