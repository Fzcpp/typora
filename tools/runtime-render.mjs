#!/usr/bin/env node
/**
 * 运行时渲染：把 out/runtime/<case>.json（运行时算出来的盒与行盒）喂给同一条绘制管线，
 * 与 Chrome 的参考图比 paint。
 *
 *   node tools/runtime-render.mjs              # 全部
 *   node tools/runtime-render.mjs --case <id>
 *
 * 这是 D3a 的前身：盒子与行盒全部来自运行时（measure.js + Rust 内核），
 * 黄金只用来当参考图。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let runtimeDir = path.join(root, "out", "runtime");
const runner = path.join(root, "tools", "render-golden.mjs");

const args = { cases: [] };
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === "--case") args.cases.push(process.argv[++i]);
  else if (process.argv[i] === "--dir") runtimeDir = path.resolve(process.argv[++i]);
}
const ids = args.cases.length
  ? args.cases
  : readdirSync(runtimeDir)
    .filter((name) => name.endsWith(".json") && !name.endsWith(".request.json"))
    .map((name) => name.slice(0, -5))
    .sort();
if (!ids.length) {
  console.error("[runtime-render] 没有运行时黄金：先跑 node tools/runtime-layout.mjs --all --emit-dir out/runtime");
  process.exit(2);
}

const rows = [];
let paintSum = 0;
let painted = 0;
for (const id of ids) {
  const golden = path.join(runtimeDir, id + ".json");
  if (!existsSync(golden)) {
    rows.push("ERROR " + id + " · 缺运行时黄金");
    console.log(rows[rows.length - 1]);
    continue;
  }
  const run = spawnSync(process.execPath, [runner, "--case", id, "--golden", golden], { encoding: "utf8" });
  const line = String(run.stdout || "").split("\n").find((entry) => entry.startsWith("PASS ") || entry.startsWith("FAIL "));
  const verdict = line || ("ERROR " + id + " · " + String(run.stderr || "").trim().split("\n").pop());
  rows.push(verdict);
  console.log(verdict);
  const match = /paint ([\d.]+)%/.exec(verdict);
  if (match) { paintSum += Number(match[1]); painted += 1; }
}
const passed = rows.filter((line) => line.startsWith("PASS ")).length;
mkdirSync(path.join(root, "out", "render"), { recursive: true });
writeFileSync(path.join(root, "out", "runtime", "report.txt"), rows.join("\n") + "\n");
console.log("[runtime-render] " + passed + "/" + ids.length + " 通过 · 平均 paint " + (painted ? (paintSum / painted).toFixed(3) : "0") + "%");
process.exit(passed === ids.length ? 0 : 1);
