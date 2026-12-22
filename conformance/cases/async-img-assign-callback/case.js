// conformance case: async-img-assign-callback (#189 pending, 三格形态)
// A 格：静态 HTML 直写 data URL 的 img（index.html 内，脚本不写）。
// B 格：运行时脚本赋值同一 data URL 到新 img.src（脚本直赋值）。
// C 格：赋值登记在 DOMContentLoaded 处理器内（games/boxhead ui/menu.js:37 同款模式）。
// 三格以绘制面（paint/blob 门）与盒尺寸判定，另附格子断言（属性已写、图片已解码）。
// 真实面：Boxhead 缩略图三处 await 后赋值（menu.js:47,65、hud.js:68）在 Typora 臂从未触发
//（876c22a 三时点实测，probe-boxhead-cluesB-oneneedle.md）；C 格考 DOMContentLoaded 时序面。
// 准入：浏览器构建页同口径实测为准（README 分层证据），harness 双门仅子集参考——
// runtime/conformance 管线在原生 DOM 上采样、从不经 shim 生命周期，DOMContentLoaded 在原生页必触发，
// harness 恒绿无牙、不得冒称真实页通过（对照 #188 同类教训）。
globalThis.__case = 'async-img-assign-callback';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;

  function makeSource() {
    const c = document.createElement('canvas');
    c.width = 40; c.height = 40;
    const x = c.getContext('2d');
    x.fillStyle = '#ff9f43'; x.fillRect(0, 0, 20, 20);
    x.fillStyle = '#2d6cdf'; x.fillRect(20, 0, 20, 20);
    x.fillStyle = '#2fbf71'; x.fillRect(0, 20, 20, 20);
    x.fillStyle = '#b18cff'; x.fillRect(20, 20, 20, 20);
    x.fillStyle = '#0b0f14'; x.fillRect(18, 18, 4, 4);
    return c.toDataURL('image/png');
  }

  function cell(name, pass) {
    const el = document.createElement('div');
    el.className = 'cell ' + (pass ? 'ok' : 'bad');
    el.title = name;
    cells.appendChild(el);
  }

  const url = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAYAAACM/rhtAAAAuklEQVR4AezSsQ2DMBAF0BN1hnCRNlGaTMAcbEDBAnTsQYFEzSosAAMwhJGL0/X3r7DER/qym4/Oz27y3ObIfPozR6aRyj8OiF4QBSmICqB9vkEKogJon2+QgqgA2ucbrEbwNexScix/KUEH0379V/xLX4mInljXKSWJSP2CemJ0fW+dlKzjJSXo/7T/HEE9cfQaJBg9lv2PA5qFb0dBn5u1KGgWvh0FfW7WoqBZ+HYU9LlZi4Jm4dvdAAAA//8HL7GaAAAABklEQVQDAM3AjkUAXMsvAAAAAElFTkSuQmCC';

  // B 格：脚本直赋值（同步定帧）。
  const imgB = document.createElement('img');
  imgB.className = 'shot-img';
  imgB.src = url;
  document.getElementById('shot-b').appendChild(imgB);

  // C 格：赋值登记在 DOMContentLoaded 处理器内（menu.js:37 同款）。
  const imgC = document.createElement('img');
  imgC.className = 'shot-img';
  document.getElementById('shot-c').appendChild(imgC);
  let cFired = false;
  document.addEventListener('DOMContentLoaded', function () {
    cFired = true;
    imgC.src = url;
  });

  // A 格 img 由静态 HTML 直写，脚本只读回其状态。
  const imgA = document.querySelector('#shot-a img');

  let decodeDone = false;
  function paintCells() {
    if (decodeDone) return;
    decodeDone = true;
    cell('A static-src',
      !!imgA && imgA.getAttribute('src') === url && imgA.complete === true && imgA.naturalWidth === 40);
    cell('B direct-assign',
      imgB.getAttribute('src') === url && imgB.complete === true && imgB.naturalWidth === 40);
    cell('C domcontentloaded',
      cFired && imgC.getAttribute('src') === url && imgC.complete === true && imgC.naturalWidth === 40);
  }
  // 以 decode() 全成为准定格（属性同步写；解码成后 complete/natural 读回面与原生对齐）。
  // 超时兜底 1500ms 仍置格（构建页 shim 无 decode 时由超时复核，格子据实红）。
  Promise.allSettled([
    imgA && imgA.decode ? imgA.decode() : Promise.resolve(),
    imgB.decode ? imgB.decode() : Promise.resolve(),
    imgC.decode ? imgC.decode() : Promise.resolve()
  ]).then(paintCells, paintCells);
  setTimeout(paintCells, 1500);  
})();
