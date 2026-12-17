// conformance case: help-narrow-grid (#183)
// 1 = grid columns follow aspect (3 wide / 1 narrow, same row vs stacked)
// 2 = sheet-body height sane (not collapsed, inside sheet)
// 3 = cards inside body (no overflow past body bottom)
// 4 = sheet respects height cap (90vh wide / min(90vh,700px) narrow)
// 5 = tips below grid inside body
globalThis.__case = 'help-narrow-grid';
(function run() {
  const cells = document.getElementById('cells');
  const sheet = document.getElementById('sheet');
  const body = document.getElementById('sheet-body');
  const grid = document.getElementById('help-grid');
  const cards = Array.from(grid.children);
  const tips = document.getElementById('help-tips');
  const checks = [];
  const check = (n, p) => checks.push([n, !!p]);
  const vw = window.innerWidth || document.documentElement.clientWidth || 390;
  const vh = window.innerHeight || document.documentElement.clientHeight || 844;
  const sr = sheet.getBoundingClientRect();
  const br = body.getBoundingClientRect();
  const gr = grid.getBoundingClientRect();
  const crs = cards.map((el) => el.getBoundingClientRect());
  const tr = tips.getBoundingClientRect();
  const narrow = vw <= 480 || vw / vh <= 4 / 3;
  const oneCol = narrow;
  const stacked = oneCol ? (crs.length === 3 && crs[1].top >= crs[0].bottom - 1) : Math.abs(crs[0].top - crs[1].top) < 2;
  check('1 grid columns by aspect', stacked);
  check('2 body height sane', br.height > 40 && br.top >= sr.top && br.bottom <= sr.bottom + 1);
  check('3 cards inside body', crs.every((r) => r.bottom <= br.bottom + 1 && r.top >= br.top - 1));
  check('4 sheet height cap', narrow && vw <= 480 ? sr.height <= Math.min(vh * 0.9, 700) + 2 : sr.height <= vh * 0.9 + 2);
  check('5 tips below grid', tr.top >= gr.bottom - 1 && tr.bottom <= br.bottom + 1);
  for (let i = 0; i < checks.length; i++) { const c = document.createElement('div'); c.className = 'cell ' + (checks[i][1] ? 'ok' : 'bad'); c.textContent = String(i + 1); c.title = checks[i][0]; cells.appendChild(c); }
})();
