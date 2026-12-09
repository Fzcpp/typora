// conformance case: image-object-fit
// <img> 的加载与 object-fit：源图用 toDataURL 现场生成，两侧拿到同一份 PNG 字节。
// fill 拉伸、contain 留边、cover 裁切三种都必须和原版逐像素一致。
globalThis.__case = 'image-object-fit';
(function run() {
  const cells = document.getElementById('cells');
  const checks = [];
  const check = (name, pass) => checks.push([name, !!pass]);

  const source = document.createElement('canvas');
  source.width = 40;
  source.height = 20;
  const sctx = source.getContext('2d');
  sctx.fillStyle = '#ff9f43';
  sctx.fillRect(0, 0, 20, 20);
  sctx.fillStyle = '#2d6cdf';
  sctx.fillRect(20, 0, 20, 20);
  sctx.fillStyle = '#2fbf71';
  sctx.fillRect(10, 6, 20, 8);

  const image = new Image();
  image.onload = () => {
    check('1 natural size', image.naturalWidth === 40 && image.naturalHeight === 20);
    check('2 complete', image.complete === true);
    const fits = ['fill', 'contain', 'cover'];
    for (let index = 0; index < fits.length; index++) {
      const holder = document.getElementById('s' + (index + 1));
      const view = document.createElement('img');
      view.src = image.src;
      view.style.objectFit = fits[index];
      holder.appendChild(view);
    }
    check('3 appended', document.querySelectorAll('.shot img').length === 3);
    paint();
  };
  image.onerror = () => {
    check('1 natural size', false);
    paint();
  };
  image.src = source.toDataURL('image/png');

  function paint() {
  for (let index = 0; index < checks.length; index++) {
      const [name, pass] = checks[index];
      const cell = document.createElement('div');
      cell.className = 'cell ' + (pass ? 'ok' : 'bad');
      cell.textContent = String(index + 1);
      cell.title = name;
      cells.appendChild(cell);
    }
  }
})();
