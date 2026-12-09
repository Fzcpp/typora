// conformance case: dom-api
// DOM 接口语义：classList、dataset、属性、textContent/innerHTML、插入与克隆、
// 选择器。每条断言画成一格：绿=通过，红=不通过，像素差就是判定。
globalThis.__case = 'dom-api';
(function run() {
  const host = document.getElementById('cells');
  const target = document.getElementById('target');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);

  // 1. classList：增删、强制 toggle、replace、长度。
  target.classList.add('a', 'b');
  target.classList.remove('b');
  target.classList.toggle('c', true);
  target.classList.toggle('a', false);
  target.classList.replace('c', 'd');
  check('1 classList', target.classList.length === 1 && target.classList.contains('d') && !target.classList.contains('a'));

  // 2. dataset 写入映射到 data-* 属性。
  target.dataset.zone = 'north';
  check('2 dataset-set', target.getAttribute('data-zone') === 'north');

  // 3. 属性写回 dataset（驼峰 ← 连字符）。
  target.setAttribute('data-level', '3');
  check('3 dataset-read', target.dataset.level === '3');

  // 4. 属性枚举、hasAttribute、toggleAttribute。
  const names = target.getAttributeNames();
  target.toggleAttribute('hidden', true);
  check('4 attributes', names.indexOf('data-zone') >= 0 && names.indexOf('data-level') >= 0
    && target.hasAttribute('hidden') && !target.hasAttribute('data-missing'));

  // 5. textContent 替换子节点（不是解析 HTML）。
  const textHost = document.createElement('div');
  textHost.innerHTML = '<b>旧</b>';
  textHost.textContent = '<b>新</b>';
  check('5 textContent', textHost.children.length === 0 && textHost.textContent === '<b>新</b>');

  // 6. innerHTML 解析出元素与文字。
  const htmlHost = document.createElement('div');
  htmlHost.innerHTML = '<span class="p">7</span>';
  check('6 innerHTML', htmlHost.children.length === 1 && htmlHost.textContent === '7'
    && htmlHost.firstElementChild.className === 'p');

  // 7. insertAdjacentHTML / insertBefore / removeChild / replaceChildren 的顺序。
  const list = document.createElement('div');
  list.innerHTML = '<i>a</i>';
  list.insertAdjacentHTML('beforeend', '<i>b</i>');
  const first = document.createElement('i');
  first.textContent = 'z';
  list.insertBefore(first, list.firstElementChild);
  list.removeChild(list.lastElementChild);
  check('7 nodes', list.children.length === 2 && list.textContent === 'zab');

  // 8. cloneNode(true) 深拷贝 + 选择器命中。
  const source = document.createElement('div');
  source.className = 'card';
  source.dataset.kind = 'card';
  source.innerHTML = '<em>8</em>';
  const copy = source.cloneNode(true);
  const copyHost = document.createElement('div');
  copyHost.appendChild(copy);
  check('8 clone', copyHost.querySelector('[data-kind]') === copy
    && copy.textContent === '8' && copy.firstElementChild.tagName === 'EM');

  for (let index = 0; index < checks.length; index++) {
    const [name, pass] = checks[index];
    const cell = document.createElement('div');
    cell.className = 'cell ' + (pass ? 'ok' : 'bad');
    cell.textContent = String(index + 1);
    cell.title = name;
    host.appendChild(cell);
  }
})();
