/**
 * 微信小游戏入口（由 `tools/build-wx.mjs` 打包成 IIFE 的 `game.js`）。
 *
 * 顺序：
 *   1) 装浏览器形状的全局（document/window/fetch/WebAssembly/rAF）；
 *   2) 建 wx 平台（画布、触摸、存储、网络）；
 *   3) 启动 typora 运行时，资源从代码包里读（compiled.json / wasm / game.iife.js）。
 */
import { installWxGlobals } from "./wx-globals.js";
import { createWxPlatform } from "../../compat/src/platform/wx.js";
import * as compat from "../../compat/src/bundle.js";
import { startTypora } from "./boot.js";

export async function startWxGame(options = {}) {
  const wx = options.wx || globalThis.wx;
  if (!wx) throw new Error("[wx-entry] 没有 wx 对象（不在小游戏环境？）");
  const globals = installWxGlobals(wx, options);
  const platform = createWxPlatform({ wx });
  return startTypora({
    platform,
    compat,
    path2D: globals.Path2D || null,
    wasmUrl: options.wasmUrl || "./layout_kernel.wasm",
    compiledUrl: options.compiledUrl || "./compiled.json",
    scriptUrl: options.scriptUrl || "./game.iife.js",
    // build-wx 生成的入口把游戏源码静态内联成 runGame(scope)：小游戏包内 .js
    // 读不了文件、JSVM 又禁用 Function/eval，字符串执行不可行（真机实测）。
    runGame: options.runGame || null
  });
}

export default startWxGame;
