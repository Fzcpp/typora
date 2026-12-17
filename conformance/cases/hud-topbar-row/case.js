// conformance case: hud-topbar-row (#169 PAT-34)
// Minimal metro-dash HUD: fixed top bar, space-between, hud-stats row of
// two cards (122px main + 88px coins) with stat-best hidden. Cells assert:
// 1 = main card on the left row (its left edge at the bar's left padding),
// 2 = coins card beside main (same row, right of main),
// 3 = score strong visible (non-zero box), 4 = distance small present.
globalThis.__case = 'hud-topbar-row';
(function run() {
  const cells = document.getElementById('cells');
  const hud = document.getElementById('hud');
  const stats = hud.querySelector('.hud-stats');
  const main = hud.querySelector('.stat-main');
  const coinsEl = hud.querySelectorAll('.stat')[1];
  const score = document.getElementById('score');
  const dist = document.getElementById('distance');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  const hr = hud.getBoundingClientRect();
  const mr = main.getBoundingClientRect();
  const cr = coinsEl.getBoundingClientRect();
  const sr = score.getBoundingClientRect();
  const dr = dist.getBoundingClientRect();
  check('1 main at left pad', Math.abs(mr.left - (hr.left + 22)) < 2 && mr.top >= hr.top);
  check('2 coins beside main', cr.left >= mr.right - 1 && Math.abs(cr.top - mr.top) < 2);
  check('3 score visible', sr.width > 0 && sr.height > 0);
  check('4 distance present', dr.width > 0 && dr.height > 0 && dist.textContent.length > 0);
  for (let i = 0; i < checks.length; i++) {
    const [name, pass] = checks[i];
    const cell = document.createElement('div');
    cell.className = 'cell ' + (pass ? 'ok' : 'bad');
    cell.textContent = String(i + 1);
    cell.title = name;
    cells.appendChild(cell);
  }
})();
