// conformance case: rem-range-baseline (#180)
// 1 = live root font-size matches clamp formula,
// 2 = range type reflected as range,
// 3 = range width is 12rem at the live root size (not 0, not 16px-based),
// 4 = range height is 1.5rem at the live root size,
// 5 = box sizing probe tracks 12rem width.
globalThis.__case = 'rem-range-baseline';
(function run() {
  const cells = document.getElementById('cells');
  const range = document.getElementById('vol');
  const probe = document.getElementById('rem-probe');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  const vh = window.innerHeight || document.documentElement.clientHeight || 844;
  const rootFs = parseFloat(getComputedStyle(document.documentElement).fontSize) || 0;
  const expectRoot = vh >= 900 ? 14.4 : 13.504;
  const rr = range.getBoundingClientRect();
  const pr = probe.getBoundingClientRect();
  check('1 root rem scaled', Math.abs(rootFs - expectRoot) < 0.6);
  check('2 type reflected', range.type === 'range');
  check('3 range 12rem wide', Math.abs(rr.width - 12 * expectRoot) < 3);
  check('4 range 1.5rem tall', Math.abs(rr.height - 1.5 * expectRoot) < 3);
  check('5 probe 12rem wide', Math.abs(pr.width - 12 * expectRoot) < 3);
  for (let i = 0; i < checks.length; i++) { const cell = document.createElement('div'); cell.className = 'cell ' + (checks[i][1] ? 'ok' : 'bad'); cell.textContent = String(i + 1); cell.title = checks[i][0]; cells.appendChild(cell); }
})();
