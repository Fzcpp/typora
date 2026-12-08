#!/usr/bin/env node
/**
 * 逐行比「黄金（Chrome）vs 内核」的文字行盒。
 *
 *   node tools/lines-diff.mjs --case text-wrap
 *   node tools/lines-diff.mjs --all
 *
 * 比的是：行数、字符区间（切出来的文本）、x、宽度、基线（baseline 是文字基线）。
 * 盒子判定（verify-boxes）只看元素盒，看不见断行与基线，所以这一层要单独量。
 * 退出码：0 全过，1 有偏移，2 用法/环境错误。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const goldenDir = path.join(root, "golden");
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
  console.error("[lines] 用法: node tools/lines-diff.mjs --case <id> | --all");
  process.exit(2);
}
if (!existsSync(binary)) {
  console.error("[lines] 内核未编译: cd layout-kernel && cargo build --release");
  process.exit(2);
}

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

const round = (value) => Math.round(value * 100) / 100;
const cases = args.all
  ? readdirSync(goldenDir).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).sort()
  : args.cases;

let passed = 0;
let checked = 0;
const rows = [];
for (const id of cases) {
  const file = path.join(goldenDir, id + ".json");
  if (!existsSync(file)) {
    rows.push("ERROR " + id + " · 缺少黄金");
    console.log(rows[rows.length - 1]);
    continue;
  }
  const golden = JSON.parse(readFileSync(file, "utf8"));
  const run = spawnSync(binary, [], { input: JSON.stringify(requestOf(golden)), encoding: "utf8" });
  if (run.status !== 0) {
    rows.push("ERROR " + id + " · 内核退出 " + run.status + " " + String(run.stderr || "").trim().slice(0, 160));
    console.log(rows[rows.length - 1]);
    continue;
  }
  const response = JSON.parse(run.stdout);
  const byPath = new Map(response.nodes.map((node) => [node.path, node]));
  const problems = [];
  for (const node of golden.nodes) {
    if (node.path.includes("::")) continue;
    const want = node.lines || [];
    const got = (byPath.get(node.path) || {}).lines || [];
    if (want.length !== got.length) {
      problems.push(node.path + " 行数 " + got.length + " want " + want.length);
      continue;
    }
    const text = node.text || "";
    for (let i = 0; i < want.length; i += 1) {
      const a = want[i];
      const b = got[i];
      const slice = text.slice(b.start, b.end);
      if (slice !== a.text) {
        problems.push(node.path + " #" + i + " 文本「" + slice + "」want「" + a.text + "」");
      }
      for (const key of ["x", "width", "baseline"]) {
        const delta = Math.abs(Number(b[key]) - Number(a[key]));
        if (delta > args.tolerance) {
          problems.push(node.path + " #" + i + " " + key + " " + round(b[key]) + " want " + round(a[key]));
        }
      }
      checked += 1;
    }
  }
  if (!problems.length) {
    passed += 1;
    if (args.verbose) console.log("PASS " + id);
    continue;
  }
  rows.push("FAIL " + id + " · " + problems.slice(0, args.verbose ? 8 : 3).join(" · "));
  console.log(rows[rows.length - 1]);
}

console.log("[lines] " + passed + "/" + cases.length + " 通过 · 行盒 " + checked + " 个");
process.exit(passed === cases.length ? 0 : 1);
