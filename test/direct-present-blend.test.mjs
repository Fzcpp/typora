import test from "node:test";
import assert from "node:assert/strict";
import { createRectRenderer } from "../src/gl/renderer.js";

// 纯 Node 假 WebGL2 上下文：只记录 blend 状态并满足 createRectRenderer 的建对象/编译查询。
// 用来锁死直绘（directPresent）下 applyBlend 的 alpha 累加口径：预乘目标必须用
// blendFuncSeparate(SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA)，
// 否则半透明 live 图元 alpha 偏低、与静态段图层帧不一致（皇战圣水条底框闪烁）。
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
    getShaderParameter() { return true; },
    getProgramParameter() { return true; },
    getShaderInfoLog() { return ""; },
    getProgramInfoLog() { return ""; },
    getUniformLocation() { return {}; },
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

const lastBlend = (gl) => gl.__calls.filter((call) => call[0] === "blendFunc" || call[0] === "blendFuncSeparate").pop();

test("直绘模式 clear/present 后使用 separate alpha 混合", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: true });
  gl.__calls.length = 0;
  renderer.clear([0, 0, 0, 0]);
  assert.deepEqual(lastBlend(gl), ["blendFuncSeparate", gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]);
});

test("非直绘模式保持普通 blendFunc；运行时切到直绘后切到 separate", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  gl.__calls.length = 0;
  renderer.clear([0, 0, 0, 0]);
  assert.deepEqual(lastBlend(gl), ["blendFunc", gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA]);

  gl.__calls.length = 0;
  renderer.setDirectPresent(true);
  renderer.clear([0, 0, 0, 0]);
  assert.deepEqual(lastBlend(gl), ["blendFuncSeparate", gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]);
});

test("静态段图层模式仍用 separate alpha 混合", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  gl.__calls.length = 0;
  renderer.beginLayer(0);
  assert.deepEqual(lastBlend(gl), ["blendFuncSeparate", gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]);
  renderer.endLayer();
});

test("回退开关 __typoraDisableDirectPremultBlend 恢复旧直绘混合", () => {
  const gl = createFakeGl();
  globalThis.__typoraDisableDirectPremultBlend = true;
  try {
    const renderer = createRectRenderer(gl, 120, 80, { directPresent: true });
    gl.__calls.length = 0;
    renderer.clear([0, 0, 0, 0]);
    assert.deepEqual(lastBlend(gl), ["blendFunc", gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA]);
  } finally {
    delete globalThis.__typoraDisableDirectPremultBlend;
  }
});
