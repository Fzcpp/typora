// conformance case: pointer-charge-release (#167 PAT-32)
// Minimal crossy-road charge chain: pointerdown begins charge (HUD shown),
// pointerup with matching pointerId commits a hop + clears HUD,
// pointercancel cancels without hop. Three cells assert the chain.
globalThis.__case = 'pointer-charge-release';
(function run() {
  const cells = document.getElementById('cells');
  const pad = document.getElementById('pad');
  const hud = document.getElementById('hud');
  const track = document.getElementById('track');
  const NSLOTS = 5;
  let pos = 0;
  let charge = null;
  for (let i = 0; i < NSLOTS; i++) {
    const s = document.createElement('div');
    s.className = 'slot' + (i === 0 ? ' on' : '');
    track.appendChild(s);
  }
  const slots = Array.from(track.children);
  function render() {
    slots.forEach((s, i) => s.classList.toggle('on', i === pos));
    pad.classList.toggle('charging', !!charge);
    pad.textContent = charge ? 'CHARGING' : 'HOLD';
  }
  pad.addEventListener('pointerdown', (e) => {
    if (charge) return;
    charge = { pointerId: e.pointerId, x: e.clientX || 0, y: e.clientY || 0 };
    try { pad.setPointerCapture(e.pointerId); } catch (err) {}
    hud.hidden = false;
    render();
  });
  pad.addEventListener('pointerup', (e) => {
    if (!charge || e.pointerId !== charge.pointerId) return;
    charge = null;
    hud.hidden = true;
    if (pos < NSLOTS - 1) pos++;
    render();
  });
  pad.addEventListener('pointercancel', (e) => {
    if (!charge || e.pointerId !== charge.pointerId) return;
    charge = null;
    hud.hidden = true;
    render();
  });
  function fire(type, id) {
    const ev = new PointerEvent(type, { bubbles: true, pointerId: id, clientX: 40, clientY: 40 });
    pad.dispatchEvent(ev);
  }
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);
  // 1: down -> up same id hops once and clears HUD.
  fire('pointerdown', 7);
  const midHud = !hud.hidden;
  fire('pointerup', 7);
  check('1 down-up hop', pos === 1 && midHud && hud.hidden);
  // 2: down -> cancel same id: no hop, HUD cleared.
  fire('pointerdown', 7);
  fire('pointercancel', 7);
  check('2 down-cancel nohop', pos === 1 && hud.hidden);
  // 3: down -> up different id: no hop (mismatch guard), charge still open.
  // NOTE: cell 3 pins the guard as DESIGNED (mismatch must not hop);
  // crossy relies on exactly this guard, so a fix must keep it green.
  fire('pointerdown', 7);
  fire('pointerup', 99);
  check('3 mismatch nohop', pos === 1);
  // 3b: cleanup with matching up.
  fire('pointerup', 7);
  const posAfterCleanup = pos;
  check('3b cleanup hop', posAfterCleanup === 2 && hud.hidden);
  // 4: plain-object events without pointerId (platform dispatch form:
  // events.js builds {type, clientX, clientY, button, bubbles} literals).
  // A game keying on pointerId sees undefined on BOTH down and up, which
  // accidentally MATCHES (undefined === undefined) and hops -- but a game
  // that stores a numeric id from a real PointerEvent never matches.
  // The crossy chain stamps charge.pointerId from the down event; with
  // platform literals that stamp is undefined, so up/cancel pass by
  // accident. The gap bites when capture/id routing matters (multi-
  // pointer, or up landing on a different target than down).
  const plainDown = new PointerEvent('pointerdown', { bubbles: true, clientX: 40, clientY: 40 });
  Object.defineProperty(plainDown, 'pointerId', { value: undefined });
  pad.dispatchEvent(plainDown);
  const stamped = charge ? charge.pointerId : 'null-charge';
  const plainUp = new PointerEvent('pointerup', { bubbles: true, clientX: 40, clientY: 40 });
  Object.defineProperty(plainUp, 'pointerId', { value: undefined });
  pad.dispatchEvent(plainUp);
  check('4 plain-object chain', pos === 3 && hud.hidden && stamped === undefined);
  for (let i = 0; i < checks.length; i++) {
    const [name, pass] = checks[i];
    const cell = document.createElement('div');
    cell.className = 'cell ' + (pass ? 'ok' : 'bad');
    cell.textContent = String(i + 1);
    cell.title = name;
    cells.appendChild(cell);
  }
  render();
})();
