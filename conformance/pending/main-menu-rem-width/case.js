// conformance case: main-menu-rem-width (#182)
// 1 = menu width follows min(25rem,100%) of title-col (wide) / 100% (narrow)
// 2 = menu centered by title-col justify-content (y shifts with height)
// 3 = six items stack in one column (total height sane)
// 4 = primary item taller than normal item
// 5 = menu inside viewport (right edge <= vw)
globalThis.__case = 'main-menu-rem-width';
(function run() {
  const cells = document.getElementById('cells');
  const col = document.getElementById('title-col');
  const menu = document.getElementById('main-menu');
  const play = document.getElementById('mi-play');
  const quick = document.getElementById('mi-quick');
  const checks = [];
  const check = (n, p) => checks.push([n, !!p]);
  const vw = window.innerWidth || document.documentElement.clientWidth || 390;
  const vh = window.innerHeight || document.documentElement.clientHeight || 844;
  const cr = col.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  const pr = play.getBoundingClientRect();
  const qr = quick.getBoundingClientRect();
  const wide = vw > 480;
  const expectW = wide ? Math.min(25 * (vh >= 900 ? 14.4 : 13.504), cr.width) : cr.width;
  check('1 menu rem width', Math.abs(mr.width - expectW) < 4);
  check('2 menu vertically centered', mr.top >= cr.top && mr.bottom <= cr.bottom + 1 && mr.top > vh * 0.25 && mr.top < vh * 0.7);
  check('3 six items stack', menu.children.length === 6 && mr.height > pr.height * 4);
  check('4 primary taller', pr.height > qr.height + 4);
  check('5 menu inside viewport', mr.right <= vw + 1 && mr.left >= 0);
  for (let i = 0; i < checks.length; i++) { const c = document.createElement('div'); c.className = 'cell ' + (checks[i][1] ? 'ok' : 'bad'); c.textContent = String(i + 1); c.title = checks[i][0]; cells.appendChild(c); }
})();
