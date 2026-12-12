# 微信小游戏适配手册（2026-12-12）

> **当前状态（2026-12-12）**：羊了个羊已通过 typora 适配层在真实微信开发者工具模拟器跑通
> （菜单 → 教程 → 牌局 → 点牌入槽，控制台零错误），提交 `705f35a`。零游戏源码改动。
> 本文记录打包管线、浏览器 mock 与真实 wx 的关键差异、逐项踩坑根因和真机冒烟清单。
> **改 wx 入口（`src/page/boot.js`、`wx-globals.js`、`compat/src/platform/wx.js`）、
> `tools/build-wx.mjs` 或 compat 的 canvas/GL 补丁前先读一遍，改完按第 5 节清单验证。**

## 1. 结论与边界

- 网页版 three.js 游戏（DOM+Canvas）→ typora 适配版（Rust 布局内核 + WebGL2）→ 微信小游戏包，游戏仓库源码一行不改；所有平台差异收敛在适配层与构建期生成代码里。
- 已验证范围：**开发者工具模拟器**（NW + JSVM 子上下文，基础库 3.18.1）。真机 / iOS JSVM **尚未验证**，上线前仍需真机预览或云测一轮。
- 整包大小参考（羊了个羊）：`game.js` 约 1.8MB（运行时+兼容层+游戏源码内联）+ `compiled.json` 211KB + `layout_kernel.wasm` 520KB + `assets/` 16KB，远低于主包上限。

## 2. 打包管线

在总站根目录与 `typora/` 下执行（PowerShell 路径按本机替换）：

```powershell
# 1) 游戏网页产物（游戏子仓库内）
cd games/sheep-sheep
npm run build; npm run stage

# 2) typora 网页适配版（typora/ 内，只打自己负责的游戏，不要整站 rm 重建）
node tools/build-game.mjs sheep-sheep `
  --src ../games/sheep-sheep/site `
  --out ../site/typora/sheep-sheep `
  --runtime-prefix ../src --compat-prefix ../compat/src --wasm ../layout_kernel.wasm

# 3) 微信小游戏包（输出到临时目录，不要带 mock 页的 out/wx/）
node tools/build-wx.mjs sheep-sheep `
  --out ../site/typora/sheep-sheep `
  --dist out/wx-real/sheep-sheep

