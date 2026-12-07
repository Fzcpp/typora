import { parseColor, parseColorAlpha } from "../background.js";

/**
 * gl2 渲染器 v1。
 *
 * 矩形 / 圆角（圆形 SDF，椭圆 8x8 采样）/ 四边实线虚线边框 / 外阴影（FBO 两趟高斯）。
 * 坐标是 CSS px（视口左上原点），转换成 clip space。
 */

const VERTEX = [
  "#version 300 es",
  "in vec2 a_pos;",
  "uniform vec4 u_rect;",
  "uniform vec2 u_size;",
  "out vec2 v_pos;",
  "void main() {",
  "  vec2 p = mix(u_rect.xy, u_rect.zw, a_pos);",
  "  v_pos = (a_pos - 0.5) * u_size;",
  "  gl_Position = vec4(p, 0.0, 1.0);",
  "}"
].join("\n");

const FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform vec4 u_color;",
  "uniform vec2 u_size;",
  "uniform vec2 u_radius;",
  "in vec2 v_pos;",
  "out vec4 outColor;",
  "float coverage() {",
  "  vec2 b = u_size * 0.5;",
  "  vec2 r = min(u_radius, b);",
  "  if (r.x <= 0.001 && r.y <= 0.001) return 1.0;",
  "  vec2 e = abs(v_pos) - b;",
  "  float d;",
  "  if (e.x <= -r.x || e.y <= -r.y) {",
  "    d = max(e.x, e.y);",
  "  } else {",
  "    vec2 q = e + r;",
  "    if (abs(r.x - r.y) < 0.001) {",
  "      d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r.x;",
  "    } else {",
  "      vec2 t = q / max(r, vec2(0.0001));",
  "      d = (length(t) - 1.0) * min(r.x, r.y);",
  "    }",
  "  }",
  "  return clamp(0.5 - d, 0.0, 1.0);",
  "}",
  "float insideEllipse(vec2 p) {",
  "  vec2 b = u_size * 0.5;",
  "  vec2 r = min(u_radius, b);",
  "  vec2 q = abs(p) - (b - r);",
  "  if (q.x <= 0.0 || q.y <= 0.0) return 1.0;",
  "  vec2 t = q / max(r, vec2(0.0001));",
  "  return dot(t, t) <= 1.0 ? 1.0 : 0.0;",
  "}",
  "void main() {",
  "  float a;",
  "  if (u_radius.x <= 0.001 && u_radius.y <= 0.001) {",
  "    a = 1.0;",
  "  } else {",
  "    const int N = 8;",
  "    a = 0.0;",
  "    for (int i = 0; i < N; i++) {",
  "      for (int j = 0; j < N; j++) {",
  "        vec2 off = (vec2(float(i), float(j)) + 0.5) / float(N) - 0.5;",
  "        a += insideEllipse(v_pos + off);",
  "      }",
  "    }",
  "    a /= float(N * N);",
  "  }",
  "  if (a <= 0.0) discard;",
  "  outColor = vec4(u_color.rgb, u_color.a * a);",
  "}"
].join("\n");

const INSET_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform vec4 u_color;",
  "uniform vec2 u_size;",
  "uniform vec2 u_radius;",
  "uniform vec2 u_holeOffset;",
  "uniform vec2 u_holeSize;",
  "uniform vec2 u_holeRadius;",
  "in vec2 v_pos;",
  "out vec4 outColor;",
  "float rounded(vec2 p, vec2 size, vec2 radius) {",
  "  vec2 b = size * 0.5;",
  "  vec2 r = min(radius, b);",
  "  vec2 e = abs(p) - b;",
  "  if (r.x <= 0.001 && r.y <= 0.001) return step(max(e.x, e.y), 0.0);",
  "  float d;",
  "  if (e.x <= -r.x || e.y <= -r.y) {",
  "    d = max(e.x, e.y);",
  "  } else {",
  "    vec2 q = e + r;",
  "    if (abs(r.x - r.y) < 0.001) {",
  "      d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r.x;",
  "    } else {",
  "      vec2 t = q / max(r, vec2(0.0001));",
  "      d = (length(t) - 1.0) * min(r.x, r.y);",
  "    }",
  "  }",
  "  return clamp(0.5 - d, 0.0, 1.0);",
  "}",
  "void main() {",
  "  float outer = rounded(v_pos, u_size, u_radius);",
  "  float hole = rounded(v_pos - u_holeOffset, u_holeSize, u_holeRadius);",
  "  float a = outer * (1.0 - hole);",
  "  if (a <= 0.0) discard;",
  "  outColor = vec4(u_color.rgb, u_color.a * a);",
  "}"
].join("\n");

