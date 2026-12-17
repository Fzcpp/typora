// conformance case: element-client-rects (#178 PAT-36 follow-up)
// Caller chain (boxhead core.js): document.contains(opener) &&
// opener.getClientRects().length. 1 = length 1 for a visible element,
// 2 = first rect matches getBoundingClientRect,
// 3 = detached element returns empty, 4 = hidden returns empty.
globalThis.__case = 'element-client-rects';
(function run() {
  const cells = document.getElementById('cells');
  const opener = document.getElementById('opener');
  const leaf = document.getElementById('leaf');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  let threw = false; let list = null;
  try { list = opener.getClientRects ? opener.getClientRects() : null; } catch (e) { threw = true; }
  check('1 visible length 1', !threw && !!list && list.length === 1);
  let rectOk = false;
  try { const a = opener.getBoundingClientRect(); const f = list && list[0]; rectOk = !!f && Math.abs(f.left-a.left)<1 && Math.abs(f.top-a.top)<1 && Math.abs(f.width-a.width)<1 && Math.abs(f.height-a.height)<1; } catch (e) { threw = true; }
  check('2 rect matches bounds', rectOk);
  let detachedLen = null;
  try { const tmp = document.createElement('div'); const l = tmp.getClientRects ? tmp.getClientRects() : null; detachedLen = l ? l.length : null; } catch (e) { threw = true; }
  check('3 detached empty', detachedLen === 0);
  let hiddenLen = null;
  try { leaf.style.display = 'none'; const l = leaf.getClientRects ? leaf.getClientRects() : null; hiddenLen = l ? l.length : null; leaf.style.display = ''; } catch (e) { threw = true; }
  check('4 hidden empty no throw', hiddenLen === 0 && !threw);
  for (let i = 0; i < checks.length; i++) { const cell = document.createElement('div'); cell.className = 'cell ' + (checks[i][1] ? 'ok' : 'bad'); cell.textContent = String(i + 1); cell.title = checks[i][0]; cells.appendChild(cell); }
})();
