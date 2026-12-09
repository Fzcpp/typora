// conformance case: dom-runtime
globalThis.__case = 'dom-runtime';
(function build() {
  const host = document.getElementById('host');
  if (!host) return;
  // innerHTML on a runtime node
  const card = document.createElement('div');
  card.className = 'card';
  card.innerHTML = '<i class="icon">a</i><span class="label">运行时构建</span>';
  host.appendChild(card);
  // insertAdjacentElement after it
  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = '渐变标题';
  card.insertAdjacentElement('afterend', title);
  // insertAdjacentHTML before the card
  const badge = document.createElement('div');
  badge.className = 'card';
  badge.textContent = '前一张卡';
  title.insertAdjacentElement('afterend', badge);
  // a color-mix background on a button, then a replaceWith swap
  const button = document.createElement('button');
  button.className = 'btn';
  button.textContent = '开始';
  badge.after(button);
  const swap = document.createElement('span');
  swap.className = 'label';
  swap.textContent = '换掉';
  button.replaceWith(Object.assign(document.createElement('button'), { className: 'btn', textContent: '开始' }));
  host.appendChild(swap);
})();
