// conformance case: escape-immediate-stop (#173 PAT-35)
// Two Escape handlers on the same target (document): the first resumes
// and calls stopImmediatePropagation; the second must never run.
// 1 = first handler ran (resume), 2 = second handler suppressed,
// 3 = panel ends RUNNING (resume not undone), 4 = plain-object event form
// (platform dispatch literal) also honors immediate stop.
globalThis.__case = 'escape-immediate-stop';
(function run() {
  const cells = document.getElementById('cells');
  const panel = document.getElementById('panel');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  let firstRan = 0;
  let secondRan = 0;
  const onFirst = (e) => {
    if (e.key !== 'Escape') return;
    firstRan++;
    panel.className = 'running';
    panel.textContent = 'RUNNING';
    e.stopImmediatePropagation();
  };
  const onSecond = (e) => {
    if (e.key !== 'Escape') return;
    secondRan++;
    panel.className = 'paused';
    panel.textContent = 'PAUSED';
  };
  document.addEventListener('keydown', onFirst);
  document.addEventListener('keydown', onSecond);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  document.removeEventListener('keydown', onFirst);
  document.removeEventListener('keydown', onSecond);
  check('1 first resumed', firstRan === 1);
  check('2 second suppressed', secondRan === 0);
  check('3 panel running', panel.className === 'running');
  // 4: platform form -- plain object literal dispatched on document.
  panel.className = 'paused';
  panel.textContent = 'PAUSED';
  firstRan = 0; secondRan = 0;
  document.addEventListener('keydown', onFirst);
  document.addEventListener('keydown', onSecond);
  const plainEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
  Object.defineProperty(plainEv, 'stopImmediatePropagation', { value: function () { this.propagationStopped = true; } });
  document.dispatchEvent(plainEv);
  document.removeEventListener('keydown', onFirst);
  document.removeEventListener('keydown', onSecond);
  check('4 plain-object suppressed', secondRan === 0 && panel.className === 'running');
  for (let i = 0; i < checks.length; i++) {
    const cell = document.createElement('div');
    cell.className = 'cell ' + (checks[i][1] ? 'ok' : 'bad');
    cell.textContent = String(i + 1);
    cell.title = checks[i][0];
    cells.appendChild(cell);
  }
})();
