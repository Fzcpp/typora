// conformance case: document-delegation (patrol U-02)
// 委托冒泡：子元素 click 应冒泡到 document 与 window 的委托监听（[data-close] 模式）。
globalThis.__case = 'document-delegation';
(function run() {
  const cells = document.getElementById('cells');
  const leaf = document.getElementById('leaf');
  const host = document.getElementById('host');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  let docHit = null;
  const onDoc = (e) => { docHit = e.target && e.target.id; };
  document.addEventListener('click', onDoc);
  leaf.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  document.removeEventListener('click', onDoc);
  check('1 document delegation', docHit === 'leaf');
  let winHit = null;
  const onWin = (e) => { winHit = e.target && e.target.id; };
  window.addEventListener('click', onWin);
  leaf.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  window.removeEventListener('click', onWin);
  check('2 window delegation', winHit === 'leaf');
  let hostHit = 0;
  const onHost = () => { hostHit++; };
  host.addEventListener('click', onHost);
  leaf.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  host.removeEventListener('click', onHost);
  check('3 host bubble (control)', hostHit === 1);
  for (let i = 0; i < checks.length; i++) { const [name, pass] = checks[i]; const cell = document.createElement('div'); cell.className = 'cell ' + (pass ? 'ok' : 'bad'); cell.textContent = String(i + 1); cell.title = name; cells.appendChild(cell); }
})();