# 4) 复制到目标小游戏工程：只覆盖 game.js / game.json / compiled.json /
#    layout_kernel.wasm / assets/，保留目标工程原有的
#    project.config.json（真实 AppID、compileType:"game"）和
#    project.private.config.json（libVersion 等），不要用生成包的 touristappid 覆盖。
```

复制后逐文件与临时产物做 SHA256 比对。模板工程残留的 `js/`、`images/`、`audio/` 与新包无引用时可移出工程目录（先 grep 包内确认无 `images/`、`audio/`、`js/main` 引用），移出前备份到工程同级目录，不要直接删除。

### 生成入口（静态内联）

`build-wx.mjs` 不再把 `game.iife.js` 当文件打进包、运行时读取，而是构建时生成临时入口 `out/.wx-entry-gen.js`（构建后自动删除）：

```js
import { startWxGame } from "../src/page/wx-entry.js";
function __typoraRunGameInner(document, window, location, /* …共 31 个兼容层作用域名… */) {
  /* game.iife.js 源码原样 */
}
function __typoraRunGame(scope) {
  return __typoraRunGameInner(scope.document, scope.window, /* … */);
}
startWxGame({ wasmUrl, compiledUrl, scriptUrl, runGame: __typoraRunGame });
```

参数名单就是兼容层 `installDomShim` 装的别名表（`compat/src/dom/shim.js` 的 aliases + `document`/`window`）。**维护注意**：shim 新增别名时，同步加到 `build-wx.mjs` 的 `GAME_SCOPE_NAMES`，否则游戏代码裸引用该全局时会回退宿主全局。内联的前提（2026-12 实测三款游戏均成立）：bundle 是 IIFE、无顶层 import/export/return、无顶层 await、顶层不以 `let/const/class` 重声明作用域参数名。

## 3. 浏览器 mock 与真实 wx 的差异（核心教训）

`tools/wx-smoke.mjs` 用浏览器 mock wx 跑同一个小游戏包，只能证明「小游戏代码路径在浏览器宿主里自洽」，**不能证明真机/模拟器可用**。本次冒烟在 mock 全绿的情况下，真实模拟器逐层报了 7 类错误，全部是下面这张表里的差异：

| 面 | 浏览器 mock（Chrome） | 真实 wx（模拟器 JSVM 子上下文） |
| --- | --- | --- |
| 代码执行 | 原生执行 `game.js`（async/spread 均为原生） | 开发者工具先用 **SWC 转译** `game.js` 再执行：async 函数变生成器包装、spread-new 走 `_construct`。依赖 `Object.getPrototypeOf(async()=>{}).constructor` 取 AsyncFunction、spread-new 构函数的代码在真机失效 |
| `Function` / `eval` | 可用 | **禁用**：`Function(...) is not a function`、`eval is not a function`（实测探针） |
| 包内文件读取 | 同步 XHR 读任意文件（含 `.js`） | `compiled.json`、`.wasm`、GLB 可读；**`.js` 一律 permission denied** |
| Wasm | 标准 `WebAssembly.instantiate(bytes)` | 全局是 `WXWebAssembly`，`instantiate` 只接受代码包内路径字符串，传字节抛错 |
| 画布 | `wx.createCanvas()` 每次新建真实 canvas | 首次调用上屏、后续离屏；宿主页面另有真 DOM（见下） |
| `document` / `window` | 页面真对象，赋值/导航语义正常 | 模拟器 realm 里宿主对象赋值不生效：`document.baseURI` 为 `undefined`、`window.innerWidth` 为哨兵值 `1`；真机 JSVM 无 DOM，靠 `wx-globals` 装入 |
| Fetch 能力 | `Request`/`Headers`/`Response` 原生 | JSVM 无这些全局，three 的 FileLoader 直接 `new Request` 报 ReferenceError |
| WebGL 判定 | `WebGL2RenderingContext` 全局存在、构造名正确 | 全局可能缺失、wx 上下文构造名不保证 → three 误判 WebGL1（见第 4 节第 6 条） |
| 时钟 | `performance.now` 与 rAF 时间戳同源 | rAF 时间戳正常推进（实测）；动画推进以 tick 传入的时间差为准，不要混用 `Date.now()` 当时间轴 |

## 4. 踩坑记录（按真机冒烟时暴露顺序）

每条格式：**现象 → 根因 → 修复位置**。版本号以提交 `705f35a` 时的 `typora/` 为准。

### 4.1 `TypeError: Invalid URL`（startTypora 第一行就炸）

- 现象：`[typora-wx] 启动失败 … Invalid URL … at startTypora`，黑屏。
- 根因：`boot.js` 用 `new URL(相对路径, document.baseURI)` 把 compat 前缀/wasm 路径解成绝对 URL；wx 运行时 `document.baseURI` 为 `undefined`，相对 URL 无基准即抛。
- 修复：`src/page/boot.js` 的 `resolveAgainstBase()`——解析失败原样返回相对地址（这正是小游戏包内 fetch 期望的形态）；且兼容层已由调用方传入时不再拼 `undefined/` 前缀的 compatUrl。浏览器路径下 baseURI 恒合法、行为不变。

### 4.2 `WXWebAssembly.instantiate: only support file type .wasm or .wasm.br`

- 根因：`WXWebAssembly.instantiate(path, imports)` 第一个参数只接受代码包内路径字符串（官方文档），传 `ArrayBuffer` 必抛。
- 修复：`boot.js` 的 `loadWasm` 在 `WXWebAssembly` 存在且路径非 http 时走路径加载（去掉 `./` 与前导 `/`）；远程 http 与浏览器 mock（无 WXWebAssembly）仍走字节路径。

### 4.3 `fetch 失败: request:fail invalid url "./game.iife.js"`（包内 .js 读不到）

- 根因：探针实测包内文件 FS 读取——`compiled.json`、`layout_kernel.wasm` 可读，**所有 `.js` 文件 permission denied**（含 `./`、`/` 前缀变体）。代码文件被宿主 sealed，不能当资源读。
- 修复：构建期静态内联（见第 2 节生成入口），`game.iife.js` 不再进包、运行时不再 fetch 它。网页版仍按 `scriptUrl` fetch + Function 作用域执行。

### 4.4 `Function.prototype.apply was called on [object Object]`（字符串执行路线整体不可行）

- 现象：错误在 `await run(...)` 处；探针显示取到的 AsyncFunction 名为 `t`（SWC 包装函数）、`new` 出来的是 Promise 对象；改用 `new Function(...spread)` 后 `run` 仍是对象（SWC 的 `_construct` 在 JSVM 里返回对象）；进而探针确认 `Function`/`eval`/函数构造器在 JSVM 全部 `not a function`。
- 结论：真机上**不要**用位置构造器请求（需要动态代码执行）执行游戏脚本。修复即第 3 条的静态内联 `runGame(scope)`；参数作用域代码（生成入口的函数参数）会被 SWC 当普通代码转译，和其他小游戏代码一样可运行。网页版兜底保留 `new Function(names.join(","), source)`（拼参数串、不用 spread-new）。

### 4.5 `ReferenceError: Request is not defined`（three 加载 GLB 时）

- 根因：three `FileLoader.load` 使用 `new Request(url, { headers: new Headers(...) })` 再 `fetch(req)`；JSVM 无 Request/Headers 全局。
- 修复：`src/page/wx-globals.js` 补最小 `Headers`/`Request`/`Response` shim 并装全局；`fetchImpl` 支持 Request 对象入参（取 url/method/headers/body，Headers 实例转普通对象给 wx.request）。浏览器已有原生实现时不覆盖。

### 4.6 着色器错误 `GL_OES_standard_derivatives is not supported` / `dFdx no matching overloaded function`

- 根因：新版 three 判定 WebGL2 的条件是 `typeof WebGL2RenderingContext !== "undefined" && gl.constructor.name === "WebGL2RenderingContext"`。wx 下全局缺失/构造名不符 → 误判 WebGL1，three 生成 ES1.00 着色器（含 `#extension GL_OES_standard_derivatives`），被实际的 WebGL2 驱动拒绝；同时段的 `OES_vertex_array_object extension not supported` 警告也是误判的伴随信号。
- 修复：`compat/src/dom/canvas.js` 的 `patchGlContext` 在上下文实际为 WebGL2（以 `getParameter(VERSION)` 前缀 `WebGL 2` 为准）时补齐全局与实例构造名。沿用既有“原地补丁不走 Proxy”的原则（Proxy 会破坏 three 的 instanceof 判定，见该函数头注释）。

