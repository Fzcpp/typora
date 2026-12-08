#!/usr/bin/env node
/**
 * Rust 布局内核的判定回路。
 *
 *   node tools/layout-rust.mjs --case box-sizing
 *   node tools/layout-rust.mjs --all
 *
 * 请求只带样式与结构，结果只带盒子；判定交给 verify-boxes（同一把尺子）。
 * 退出码：0 全过，1 有偏移，2 用法/环境错误。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const goldenDir = path.join(root, "golden");
const outDir = path.join(root, "out", "layout");
const binary = path.join(root, "layout-kernel", "target", "release", process.platform === "win32" ? "layout-kernel.exe" : "layout-kernel");

const args = { cases: [], all: false, tolerance: 0.5, verbose: false };
for (let i = 2; i < process.argv.length; i += 1) {
  const key = process.argv[i];
  if (key === "--case") args.cases.push(process.argv[++i]);
  else if (key === "--all") args.all = true;
  else if (key === "--tolerance") args.tolerance = Number(process.argv[++i]);
  else if (key === "--verbose") args.verbose = true;
}
if (!args.cases.length && !args.all) {
  console.error("[layout] 用法: node tools/layout-rust.mjs --case <id> | --all");
  process.exit(2);
}
if (!existsSync(binary)) {
  console.error("[layout] 内核未编译: cd layout-kernel && cargo build --release");
  process.exit(2);
}

const cases = args.all
  ? readdirSync(goldenDir).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).sort()
  : args.cases;

// 黄金 → 内核请求：只给结构、样式、文本，一个坐标都不给。
const requestOf = (golden) => ({
  viewport: golden.viewport,
  nodes: golden.nodes
    .filter((node) => !node.path.includes("::"))
    .map((node) => ({
      path: node.path,
      parent: node.path.includes("/") ? node.path.slice(0, node.path.lastIndexOf("/")) : null,
      tag: node.tag,
      text: node.text || "",
      style: node.style || {},
      ...(node.textMetrics ? { textMetrics: node.textMetrics } : {}),
      ...(node.inline ? { inline: node.inline } : {}),
      ...(node.fontMetrics ? { fontMetrics: node.fontMetrics } : {}),
      ...(node.intrinsic ? { intrinsic: node.intrinsic } : {})
    }))
});

let passed = 0;
const rows = [];
for (const id of cases) {
  const goldenFile = path.join(goldenDir, id + ".json");
  if (!existsSync(goldenFile)) {
    rows.push("ERROR " + id + " · 缺少黄金");
    console.log(rows[rows.length - 1]);
    continue;
  }
  const golden = JSON.parse(readFileSync(goldenFile, "utf8"));
  const run = spawnSync(binary, [], { input: JSON.stringify(requestOf(golden)), encoding: "utf8" });
  if (run.status !== 0) {
    rows.push("ERROR " + id + " · 内核退出 " + run.status + " " + String(run.stderr || "").trim().slice(0, 160));
    console.log(rows[rows.length - 1]);
    continue;
  }
  let response = null;
  try { response = JSON.parse(run.stdout); } catch {
    rows.push("ERROR " + id + " · 内核输出不是 JSON");
    console.log(rows[rows.length - 1]);
    continue;
  }
  const dir = path.join(outDir, id);
  mkdirSync(dir, { recursive: true });
  // verify-boxes 要的是完整文档：把 case / viewport 补回去，nodes 用内核的。
  const candidate = { version: 0, case: id, viewport: golden.viewport, nodes: response.nodes };
  const candidateFile = path.join(dir, "candidate.json");
  writeFileSync(candidateFile, JSON.stringify(candidate, null, 1));
  const verify = spawnSync(process.execPath, [
    path.join(root, "tools", "verify-boxes.mjs"),
    "--golden", goldenFile,
    "--candidate", candidateFile,
    "--tolerance", String(args.tolerance),
    "--skip-pseudo",
    "--layout-only",
    "--use-layout"
  ], { encoding: "utf8" });
  const output = String(verify.stdout || "").trim().split(/\r?\n/);
  const head = output.find((line) => line.startsWith("PASS ") || line.startsWith("FAIL ")) || ("ERROR " + id);
  // verify-boxes 自己还会打一行 [boxes] 汇总，别混进偏移明细里。
  const details = output.slice(1).filter((line) => !line.startsWith("[boxes]"));
  const detail = args.verbose ? details.slice(0, 5) : details.slice(0, 2);
  rows.push(head + (detail.length ? " · " + detail.join(" · ") : ""));
  console.log(rows[rows.length - 1]);
  if (head.startsWith("PASS ")) passed += 1;
}

const log = path.join(outDir, "report.txt");
mkdirSync(outDir, { recursive: true });
writeFileSync(log, rows.join("\n") + "\n");
console.log("[layout] " + passed + "/" + cases.length + " 通过 · 明细 " + path.relative(root, log));
process.exit(passed === cases.length ? 0 : 1);
