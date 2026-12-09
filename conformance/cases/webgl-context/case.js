// conformance case: webgl-context
globalThis.__case = 'webgl-context';
(function draw() {
  const canvas = document.getElementById('gl');
  const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
  if (!gl) return;
  // A 2D canvas standing in for a game-generated texture.
  const source = document.createElement('canvas');
  source.width = 4;
  source.height = 4;
  const sctx = source.getContext('2d');
  sctx.fillStyle = '#ffb03a';
  sctx.fillRect(0, 0, 4, 4);
  sctx.fillStyle = '#48c0e8';
  sctx.fillRect(0, 0, 2, 2);
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, 'attribute vec2 p; varying vec2 v; void main(){ v = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }');
  gl.compileShader(vs);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  // dFdx is what broke when the renderer believed it had WebGL1.
  gl.shaderSource(fs, '#version 300 es\nprecision mediump float; in vec2 v; out vec4 o; void main(){ float d = dFdx(v.x) + dFdy(v.y); o = vec4(v, 0.6 + d, 1.0); }');
  gl.compileShader(fs);
  if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) return;
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.8, -0.8, 0.8, -0.8, 0.0, 0.8]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(program, 'p');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.clearColor(0.04, 0.06, 0.08, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
})();
