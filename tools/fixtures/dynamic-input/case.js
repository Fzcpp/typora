globalThis.__case = 'dynamic-input';
const result = document.getElementById('result');
function mark(id) {
  const node = document.getElementById(id);
  if (node) node.classList.add('clicked');
  if (result) result.textContent = id;
}
for (const id of ['paint-top', 'dom-later', 'pe-under', 'pe-top', 'clip-under', 'clip-child']) {
  const node = document.getElementById(id);
  if (node) node.addEventListener('click', () => mark(id));
}
const onProp = document.getElementById('on-prop');
if (onProp) onProp.onclick = () => mark('on-prop');
