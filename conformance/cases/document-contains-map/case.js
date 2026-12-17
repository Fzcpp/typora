// conformance case: document-contains-map (#174 PAT-36)
// document.contains must return a boolean (attached=true, detached=false,
// null=false) without throwing. 1 = attached true, 2 = detached false,
// 3 = null false, 4 = no throw (error captured separately).
globalThis.__case = 'document-contains-map';
(function run() {
  const cells = document.getElementById('cells');
  const leaf = document.getElementById('leaf');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  let threw = false;
  let r1, r2, r3;
  try { r1 = document.contains(leaf); } catch (e) { threw = true; }
  try {
    const tmp = document.createElement('div');
    r2 = document.contains(tmp);
  } catch (e) { threw = true; }
  try { r3 = document.contains(null); } catch (e) { threw = true; }
  check('1 attached true', r1 === true);
  check('2 detached false', r2 === false);
  check('3 null false', r3 === false);
  check('4 no throw', !threw);
  for (let i = 0; i < checks.length; i++) {
    const cell = document.createElement('div');
    cell.className = 'cell ' + (checks[i][1] ? 'ok' : 'bad');
    cell.textContent = String(i + 1);
    cell.title = checks[i][0];
    cells.appendChild(cell);
  }
})();