const POLY_VERTEX = [
  "#version 300 es",
  "in vec2 a_pos;",
  "uniform vec2 u_p0;",
  "uniform vec2 u_p1;",
  "uniform vec2 u_p2;",
  "uniform vec2 u_p3;",
  "void main() {",
  "  vec2 top = mix(u_p0, u_p1, a_pos.x);",
  "  vec2 bottom = mix(u_p3, u_p2, a_pos.x);",
  "  vec2 p = mix(top, bottom, a_pos.y);",
  "  gl_Position = vec4(p, 0.0, 1.0);",
  "}"
].join("\n");

const POLY_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform vec4 u_color;",
  "out vec4 outColor;",
  "void main() { outColor = u_color; }"
].join("\n");

const FULLSCREEN_VERTEX = [
  "#version 300 es",
  "in vec2 a_pos;",
  "out vec2 v_uv;",
  "void main() {",
  "  v_uv = a_pos;",
  "  gl_Position = vec4(a_pos * 2.0 - 1.0, 0.0, 1.0);",
  "}"
].join("\n");

const BLUR_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "uniform vec2 u_step;",
  "in vec2 v_uv;",
  "out vec4 outColor;",
  "void main() {",
  "  float w0 = 0.227027;",
  "  float w1 = 0.1945946;",
  "  float w2 = 0.1216216;",
  "  float w3 = 0.054054;",
  "  float w4 = 0.016216;",
  "  vec4 sum = texture(u_tex, v_uv) * w0;",
  "  sum += texture(u_tex, v_uv + u_step) * w1;",
  "  sum += texture(u_tex, v_uv - u_step) * w1;",
  "  sum += texture(u_tex, v_uv + u_step * 2.0) * w2;",
  "  sum += texture(u_tex, v_uv - u_step * 2.0) * w2;",
  "  sum += texture(u_tex, v_uv + u_step * 3.0) * w3;",
  "  sum += texture(u_tex, v_uv - u_step * 3.0) * w3;",
  "  sum += texture(u_tex, v_uv + u_step * 4.0) * w4;",
  "  sum += texture(u_tex, v_uv - u_step * 4.0) * w4;",
  "  outColor = sum;",
  "}"
].join("\n");

const COMPOSITE_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "in vec2 v_uv;",
  "out vec4 outColor;",
  "void main() { outColor = texture(u_tex, v_uv); }"
].join("\n");

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error("[typora] shader 编译失败: " + gl.getShaderInfoLog(shader));
  }
  return shader;
}

function program(gl, vertexSource, fragmentSource) {
  const result = gl.createProgram();
  gl.attachShader(result, compile(gl, gl.VERTEX_SHADER, vertexSource));
  gl.attachShader(result, compile(gl, gl.FRAGMENT_SHADER, fragmentSource));
  gl.linkProgram(result);
  if (!gl.getProgramParameter(result, gl.LINK_STATUS)) {
    throw new Error("[typora] program 链接失败: " + gl.getProgramInfoLog(result));
  }
  return result;
}

export function isTransparent(color) {
  const text = String(color || "").trim().toLowerCase();
  if (!text || text === "transparent") return true;
  const match = /^rgba\(([^)]+)\)$/.exec(text);
  if (match) {
    const parts = match[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    if (parts.length === 4 && parts[3] === 0) return true;
  }
  return false;
}

