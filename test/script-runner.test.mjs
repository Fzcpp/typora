import test from "node:test";
import assert from "node:assert/strict";
import { createGameScriptRunner } from "../src/page/script-runner.js";

// 纯 Node 回归：网页路径先按原样用 Function 同步执行；只有解析到顶层 await
// （metro-dash 的 ESM 风格 bundle）时才回退 AsyncFunction，并保留参数遮蔽 compat 全局语义。

test("普通脚本仍走 Function：同步执行、参数遮蔽 compat 全局", () => {
  const { run, mode } = createGameScriptRunner(
    "result.document = document; result.tag = window; result.done = true;",
    ["document", "window", "result"]
  );
  assert.equal(mode, "function");
  const result = {};
  const returned = run("shim-document", "shim-window", result);
  assert.equal(returned, undefined, "非 async 脚本不应返回 Promise（时序不变）");
  assert.deepEqual(result, { document: "shim-document", tag: "shim-window", done: true });
  assert.equal(globalThis.document, undefined, "不能落到真实全局");
});

test("顶层 await 自动回退 AsyncFunction，await 前同步执行、await 后继续且参数遮蔽保留", async () => {
  const { run, mode } = createGameScriptRunner(
    "result.before = document; const value = await Promise.resolve(window); result.value = value; result.after = true;",
    ["document", "window", "result"]
  );
  assert.equal(mode, "async");
  const result = {};
  const promise = run("shim-doc", "shim-win", result);
  assert.equal(typeof promise.then, "function", "async 入口返回 Promise");
  assert.equal(result.before, "shim-doc", "第一个 await 之前应同步执行");
  assert.equal(result.after, undefined, "await 之后的代码要等微任务恢复");
  await promise;
  assert.deepEqual(result, { before: "shim-doc", value: "shim-win", after: true });
  assert.equal(globalThis.document, undefined);
});

test("AsyncFunction 路径的异步异常通过 Promise 拒绝传播", async () => {
  const { run, mode } = createGameScriptRunner("await 0; throw new Error('tla-boom');", []);
  assert.equal(mode, "async");
  await assert.rejects(Promise.resolve().then(() => run()), /tla-boom/);
});

test("回退开关 __typoraDisableAsyncGameScript=true 禁用回退，顶层 await 抛原 SyntaxError", () => {
  globalThis.__typoraDisableAsyncGameScript = true;
  try {
    assert.throws(
      () => createGameScriptRunner("const x = await Promise.resolve(1);", []),
      (error) => error instanceof SyntaxError && /await is only valid/.test(error.message)
    );
  } finally {
    delete globalThis.__typoraDisableAsyncGameScript;
  }
});

test("真正的语法错误仍抛原 Function SyntaxError（不被 AsyncFunction 重试掩盖）", () => {
  assert.throws(
    () => createGameScriptRunner("const = ;", ["document"]),
    (error) => error instanceof SyntaxError && /Unexpected token/.test(error.message)
  );
});
