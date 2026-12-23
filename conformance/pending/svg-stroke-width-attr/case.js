// conformance case: svg-stroke-width-attr (#218 预留, pending)
// 顶态只读断言：比对格内 svg 盒与三格 ink 代理（path 盒恒等，两引擎 svg 盒同为 34 时绿；
// 像素糊块由 conformance paint/blob 门在转正后由 golden 比对抓（本格只钉盒口径不误红）。
// 机制牙：stroke-width 被误改 34 后，判定出图走 prepareSvgMarkup 栅格（runtime svgMarkup 随表带出）。
globalThis.__case = 'svg-stroke-width-attr';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const a = document.getElementById('ic-a'), b = document.getElementById('ic-b'), c = document.getElementById('ic-c');
  if (!a || !b || !c) { paint([['has-icons', false]]); return; }
  const aw = a.getBoundingClientRect().width, ah = a.getBoundingClientRect().height;
  const bw = b.getBoundingClientRect().width;
  const cw = c.getBoundingClientRect().width;
  paint([
    ['icon-box-34', Math.abs(aw - 34) <= 2 && Math.abs(ah - 34) <= 2],
    ['icon-b-box', Math.abs(bw - 34) <= 2],
    ['fill-box', Math.abs(cw - 34) <= 2]
  ]);
})();