### 4.7 视口塌成 1×1（只有 3D 场景、没有 UI）

- 现象：截图是纯 3D 场景且静止；帧诊断显示 `viewport=1x1`。
- 根因：该 realm 里 `window.innerWidth/Height` 是哨兵值 `1`；旧 `liveSize` 用 `Math.max(1, round(window.innerWidth||0))`，1 是“合法正数”，且让 baked 视口永远轮不到。
- 修复：`boot.js` 的 `liveSize`——有显式平台（小游戏）时优先平台系统信息（`getSystemInfoSync` 实测返回 390×844），网页版仍以 window 为准；候选值 ≤1 一律视为无效，最后回退烘焙视口。

### 4.8 画了 UI 却永不上屏（drawn=40 但截图只有 3D）

- 现象：绘制计数正常（`drawn=40, calls=42`），截图却只有 three 直绘的场景。
- 根因：屏幕画布由 `document.createElement('canvas')` 建，而模拟器 realm 里 `globalThis.document` 赋值不生效，画布建在隐藏宿主页上；截图看到的是 three 写到 wx 主画布的直绘帧，typora 的合成帧从未上屏。注意先排除的假嫌疑：静态段纹理（禁用 layer 后画面不变）、绘制顺序（菜单 positioned/z-index 均正确）、rAF 时间戳（正常推进）、opacity 动画（菜单根节点 opacity 是 fade 动画首帧的 0，属正常过渡，次帧即恢复，由动画 tick 驱动）。
- 修复：有平台时屏幕画布走 `platform.createCanvas()`（首个 wx 画布即上屏），且不再 appendChild（wx 画布的上屏由宿主管理）；`canvas.style` 缺失时补空对象。真机 JSVM 没有 document 时原路径靠 wx-globals 装 doc、语义等价，平台路径同样成立。

### 4.9 排查经验（工具与方法的坑）

- **自动化探针 realm ≠ 游戏 realm**：`automation_evaluate` 执行环境里探到的全局（如 `WXWebAssembly` 为 undefined、`document.baseURI` 为空）与游戏 JSVM 子上下文不一致，不能据此下结论；它适合探 FS/wx API 这类宿主能力（本次就是靠它确认“包内 .js 读不到、json/wasm 可读”）。游戏内状态（`__typora`、`__sheep`）只能通过游戏自己的日志/截图观察。
- **控制台会截断长日志**（数百字符级）：诊断日志要短、要分页或定点输出，全量 dump 只会看到第一段。
- **阶段标记法**：在启动链路的关键点（compiled/gl/booted/kernel/script-loaded）打一次性日志，几轮即可把故障域从启动收窄到脚本执行；`simulator_refresh` 成功只表示“已触发刷新”，不等于编译/运行通过，必须以截图+控制台为准。
- **net 噪音**：`get_simulator_network` 的全量输出基本是宿主上报流量（SdkReport），排查游戏请求请用针对性 grep（如 `grep -n -i error`），无匹配返回空 ≠ 网络无异常、≠ 无日志系统。

