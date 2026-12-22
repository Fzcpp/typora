// 构建期（Node 专用，不进浏览器包）engineHash 计算：对 PREBAKE_ENGINE_FILES 同一份文件列表算 SHA-256。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PREBAKE_ENGINE_FILES } from "../../src/layout/prebake-table.js";

export function computeEngineHash(rootDir) {
  const hash = createHash("sha256");
  for (const rel of PREBAKE_ENGINE_FILES) {
    const abs = path.join(rootDir, rel);
    const text = readFileSync(abs, "utf8").replace(/\r\n/g, "\n");
    hash.update(rel + "\0" + text + "\0", "utf8");
  }
  return hash.digest("hex");
}
