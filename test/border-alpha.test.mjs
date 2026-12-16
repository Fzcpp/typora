import test from "node:test";
import assert from "node:assert/strict";
import { createRectRenderer } from "../src/gl/renderer.js";

// 纯 Node 假 WebGL2 上下文：getUniformLocation 直接返回 uniform 名，便于断言
// poly 边框的 u_color 四元组；其余接口由 Proxy 自动补空实现。
function createFakeGl() {
  const calls = [];
  let sequence = 0x1000;
  const target = {
    __calls: calls,
    SRC_ALPHA: 0x0302,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    ZERO: 0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
    SAMPLES: 0x80a9,
    MAX_SAMPLES: 0x8d57,
    MAX_TEXTURE_SIZE: 0x0d33,
    drawingBufferWidth: 120,
    drawingBufferHeight: 80,
    blendFunc(src, dst) { calls.push(["blendFunc", src, dst]); },
    blendFuncSeparate(srcRGB, dstRGB, srcA, dstA) { calls.push(["blendFuncSeparate", srcRGB, dstRGB, srcA, dstA]); },
    getUniformLocation(_program, name) { return name; },
    uniform4f(loc, r, g, b, a) { calls.push(["uniform4f", loc, r, g, b, a]); },
    getShaderParameter() { return true; },
    getProgramParameter() { return true; },
    getShaderInfoLog() { return ""; },
    getProgramInfoLog() { return ""; },
    getAttribLocation() { return 0; },
    getExtension() { return null; },
    getContextAttributes() { return { alpha: true, antialias: true, depth: true, stencil: true }; },
    isContextLost() { return false; },
    getError() { return 0; },
    checkFramebufferStatus() { return target.FRAMEBUFFER_COMPLETE; },
    getParameter(pname) {
      if (pname === target.MAX_COMBINED_TEXTURE_IMAGE_UNITS) return 16;
      if (pname === target.SAMPLES || pname === target.MAX_SAMPLES) return 1;
      if (pname === target.MAX_TEXTURE_SIZE) return 4096;
      return 1;
    }
  };
  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop];
      if (typeof prop === "string" && /^[A-Z][A-Z0-9_]*$/.test(prop)) {
        sequence += 1;
        obj[prop] = sequence;
        return obj[prop];
      }
      if (typeof prop === "string" && prop.startsWith("create")) {
        let created = 0;
        obj[prop] = () => ({ __kind: prop, id: (created += 1) });
        return obj[prop];
      }
      if (typeof prop === "string") {
        obj[prop] = () => undefined;
        return obj[prop];
      }
      return undefined;
    }
  });
}

test("非圆角实线边框保留 rgba 颜色的 alpha（PAT-15 ①）", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  gl.__calls.length = 0;
  const color = "rgba(244, 196, 77, .16)";
  renderer.border([10, 10, 80, 40], {
    borderTopWidth: 1, borderRightWidth: 1, borderBottomWidth: 1, borderLeftWidth: 1,
    borderTopStyle: "solid", borderRightStyle: "solid", borderBottomStyle: "solid", borderLeftStyle: "solid",
    borderTopColor: color, borderRightColor: color, borderBottomColor: color, borderLeftColor: color
  });
  const colorCalls = gl.__calls.filter((call) => call[0] === "uniform4f" && call[1] === "u_color");
  assert.equal(colorCalls.length, 4, "四条边各画一个实线梯形");
  const expectedAlpha = Math.round(0.16 * 255) / 255;
  for (const [, , r, g, b, a] of colorCalls) {
    assert.ok(Math.abs(r - 244 / 255) < 1e-6 && Math.abs(g - 196 / 255) < 1e-6 && Math.abs(b - 77 / 255) < 1e-6);
    assert.ok(Math.abs(a - expectedAlpha) < 1e-6, `边框 alpha 应为量化后的 0.16，实际 ${a}`);
  }
});
