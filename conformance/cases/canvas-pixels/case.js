// conformance case: canvas-pixels
// 像素级接口：getImageData 读回、putImageData 写回、createImageData、ImageData 构造、
// toDataURL。游戏用它做像素级碰撞与取色，读回来的通道顺序/alpha 必须一致。
globalThis.__case = 'canvas-pixels';
(function run() {
  const cells = document.getElementById('cells');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);

  const sheet = document.getElementById('sheet');
  const ctx = sheet.getContext('2d');

  // 四分色 + 一个半透明块，读回的值就是参考。
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(0, 0, 40, 40);
  ctx.fillStyle = '#00ff00';
  ctx.fillRect(40, 0, 40, 40);
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(0, 40, 40, 40);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(40, 40, 40, 40);
  ctx.fillStyle = 'rgba(255, 0, 255, 0.5)';
  ctx.fillRect(80, 0, 40, 40);

  const read = ctx.getImageData(20, 20, 1, 1).data;
  check('1 getImageData', read[0] === 255 && read[1] === 0 && read[2] === 0 && read[3] === 255);

  const block = ctx.getImageData(0, 0, 80, 80);
  check('2 imagedata', block.width === 80 && block.height === 80 && block.data.length === 80 * 80 * 4);
  ctx.putImageData(block, 120, 60);
  const moved = ctx.getImageData(140, 80, 1, 1).data;
  check('3 putImageData', moved[0] === 255 && moved[1] === 0 && moved[2] === 0 && moved[3] === 255);

  const tile = ctx.createImageData(8, 8);
  for (let index = 0; index < tile.data.length; index += 4) {
    tile.data[index] = 40;
    tile.data[index + 1] = 200;
    tile.data[index + 2] = 120;
    tile.data[index + 3] = 255;
  }
  ctx.putImageData(tile, 150, 0);
  const tileRead = ctx.getImageData(152, 2, 1, 1).data;
  check('4 createImageData', tileRead[0] === 40 && tileRead[1] === 200 && tileRead[2] === 120);

  const url = sheet.toDataURL('image/png');
  check('5 toDataURL', typeof url === 'string' && url.indexOf('data:image/png;base64,') === 0 && url.length > 100);

  try {
    const direct = new ImageData(new Uint8ClampedArray(4 * 4 * 4), 4, 4);
    check('6 ImageData', direct.width === 4 && direct.height === 4 && direct.data.length === 64);
  } catch (error) {
    check('6 ImageData', false);
  }

  for (let index = 0; index < checks.length; index++) {
    const [name, pass] = checks[index];
    const cell = document.createElement('div');
    cell.className = 'cell ' + (pass ? 'ok' : 'bad');
    cell.textContent = String(index + 1);
    cell.title = name;
    cells.appendChild(cell);
  }
})();