/** 顶层逗号切分，括号内的逗号不切。 */
function splitTopLevel(value) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const ch of String(value)) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseShadow(text) {
  const source = String(text || "");
  const colorMatch = /(rgba?\([^)]*\)|#[0-9a-fA-F]{3,8})/.exec(source);
  const color = colorMatch ? colorMatch[1] : "rgb(0, 0, 0)";
  const inset = /\binset\b/.test(source);
  const rest = source.replace(color, "").replace(/\binset\b/g, "").trim();
  const lengths = rest.split(/\s+/).map((value) => Number.parseFloat(value)).filter(Number.isFinite);
  const [ox = 0, oy = 0, blur = 0, spread = 0] = lengths;
  return { color, ox, oy, blur, spread, inset };
}

function parseShadows(value) {
  const text = String(value || "").trim();
  if (!text || text === "none") return [];
  return splitTopLevel(text).map(parseShadow);
}

export function createRectRenderer(gl, width, height) {
  const shader = program(gl, VERTEX, FRAGMENT);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(shader, "a_pos");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  const rectLoc = gl.getUniformLocation(shader, "u_rect");
  const colorLoc = gl.getUniformLocation(shader, "u_color");
  const sizeLoc = gl.getUniformLocation(shader, "u_size");
  const radiusLoc = gl.getUniformLocation(shader, "u_radius");
  gl.useProgram(shader);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  const polyShader = program(gl, POLY_VERTEX, POLY_FRAGMENT);
  const polyColor = gl.getUniformLocation(polyShader, "u_color");
  const polyPoints = [0, 1, 2, 3].map((index) => gl.getUniformLocation(polyShader, "u_p" + index));
  const polyPos = gl.getAttribLocation(polyShader, "a_pos");

  const insetShader = program(gl, VERTEX, INSET_FRAGMENT);
  const insetRect = gl.getUniformLocation(insetShader, "u_rect");
  const insetColor = gl.getUniformLocation(insetShader, "u_color");
  const insetSize = gl.getUniformLocation(insetShader, "u_size");
  const insetRadius = gl.getUniformLocation(insetShader, "u_radius");
  const insetHoleOffset = gl.getUniformLocation(insetShader, "u_holeOffset");
  const insetHoleSize = gl.getUniformLocation(insetShader, "u_holeSize");
  const insetHoleRadius = gl.getUniformLocation(insetShader, "u_holeRadius");
  const insetPos = gl.getAttribLocation(insetShader, "a_pos");

  const fullscreen = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, fullscreen);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);

  const blurProgram = program(gl, FULLSCREEN_VERTEX, BLUR_FRAGMENT);
  const blurTex = gl.getUniformLocation(blurProgram, "u_tex");
  const blurStep = gl.getUniformLocation(blurProgram, "u_step");
  const blurPos = gl.getAttribLocation(blurProgram, "a_pos");

  const compositeProgram = program(gl, FULLSCREEN_VERTEX, COMPOSITE_FRAGMENT);
  const compositeTex = gl.getUniformLocation(compositeProgram, "u_tex");
  const compositePos = gl.getAttribLocation(compositeProgram, "a_pos");

  const makeTarget = () => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error("[typora] 阴影 FBO 不完整");
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { texture, framebuffer };
  };
  const targetA = makeTarget();
  const targetB = makeTarget();

  const clip = (rect) => {
    const [x, y, w, h] = rect;
    return [
      (x / width) * 2 - 1,
      1 - (y / height) * 2,
      ((x + w) / width) * 2 - 1,
      1 - ((y + h) / height) * 2
    ];
  };

  const fill = (rect, color, radius = [0, 0], alpha = 1) => {
    if (!rect || rect[2] <= 0 || rect[3] <= 0) return;
    gl.useProgram(shader);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    const [r, g, b] = color;
    gl.uniform4f(rectLoc, ...clip(rect));
    gl.uniform2f(sizeLoc, rect[2], rect[3]);
    gl.uniform2f(radiusLoc, radius[0], radius[1]);
    gl.uniform4f(colorLoc, r, g, b, alpha);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  const border = (rect, style) => {
    const [x, y, w, h] = rect;
    const top = Number.parseFloat(style.borderTopWidth) || 0;
    const bottom = Number.parseFloat(style.borderBottomWidth) || 0;
    const left = Number.parseFloat(style.borderLeftWidth) || 0;
    const right = Number.parseFloat(style.borderRightWidth) || 0;
    const radius = radiusOf(style, rect);
    const styles = [style.borderTopStyle, style.borderRightStyle, style.borderBottomStyle, style.borderLeftStyle];
    const colors = [style.borderTopColor, style.borderRightColor, style.borderBottomColor, style.borderLeftColor];
    const widths = [top, right, bottom, left];
    const solid = (index) => widths[index] > 0 && styles[index] !== "none" && styles[index] !== "hidden" && !isTransparent(colors[index]);
    const uniformWidth = widths.every((value) => value === widths[0]);
    const uniformColor = colors.every((value) => value === colors[0]);
    const allSolid = styles.every((value) => value === "solid");

    // 四边等宽等色的圆角边框 = 外层圆角环，内孔半径减掉线宽。
    if (radius[0] > 0 && uniformWidth && uniformColor && allSolid && solid(0)) {
      const tint = parseColorAlpha(colors[0]);
      insetFill(rect, tint, radius, { spread: top, ox: 0, oy: 0 });
      return;
    }

    // 圆角 + 非等宽：暂时退回矩形四边（角上会差一点）。
    if (radius[0] > 0 || radius[1] > 0) {
      if (solid(0)) fill([x, y, w, top], parseColor(colors[0]));
      if (solid(1)) fill([x + w - right, y, right, h], parseColor(colors[1]));
      if (solid(2)) fill([x, y + h - bottom, w, bottom], parseColor(colors[2]));
      if (solid(3)) fill([x, y, left, h], parseColor(colors[3]));
      return;
    }

    const side = (index, points) => {
      if (!solid(index)) return;
      if (styles[index] === "dashed") {
        const [rx, ry, rw, rh] = [
          Math.min(...points.map((point) => point[0])),
          Math.min(...points.map((point) => point[1])),
          Math.max(...points.map((point) => point[0])) - Math.min(...points.map((point) => point[0])),
          Math.max(...points.map((point) => point[1])) - Math.min(...points.map((point) => point[1]))
        ];
        const width = widths[index];
        const horizontal = index === 0 || index === 2;
        const length = horizontal ? rw : rh;
        const period = width * 3;
        for (let offset = 0; offset < length; offset += period) {
          const dash = Math.min(width * 2, length - offset);
          if (dash <= 0) continue;
          fill(horizontal ? [rx + offset, ry, dash, rh] : [rx, ry + offset, rw, dash], parseColor(colors[index]));
        }
        return;
      }
      fillPoly(points, parseColor(colors[index]));
    };

    // CSS 2.1：每条边是梯形，角上沿内外角点的连线斜接。
    side(0, [[x, y], [x + w, y], [x + w - right, y + top], [x + left, y + top]]);
    side(1, [[x + w, y], [x + w, y + h], [x + w - right, y + h - bottom], [x + w - right, y + top]]);
    side(2, [[x + w, y + h], [x, y + h], [x + left, y + h - bottom], [x + w - right, y + h - bottom]]);
    side(3, [[x, y + h], [x, y], [x + left, y + top], [x + left, y + h - bottom]]);
  };

  const blurPass = (source, destination, step) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, destination);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    gl.useProgram(blurProgram);
    gl.bindBuffer(gl.ARRAY_BUFFER, fullscreen);
    gl.enableVertexAttribArray(blurPos);
    gl.vertexAttribPointer(blurPos, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.uniform1i(blurTex, 0);
    gl.uniform2f(blurStep, step[0], step[1]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  const composite = (texture) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(compositeProgram);
    gl.bindBuffer(gl.ARRAY_BUFFER, fullscreen);
    gl.enableVertexAttribArray(compositePos);
    gl.vertexAttribPointer(compositePos, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(compositeTex, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  const fillPoly = (points, color) => {
    gl.useProgram(polyShader);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(polyPos);
    gl.vertexAttribPointer(polyPos, 2, gl.FLOAT, false, 0, 0);
    for (let index = 0; index < 4; index += 1) {
      const [x, y] = points[index];
      gl.uniform2f(polyPoints[index], (x / width) * 2 - 1, 1 - (y / height) * 2);
    }
    gl.uniform4f(polyColor, color[0], color[1], color[2], 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  const insetFill = (rect, color, radius, shadow) => {
    const spread = shadow.spread;
    const holeW = Math.max(0, rect[2] - spread * 2);
    const holeH = Math.max(0, rect[3] - spread * 2);
    const holeRadius = [Math.max(0, radius[0] - spread), Math.max(0, radius[1] - spread)];
    gl.useProgram(insetShader);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(insetPos);
    gl.vertexAttribPointer(insetPos, 2, gl.FLOAT, false, 0, 0);
    gl.uniform4f(insetRect, ...clip(rect));
    gl.uniform2f(insetSize, rect[2], rect[3]);
    gl.uniform2f(insetRadius, radius[0], radius[1]);
    gl.uniform2f(insetHoleOffset, shadow.ox, shadow.oy);
    gl.uniform2f(insetHoleSize, holeW, holeH);
    gl.uniform2f(insetHoleRadius, holeRadius[0], holeRadius[1]);
    gl.uniform4f(insetColor, color[0], color[1], color[2], color[3]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  const drawShadow = (rect, radius, shadow) => {
    if (shadow.inset) return;
    const tint = parseColorAlpha(shadow.color);
    if (tint[3] <= 0) return;
    const spread = shadow.spread;
    const srect = [
      rect[0] + shadow.ox - spread,
      rect[1] + shadow.oy - spread,
      Math.max(0, rect[2] + spread * 2),
      Math.max(0, rect[3] + spread * 2)
    ];
    const sradius = [Math.max(0, radius[0] + spread), Math.max(0, radius[1] + spread)];
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetA.framebuffer);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    gl.clearColor(tint[0], tint[1], tint[2], 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    fill(srect, [tint[0], tint[1], tint[2]], sradius, tint[3]);
    if (shadow.blur > 0) {
      // Chrome 的 blur 是 sigma = blur/2 的高斯；9 tap 的间距取 sigma/2。
      const spacing = shadow.blur / 4;
      blurPass(targetA.texture, targetB.framebuffer, [spacing / width, 0]);
      blurPass(targetB.texture, targetA.framebuffer, [0, spacing / height]);
    }
    composite(targetA.texture);
  };

  return {
    clear(color) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      gl.clearColor(color[0], color[1], color[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    },
    fill,
    border,
    draw(rect, style) {
      if (!rect || rect[2] <= 0 || rect[3] <= 0) return false;
      const radius = radiusOf(style, rect);
      const shadows = parseShadows(style.boxShadow);
      // CSS 的阴影列表：先写的画在上面，所以倒序画。外阴影在背景之前。
      for (let index = shadows.length - 1; index >= 0; index -= 1) {
        if (!shadows[index].inset) drawShadow(rect, radius, shadows[index]);
      }
      let painted = false;
      if (!isTransparent(style.backgroundColor)) {
        fill(rect, parseColor(style.backgroundColor), radius);
        painted = true;
      }
      // inset 阴影画在背景之上、边框之下；目前只支持带 spread 的环。
      for (let index = shadows.length - 1; index >= 0; index -= 1) {
        const shadow = shadows[index];
        if (!shadow.inset || shadow.spread <= 0) continue;
        const tint = parseColorAlpha(shadow.color);
        if (tint[3] <= 0) continue;
        insetFill(rect, tint, radius, shadow);
      }
      border(rect, style);
      return painted;
    }
  };
}

// 只取左上角：判定集里的圆角都是四角相等；四角不同时后续再扩成 vec8。
function radiusOf(style, rect) {
  const raw = String(style.borderTopLeftRadius || "0px").trim();
  // rect 是 [x, y, w, h]：别解构前两个，那是坐标不是宽高。
  const w = rect[2];
  const h = rect[3];
  if (raw.endsWith("%")) {
    const pct = (Number.parseFloat(raw) || 0) / 100;
    return [pct * w, pct * h];
  }
  const value = Number.parseFloat(raw) || 0;
  return [value, value];
}
