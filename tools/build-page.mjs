#!/usr/bin/env node
/**
 * 把 switch 的构建产物组装成 typora 页面。
 *
 *   node tools/build-page.mjs --case box-sizing --case inline-boxes
 *
 * 复用 switch/tools/build-game.mjs 的编译结果（compiled.json + 资源），
 * 只替换引导脚本：页面加载 typora/src/boot.js，而不是 switch 的 canvas2d 运行时。
 */
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const switchDir = path.resolve(process.env.SWITCH_DIR || path.join(root, "..", "switch"));

function parseArgs(argv) {
  const out = { cases: [], outDir: path.join(root, "out"), viewport: "800x600", layout: "local" };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--case") out.cases.push(argv[++i]);
    else if (key === "--out") out.outDir = path.resolve(argv[++i]);
    else if (key === "--viewport") out.viewport = argv[++i];
    else if (key.startsWith("--layout=")) out.layout = key.slice("--layout=".length);
  }
  return out;
}

const config = parseArgs(process.argv.slice(2));
if (!config.cases.length) {
  console.error("[build] 用法: node tools/build-page.mjs --case <id> [--case <id>]");
  process.exit(2);
}

const layout = config.layout === "switch" ? "switch" : "local";
const targetRoot = layout === "switch" ? path.join(switchDir, "build-conformance-typora") : config.outDir;
const bootImport = layout === "switch" ? "../src/boot.js" : "../../src/boot.js";
if (layout === "switch") {
  // 把 typora/src 复制到 switch 的构建目录，判定集的静态服务（根在 switch）才能加载它。
  const srcOut = path.join(targetRoot, "src");
  rmSync(srcOut, { recursive: true, force: true });
  mkdirSync(targetRoot, { recursive: true });
  cpSync(path.join(root, "src"), srcOut, { recursive: true });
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
  const sourceDir = path.join(switchDir, "conformance", "cases", id);
  const buildDir = path.join(switchDir, "build-conformance", id);
  if (!existsSync(path.join(sourceDir, "index.html"))) {
    console.error("[build] 找不到用例: " + id);
    continue;
  }
  if (!existsSync(path.join(buildDir, "compiled.json"))) {
    const run = spawnSync(process.execPath, [
      path.join(switchDir, "tools", "build-game.mjs"),
      id,
      "--src", sourceDir,
      "--out", buildDir,
      "--viewport", config.viewport
    ], { cwd: switchDir, stdio: "inherit" });
    if (run.status !== 0) {
      console.error("[build] switch 构建失败: " + id);
      continue;
    }
  }
  const outDir = path.join(targetRoot, id);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(buildDir, outDir, { recursive: true });
  rmSync(path.join(outDir, "switch-boot.js"), { force: true });
  writeFileSync(path.join(outDir, "typora-boot.js"), "import \"" + bootImport + "\";\n");
  writeFileSync(path.join(outDir, "index.html"), indexHtml(id));
  built.push({ id, outDir });
}
for (const row of built) console.log("[build] " + row.id + " → " + row.outDir);
console.log("[build] " + built.length + " 个 typora 页面");
