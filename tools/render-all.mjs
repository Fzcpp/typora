#!/usr/bin/env node
/**
 * 全量渲染扫描：对 golden/ 下每个样本跑一遍 render-golden，汇总 PASS/FAIL。
 *
 *   node tools/render-all.mjs
 *
 * 只用于盘点缺口，不替代逐例的详细报告（out/render/<id>/diff.png）。
 */
import { spawnSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const goldenDir = path.join(root, "golden");
const runner = path.join(root, "tools", "render-golden.mjs");
const ids = readdirSync(goldenDir).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).sort();

const rows = [];
for (const id of ids) {
  const run = spawnSync(process.execPath, [runner, "--case", id], { encoding: "utf8" });
  const line = String(run.stdout || "").split("\n").find((entry) => entry.startsWith("PASS ") || entry.startsWith("FAIL "));
  rows.push(line || ("ERROR " + id));
  console.log(rows[rows.length - 1]);
}

const passed = rows.filter((line) => line.startsWith("PASS ")).length;
const log = path.join(root, "out", "render", "report.txt");
writeFileSync(log, rows.join("\n") + "\n");
console.log("[render-all] " + passed + "/" + rows.length + " 通过 · 明细 " + path.relative(root, log));
process.exit(passed === rows.length ? 0 : 1);
