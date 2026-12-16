// conformance case: keyboard-event-fields (patrol U-01)
// KeyboardEvent 字段：构造器与叶子 handler 收到的 key/code/keyCode/which。注意：平台真实按键路径（browser.js emit -> shim normalizeKeyEvent 的 {...raw} 展开）另见 README 动态复现，本静态夹具只钉构造器/派发字段。
globalThis.__case = 'keyboard-event-fields';
(function run() {
  const cells = document.getElementById('cells');
  const leaf = document.getElementById('leaf');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  const space = new KeyboardEvent('keydown', { key: ' ', code: 'Space', keyCode: 32, bubbles: true });
  check('1 ctor Space', space.key === ' ' && space.code === 'Space' && space.keyCode === 32 && space.which === 32);
  const up = new KeyboardEvent('keydown', { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, bubbles: true });
  check('2 ctor ArrowUp', up.key === 'ArrowUp' && up.code === 'ArrowUp' && up.keyCode === 38 && up.which === 38);
  let seen = null;
  const onLeaf = (e) => { seen = e; };
  leaf.addEventListener('keydown', onLeaf);
  leaf.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', keyCode: 32, bubbles: true }));
  leaf.removeEventListener('keydown', onLeaf);
  check('3 leaf handler fields', !!seen && seen.key === ' ' && seen.code === 'Space' && seen.keyCode === 32 && seen.which === 32);
  for (let i = 0; i < checks.length; i++) { const [name, pass] = checks[i]; const cell = document.createElement('div'); cell.className = 'cell ' + (pass ? 'ok' : 'bad'); cell.textContent = String(i + 1); cell.title = name; cells.appendChild(cell); }
})();
