#!/usr/bin/env node
/**
 * 把判定用例编译成 typora 页面。
 *
 *   node tools/build-page.mjs --case box-sizing --case inline-boxes
 *
 * 复用本仓库兼容层的 tools/build-game.mjs 产出 compiled.json 与资源，
 * 只把引导脚本换成 typora 的：布局走 Rust 内核，绘制走 WebGL2。
 */
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const compatDir = path.join(root, "compat");

function parseArgs(argv) {
  const out = { cases: [], outDir: path.join(root, "out"), viewport: "800x600" };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--case") out.cases.push(argv[++i]);
    else if (key === "--out") out.outDir = path.resolve(argv[++i]);
    else if (key === "--viewport") out.viewport = argv[++i];
  }
  return out;
}

const config = parseArgs(process.argv.slice(2));
if (!config.cases.length) {
  console.error("[build] 用法: node tools/build-page.mjs --case <id> [--case <id>]");
  process.exit(2);
}

const indexHtml = (id) => [
  "<!doctype html>",
  "<html lang=\"zh-CN\">",
  "<head>",
  "<meta charset=\"utf-8\">",
  "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
  "<title>typora · " + id + "</title>",
  "<style>html, body { margin: 0; padding: 0; background: #05070c; overflow: hidden; }",
  "body > canvas { display: block; }</style>",
  "</head>",
  "<body>",
  "<script type=\"module\" src=\"./typora-boot.js\"></script>",
  "</body>",
  "</html>",
  ""
].join("\n");

const built = [];
for (const id of config.cases) {
  const sourceDir = path.join(root, "conformance", "cases", id);
  if (!existsSync(path.join(sourceDir, "index.html"))) {
    console.error("[build] 找不到用例: " + id);
    continue;
  }
  const outDir = path.join(config.outDir, id);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const run = spawnSync(process.execPath, [
    path.join(compatDir, "tools", "build-game.mjs"),
    id,
    "--src", sourceDir,
    "--out", outDir,
    "--viewport", config.viewport
  ], { cwd: root, stdio: "inherit" });
  if (run.status !== 0) {
    console.error("[build] 兼容层编译失败: " + id);
    continue;
  }
  writeFileSync(path.join(outDir, "typora-boot.js"), [
    'import { startTypora } from "../../src/page/boot.js";',
    "await startTypora({",
    '  compatBase: "../../compat/src",',
    '  wasmUrl: "../../layout-kernel/dist/layout_kernel.wasm",',
    '  compiledUrl: "./compiled.json",',
    '  scriptUrl: "./game.iife.js"',
    "});",
    ""
  ].join("\n"));
  writeFileSync(path.join(outDir, "index.html"), indexHtml(id));
  built.push({ id, outDir });
}
for (const row of built) console.log("[build] " + row.id + " → " + row.outDir);
console.log("[build] " + built.length + " 个 typora 页面");
