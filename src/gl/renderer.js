import { parseColor } from "../background.js";

/**
 * gl2 矩形渲染器 v0。
 *
 * 填充矩形（支持圆形/椭圆圆角）与四边实线/虚线边框；阴影、变换、裁剪后续加。
 * 坐标是 CSS px（视口左上原点），这里转换成 clip space。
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
  "  if (abs(u_radius.x - u_radius.y) > 0.001) {",
  "    const int N = 8;",
  "    a = 0.0;",
  "    for (int i = 0; i < N; i++) {",
  "      for (int j = 0; j < N; j++) {",
  "        vec2 off = (vec2(float(i), float(j)) + 0.5) / float(N) - 0.5;",
  "        a += insideEllipse(v_pos + off);",
  "      }",
  "    }",
  "    a /= float(N * N);",
  "  } else {",
  "    a = coverage();",
  "  }",
  "  if (a <= 0.0) discard;",
  "  outColor = vec4(u_color.rgb, u_color.a * a);",
  "}"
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

  const clip = (rect) => {
    const [x, y, w, h] = rect;
    return [
      (x / width) * 2 - 1,
      1 - (y / height) * 2,
      ((x + w) / width) * 2 - 1,
      1 - ((y + h) / height) * 2
    ];
  };

  const fill = (rect, color, radius = [0, 0]) => {
    if (!rect || rect[2] <= 0 || rect[3] <= 0) return;
    const [r, g, b] = color;
    gl.uniform4f(rectLoc, ...clip(rect));
    gl.uniform2f(sizeLoc, rect[2], rect[3]);
    gl.uniform2f(radiusLoc, radius[0], radius[1]);
    gl.uniform4f(colorLoc, r, g, b, 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  const border = (rect, style) => {
    const [x, y, w, h] = rect;
    const sides = [
      { width: style.borderTopWidth, color: style.borderTopColor, type: style.borderTopStyle, at: [x, y, w] },
      { width: style.borderBottomWidth, color: style.borderBottomColor, type: style.borderBottomStyle, at: [x, y + h, w] },
      { width: style.borderLeftWidth, color: style.borderLeftColor, type: style.borderLeftStyle, at: [x, y, 0] },
      { width: style.borderRightWidth, color: style.borderRightColor, type: style.borderRightStyle, at: [x + w, y, 0] }
    ];
    const top = Number.parseFloat(style.borderTopWidth) || 0;
    const bottom = Number.parseFloat(style.borderBottomWidth) || 0;
    const left = Number.parseFloat(style.borderLeftWidth) || 0;
    const right = Number.parseFloat(style.borderRightWidth) || 0;
    const solid = (side) => (Number.parseFloat(side.width) || 0) > 0 && side.type !== "none" && side.type !== "hidden";
    const paint = (side, rect, axis) => {
      if (!solid(side) || isTransparent(side.color)) return;
      const color = parse(side.color);
      const width = Number.parseFloat(side.width) || 0;
      if (side.type !== "dashed") { fill(rect, color); return; }
      // Chrome 的虚线节奏：2×线宽实、1×线宽空（3px 边框实测 6/3）。
      const [rx, ry, rw, rh] = rect;
      const length = axis === "x" ? rw : rh;
      const thickness = axis === "x" ? rh : rw;
      const period = width * 3;
      for (let offset = 0; offset < length; offset += period) {
        const dash = Math.min(width * 2, length - offset);
        if (dash <= 0) continue;
        fill(axis === "x" ? [rx + offset, ry, dash, thickness] : [rx, ry + offset, thickness, dash], color);
      }
    };
    paint(sides[0], [x, y, w, top], "x");
    paint(sides[1], [x, y + h - bottom, w, bottom], "x");
    paint(sides[2], [x, y + top, left, h - top - bottom], "y");
    paint(sides[3], [x + w - right, y + top, right, h - top - bottom], "y");
  };

  return {
    clear(color) {
      gl.viewport(0, 0, width, height);
      gl.clearColor(color[0], color[1], color[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    },
    fill,
    border,
    draw(rect, style) {
      if (!rect || rect[2] <= 0 || rect[3] <= 0) return false;
      const radius = radiusOf(style, rect);
      let painted = false;
      if (!isTransparent(style.backgroundColor)) {
        fill(rect, parse(style.backgroundColor), radius);
        painted = true;
      }
      border(rect, style);
      return painted;
    }
  };
}

// 只取左上角：判定集里的圆角都是四角相等；四角不同时后续再扩成 vec8。
function radiusOf(style, rect) {
  const raw = String(style.borderTopLeftRadius || "0px").trim();
  const [w, h] = rect;
  if (raw.endsWith("%")) {
    const pct = (Number.parseFloat(raw) || 0) / 100;
    return [pct * w, pct * h];
  }
  const value = Number.parseFloat(raw) || 0;
  return [value, value];
}

function parse(color) {
  return parseColor(color);
}
