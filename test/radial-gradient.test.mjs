import test from "node:test";
import assert from "node:assert/strict";
import { parseRadialGradient } from "../src/gl/renderer.js";

const near = (actual, expected, tolerance = 1e-9) => {
  assert.equal(actual.length, expected.length);
  expected.forEach((value, index) => assert.ok(Math.abs(actual[index] - value) <= tolerance, actual + " != " + expected));
};

test("radial-gradient：at 支持无单位 0 / 长度 / 百分比 / 关键字", () => {
  const repro = parseRadialGradient(
    "radial-gradient(100% 80% at 0 0, rgba(255,255,255,.75), transparent 55%)",
    240, 140
  );
  assert.ok(repro);
  near(repro.center, [0, 0]);
  near(repro.radii, [240, 112]);
  near(repro.box, [240, 140]);
  assert.equal(repro.kind, 2);
  near(repro.stops.map((stop) => stop.pos), [0, 0.55]);

  near(parseRadialGradient("radial-gradient(at 8% 0%, red, blue)", 200, 100).center, [16, 0]);
  near(parseRadialGradient("radial-gradient(at 24px 36px, red, blue)", 200, 100).center, [24, 36]);
  near(parseRadialGradient("radial-gradient(at left top, red, blue)", 200, 100).center, [0, 0]);
  near(parseRadialGradient("radial-gradient(at right bottom, red, blue)", 200, 100).center, [200, 100]);
  near(parseRadialGradient("radial-gradient(at center bottom, red, blue)", 200, 100).center, [100, 100]);
  near(parseRadialGradient("radial-gradient(at 25%, red, blue)", 200, 100).center, [50, 50]);
});

test("radial-gradient：显式尺寸（百分比/长度，椭圆/圆形）", () => {
  const ellipsePct = parseRadialGradient("radial-gradient(ellipse 110% 80% at 8% 0%, red, transparent 55%)", 200, 100);
  near(ellipsePct.center, [16, 0]);
  near(ellipsePct.radii, [220, 80]);

  const ellipsePx = parseRadialGradient("radial-gradient(ellipse 120px 60px at 50% 50%, red, blue)", 200, 100);
  near(ellipsePx.radii, [120, 60]);

  const circlePx = parseRadialGradient("radial-gradient(circle 50px at 50% 50%, red, blue)", 200, 100);
  near(circlePx.radii, [50, 50]);

  const bareLength = parseRadialGradient("radial-gradient(42px at 25% 75%, red, blue)", 200, 100);
  near(bareLength.center, [50, 75]);
  near(bareLength.radii, [42, 42]);

  const bareEllipse = parseRadialGradient("radial-gradient(100% 80%, red, blue)", 200, 100);
  near(bareEllipse.radii, [200, 80]);
  near(bareEllipse.center, [100, 50]);
});

test("radial-gradient：默认最远角和关键字尺寸不回归", () => {
  const legacy = parseRadialGradient("radial-gradient(ellipse at 30% 20%, #ffb03a 0 20%, transparent 60%)", 180, 120);
  near(legacy.center, [54, 24]);
  // 最远角 (180,120)：rx = √2·|180-54|、ry = √2·|120-24|
  near(legacy.radii, [126 * Math.SQRT2, 96 * Math.SQRT2]);
  const circle = parseRadialGradient("radial-gradient(circle at 50% 50%, red, blue)", 200, 100);
  near(circle.radii, [Math.hypot(100, 50), Math.hypot(100, 50)]);
  const closest = parseRadialGradient("radial-gradient(ellipse closest-side at 50% 50%, red, blue)", 200, 100);
  near(closest.radii, [100, 50]);
  const farthestSide = parseRadialGradient("radial-gradient(ellipse farthest-side at 25% 50%, red, blue)", 200, 100);
  near(farthestSide.radii, [150, 50]);
  const closestCorner = parseRadialGradient("radial-gradient(circle closest-corner at 50% 50%, red, blue)", 200, 100);
  near(closestCorner.radii, [Math.hypot(100, 50), Math.hypot(100, 50)]);
});

test("radial-gradient：回退开关恢复旧解析（中心 + 最远角）", () => {
  globalThis.__typoraDisableRadialGradientSizePosition = true;
  try {
    const legacy = parseRadialGradient("radial-gradient(100% 80% at 0 0, rgba(255,255,255,.75), transparent 55%)", 240, 140);
    near(legacy.center, [120, 70]);
    near(legacy.radii, [120 * Math.SQRT2, 70 * Math.SQRT2]);
  } finally {
    delete globalThis.__typoraDisableRadialGradientSizePosition;
  }
});
