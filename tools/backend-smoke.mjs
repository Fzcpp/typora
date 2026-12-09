#!/usr/bin/env node
/**
 * 后端冒烟：假 UINode 树 → 请求 → wasm 内核 → 写回 node.layout。
 *
 *   node tools/backend-smoke.mjs
 *
 * 证明「兼容层的树 → 内核 → 树」这条管子通了；保真度另由黄金判定负责。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildRequest, applyBoxes, createRustBackend, styleFor } from "../src/layout/rust-backend.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distWasm = path.join(root, "layout-kernel", "dist", "layout_kernel.wasm");
const targetWasm = path.join(root, "layout-kernel", "target", "wasm32-unknown-unknown", "release", "layout_kernel.wasm");
const wasmFile = existsSync(distWasm) ? distWasm : targetWasm;
const bytes = readFileSync(wasmFile);
const { instance } = await WebAssembly.instantiate(bytes, {});
const api = instance.exports;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const kernel = {
  layout(request) {
    const input = encoder.encode(JSON.stringify(request));
    const pointer = api.alloc(input.length);
    new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
    const length = api.layout_len(pointer, input.length);
    const resultPointer = api.result_ptr();
    return JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, resultPointer, length)));
  }
};

// 没有文字的树：把保真问题排除掉，只看管子。
const textNode = (text) => ({ tag: "#text", tagName: "#text", text, children: [] });
const el = (tag, style, children = []) => ({ tag, tagName: tag, style, children });

const tree = el("body", { width: 800, height: 600, marginTop: 0, marginLeft: 0, paddingTop: 0, paddingLeft: 0, display: "block", position: "static", boxSizing: "content-box" }, [
  el("div", { width: 100, height: 50, marginTop: 10, marginLeft: 10, marginRight: 0, marginBottom: 0, display: "block", position: "static", boxSizing: "content-box", paddingTop: 0, paddingLeft: 0, borderTopWidth: 0, borderLeftWidth: 0 }, [textNode("  ")]),
  el("div", { width: 40, height: 20, marginTop: 5, marginLeft: 10, display: "block", position: "static", boxSizing: "content-box", paddingTop: 0, paddingLeft: 0, borderTopWidth: 0, borderLeftWidth: 0 }, [])
]);

const backend = createRustBackend({ kernel, measure: () => null });
backend.mount(tree);
backend.compute({ width: 800, height: 600 });

const rows = [];
const walk = (node, path) => {
  rows.push({ path, layout: node.layout });
  const counters = new Map();
  for (const child of node.children || []) {
    const tag = String(child.tag || "").toLowerCase();
    if (tag === "#text") continue;
    const index = (counters.get(tag) || 0) + 1;
    counters.set(tag, index);
    walk(child, path + "/" + tag + "[" + index + "]");
  }
};
walk(tree, "body");
for (const row of rows) console.log(row.path.padEnd(20), JSON.stringify(row.layout));

const second = rows.find((row) => row.path === "body/div[2]");
const expected = { x: 10, y: 65, w: 40, h: 20 };
const ok = second && Math.abs(second.layout.x - expected.x) < 0.5 && Math.abs(second.layout.y - expected.y) < 0.5;
console.log(ok ? "PASS body/div[2] 落在 (10,65)" : "FAIL body/div[2] 位置不对");
process.exit(ok ? 0 : 1);
