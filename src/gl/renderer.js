import { parseColor } from "../background.js";

/**
 * gl2 矩形渲染器 v0。
 *
 * 只做两件事：填充矩形、画四边实线边框；圆角、阴影、变换、裁剪后续加。
 * 坐标是 CSS px（视口左上原点），这里转换成 clip space。
 */

const VERTEX = [
  "#version 300 es",
  "in vec2 a_pos;",
  "uniform vec4 u_rect;",
  "void main() {",
  "  vec2 p = mix(u_rect.xy, u_rect.zw, a_pos);",
  "  gl_Position = vec4(p, 0.0, 1.0);",
  "}"
].join("\n");

const FRAGMENT = [
  "#version 300 es",
  "precision mediump float;",
  "uniform vec4 u_color;",
  "out vec4 outColor;",
  "void main() { outColor = u_color; }"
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
  gl.useProgram(shader);

  const clip = (rect) => {
    const [x, y, w, h] = rect;
    return [
      (x / width) * 2 - 1,
      1 - (y / height) * 2,
      ((x + w) / width) * 2 - 1,
      1 - ((y + h) / height) * 2
    ];
  };

  const fill = (rect, color) => {
    if (!rect || rect[2] <= 0 || rect[3] <= 0) return;
    const [r, g, b] = color;
    gl.uniform4f(rectLoc, ...clip(rect));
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
      if (!rect || rect[2] <= 0 || rect[3] <= 0) return;
      if (!isTransparent(style.backgroundColor)) fill(rect, parse(style.backgroundColor));
      border(rect, style);
    }
  };
}

function parse(color) {
  return parseColor(color);
}
