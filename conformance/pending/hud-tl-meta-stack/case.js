// conformance case: hud-tl-meta-stack (#181)
// 1 = plate height stacks lbl+score+meta (no row collapse)
// 2 = meta row top below score bottom (stack order)
// 3 = kills/time on same baseline row (y equal, side by side)
// 4 = pl-top baseline align (name/tag offset below hp top)
// 5 = pl card height follows baseline stack (not max-height)
globalThis.__case = 'hud-tl-meta-stack';
(function run() {
  const cells = document.getElementById('cells');
  const plate = document.getElementById('hud-tl');
  const score = document.getElementById('h-score');
  const meta = document.getElementById('tl-meta');
  const kills = document.getElementById('h-kills');
  const time = document.getElementById('h-time');
  const p1 = document.getElementById('h-p1');
  const plTop = document.getElementById('pl-top');
  const checks = [];
  const check = (n, p) => checks.push([n, !!p]);
  const pr = plate.getBoundingClientRect();
  const sr = score.getBoundingClientRect();
  const mr = meta.getBoundingClientRect();
  const kr = kills.getBoundingClientRect();
  const tr = time.getBoundingClientRect();
  const p1r = p1.getBoundingClientRect();
  const ptr = plTop.getBoundingClientRect();
  const tag = plTop.querySelector('.pl-tag');
  const name = plTop.querySelector('.pl-name');
  const hp = plTop.querySelector('.pl-hp');
  const tgr = tag.getBoundingClientRect();
  const nmr = name.getBoundingClientRect();
  const hpr = hp.getBoundingClientRect();
  check('1 plate stacks three rows', pr.height > sr.height + mr.height);
  check('2 meta below score', mr.top >= sr.bottom - 1);
  check('3 kills/time same row', Math.abs(kr.top - tr.top) < 1 && tr.left >= kr.right - 1);
  check('4 pl-top baseline offsets', tgr.top > hpr.top + 1 && nmr.top > hpr.top + 0.5 && ptr.height > hpr.height + 1);
  check('5 pl height follows stack', p1r.height > ptr.height + 20 && p1r.height < ptr.height + 60);
  for (let i = 0; i < checks.length; i++) { const c = document.createElement('div'); c.className = 'cell ' + (checks[i][1] ? 'ok' : 'bad'); c.textContent = String(i + 1); c.title = checks[i][0]; cells.appendChild(c); }
})();
