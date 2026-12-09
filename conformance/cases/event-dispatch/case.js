// conformance case: event-dispatch
// 事件语义：构造器参数、冒泡与 currentTarget、stopPropagation、preventDefault、
// once、removeEventListener、非冒泡事件、CustomEvent.detail。
globalThis.__case = 'event-dispatch';
(function run() {
  const cells = document.getElementById('cells');
  const stage = document.getElementById('stage');
  const host = document.getElementById('host');
  const leaf = document.getElementById('leaf');
  const other = document.getElementById('other');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);

  // 1. MouseEvent 构造参数与 target。
  let seen = null;
  const onLeaf = (event) => { seen = event; };
  leaf.addEventListener('click', onLeaf);
  const click = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 12, clientY: 34 });
  leaf.dispatchEvent(click);
  check('1 MouseEvent', !!seen && seen.target === leaf && seen.clientX === 12 && seen.clientY === 34
    && seen.type === 'click' && seen.bubbles === true);
  leaf.removeEventListener('click', onLeaf);

  // 2. 冒泡按 leaf → host → stage 的顺序，各一次。
  const phases = [];
  const onHost = (event) => phases.push(event.currentTarget);
  const onStage = (event) => phases.push(event.currentTarget);
  host.addEventListener('click', onHost);
  stage.addEventListener('click', onStage);
  leaf.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  check('2 bubbles', phases.length === 2 && phases[0] === host && phases[1] === stage);

  // 3. target 始终是触发元素，currentTarget 逐层变化。
  const targetPhases = [];
  const onLeafTarget = (event) => targetPhases.push(event.target === leaf && event.currentTarget === leaf);
  leaf.addEventListener('click', onLeafTarget);
  leaf.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  leaf.removeEventListener('click', onLeafTarget);
  host.removeEventListener('click', onHost);
  stage.removeEventListener('click', onStage);
  check('3 target', targetPhases.length === 1 && targetPhases[0] === true);

  // 4. stopPropagation 只打断冒泡。
  let hostHits = 0;
  const onStopHost = () => { hostHits++; };
  const onStopLeaf = (event) => { event.stopPropagation(); };
  host.addEventListener('click', onStopHost);
  leaf.addEventListener('click', onStopLeaf);
  leaf.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  leaf.removeEventListener('click', onStopLeaf);
  host.removeEventListener('click', onStopHost);
  check('4 stopPropagation', hostHits === 0);

  // 5. preventDefault：dispatchEvent 返回 false，事件对象记 defaultPrevented。
  const onCancel = (event) => { event.preventDefault(); };
  leaf.addEventListener('submit', onCancel);
  const submit = new Event('submit', { bubbles: true, cancelable: true });
  const notCancelled = leaf.dispatchEvent(submit);
  leaf.removeEventListener('submit', onCancel);
  check('5 preventDefault', notCancelled === false && submit.defaultPrevented === true);

  // 6. once 只触发一次。
  let onceHits = 0;
  const onOnce = () => { onceHits++; };
  other.addEventListener('tap', onOnce, { once: true });
  other.dispatchEvent(new Event('tap'));
  other.dispatchEvent(new Event('tap'));
  check('6 once', onceHits === 1);

  // 7. removeEventListener 生效。
  let removedHits = 0;
  const onRemoved = () => { removedHits++; };
  other.addEventListener('press', onRemoved);
  other.removeEventListener('press', onRemoved);
  other.dispatchEvent(new Event('press'));
  check('7 remove', removedHits === 0);

  // 8. 非冒泡事件不上浮 + CustomEvent.detail。
  let parentHits = 0;
  const onParent = () => { parentHits++; };
  let detail = null;
  const onDetail = (event) => { detail = event.detail; };
  stage.addEventListener('ping', onParent);
  leaf.addEventListener('ping', onDetail);
  leaf.dispatchEvent(new CustomEvent('ping', { detail: 7 }));
  stage.removeEventListener('ping', onParent);
  leaf.removeEventListener('ping', onDetail);
  check('8 detail', parentHits === 0 && detail === 7);

  for (let index = 0; index < checks.length; index++) {
    const [name, pass] = checks[index];
    const cell = document.createElement('div');
    cell.className = 'cell ' + (pass ? 'ok' : 'bad');
    cell.textContent = String(index + 1);
    cell.title = name;
    cells.appendChild(cell);
  }
})();
