// conformance case: hud-intrinsic-width (#179, real-selector correction)
// 1 root rem follows clamp (14.4 @1000x900 / 13.504 @390x844; guards cause A)
// 2 #h-p1 inside viewport (cause B: percentage intrinsic width must clamp)
// 3 .hud-tr / #h-wave inside viewport (cause C: right anchor must hold)
// 4 all seven set rows inside sheet-body (sheet content height chain)
// 5 sheet respects max-height 90vh at this viewport
globalThis.__case = 'hud-intrinsic-width';
(function run() {
  const cells = document.getElementById('cells');
  const p1 = document.getElementById('h-p1');
  const tr = document.getElementById('hud-tr');
  const wave = document.getElementById('h-wave');
  const body = document.getElementById('sheet-body');
  const sheet = document.getElementById('sheet');
  const rows = Array.from(document.querySelectorAll('.set-row'));
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  const vw = window.innerWidth || document.documentElement.clientWidth || 390;
  const vh = window.innerHeight || document.documentElement.clientHeight || 844;
  const expectRoot = vh >= 900 ? 14.4 : 13.504;
  const rootFs = parseFloat(getComputedStyle(document.documentElement).fontSize) || 0;
  const pr = p1.getBoundingClientRect();
  const trr = tr.getBoundingClientRect();
  const wr = wave.getBoundingClientRect();
  const br = body.getBoundingClientRect();
  const shr = sheet.getBoundingClientRect();
  check('1 root rem scaled', Math.abs(rootFs - expectRoot) < 0.6);
  check('2 p1 inside viewport', pr.right <= vw + 1 && pr.width <= vw);
  check('3 tr/wave inside viewport', trr.right <= vw + 1 && wr.right <= vw + 1);
  check('4 rows inside body', rows.length === 7 && rows.every((el) => { const r = el.getBoundingClientRect(); return r.bottom <= br.bottom + 1 && r.top >= br.top - 1; }));
  check('5 sheet max-height', shr.height <= vh * 0.9 + 2);
  for (let i = 0; i < checks.length; i++) { const cell = document.createElement('div'); cell.className = 'cell ' + (checks[i][1] ? 'ok' : 'bad'); cell.textContent = String(i + 1); cell.title = checks[i][0]; cells.appendChild(cell); }
})();
