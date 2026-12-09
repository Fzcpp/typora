#!/usr/bin/env node
/**
 * 在 JS 宿主里跑 wasm 版布局内核，判定仍交给 verify-boxes（同一把尺子）。
 *
 *   node tools/wasm-layout.mjs --case box-sizing
 *   node tools/wasm-layout.mjs --all
 *
 * 这是 T4 的第一步：内核离开 node 进程、以 wasm 形态被 JS 调用。
 * 退出码：0 全过，1 有偏移，2 用法/环境错误。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const goldenDir = path.join(root, "golden");
const outDir = path.join(root, "out", "layout-wasm");
const distWasm = path.join(root, "layout-kernel", "dist", "layout_kernel.wasm");
const targetWasm = path.join(root, "layout-kernel", "target", "wasm32-unknown-unknown", "release", "layout_kernel.wasm");
const wasmFile = existsSync(distWasm) ? distWasm : targetWasm;

const args = { cases: [], all: false, tolerance: 0.5 };
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === "--case") args.cases.push(process.argv[++i]);
  else if (process.argv[i] === "--all") args.all = true;
  else if (process.argv[i] === "--tolerance") args.tolerance = Number(process.argv[++i]);
}
if (!args.cases.length && !args.all) {
  console.error("[wasm] 用法: node tools/wasm-layout.mjs --case <id> | --all");
  process.exit(2);
}
if (!existsSync(wasmFile)) {
  console.error("[wasm] 缺少 wasm 产物，先 cd layout-kernel && cargo build --release --target wasm32-unknown-unknown");
  process.exit(2);
}

const bytes = readFileSync(wasmFile);
const { instance } = await WebAssembly.instantiate(bytes, {});
const api = instance.exports;
const memory = api.memory;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const runKernel = (request) => {
  const input = encoder.encode(JSON.stringify(request));
  const pointer = api.alloc(input.length);
  new Uint8Array(memory.buffer, pointer, input.length).set(input);
  const length = api.layout_len(pointer, input.length);
  const resultPointer = api.result_ptr();
  const output = new Uint8Array(memory.buffer, resultPointer, length);
  return JSON.parse(decoder.decode(output));
};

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

const cases = args.all
  ? readdirSync(goldenDir).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).sort()
  : args.cases;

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
  let response = null;
  try {
    response = runKernel(requestOf(golden));
  } catch (error) {
    rows.push("ERROR " + id + " · wasm 抛出 " + String(error && error.message ? error.message : error));
    console.log(rows[rows.length - 1]);
    continue;
  }
  if (response.error) {
    rows.push("ERROR " + id + " · 内核报错 " + String(response.error).slice(0, 120));
    console.log(rows[rows.length - 1]);
    continue;
  }
  const dir = path.join(outDir, id);
  mkdirSync(dir, { recursive: true });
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
  rows.push(head);
  console.log(head);
  if (head.startsWith("PASS ")) passed += 1;
}

mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, "report.txt"), rows.join("\n") + "\n");
console.log("[wasm] " + passed + "/" + cases.length + " 通过 · 明细 " + path.relative(root, path.join(outDir, "report.txt")));
process.exit(passed === cases.length ? 0 : 1);
