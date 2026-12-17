// conformance case: hud-progress-overlap (PAT-38)
// Narrow 390px: pause center lies under the progress wrap. Cells encode
// the ORIGINAL hit result (authoritative): 1 rects overlap at the pause
// center, 2 elementFromPoint at center is progress-wrap (not the button),
// 3 clicking the center does NOT pause (status stays playing),
// 4 both layers share z-index 10 and progress follows hud in DOM order.
// Green in the original proves the occlusion is page CSS, not engine.
globalThis.__case = 'hud-progress-overlap';
(function run() {
  const cells = document.getElementById('cells');
  const pause = document.getElementById('pause-btn');
  const wrap = document.getElementById('progress-wrap');
  const status = document.getElementById('status');
  let paused = false;
  pause.addEventListener('click', () => { paused = true; status.textContent = 'paused'; });
  const pr = pause.getBoundingClientRect();
  const wr = wrap.getBoundingClientRect();
  const cx = pr.left + pr.width / 2;
  const cy = pr.top + pr.height / 2;
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  check('1 center inside both', cx >= wr.left && cx <= wr.right && cy >= wr.top && cy <= wr.bottom);
  const hit = document.elementFromPoint(cx, cy);
  check('2 center hits progress', hit === wrap || (hit && wrap.contains(hit)));
  // Real center click (bubbles from the hit layer); pause handler must stay silent.
  const target = hit || pause;
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: cx, clientY: cy }));
  check('3 center click no pause', !paused && status.textContent === 'playing');
  const zs = (el) => {
    const cs = getComputedStyle(el);
    return { z: cs.zIndex, pos: cs.position };
  };
  const zp = zs(pause.closest('.hud'));
  const zw = zs(wrap);
  check('4 same z-index 10', zp.z === '10' && zw.z === '10' && zp.pos === 'fixed' && zw.pos === 'fixed');
  for (let i = 0; i < checks.length; i++) {
    const cell = document.createElement('div');
    cell.className = 'cell ' + (checks[i][1] ? 'ok' : 'bad');
    cell.textContent = String(i + 1);
    cell.title = checks[i][0];
    cells.appendChild(cell);
  }
})();
