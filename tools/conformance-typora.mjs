#!/usr/bin/env node
/**
 * 产出判定集的 **typora（v2）** 结论：与 v1 同构的 report.json + 每例对比图。
 *
 *   node tools/conformance-typora.mjs                 # 全量（读 out/runtime 里已发的运行时表）
 *   node tools/conformance-typora.mjs --only=a,b
 *
 * 数据来源全部是 typora 自己的口径：
 *  - paint：运行时表交给同一条绘制管线出图，与 Chrome 参考图比（边缘遮罩比，同 render-golden）；
 *  - 盒/文本/结构：运行时表逐节点对比黄金的 layout（黄金就是 Chrome 真盒）；
 *  - 阈值取 v1 的 report.json（viewport/tolerance/maxRatio），两列才可比。
 *
 * 产物写到 switch/verify-output/conformance-typora/：report.json + <id>/{adapted.png,diff.png}，
 * 正是 switch-lab 看板 v2 通道要的形状。
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const switchDir = path.resolve(process.env.SWITCH_DIR || path.join(root, "..", "switch"));
const runtimeDir = path.join(root, "out", "runtime");
const goldenDir = path.join(root, "golden");
const outDir = path.join(switchDir, "verify-output", "conformance-typora");

const args = { only: null };
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === "--only") args.only = String(process.argv[++i] || "").split(",").filter(Boolean);
  else if (arg.startsWith("--only=")) args.only = arg.slice("--only=".length).split(",").filter(Boolean);
}

const v1ReportPath = path.join(switchDir, "verify-output", "conformance", "report.json");
if (!existsSync(v1ReportPath)) {
  console.error("[typora] 缺 v1 结论：" + v1ReportPath + "；先在 switch 里跑 node tools/conformance.mjs");
  process.exit(2);
}
const v1 = JSON.parse(readFileSync(v1ReportPath, "utf8"));
// 盒容差沿用判定集口径；**通过与否只看 typora 自己的判据**（看板以 v2 为唯一指标）：
// paint ≤0.5%（可见色差占比）、最大连通块 ≤16px、墨迹剖面位移 ≤0.5px，盒/文本/结构零差异。
const tolerance = Number(v1.tolerance) || 1;
const paintMax = 0.005;
const blobMax = 16;
const inkMax = 0.5;
const viewport = v1.viewport || { width: 800, height: 600 };
const caseIndexPath = path.join(switchDir, "conformance", "cases.json");
const caseNumber = new Map(
  (existsSync(caseIndexPath) ? (JSON.parse(readFileSync(caseIndexPath, "utf8")).cases || []) : [])
    .map((row) => [row.id, row.number])
);
const ids = (v1.cases || []).map((row) => row.id).filter((id) => !args.only || args.only.includes(id));
if (!ids.length) { console.error("[typora] 没有可跑的用例"); process.exit(2); }

const tmp = mkdtempSync(path.join(os.tmpdir(), "typora-v2-"));
const round = (value, digits) => Number(Number(value).toFixed(digits));

const compareBoxes = (golden, table) => {
  const byPath = new Map(table.nodes.map((node) => [node.path, node]));
  let compared = 0;
  let mismatches = 0;
  let maxDelta = 0;
  let textMismatches = 0;
  const want = new Set();
  for (const node of golden.nodes) {
    if (node.path.includes("::") || !Array.isArray(node.layout)) continue;
    want.add(node.path);
    const got = byPath.get(node.path);
    if (!got || !Array.isArray(got.layout)) continue;
    compared += 1;
    let delta = 0;
    for (let i = 0; i < 4; i += 1) delta = Math.max(delta, Math.abs(node.layout[i] - got.layout[i]));
    maxDelta = Math.max(maxDelta, delta);
    if (delta > tolerance) mismatches += 1;
    // 行：文本切片序列必须一致（断行位置错会在这里显形）。
    const wantLines = (node.lines || []).map((line) => line.text).join("\u0000");
    const gotLines = (got.lines || []).map((line) => line.text).join("\u0000");
    if (wantLines !== gotLines) textMismatches += 1;
  }
  let onlyAdapted = 0;
  for (const node of table.nodes) {
    if (node.path.includes("::") || !Array.isArray(node.layout)) continue;
    if (!want.has(node.path)) onlyAdapted += 1;
  }
  return { compared, mismatches, maxDelta: round(maxDelta, 2), textMismatches, onlyReference: want.size - compared, onlyAdapted };
};

mkdirSync(outDir, { recursive: true });
const rows = [];
let passed = 0;
let regressions = 0;
const v1Pass = new Map((v1.cases || []).map((row) => [row.id, row.pass === true]));

for (const id of ids) {
  const tablePath = path.join(runtimeDir, id + ".json");
  const goldenPath = path.join(goldenDir, id + ".json");
  if (!existsSync(tablePath) || !existsSync(goldenPath)) {
    rows.push({ id, pass: false, pixels: null, glyph: null, rects: null, compared: null, maxDelta: null, text: null, onlyReference: 0, onlyAdapted: 0, reason: "缺运行时表" });
    continue;
  }
  const reportFile = path.join(tmp, id + ".json");
  const render = spawnSync(process.execPath, [
    path.join(root, "tools", "render-golden.mjs"),
    "--case", id,
    "--golden", tablePath,
    "--report", reportFile,
    "--text"
  ], { encoding: "utf8" });
  if (!existsSync(reportFile)) {
    rows.push({ id, pass: false, pixels: null, glyph: null, rects: null, compared: null, maxDelta: null, text: null, onlyReference: 0, onlyAdapted: 0, reason: "出图失败: " + String(render.stderr || render.stdout || "").trim().split("\n").slice(-1)[0] });
    continue;
  }
  const rendered = JSON.parse(readFileSync(reportFile, "utf8"));
  const boxes = compareBoxes(JSON.parse(readFileSync(goldenPath, "utf8")), JSON.parse(readFileSync(tablePath, "utf8")));
  const caseOut = path.join(outDir, id);
  mkdirSync(caseOut, { recursive: true });
  const renderPng = path.join(root, "out", "render", id, "render.png");
  const diffPng = path.join(root, "out", "render", id, "diff.png");
  if (existsSync(renderPng)) copyFileSync(renderPng, path.join(caseOut, "adapted.png"));
  if (existsSync(diffPng)) copyFileSync(diffPng, path.join(caseOut, "diff.png"));
  const ink = Number.isFinite(rendered.shiftWorst) ? round(rendered.shiftWorst, 2) : null;
  const reasons = [];
  if (!(rendered.ratio <= paintMax)) reasons.push("paint");
  if (rendered.largest > blobMax) reasons.push("blob");
  if (ink != null && ink > inkMax) reasons.push("ink");
  if (boxes.mismatches > 0) reasons.push("rects");
  if (boxes.textMismatches > 0) reasons.push("text");
  if (boxes.onlyReference + boxes.onlyAdapted > 0) reasons.push("structure");
  const pass = reasons.length === 0;
  if (pass) passed += 1;
  else if (v1Pass.get(id)) regressions += 1;
  rows.push({
    id,
    number: caseNumber.get(id) == null ? null : caseNumber.get(id),
    pass,
    paint: round(rendered.ratio, 4),
    blob: rendered.largest,
    ink,
    rects: boxes.mismatches,
    compared: boxes.compared,
    maxDelta: boxes.maxDelta,
    text: boxes.textMismatches,
    onlyReference: boxes.onlyReference,
    onlyAdapted: boxes.onlyAdapted,
    reason: reasons.join("+") || null
  });
  console.log((pass ? "PASS " : "FAIL ") + id
    + " · paint " + (rendered.ratio * 100).toFixed(2) + "%"
    + " · 连通块 " + rendered.largest + "px"
    + (ink == null ? "" : " · 墨迹 " + ink + "px")
    + " · 盒 " + boxes.mismatches + "/" + boxes.compared
    + (reasons.length ? " · " + reasons.join("+") : ""));
}

writeFileSync(path.join(outDir, "report.json"), JSON.stringify({
  engine: "typora",
  updatedAt: new Date().toISOString(),
  viewport,
  gate: { paintMax, blobMax, inkMax, tolerance },
  passed,
  total: rows.length,
  regressions,
  stale: 0,
  cases: rows
}, null, 2) + "\n");
console.log("[typora] v2 结论 " + passed + "/" + rows.length + " → " + path.relative(root, outDir));
