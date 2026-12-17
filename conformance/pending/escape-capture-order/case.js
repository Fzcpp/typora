// conformance case: escape-capture-order (#177 PAT-35)
// Real boxhead chain: UI capture listener resumes and stops immediate
// propagation; engine bubble listener toggles pause. Browser order is
// capture first, then the toggle must be suppressed.
// 1 = capture resume ran, 2 = bubble toggle suppressed,
// 3 = final state RUNNING, 4 = registration order does not matter.
globalThis.__case = 'escape-capture-order';
(function run() {
  const cells = document.getElementById('cells');
  const panel = document.getElementById('panel');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  function scenario(gameFirst) {
    let phase = 'PAUSED'; let capHits = 0; let bubHits = 0;
    const onCapture = (e) => { if (e.key !== 'Escape') return; capHits++; phase = 'RUNNING'; e.stopImmediatePropagation(); };
    const onBubble = (e) => { if (e.key !== 'Escape') return; bubHits++; phase = phase === 'PAUSED' ? 'RUNNING' : 'PAUSED'; };
    if (gameFirst) { window.addEventListener('keydown', onBubble); window.addEventListener('keydown', onCapture, true); }
    else { window.addEventListener('keydown', onCapture, true); window.addEventListener('keydown', onBubble); }
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    window.removeEventListener('keydown', onCapture, true);
    window.removeEventListener('keydown', onBubble);
    return { phase, capHits, bubHits };
  }
  const a = scenario(false);
  check('1 capture resumed', a.capHits === 1);
  check('2 bubble suppressed', a.bubHits === 0);
  check('3 final running', a.phase === 'RUNNING');
  const b = scenario(true);
  check('4 order-independent', b.capHits === 1 && b.bubHits === 0 && b.phase === 'RUNNING');
  panel.className = a.phase === 'RUNNING' && b.phase === 'RUNNING' ? 'running' : '';
  panel.textContent = panel.className === 'running' ? 'RUNNING' : 'PAUSED';
  for (let i = 0; i < checks.length; i++) {
    const cell = document.createElement('div');
    cell.className = 'cell ' + (checks[i][1] ? 'ok' : 'bad');
    cell.textContent = String(i + 1);
    cell.title = checks[i][0];
    cells.appendChild(cell);
  }
})();
