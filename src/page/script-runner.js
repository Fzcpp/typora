/**
 * 游戏脚本执行器构造（网页/运行时兜底路径；微信真机走 build-wx 的 runGame 静态入口）。
 *
 * 网页路径沿用带参数作用域的执行方式：参数名来自 compat scope 的键
 * （document/window/...），把 DOM shim 注入游戏代码，不能让游戏拿到浏览器真实全局。
 * 多数游戏 bundle 是普通脚本，用 Function 同步构造/同步开跑即可，时序不变。
 * esbuild 保留 ESM 语义的 bundle 可能带顶层 await（如 metro-dash 的
 * `const [...] = await Promise.all([...])`）：Classic Function 解析期直接抛
 * SyntaxError。此时改用 AsyncFunction——async 函数体允许顶层 await，参数遮蔽、
 * 非严格模式与 this 语义都与 Function 一致；不含 await 的脚本仍走原 Function 路径。
 *
 * 回退开关：globalThis.__typoraDisableAsyncGameScript=true 时禁用 AsyncFunction
 * 重试，恢复旧行为（含旧的 SyntaxError）。
 */
let asyncFunctionCtorCache;

/** 取真正可解析顶层 await 的 AsyncFunction 构造器；转译/旧 JSVM 退化为普通 Function 时返回 null。 */
export function resolveAsyncFunctionCtor() {
  if (asyncFunctionCtorCache !== undefined) return asyncFunctionCtorCache;
  asyncFunctionCtorCache = null;
  try {
    const ctor = Object.getPrototypeOf(async function () {}).constructor;
    if (typeof ctor === "function" && ctor !== Function) {
      // SWC 等转译后 async 函数可能变成普通函数/生成器，取到的构造器未必接受顶层 await；
      // 构造一个带 await 的空函数探针确认（只编译不执行）。
      new ctor("await 0;");
      asyncFunctionCtorCache = ctor;
    }
  } catch {
    asyncFunctionCtorCache = null;
  }
  return asyncFunctionCtorCache;
}

/**
 * 构造游戏入口执行函数。
 * @param {string} source 游戏 bundle 源码
 * @param {string[]} names 注入参数名（compat scope 的合法标识符键）
 * @param {{ disableAsync?: boolean }} [options] 测试/回退显式覆盖
 * @returns {{ run: Function, mode: "function" | "async" }}
 */
export function createGameScriptRunner(source, names, options = {}) {
  const params = names.join(",");
  const disableAsync = options.disableAsync !== undefined
    ? options.disableAsync === true
    : globalThis.__typoraDisableAsyncGameScript === true;
  try {
    return { run: new Function(params, source), mode: "function" };
  } catch (classicError) {
    if (disableAsync) throw classicError;
    const AsyncFunction = resolveAsyncFunctionCtor();
    if (!AsyncFunction) throw classicError;
    try {
      return { run: new AsyncFunction(params, source), mode: "async" };
    } catch {
      // 真正的语法错误仍抛原 Function 的报错，保持既有诊断口径。
      throw classicError;
    }
  }
}

export function resetAsyncFunctionCtorCacheForTest() {
  asyncFunctionCtorCache = undefined;
}
