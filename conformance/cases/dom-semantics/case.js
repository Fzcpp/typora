// conformance case: dom-semantics
// 每条断言画一格：语义与 DOM 规范一致才出格，缺格或错位都算差异。
globalThis.__case = 'dom-semantics';
globalThis.__checks = [
  'children 只数元素',
  'childNodes 连文本节点',
  'querySelectorAll 只收元素且按文档顺序',
  'classList add/toggle/contains',
  'dataset 与 data-* 属性同一份存储',
  'closest 与 matches 走祖先链',
  'insertBefore 移动已存在的节点',
  'textContent 赋值清掉子元素'
];
(function build() {
  const host = document.getElementById('host');
  if (!host) return;
  const col = document.createElement('div');
  col.className = 'col';
  host.appendChild(col);
  const cell = (index) => {
    const box = document.createElement('div');
    box.className = 'cell c' + index;
    col.appendChild(box);
  };
  // 断言抛错或缺席都只表现为少一格，不会把整页打断。
  const test = (index, fn) => {
    try { if (fn()) cell(index); } catch (error) { return; }
  };
  const parsed = (html) => { const node = document.createElement('div'); node.innerHTML = html; return node; };
  test(0, () => parsed('<i></i>文本<b></b>').children.length === 2);
  test(1, () => parsed('<i></i>文本<b></b>').childNodes.length === 3);
  test(2, () => {
    const found = parsed('<i></i>文本<b></b>').querySelectorAll('*');
    return found.length === 2 && found[0].tagName === 'I' && found[1].tagName === 'B';
  });
  test(3, () => {
    const node = document.createElement('div');
    node.className = 'on';
    node.classList.add('extra');
    node.classList.toggle('on');
    return node.classList.contains('extra') && !node.classList.contains('on');
  });
  test(4, () => {
    const node = document.createElement('div');
    node.dataset.kind = 'probe';
    return node.getAttribute('data-kind') === 'probe';
  });
  test(5, () => {
    const tree = parsed('<section><span class="leaf"></span></section>');
    const leaf = tree.querySelector('.leaf');
    return leaf.closest('section') === tree.firstChild && leaf.matches('section .leaf');
  });
  test(6, () => {
    const list = parsed('<b></b><i></i>');
    list.insertBefore(list.lastChild, list.firstChild);
    return list.firstElementChild.tagName === 'I' && list.children.length === 2;
  });
  test(7, () => {
    const tree = parsed('<p class="p">a<b></b></p>');
    const p = tree.querySelector('.p');
    p.textContent = 'b';
    // 只检查 textContent 是否把子元素换成一个文本节点；children 是否只含元素
    // 由第 1 条断言负责，这里不重复踩同一个坑。
    return p.textContent === 'b' && p.childNodes.length === 1;
  });
})();
