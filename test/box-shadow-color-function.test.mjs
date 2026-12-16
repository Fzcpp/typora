import test from "node:test";
import assert from "node:assert/strict";
import { parseShadow, parseShadows } from "../src/gl/renderer.js";
import { parseColorAlpha } from "../src/background.js";
import { resolveColorMix, parseShadowLayers } from "../compat/src/css/values.js";

const cyan = "color(srgb 0.133333 0.827451 0.933333 / 0.45)";

test("box-shadow：识别 Chrome 计算值里的 color(srgb ... / a)，不把色值当长度", () => {
  const die = parseShadow(cyan + " 0px 0px 32px 0px", "#fff");
  assert.equal(die.color, cyan);
  assert.deepEqual([die.ox, die.oy, die.blur, die.spread, die.inset], [0, 0, 32, 0, false]);
  const parsed = parseColorAlpha(die.color);
  assert.deepEqual(parsed.slice(0, 3).map((value) => Math.round(value * 255)), [34, 211, 238]);
  assert.ok(Math.abs(parsed[3] - 0.45) < 0.01);

  const dot = parseShadow("color(srgb 1 0.623529 0.262745 / 0.45) 0px 0px 10px 0px");
  assert.deepEqual([dot.ox, dot.oy, dot.blur, dot.spread], [0, 0, 10, 0]);
  assert.ok(Math.abs(parseColorAlpha(dot.color)[0] - 1) < 1e-6);
});

test("box-shadow：rgba() 直写形态（.ctl 对照与 compat 展开后的形态）保持原样", () => {
  const ctl = parseShadow("rgba(34, 211, 238, 0.45) 0px 0px 32px 0px");
  assert.equal(ctl.color, "rgba(34, 211, 238, 0.45)");
  assert.deepEqual([ctl.ox, ctl.oy, ctl.blur, ctl.spread], [0, 0, 32, 0]);

  const layers = parseShadows(cyan + " 0px 0px 32px 0px, rgba(34, 211, 238, 0.45) 0px 0px 10px 2px", "#000");
  assert.equal(layers.length, 2);
  assert.deepEqual([layers[0].blur, layers[0].spread], [32, 0]);
  assert.deepEqual([layers[1].blur, layers[1].spread], [10, 2]);
});

test("box-shadow：compat 的 color-mix(var) 形态解析为 rgba 并保留 blur（PAT-03/04/05 同源）", () => {
  const resolved = resolveColorMix("0 0 10px color-mix(in srgb, #ff9f43 45%, transparent)");
  assert.equal(resolved, "0 0 10px rgba(255, 159, 67, 0.45)");
  const [layer] = parseShadowLayers(resolved);
  assert.equal(layer.color, "rgba(255, 159, 67, 0.45)");
  assert.deepEqual([layer.x, layer.y, layer.blur, layer.spread], [0, 0, 10, 0]);
  const rendered = parseShadow(`${layer.color} ${layer.x}px ${layer.y}px ${layer.blur}px ${layer.spread}px`);
  assert.deepEqual([rendered.ox, rendered.oy, rendered.blur, rendered.spread], [0, 0, 10, 0]);
});

test("box-shadow：回退开关恢复旧解析（不认 color()）", () => {
  globalThis.__typoraDisableShadowColorFunction = true;
  try {
    const legacy = parseShadow(cyan + " 0px 0px 32px 0px");
    assert.equal(legacy.color, "rgb(0, 0, 0)");
    assert.ok(Math.abs(legacy.ox - 0.133333) < 0.001);
    assert.ok(Math.abs(legacy.oy - 0.827451) < 0.001);
    assert.ok(Math.abs(legacy.blur - 0.933333) < 0.001);
    assert.ok(Math.abs(legacy.spread - 0.45) < 0.001);
  } finally {
    delete globalThis.__typoraDisableShadowColorFunction;
  }
});
