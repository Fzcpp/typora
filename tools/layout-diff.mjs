#!/usr/bin/env node
/**
 * 逐节点看「黄金 vs 内核」的盒子差，用来定位下一个机制缺口。
 *
 *   node tools/layout-diff.mjs --case box-sizing
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = { case: "", tolerance: 0.5 };
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === "--case") args.case = process.argv[++i];
  else if (process.argv[i] === "--tolerance") args.tolerance = Number(process.argv[++i]);
}
if (!args.case) {
  console.error("[diff] 用法: node tools/layout-diff.mjs --case <id>");
  process.exit(2);
}

const goldenFile = path.join(root, "golden", args.case + ".json");
const candidateFile = path.join(root, "out", "layout", args.case, "candidate.json");
// 候选文件是 layout-rust 写的：黄金更新后没重跑就会拿旧结果骗人，先提醒。
if (statSync(candidateFile).mtimeMs < statSync(goldenFile).mtimeMs) {
  console.log("[diff] 候选比黄金旧，先跑 node tools/layout-rust.mjs --case " + args.case);
}
const golden = JSON.parse(readFileSync(goldenFile, "utf8"));
const candidate = JSON.parse(readFileSync(candidateFile, "utf8"));
const got = new Map(candidate.nodes.map((node) => [node.path, node.rect]));
const cell = (value) => String(Math.round(value * 100) / 100).padStart(8);
const round = (list) => (list || []).map((value) => Math.round(value * 100) / 100);
let worst = 0;
for (const node of golden.nodes) {
  if (node.path.includes("::")) continue;
  // 与判定同口径：有 layout 就比未变换布局盒。
  const want = Array.isArray(node.layout) ? node.layout : node.rect;
  const have = got.get(node.path);
  if (!have) { console.log("缺 " + node.path); continue; }
  const delta = Math.max(...want.map((value, index) => Math.abs(value - have[index])));
  worst = Math.max(worst, delta);
  if (delta <= args.tolerance) continue;
  const style = node.style || {};
  const hint = [
    style.display,
    style.position !== "static" ? style.position : "",
    style.flexDirection !== "row" ? style.flexDirection : "",
    style.gap && style.gap !== "normal" ? "gap:" + style.gap : "",
    "w:" + style.width, "h:" + style.height,
    "m:" + [style.marginTop, style.marginRight, style.marginBottom, style.marginLeft].join("/"),
    "pad:" + style.paddingTop, "bd:" + style.borderTopWidth
  ].filter(Boolean).join(" ");
  console.log(
    "Δ" + String(Math.round(delta * 100) / 100).padStart(7) + "  " + node.path.padEnd(40)
    + "  want " + round(want).map(cell).join("") + "  got " + round(have).map(cell).join("")
    + "  " + hint
  );
}
console.log("[diff] " + args.case + " 最大偏移 " + (Math.round(worst * 100) / 100) + "px");
