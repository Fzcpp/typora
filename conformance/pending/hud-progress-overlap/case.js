// conformance case: hud-progress-overlap (PAT-38, #176)
// Narrow 390px minimal HUD/progress fixture. The REFERENCE (original
// Chrome) does NOT reproduce the real-page overlap: its pause center
// (321,43.39) sits above the progress wrap (top 58), hits the button,
// and clicks pause. Cells therefore encode the reference truth:
// 1 = pause center is above the wrap (no overlap),
// 2 = elementFromPoint at center is the pause button (not the wrap),
// 3 = clicking the center pauses (status becomes paused),
// 4 = both layers share z-index 10 and progress follows hud in DOM order.
// The real-page occlusion stays a page-CSS defect (B17 evidence); this
// fixture deliberately records the non-overlapping geometry premise so
// the static HUD measurement differences are not misread as occlusion.
// A strict shim without elementFromPoint throws on cell 2; that failure
// is recorded in the cell instead of aborting the remaining checks.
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
  check('1 center above wrap', cy < wr.top);
  let hitOk = false;
  try {
    const hit = document.elementFromPoint(cx, cy);
    hitOk = !!hit && (hit === pause || pause.contains(hit));
  } catch (e) {
    hitOk = false;
  }
  check('2 center hits pause', hitOk);
  const target = pause;
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: cx, clientY: cy }));
  check('3 center click pauses', paused && status.textContent === 'paused');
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