## 5. 真机模拟器冒烟清单（建议门）

工具链：微信开发者工具模拟器 + wechatide-skill（MCP 已连时优先用 MCP 工具；skill stub 的门禁/场景以其根入口为准，业务 scene 从 `skillPath` 读）。以下以 MCP 工具名记述。

1. **门禁**：`check_wechatide_status --skill-version <stub 版本>`，确认 `versionRelation: equal`（或按 stub §3 处理落后）、`loginExpired: false`，记下 `skillPath`。
2. **开窗与刷新**：`project_list` 确认工程已导入 → `open_project_window` → `simulator_refresh`。窗口已开时 open 返回 reuse，不重复开窗。
3. **首屏证据**：`simulator_screenshot`（`wait` 给足启动时间，wasm+three 冷启动约数秒）+ `get_simulator_console grep -n -i error`。判断：黑屏=启动失败；只有 3D 没有 UI=查视口/屏幕画布（第 4.7/4.8 条）；UI 与 3D 齐全且无 error=通过。
4. **交互冒烟**：`automation_game_action tap` 用 `coordinateSpace: "image"` 并带与参照截图一致的 `imageWidth/Height`（截图返回的尺寸是优化后的像素尺寸，不是逻辑像素，别混用）。至少走一条主路径（如 开始 → 教程确认 → 点一张亮牌入槽并确认计数变化）再截图复核。
5. **回归门**（改共享代码时）：`node tools/wx-smoke.mjs <game>` 三款、`npm test`、conformance + pixel-probes、页面差**两个尺寸**。注意：wx-smoke 的 pacing 断言对整机负载敏感（打砖块 p99 曾在模拟器开窗时测到 60ms 临界 FAIL、关窗后复跑 40.1ms PASS），失败先关模拟器/减负复跑再定性。

## 6. 已知缺口

| 项 | 状态 |
| --- | --- |
| 真机 / iOS JSVM | 未验证；模拟器通过不等于真机通过，上线前跑真机预览或云测 |
| 高 DPR | 画布按逻辑像素建（DPR1），高 DPR 屏系统放大后偏软（README 既有缺口） |
| 手机竖屏布局 | 390×844 下教程卡文字右端裁切、棋盘在取景中占比偏小；浏览器 typora 同尺寸页面差也达 31%（烘焙视口 800×997 的响应式问题，非 wx 特有），单独立项 |
| `--remote` 远程模式 | 脚本已恒为静态内联；compiled/资源可走远程，但远程 wasm 无法用 WXWebAssembly 路径加载，真机远程模式不可行，现按打包进包为准 |
| 作用域参数名单 | 手工维护（`build-wx.mjs` 的 `GAME_SCOPE_NAMES` ↔ compat shim aliases），新增 shim 全局时两处同步 |

## 7. 文件地图

| 文件 | wx 相关职责 |
| --- | --- |
| `tools/build-wx.mjs` | 生成静态内联入口、打 IIFE 包、复制 compiled/wasm/assets、写 game.json/工程配置模板 |
| `src/page/wx-entry.js` | 小游戏入口：装 globals → 建 wx 平台 → `startTypora({ runGame })` |
| `src/page/wx-globals.js` | document/window/fetch/WebAssembly/rAF 的浏览器形状 shim；包内文件优先读；Request/Headers/Response |
| `src/page/boot.js` | 运行时主干：URL 解析兜底、wasm 加载（WX 路径）、视口取值、屏幕画布取用、脚本执行（runGame / 网页 Function 兜底） |
| `compat/src/platform/wx.js` | wx 平台实现：画布（首次上屏）、触摸、存储、网络、图片、音频、系统信息 |
| `compat/src/dom/canvas.js` | canvas 节点与 GL 上下文补丁（纹理上传解包、绘制计数、WebGL2 判定补齐） |
| `tools/wx-smoke.mjs` | 浏览器 mock 冒烟门（快速回归，不替代真机模拟器冒烟） |
