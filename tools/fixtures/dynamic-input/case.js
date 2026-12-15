globalThis.__case = 'dynamic-input';
const result = document.getElementById('result');
function mark(id) {
  const node = document.getElementById(id);
  if (node) node.classList.add('clicked');
  if (result) result.textContent = id;
}
for (const id of ['paint-top', 'dom-later', 'pe-under', 'pe-top', 'clip-under', 'clip-child', 'hide-under', 'hide-over', 'stamp-box']) {
  const node = document.getElementById(id);
  if (node) node.addEventListener('click', () => mark(id));
}
const stamp = document.getElementById('stamp-box');
if (stamp) stamp.addEventListener('click', () => stamp.classList.add('stamp'));
const onProp = document.getElementById('on-prop');
if (onProp) onProp.onclick = () => mark('on-prop');
