(function(){
  var q = new URLSearchParams(location.search);
  if (q.get('backdrop') !== '0') document.body.classList.add('backdrop-on');
  var cv = document.getElementById('bg');
  var g = cv.getContext('2d');
  var t0 = performance.now();
  function tick(now){
    var t = (now - t0) / 1000;
    g.fillStyle = '#111827'; g.fillRect(0,0,cv.width,cv.height);
    for (var i=0;i<6;i++){
      var x = (t*40 + i*140) % (cv.width+120) - 60;
      var y = 80 + i*110 + Math.sin(t*0.7+i)*18;
      g.fillStyle = i%2 ? '#2fbf71' : '#2d6cdf';
      g.fillRect(x,y,70,34);
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
})();
