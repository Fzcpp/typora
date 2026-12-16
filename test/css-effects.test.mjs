import test from "node:test";
import assert from "node:assert/strict";
import { parseCssFilterChain, parseCssClipPath } from "../src/gl/renderer.js";

const applySteps = (rgb, steps) => {
  let color = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
  for (const step of steps) {
    const next = step.matrix.map((row, index) => (
      row[0] * color[0] + row[1] * color[1] + row[2] * color[2] + step.offset[index]
    ));
    color = next.map((value) => Math.min(1, Math.max(0, value)));
  }
  return color.map((value) => Math.round(value * 255));
};

const near = (actual, expected, tolerance = 1) => {
  expected.forEach((value, index) => assert.ok(Math.abs(actual[index] - value) <= tolerance, actual + " != " + expected));
};

test("filter 链：fixture ⑥ 颜色与顺序（函数间 clamp）", () => {
  const cases = [
    ["grayscale(1) brightness(1.25)", [255, 159, 67], [216, 216, 216]],
    ["brightness(1.8)", [45, 108, 223], [81, 194, 255]],
    ["contrast(1.8)", [47, 191, 113], [0, 242, 101]],
    ["hue-rotate(120deg)", [224, 67, 67], [10, 137, 10]],
    ["hue-rotate(120deg) saturate(1.5)", [47, 191, 113], [182, 130, 255]],
    ["saturate(2.2) brightness(0.65)", [47, 191, 113], [0, 152, 41]]
  ];
  for (const [filter, source, expected] of cases) {
    const parsed = parseCssFilterChain(filter);
    assert.ok(parsed && parsed.active, filter);
    near(applySteps(source, parsed.steps), expected, 1);
  }
});

test("filter 链：百分比/角度单位/opacity/未支持函数", () => {
  assert.equal(parseCssFilterChain("none"), null);
  assert.equal(parseCssFilterChain(""), null);
  const half = parseCssFilterChain("brightness(150%) opacity(50%)");
  assert.equal(half.steps.length, 1);
  assert.ok(Math.abs(half.steps[0].matrix[0][0] - 1.5) < 1e-9);
  assert.ok(Math.abs(half.alpha - 0.5) < 1e-9);
  const rad = parseCssFilterChain("hue-rotate(3.141592653589793rad)");
  const deg = parseCssFilterChain("hue-rotate(180deg)");
  near(applySteps([224, 67, 67], rad.steps), applySteps([224, 67, 67], deg.steps), 0);
  const shadow = parseCssFilterChain("drop-shadow(0 4px 0 rgba(0, 0, 0, .22))");
  assert.equal(shadow.active, false);
  assert.deepEqual(shadow.unsupported, ["drop-shadow"]);
  const mixed = parseCssFilterChain("drop-shadow(0 0 2px #000) grayscale(100%)");
  assert.equal(mixed.active, true);
  assert.equal(mixed.steps.length, 1);
  assert.deepEqual(mixed.unsupported, ["drop-shadow"]);
});

test("clip-path：circle/inset/ellipse 解析与默认值", () => {
  const circle = parseCssClipPath("circle(50% at 50% 50%)", 176, 180);
  assert.equal(circle.type, 1);
  assert.ok(Math.abs(circle.a[0] - 88) < 1e-9);
  assert.ok(Math.abs(circle.a[1] - 90) < 1e-9);
  assert.ok(Math.abs(circle.a[2] - Math.hypot(176, 180) / Math.SQRT2 * 0.5) < 1e-9);
  const circle42 = parseCssClipPath("circle(42% at 50% 50%)", 176, 180);
  assert.ok(Math.abs(circle42.a[2] - Math.hypot(176, 180) / Math.SQRT2 * 0.42) < 1e-9);
  const inset = parseCssClipPath("inset(20px 28px round 36px)", 176, 180);
  assert.equal(inset.type, 2);
  assert.deepEqual(inset.a, [28, 20, 28, 20]);
  assert.equal(inset.b[0], 36);
  const insetTwo = parseCssClipPath("inset(12px 20px)", 100, 50);
  assert.deepEqual(insetTwo.a, [20, 12, 20, 12]);
  const ellipse = parseCssClipPath("ellipse(30% 40% at 50% 50%)", 200, 100);
  assert.equal(ellipse.type, 3);
  assert.deepEqual(ellipse.a, [100, 50, 60, 40]);
  const keyword = parseCssClipPath("circle(closest-side at left top)", 176, 180);
  assert.deepEqual(keyword.a, [0, 0, 0, 0]);
  assert.equal(parseCssClipPath("none", 100, 100), null);
  assert.deepEqual(parseCssClipPath("polygon(0 0, 100% 0, 50% 100%)", 100, 100), { type: 0, unsupported: "polygon" });
});
