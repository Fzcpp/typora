// conformance case: storage-api
// Web Storage 的字符串语义：缺 key 返回 null，写入按字符串存，length 与 key()
// 跟随增删。random-dice 曾因为 getItem 返回空串把存档判成损坏。
globalThis.__case = 'storage-api';
globalThis.__checks = [
  '缺失的 key 返回 null',
  '写入后读回同一个字符串',
  'JSON 存档能存取往返',
  'removeItem 之后回到 null',
  '数字写入被转成字符串',
  'length 跟随增删',
  'clear 清空全部',
  'sessionStorage 与 localStorage 互不干扰'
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
  const test = (index, fn) => {
    try { if (fn()) cell(index); } catch (error) { return; }
  };
  const store = window.localStorage;
  try { store.clear(); } catch (error) { return; }
  test(0, () => store.getItem('missing') === null);
  test(1, () => { store.setItem('k', 'v'); return store.getItem('k') === 'v'; });
  test(2, () => {
    store.setItem('save', JSON.stringify({ level: 3, score: 120 }));
    return JSON.parse(store.getItem('save')).level === 3;
  });
  test(3, () => { store.removeItem('k'); return store.getItem('k') === null; });
  test(4, () => { store.setItem('num', 1); return store.getItem('num') === '1'; });
  test(5, () => {
    store.clear();
    store.setItem('a', '1');
    store.setItem('b', '2');
    return store.length === 2 && store.key(0) === 'a' && store.key(1) === 'b';
  });
  test(6, () => { store.clear(); return store.length === 0; });
  test(7, () => {
    window.sessionStorage.setItem('s', '1');
    return window.sessionStorage.getItem('s') === '1' && store.getItem('s') === null;
  });
})();
