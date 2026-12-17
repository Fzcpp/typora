// conformance case: summon-bar-row (PAT-37, #175)
// Narrow (390px) battle bottom bar. Visual geometry is compared via
// getBoundingClientRect (transform included); layout boxes without the
// -50% shift must not be compared against golden visual rects.
// 1 = summon on first row (visual top at bar top), 2 = center hit is the
// button itself (requires document.elementFromPoint; strict shim without
// the mapping throws instead of returning null -- recorded as its own
// failure, cells still render), 3 = click spends SP (100->90) and raises
// cost (10->20), 4 = powers on second row below summon.
globalThis.__case = 'summon-bar-row';
(function run() {
  const cells = document.getElementById('cells');
  const summon = document.getElementById('summon');
  const sp = document.getElementById('sp');
  const cost = document.getElementById('cost');
  const bar = document.querySelector('.bottombar');
  const power = document.querySelector('.power');
  let SP = 100;
  let COST = 10;
  summon.addEventListener('click', () => {
    if (SP < COST) return;
    SP -= COST;
    COST += 10;
    sp.textContent = String(SP);
    cost.textContent = String(COST);
  });
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  const sr = summon.getBoundingClientRect();
  const br = bar.getBoundingClientRect();
  const pr = power.getBoundingClientRect();
  const cx = sr.left + sr.width / 2;
  const cy = sr.top + sr.height / 2;
  check('1 summon first row', Math.abs(sr.top - (br.top + 9)) < 3);
  let hitOk = false;
  try {
    const hit = document.elementFromPoint(cx, cy);
    hitOk = !!hit && (hit === summon || summon.contains(hit));
  } catch (e) {
    hitOk = false;
  }
  check('2 center hits button', hitOk);
  summon.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: cx, clientY: cy }));
  check('3 click spends SP', sp.textContent === '90' && cost.textContent === '20');
  check('4 powers second row', pr.top > sr.bottom - 2);
  for (let i = 0; i < checks.length; i++) {
    const cell = document.createElement('div');
    cell.className = 'cell ' + (checks[i][1] ? 'ok' : 'bad');
    cell.textContent = String(i + 1);
    cell.title = checks[i][0];
    cells.appendChild(cell);
  }
})();
