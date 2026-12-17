// conformance case: hud-intrinsic-width (#179)
// 1 = #h-p1 width is clamped inside the HUD (right edge <= viewport),
// 2 = wave stays inside the viewport,
// 3 = all seven set rows stay inside sheet-body,
// 4 = sheet height respects its max-height (90vh at this viewport).
globalThis.__case = 'hud-intrinsic-width';
(function run() {
  const cells = document.getElementById('cells');
  const p1 = document.getElementById('h-p1');
  const wave = document.getElementById('h-wave');
  const body = document.getElementById('sheet-body');
  const sheet = document.querySelector('.sheet');
  const rows = Array.from(document.querySelectorAll('.set-row'));
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  const vw = window.innerWidth || document.documentElement.clientWidth || 390;
  const vh = window.innerHeight || document.documentElement.clientHeight || 844;
  const pr = p1.getBoundingClientRect();
  const wr = wave.getBoundingClientRect();
  const br = body.getBoundingClientRect();
  const shr = sheet.getBoundingClientRect();
  check('1 p1 inside viewport', pr.right <= vw + 1 && pr.width <= vw);
  check('2 wave inside viewport', wr.right <= vw + 1);
  check('3 rows inside body', rows.length === 7 && rows.every((el) => { const r = el.getBoundingClientRect(); return r.bottom <= br.bottom + 1 && r.top >= br.top - 1; }));
  check('4 sheet max-height', shr.height <= vh * 0.9 + 2);
  for (let i = 0; i < checks.length; i++) { const cell = document.createElement('div'); cell.className = 'cell ' + (checks[i][1] ? 'ok' : 'bad'); cell.textContent = String(i + 1); cell.title = checks[i][0]; cells.appendChild(cell); }
})();
