#!/usr/bin/env node
/**
 * 产出判定集在 **typora 引擎**下的结论：report.json + 每例对比图。
 *
 *   node tools/conformance-typora.mjs                 # 全量（读 out/runtime 里已发的运行时表）
 *   node tools/conformance-typora.mjs --only=a,b --out verify-output/conformance-fast
 *
 * 数据来源全部是 typora 自己的口径：
 *  - paint：运行时表交给同一条绘制管线出图，与 Chrome 参考图比（边缘遮罩比，同 render-golden）；
 *  - 盒/文本/结构：运行时表逐节点对比黄金的 layout（黄金就是 Chrome 真盒）；
 *  - 用例编号与顺序取判定集索引 conformance/cases.json，盒容差取判定集规范的 3px。
 *
 * 产物写到 verify-output/conformance-typora/：report.json + <id>/{adapted.png,diff.png}，
 * 正是 switch-lab 看板要的形状。
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtimeDir = path.join(root, "out", "runtime");
const goldenDir = path.join(root, "golden");

const args = { only: null, out: null };
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === "--only") args.only = String(process.argv[++i] || "").split(",").filter(Boolean);
  else if (arg.startsWith("--only=")) args.only = arg.slice("--only=".length).split(",").filter(Boolean);
  else if (arg === "--out") args.out = process.argv[++i];
  else if (arg.startsWith("--out=")) args.out = arg.slice("--out=".length);
}
const outDir = args.out ? path.resolve(root, args.out) : path.join(root, "verify-output", "conformance-typora");

// 判据只看 typora 自己的口径：
// paint ≤0.5%（可见色差占比）、最大连通块 ≤16px、墨迹剖面位移 ≤0.5px，盒/文本/结构零差异。
const tolerance = 3;
const paintMax = 0.005;
const blobMax = 16;
const inkMax = 0.5;
// 墨迹重量比（我们 / 原版）的容差：修复后全量最大 12.7%，修复前 #91 的行带 13%～24%。
const inkMassMax = 0.15;
// 用例编号与顺序来自判定集索引；缺了它看板就没有编号，直接报错。
const caseIndexPath = path.join(root, "conformance", "cases.json");
if (!existsSync(caseIndexPath)) {
  console.error("[typora] 缺用例索引：" + caseIndexPath);
  process.exit(2);
}
const caseIndex = JSON.parse(readFileSync(caseIndexPath, "utf8")).cases || [];
const caseNumber = new Map(caseIndex.map((row) => [row.id, row.number]));
const ids = caseIndex.map((row) => row.id).filter((id) => !args.only || args.only.includes(id));
if (!ids.length) { console.error("[typora] 没有可跑的用例"); process.exit(2); }
// 视口口径由判定集固定，出报告时以实际读到的黄金为准。
let viewport = null;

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
const requestedJobs = Number(process.env.TYPORA_CONFORMANCE_JOBS) || 2;
const conformanceJobs = Math.max(1, Math.min(8, requestedJobs));
const rows = new Array(ids.length);
const renderDependencies = [
  "tools/render-golden.mjs", "src/render-golden.js", "src/gl/renderer.js",
  "src/background.js", "src/text/glyphs.js", "src/page/boot.js", "src/page/scene.js", "src/page/range.js", "src/page/css.js",
  "src/page/svg-markup.js", "src/page/mask.js", "compat/src/css/transform.js", "compat/src/ui/tree.js"
];
const renderSourceHash = createHash("sha256");
for (const relative of renderDependencies) {
  renderSourceHash.update(relative);
  renderSourceHash.update(readFileSync(path.join(root, relative)));
}
let browserVersion = String(process.env.CHROME || "playwright-default");
if (process.env.CHROME) {
  try { browserVersion = execFileSync(process.env.CHROME, ["--version"], { encoding: "utf8", timeout: 5000 }).trim(); }
  catch { browserVersion = "version-unavailable:" + browserVersion; }
}
const renderSourceKey = renderSourceHash.digest("hex") + "|" + process.version + "|" + process.platform + "|" + browserVersion;

function renderOne(id, reportFile) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      path.join(root, "tools", "render-golden.mjs"),
      "--case", id,
      "--golden", path.join(runtimeDir, id + ".json"),
      "--report", reportFile,
      "--ready-timeout", String(Number(process.env.TYPORA_RENDER_READY_TIMEOUT) || 15000),
      "--text"
    ], { cwd: root, env: process.env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => resolve({ status: 127, stderr: stderr + error.message }));
    child.once("close", (status, signal) => resolve({ status: status == null ? (signal ? 128 : 1) : status, stderr }));
  });
}

async function runCase(id, index) {
  const tablePath = path.join(runtimeDir, id + ".json");
  const goldenPath = path.join(goldenDir, id + ".json");
  if (!existsSync(tablePath) || !existsSync(goldenPath)) {
    return { id, number: caseNumber.get(id) == null ? null : caseNumber.get(id), pass: false, paint: null, blob: null, ink: null, rects: null, compared: null, maxDelta: null, text: null, onlyReference: 0, onlyAdapted: 0, reason: "缺运行时表" };
  }
  const caseOut = path.join(outDir, id);
  const reportFile = path.join(tmp, id + ".json");
  const renderPng = path.join(root, "out", "render", id, "render.png");
  const diffPng = path.join(root, "out", "render", id, "diff.png");
  const referencePath = path.join(root, "verify-output", "conformance", id, "reference.png");
  const cacheHash = createHash("sha256");
  cacheHash.update(renderSourceKey);
  for (const input of [tablePath, goldenPath, referencePath]) {
    cacheHash.update(input);
    cacheHash.update(existsSync(input) ? readFileSync(input) : "<missing>");
  }
  const cacheKey = cacheHash.digest("hex");
  const cacheFile = path.join(caseOut, "render-cache.json");
  let rendered = null;
  let cacheHit = false;
  try {
    const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (cached.key === cacheKey && cached.rendered && existsSync(renderPng) && existsSync(diffPng)) {
      rendered = cached.rendered;
      cacheHit = true;
    }
  } catch { /* stale or missing cache: re-render */ }
  if (!cacheHit) {
    const child = await renderOne(id, reportFile);
    if (!existsSync(reportFile)) {
      return { id, number: caseNumber.get(id) == null ? null : caseNumber.get(id), pass: false, paint: null, blob: null, ink: null, rects: null, compared: null, maxDelta: null, text: null, onlyReference: 0, onlyAdapted: 0, reason: "出图失败 (exit " + child.status + "): " + String(child.stderr || "").trim().split("\n").slice(-1)[0] };
    }
    rendered = JSON.parse(readFileSync(reportFile, "utf8"));
    mkdirSync(caseOut, { recursive: true });
    writeFileSync(cacheFile, JSON.stringify({ key: cacheKey, rendered }));
  }
  const goldenDoc = JSON.parse(readFileSync(goldenPath, "utf8"));
  if (!viewport && goldenDoc.viewport) viewport = goldenDoc.viewport;
  const boxes = compareBoxes(goldenDoc, JSON.parse(readFileSync(tablePath, "utf8")));
  mkdirSync(caseOut, { recursive: true });
  if (existsSync(renderPng)) copyFileSync(renderPng, path.join(caseOut, "adapted.png"));
  if (existsSync(diffPng)) copyFileSync(diffPng, path.join(caseOut, "diff.png"));
  const ink = Number.isFinite(rendered.shiftWorst) ? round(rendered.shiftWorst, 2) : null;
  const inkMass = Number.isFinite(rendered.inkMassWorst) ? round(rendered.inkMassWorst, 4) : null;
  const reasons = [];
  if (!(rendered.ratio <= paintMax)) reasons.push("paint");
  if (rendered.largest > blobMax) reasons.push("blob");
  if (ink != null && ink > inkMax) reasons.push("ink");
  if (inkMass != null && inkMass > inkMassMax) reasons.push("ink-mass");
  if (Array.isArray(rendered.errors) && rendered.errors.length) reasons.push("render-errors");
  if (boxes.mismatches > 0) reasons.push("rects");
  if (boxes.textMismatches > 0) reasons.push("text");
  if (boxes.onlyReference + boxes.onlyAdapted > 0) reasons.push("structure");
  const pass = reasons.length === 0;
  const row = {
    id,
    number: caseNumber.get(id) == null ? null : caseNumber.get(id),
    pass,
    paint: round(rendered.ratio, 4),
    blob: rendered.largest,
    ink,
    inkMass,
    rects: boxes.mismatches,
    compared: boxes.compared,
    maxDelta: boxes.maxDelta,
    text: boxes.textMismatches,
    onlyReference: boxes.onlyReference,
    onlyAdapted: boxes.onlyAdapted,
    reason: reasons.join("+") || null
  };
  console.log("[typora-case " + (index + 1) + "/" + ids.length + "] " + (pass ? "PASS " : "FAIL ") + id
    + " · paint " + (rendered.ratio * 100).toFixed(2) + "%"
    + " · 连通块 " + rendered.largest + "px"
    + (ink == null ? "" : " · 墨迹 " + ink + "px")
    + (inkMass == null ? "" : " · 墨重 " + (inkMass * 100).toFixed(1) + "%")
    + " · 盒 " + boxes.mismatches + "/" + boxes.compared
    + (cacheHit ? " · cache" : "")
    + (reasons.length ? " · " + reasons.join("+") : ""));
  return row;
}

let nextCase = 0;
await Promise.all(Array.from({ length: Math.min(conformanceJobs, ids.length) }, async () => {
  while (nextCase < ids.length) {
    const index = nextCase++;
    rows[index] = await runCase(ids[index], index);
  }
}));
const passed = rows.filter((row) => row && row.pass).length;

writeFileSync(path.join(outDir, "report.json"), JSON.stringify({
  engine: "typora",
  updatedAt: new Date().toISOString(),
  viewport: viewport || { width: 800, height: 600 },
  gate: { paintMax, blobMax, inkMax, inkMassMax, tolerance },
  passed,
  total: rows.length,
  cases: rows
}, null, 2) + "\n");
rmSync(tmp, { recursive: true, force: true });
console.log("[typora] v2 结论 " + passed + "/" + rows.length + " → " + path.relative(root, outDir));
console.log("[typora] render workers " + Math.min(conformanceJobs, ids.length) + " · TYPORA_CONFORMANCE_JOBS=1..8");
process.exitCode = passed === rows.length ? 0 : 1;
