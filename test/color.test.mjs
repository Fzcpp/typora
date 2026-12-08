import test from "node:test";
import assert from "node:assert/strict";
import { parseColorAlpha, parseColor } from "../src/background.js";

test("transparent 必须是全透明，不是不透明黑", () => {
  // 这条曾经把整页刷黑：解析不到就落到末尾的 [0,0,0,1]，
  // 于是每个透明背景的盒子都画成一块黑（羊了个羊首页的黑色横条）。
  assert.deepEqual(parseColorAlpha("transparent"), [0, 0, 0, 0]);
  assert.deepEqual(parseColorAlpha("  TRANSPARENT "), [0, 0, 0, 0]);
});

test("空值也是全透明", () => {
  assert.deepEqual(parseColorAlpha(""), [0, 0, 0, 0]);
  assert.deepEqual(parseColorAlpha(null), [0, 0, 0, 0]);
});

test("rgba 的 alpha 原样保留", () => {
  assert.deepEqual(parseColorAlpha("rgba(5, 14, 12, .38)").map((v) => Math.round(v * 100) / 100), [0.02, 0.05, 0.05, 0.38]);
});

test("十六进制与 rgb 仍按不透明解析", () => {
  assert.deepEqual(parseColorAlpha("#a6e15c").slice(0, 3).map((v) => Math.round(v * 255)), [166, 225, 92]);
  assert.equal(parseColorAlpha("#a6e15c")[3], 1);
  assert.deepEqual(parseColor("rgb(255, 0, 0)").map((v) => Math.round(v * 255)), [255, 0, 0]);
});
