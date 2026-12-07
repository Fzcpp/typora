#!/usr/bin/env node
/**
 * 盒树自检基座。
 *
 *   node tools/verify-boxes.mjs --all                 校验全部黄金样本
 *   node tools/verify-boxes.mjs --golden a.json       只校验一个
 *   node tools/verify-boxes.mjs --golden a.json --candidate b.json --tolerance 0.5
 *   node tools/verify-boxes.mjs --canary              回显必须 PASS、偏移 5px 必须 FAIL
 *
 * 退出码：0 通过，1 失败，2 用法错误。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const goldenDir = path.join(root, "golden");

function parseArgs(argv) {
  const out = { tolerance: 0.5, all: false, canary: false, skipPseudo: false, layoutOnly: false, useLayout: false };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--all") out.all = true;
    else if (key === "--canary") out.canary = true;
    else if (key === "--golden") out.golden = path.resolve(argv[++i]);
    else if (key === "--candidate") out.candidate = path.resolve(argv[++i]);
    else if (key === "--tolerance") out.tolerance = Number(argv[++i]);
    else if (key === "--skip-pseudo") out.skipPseudo = true;
    else if (key === "--layout-only") out.layoutOnly = true;
    else if (key === "--use-layout") out.useLayout = true;
  }
  return out;
}

const config = parseArgs(process.argv.slice(2));
const load = (file) => JSON.parse(readFileSync(file, "utf8"));

// layoutOnly：只校验布局契约（path / rect / content）。布局内核不产出绘制字段，
// 拿完整文档的规则去卡它只会得到一堆无关的结构错。
function validate(doc, file, layoutOnly = false) {
  const errors = [];
  if (!doc || doc.version !== 0) errors.push("version 必须是 0");
  if (!doc || typeof doc.case !== "string" || !doc.case) errors.push("缺少 case");
  if (!doc || !doc.viewport || !Number.isFinite(doc.viewport.width) || !Number.isFinite(doc.viewport.height)) {
    errors.push("viewport 非法");
  }
  if (!doc || !Array.isArray(doc.nodes) || doc.nodes.length === 0) errors.push("nodes 为空");
  const seen = new Set();
  for (const [index, node] of (doc && doc.nodes ? doc.nodes : []).entries()) {
    const at = file + " #" + index + " " + (node && node.path ? node.path : "?");
    if (!node || typeof node.path !== "string" || !node.path) { errors.push(at + ": path 非法"); continue; }
    if (seen.has(node.path)) errors.push(at + ": path 重复");
    seen.add(node.path);
    for (const key of ["rect", "content"]) {
      const rect = node[key];
      if (!Array.isArray(rect) || rect.length !== 4 || rect.some((value) => !Number.isFinite(value))) {
        errors.push(at + ": " + key + " 非法");
      }
    }
    if (Array.isArray(node.rect) && Array.isArray(node.content)) {
      const [x, y, w, h] = node.rect;
      const [cx, cy, cw, ch] = node.content;
      if (cw > w + 0.01 || ch > h + 0.01) errors.push(at + ": content 大于 border box");
      if (cx < x - 0.01 || cy < y - 0.01) errors.push(at + ": content 起点越界");
    }
    if (layoutOnly) continue;
    if (typeof node.painted !== "boolean") errors.push(at + ": painted 必须是布尔");
    if (!node.style || typeof node.style !== "object") errors.push(at + ": style 缺失");
  }
  return errors;
}

// useLayout：黄金里的 layout 是「未变换布局盒」，rect 是视觉盒。
// 布局内核只该对 layout 负责，拿视觉盒判会把 transform 用例判成永远不过。
function compare(golden, candidate, tolerance, skipPseudo = false, useLayout = false) {
  const byPath = new Map(candidate.nodes.map((node) => [node.path, node]));
  // 伪元素不是布局节点：内核不产出它们，判定时两边一起排除，免得把「缺」算成错。
  const want = skipPseudo ? golden.nodes.filter((node) => !node.path.includes("::")) : golden.nodes;
  const known = new Set(want.map((node) => node.path));
  const missing = [];
  const deltas = [];
  for (const expected of want) {
    const got = byPath.get(expected.path);
    if (!got) { missing.push(expected.path); continue; }
    let max = 0;
    const reference = useLayout && Array.isArray(expected.layout) ? expected.layout : expected.rect;
    for (let i = 0; i < 4; i += 1) max = Math.max(max, Math.abs(reference[i] - got.rect[i]));
    if (max > tolerance) deltas.push({ path: expected.path, delta: max });
  }
  const extra = candidate.nodes.filter((node) => !known.has(node.path)).map((node) => node.path);
  return { missing, extra, deltas };
}

function judge(golden, candidate, tolerance, skipPseudo = false, layoutOnly = false, useLayout = false) {
  const errors = validate(candidate, "candidate", layoutOnly);
  const diff = compare(golden, candidate, tolerance, skipPseudo, useLayout);
  const pass = errors.length === 0 && diff.missing.length === 0 && diff.extra.length === 0 && diff.deltas.length === 0;
  return { pass, errors, diff };
}

function report(label, result) {
  const parts = [];
  if (result.errors.length) parts.push("结构 " + result.errors.length);
  if (result.diff.missing.length) parts.push("缺 " + result.diff.missing.length);
  if (result.diff.extra.length) parts.push("多 " + result.diff.extra.length);
  if (result.diff.deltas.length) parts.push("偏移 " + result.diff.deltas.length);
  console.log((result.pass ? "PASS " : "FAIL ") + label + (parts.length ? " · " + parts.join(" · ") : ""));
  for (const error of result.errors.slice(0, 5)) console.log("  " + error);
  for (const row of result.diff.deltas.slice(0, 5)) console.log("  " + row.path + " Δ" + row.delta.toFixed(2) + "px");
}

if (config.canary) {
  const files = existsSync(goldenDir)
    ? readdirSync(goldenDir).filter((name) => name.endsWith(".json")).sort()
    : [];
  if (!files.length) {
    console.error("[boxes] 没有黄金样本，先跑 node tools/golden.mjs --case <id>");
    process.exit(2);
  }
  const golden = load(path.join(goldenDir, files[0]));
  const echo = JSON.parse(JSON.stringify(golden));
  const drift = JSON.parse(JSON.stringify(golden));
  const target = drift.nodes.find((node) => node.painted && node.rect[2] > 0) || drift.nodes[1] || drift.nodes[0];
  target.rect[0] += 5;
  if (Array.isArray(target.content)) target.content[0] += 5;
  const echoResult = judge(golden, echo, config.tolerance);
  const driftResult = judge(golden, drift, config.tolerance);
  report("回显样本（应 PASS）", echoResult);
  report("故意偏移 5px（应 FAIL）", driftResult);
  const ok = echoResult.pass && !driftResult.pass;
  console.log(ok ? "[boxes] 金丝雀正常：能绿也能红" : "[boxes] 金丝雀失效：判定不可信");
  process.exit(ok ? 0 : 1);
}

const files = config.golden
  ? [config.golden]
  : config.all && existsSync(goldenDir)
    ? readdirSync(goldenDir).filter((name) => name.endsWith(".json")).sort().map((name) => path.join(goldenDir, name))
    : [];
if (!files.length) {
  console.error("[boxes] 用法: --all | --golden <file> [--candidate <file>] [--tolerance 0.5] | --canary");
  process.exit(2);
}

let failed = 0;
for (const file of files) {
  const golden = load(file);
  const errors = validate(golden, path.relative(root, file));
  if (errors.length) {
    failed += 1;
    report(path.relative(root, file), { pass: false, errors, diff: { missing: [], extra: [], deltas: [] } });
    continue;
  }
  const candidate = config.candidate ? load(config.candidate) : golden;
  const result = judge(golden, candidate, config.tolerance, config.skipPseudo, config.layoutOnly, config.useLayout);
  if (!result.pass) failed += 1;
  report(path.relative(root, file) + " · " + golden.nodes.length + " 节点", result);
}

console.log("[boxes] " + (files.length - failed) + "/" + files.length + " 通过");
process.exit(failed === 0 ? 0 : 1);
