// conformance case: img-readback-surface (#206)
// 赋值后读回面：complete/naturalWidth/currentSrc 与自然尺寸断言（与绘制面分开记录）。
// A：脚本直写同一 data URL；B：同款赋值（两路读回须一致）。源图为现场 canvas toDataURL。
globalThis.__case = 'img-readback-surface';
(function run() {
  const cells = document.getElementById('cells');
  if (!cells) return;
  function makeSource() {
    const c = document.createElement('canvas'); c.width = 40; c.height = 40;
    const x = c.getContext('2d');
    x.fillStyle = '#ff9f43'; x.fillRect(0, 0, 20, 20);
    x.fillStyle = '#2d6cdf'; x.fillRect(20, 0, 20, 20);
    x.fillStyle = '#2fbf71'; x.fillRect(0, 20, 20, 20);
    x.fillStyle = '#b18cff'; x.fillRect(20, 20, 20, 20);
    return c.toDataURL('image/png');
  }
  function paint(checks) { cells.innerHTML=''; for (const [name,pass] of checks) { const el=document.createElement('div'); el.className='cell '+(pass?'ok':'bad'); el.title=name; cells.appendChild(el); } }
  const url = makeSource();
  const imgA = document.createElement('img'); imgA.className = 'shot-img'; imgA.src = url;
  const imgB = document.createElement('img'); imgB.className = 'shot-img'; imgB.src = url;
  document.getElementById('shot-a').appendChild(imgA);
  document.getElementById('shot-b').appendChild(imgB);
  let done = 0;
  function settle() {
    done += 1; if (done < 2) return;
    paint([
      ['readback-a', imgA.complete === true && imgA.naturalWidth === 40 && imgA.currentSrc === url],
      ['readback-b', imgB.complete === true && imgB.naturalWidth === 40 && imgB.currentSrc === url],
      ['natural-eq', imgA.naturalWidth === imgB.naturalWidth && imgA.naturalHeight === 40]
    ]);
  }
  imgA.onload = settle; imgA.onerror = settle;
  imgB.onload = settle; imgB.onerror = settle;
})();
