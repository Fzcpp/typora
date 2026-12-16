# 微信小游戏适配手册（2026-12-16 更新）

> **当前状态（2026-12-16）**：最新完整门 `full-2026-12-16T07-20-33-026Z.json` **27/27（766.9s）**，三款 wx-smoke PASS（均 `glyph full-atlas=true`）。`minigame-1` 已同步最新 Typora 运行时（SHA-256 `2B1CC204DDB69B06…`）与当前内核，并替换皇战 `compiled.json.gz`（SHA-256 `8392A906550916B2…`，含圣水条伪元素/`scaleX(0)` 编译与运行时修复）；微信开发者工具模拟器完成 lobby → 皇室战争标题 → 战斗卡组 → 对战冒烟（标题 UI/内联 SVG/卡面恢复，圣水条在圣水 6 与 10 时正确显示 6/10、10/10 格；console 无 TypeError/RET_NOT_EXISTS）。WechatIDE：client `dsh`、`versionRelation=equal`、`loginExpired=false`。临时诊断试验均已撤除；游戏源码未改。
> **直绘真机图标丢失已定位并修复：不可信的 null 索引缓冲不得回写 VAO。完整记录见 `WX-DIRECT-ICON-ISSUE.md`。**
> 本文记录打包管线、浏览器 mock 与真实 wx 的关键差异、逐项踩坑根因和真机冒烟清单；真机性能与最新模拟器读数见 `WX-PERFORMANCE.md`，同步步骤见 `MINIGAME-1-SYNC.md`。
> **改 wx 入口（`src/page/boot.js`、`wx-globals.js`、`compat/src/platform/wx.js`）、
> `tools/build-wx.mjs` / `tools/build-collection.mjs` 或 compat 的 canvas/GL 补丁前先读一遍，改完按第 5 节清单验证。**

> **交接状态（2026-12-16）**：最新完整门 `verify-output/performance/full-2026-12-16T07-20-33-026Z.json`（27/27，766.9s）；WechatIDE `loginExpired=false`，本轮已用它验证新同步的 `minigame-1` 皇室战争模拟器主路径并返回大厅/对战（圣水条 6/10、10/10 按格充能；console 无 TypeError/RET_NOT_EXISTS 图片错误；用户真机 3.18.2 / 360×803 仍待重新预览确认）。同步细节、哈希、回滚和后续步骤见 `MINIGAME-1-SYNC.md`；最新改动与未决项见 `PERF-HANDOFF-2026-12-15.md` 与 `RENDER-PERF-GOAL.md`。

## 1. 结论与边界

- 网页版 three.js 游戏（DOM+Canvas）→ typora 适配版（Rust 布局内核 + WebGL2）→ 微信小游戏包，游戏仓库源码一行不改；所有平台差异收敛在适配层与构建期生成代码里。
- 已验证范围：**开发者工具模拟器**（NW + JSVM 子上下文，基础库 3.18.1）全流程通过；真机调试（Android，基础库 3.18.2）已实测暴露并修复 TextEncoder 缺失、GLB 查询串读取、WebGL1 路径误判、createRange 严格 DOM 与文字图集纹理源五类问题（见 4.9–4.12），并定位 DPR backing store 导致的每帧纹理上传瓶颈（见 4.13）。直绘共享上下文的深度缓存与 VAO 索引恢复根因均已修复，真机已确认渲染顺序、点击、飞行和牌面图案恢复，`directScreenCanvas:true` 保持启用（见 4.14）；当前画质基线仍为**真实 pixelRatio**（DPR1 降清方案已被否决，见 4.13）。点牌延迟两段根因已定位修复（见 4.15）；完整清理版真机游玩复验与 iOS JSVM **仍待设备侧确认**，上线前仍需真机预览或云测一轮。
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

**合集（N 合 1）与 minigame-1 同步**：`C:\Users\ScottMeyers\WeChatProjects\minigame-1` 使用 9 款游戏的合集产物，主包共享 Typora runtime/three/wasm，各游戏在 `games/<id>/` 分包。本次只重建并同步 Typora 运行时/内核，命令与注意事项：

```powershell
cd D:\Projects2027\lowpoly-game\typora
node tools/build-collection.mjs --games boxhead,brick-breaker,clash-royale,crossy-road,flippy-knife,fruit-ninja,metro-dash,random-dice,sheep-sheep --dist out/wx-collection
```

- `build-collection.mjs` 读取 `site/typora/<id>` 的 `compiled.json`/assets，并读取 `site/typora/layout_kernel.wasm`。该 wasm 可能落后于 `layout-kernel/dist/layout_kernel.wasm`；本次同步后按当前 dist 内核重新压缩写入集合，解压 SHA-256 为 `47669540…`。只同步引擎前务必核对内核来源。
- 同步 `minigame-1` 时保留 `project.config.json`（真实 AppID）、`project.private.config.json`、`README.md`、`.eslintrc.js`；其余集合生成文件可比对覆盖。186 个生成文件在本次只有 `shared/typora.js` 与 `layout_kernel.wasm.br` 变化。
- 本次同步的完整哈希、模拟器验证、回滚与未来步骤见 [MINIGAME-1-SYNC.md](MINIGAME-1-SYNC.md)。

**分包模式（不走 CDN，每游戏一包，2026-12-13 已验证样板）**：

```powershell
# 正式分包：JS minify + wasm Brotli（--wasm-br 需基础库 ≥2.14.0）+ 共享 three
node tools/build-wx.mjs sheep-sheep --subpackage --minify --wasm-br --shared-three `
  --out ../site/typora/sheep-sheep `
  --dist out/wx-subpackage/sheep-sheep
```

产物结构：主包只有根启动器 `game.js`（调 `wx.loadSubpackage`）、共享 `shared/typora.js` runtime 与共享 `layout_kernel.wasm`；每款游戏进入 `games/<id>/`（本游戏 `game.js`、`compiled.json`、`assets/`）。`game.json` 用 `subpackages:[{name,root}]` 声明。复制到目标工程时同步更新根启动器、`game.json`、共享 runtime/wasm 与对应 `games/<id>/`，并保留目标工程的 `project.config.json` / `project.private.config.json`；从单包切换时先把根目录旧 `compiled.json` / `assets/` 移到备份，避免掩盖分包路径错误或虚增主包。规则与预算见 4.16。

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
| 编解码 | `TextEncoder`/`TextDecoder` 原生 | JSVM 无这两个全局，真机启动即 `ReferenceError: TextEncoder is not defined`（见 4.9），需纯 JS shim |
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
- 结论：真机上**不要**用动态代码执行生成代码来执行游戏脚本。修复即第 3 条的静态内联 `runGame(scope)`；参数作用域代码（生成入口的函数参数）会被 SWC 当普通代码转译，和其他小游戏代码一样可运行。网页版兜底保留 `new Function(names.join(","), source)`（拼参数串、不用 spread-new）。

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

### 4.9 `ReferenceError: TextEncoder is not defined`（真机专属）

- 现象：真机调试启动失败，`[typora-wx] 启动失败 ReferenceError: TextEncoder is not defined`（栈指向 boot 内核调用处）；模拟器与浏览器 mock 均正常，直接黑屏。
- 根因：设备端 JSVM 未提供 `TextEncoder`/`TextDecoder` 全局，`boot.js` 内核 JSON 编解码 `new TextEncoder()` 时抛出，整个启动链中断。模拟器（NW）与浏览器都有原生实现，所以两道既有门都测不出来。
- 修复：`src/page/wx-globals.js` 补纯 JS UTF-8 编解码 shim（`encode`/`encodeInto`/`decode`，坏字节转 U+FFFD、BOM 处理与原生一致，沙箱单测与原生字节级比对通过），原生存在时不覆盖。修复后模拟器截图与 mock 冒烟回归通过；完整真机复验以设备侧确认进入菜单为准。
- 教训：**真机是独立的一层门**。凡 JSVM 可能缺失的 Web 标准全局（TextEncoder/Decoder、Request/Headers、Blob、URL.createObjectURL、structuredClone…），在 wx 启动路径上先假设缺失：要么在 `wx-globals` 预装 shim，要么代码里 `typeof` 守卫，并逐个用真机日志确认。

### 4.10 真机 GLB 加载失败与 `e.data.slice is not a function`（连环）

真机日志特征：`[DETECT ERROR] assets/models/generated/sheep.glb?v=<hash> request fail … invalid url`，随后每帧 `MiniProgramError: e.data.slice is not a function`（three 的 `ImageUtils.sRGBToLinear`）。两处同根于「three 以为自己在 WebGL1 环境里」：

- **GLB 查询串**：stage 按内容哈希给资源 URL 拼 `?v=`。模拟器 FS 会容忍查询串，真机 FS 按带查询串的文件名读取必失败，fetch 回退 `wx.request(相对路径)` 报 invalid url。且 `.glb` 按文本（utf8）读回会被解码毁掉字节。
  修复：两处包内读取（`wx-globals.js` 的 `readPackaged`、`compat/src/platform/wx.js` 的 `readPackagedFile`）先剥查询/哈希再组候选路径（裸名优先、再 `./` 前缀）；fetch 的二进制判定扩展到 `.glb/.png/.jpg/.mp3/.bin` 等扩展名（按干净路径判），GLB 走 ArrayBuffer。
- **DataTexture 误判**：three 在 WebGL1 路径（无 EXT_sRGB 时）对每张纹理调 `ImageUtils.sRGBToLinear(image)`；其分流靠 `image instanceof HTMLCanvasElement`，不成立时看 `image.data`——compat 节点的 `data` 是 UINode 的状态对象（普通 `{}`），被误认成像素数据执行 `.slice()` 必炸（模拟器走 WebGL2 路径绕开了这里，真机 WebGL1 路径才暴露）。
  修复：compat shim 别名表新增 `HTMLCanvasElement: UINode`（浏览器原生存在时不覆盖），生成入口的作用域参数表同步加该名——compat canvas 节点从此命中 canvas 分支；同时 `patchGlContext` 的 WebGL2 判定增加独有方法兜底（`createVertexArray`+`drawBuffers`+`createTransformFeedback`），VERSION 读不到时也能纠正误判。真机为 WebGL1 时靠前者走 canvas 分支，行为与模拟器一致。
- 通则：凡 three 按 `instanceof`/duck-typing 分流的代码路径（canvas/ImageBitmap/DataTexture），都要假设在 wx realm 里原型链与全局构造器缺失，按「我们的节点伪装成什么」逐条核对，别等真机日志。

### 4.11 `document.createRange is not mapped` 导致 Rust 后端不可用（真机）

- 现象：`[compat] rust layout backend unavailable, using js: [strict-dom] document.createRange is not mapped by the adapter`——真机回退 JS 布局后端（还能跑，但慢一档且掩盖内核问题）。
- 根因：设备端全局 `document` 是微信严格 DOM 适配层，`createRange` 存在但调用即抛错。文字量宽探针 `layoutRun`（`src/text/measure.js`）对调用无兜底，异常穿透到布局计算让 Rust 后端整段不可用；模拟器里是 NW 真 DOM，从不抛。
- 修复：`layoutRun` 整体 try/catch，失败回退 canvas 量宽并把 null 结果入缓存（同时改缓存查询为 `cache.has`，null 也算命中、免重复抛错）。Rust 后端在真机恢复可用。
- 同根的另一面（真机实测）：compat 文档被 `strictProxy` 包裹，未声明的属性访问直接抛 `[strict-dom] document.X is not mapped`——three 在 WebGL1 路径的 `resizeImage` 里用 `document.createElementNS(xhtml, 'canvas')` 建画布，经严格代理转发即炸（每帧 `MiniProgramError`）。修复：在 compat 文档对象上自有实现 `createElementNS`（忽略命名空间走 `createElement`）与 `createRange`（空矩形 Range，量宽探针据此走回退），不再转发宿主严格适配层。通则：compat 文档/窗口上凡游戏与库可能触达的 API 都要在对象上自有实现，strictProxy 未映射属性=必抛，不是返回 undefined。

### 4.12 真机所有文字不渲染（图集纹理源是节点对象）

- 现象：真机上盒子、场景都正常，唯独文字全消失（标题、按钮、HUD 数字均不可见）；模拟器与浏览器均正常。
- 根因：文字图集画布在真机上是 **compat canvas 节点对象**（经 `document.createElement` 在 compat 文档下创建），而 `scene.js` 把它直接传给 `renderer.createTexture(atlas.canvas)` / `updateTexture`，最终以节点对象本身调用 `gl.texImage2D`。浏览器与模拟器里图集画布是真实 DOM canvas（建画布时的全局 document 未被 compat 替换），所以从未暴露；真机 GL 实现对非法源静默产出空纹理 → 字形贴图全透明。three 场景画布没这个问题，是因为那条路径取的是节点 `attrs.canvasRef` 的真画布（见 `bitmapForCanvas`），两条路径的解包不一致正是 bug 藏身处。
- 修复：`src/gl/renderer.js` 在纹理入口统一解包（`attrs.canvasRef` / `__raw` / `_source`，与 compat 侧 `unwrapSource` 同一语义），覆盖图集与 SVG 光栅画布两处来源；真画布/图片/ImageData 原样通过，浏览器路径无行为变化（page-diff 不变）。

### 4.13 每帧纹理上传吃掉整帧预算（DPR backing store）

- 现象：真机上 UI 绘制每帧 11–17ms（模拟器 1–2ms），体感不流畅。细分诊断（`[typora-diag-perf]`，临时日志）显示 `collect≈0、layout≈0`，几乎全在 `tex=`（three 画布纹理上传）一项：约 15ms/帧；进入牌局第一帧另有一次约 319ms 毛刺（layout 109ms + 首次纹理/着色器编译集中爆发）。
- 根因：游戏侧 `renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))`，设备 DPR=3 时实际以 2 倍 backing store 渲染（780×1688，约 5.3MB/帧），而 typora 每帧要把这张画布整张上传成纹理与 UI 合成——上传本身在设备驱动上同步拷贝+等待，单独吃掉约 15ms。模拟器 NW 里同一步几乎免费，所以测不出来。
- 修复（当前态）：纹理合成路径曾把 wx 平台 `pixelRatio` 固定为 1 换取上传量回落（约 1.3MB/帧），但宿主放大后场景明显发糊、不可接受，已恢复真实 pixelRatio（`compat/src/platform/wx.js`、`src/page/wx-globals.js` 同步为设备值）。直绘共享上下文现已修复顺序与 VAO 索引恢复并默认开启，真实 DPR 下每帧约 15ms 的整图上传已从主路径删除（见 4.14）；**降分辨率不再作为优化手段**（画质红线）。
- 未在 typora 层解决的剩余项：three 自身每帧渲染（阴影图 PCFSoft、绘制提交）在设备 GPU 上的成本不在 `lastFrame` 口径内（`gpu=` 是 UI 层计时扩展读数，设备上恒 0），其优化属于游戏侧渲染配置（阴影开关/分辨率、抗锯齿），不改游戏源码的约束下不在适配层动它。

### 4.14 直绘合成（共用上屏画布，消除整屏纹理往返）

机制（仅 wx 平台、仅首个铺满视口的 WebGL 画布节点）：boot 以带深度缓冲创建上屏上下文；compat 画布层在该节点首次取 WebGL 上下文时认领上屏画布本身（`directShared`标记）；boot 用 wrapped rAF 保证同帧内 three 先渲染、UI 后混合叠加（UI FBO 透明清屏 + 预乘混合 present 到默认帧缓冲）；非全屏或未认领时回退原纹理合成路径。

实现中最关键的三处状态隔离（模拟器实测逐步踩出）：
- **three 的 GL 状态缓存**以它帧末的状态为前提（纹理单元绑定、blend/depth 开关、VAO 等），UI 绘制会改动这些；wrapped 回调在 three 每次回调前恢复三个帧末快照（首次走默认状态重置），回调后存快照。快照字段的 `getParameter` 可能返回 null（吞掉时给兜底值，别用 `Array.from` 直接吃，SWC 转译后对 null 抛错）。
- **VAO 绑定**：typora 渲染器持有独立 VAO，`gpuBegin()` 绑定自己的 VAO，three 的 VAO 由快照在下一帧恢复。`ELEMENT_ARRAY_BUFFER` 属于 VAO 自身状态，切回 three VAO 时随 VAO 恢复；设备把该项读成 null 时不得再执行 `bindBuffer(ELEMENT_ARRAY_BUFFER, null)`，否则会清空 three 的索引缓冲且其 JS 缓存不会重绑。
- **残留验收状态**：three 帧末留 `CULL_FACE` 开启会把 UI 的 2D 三角形整批剔除（FBO 全透明、绘制计数却正常）；`renderer.clear()` 统一重置基线（colorMask 全开、关 scissor/depth/stencil/cull、depthMask 开）。另：直绘时根元素背景填充必须跳过（`transparentClear` 时 `skipBox` 根节点），否则不透明根背景会盖住已画好的 three 画面（纹理模式下它本来就被画布纹理盖着，无此问题）。

验证：模拟器菜单/教程/牌局三态截图与控制台零错误；mock wx-smoke 三款与网页 page-diff 均无回归（网页路径不进直绘分支）。

**真机复验回退与再启用（2026-12-12）**：首轮直绘在设备上图标纹理再次丢失、牌块渲染顺序混乱、点击卡顿（无 JS 红字错误），模拟器却全绿。复盘后补齐快照覆盖面：全部纹理单元（按 `MAX_COMBINED_TEXTURE_IMAGE_UNITS` 取值）、模板函数/掩码/操作、深度范围、多边形偏移、采样覆盖与清除值，并给默认状态重置补多边形偏移关闭；`pixelRatio` 恢复真实值后重新启用直绘。模拟器已按菜单→教程→牌局→拾取全流程复验通过（图标/HUD/入槽均正常）；真机图标/顺序/流畅感待设备侧最终确认，若再次回退则关闭开关回纹理合成并继续缩小状态面。后续复盘补记：快照初版还漏了 `CULL_FACE`/`FRONT_FACE`/`BLEND_COLOR`——three 帧末的剔除开启状态会被 typora 的基线重置关闭，反向又让 three 缓存误判，表现为背面剔除失效、绘制顺序与可见面异常；已纳入快照（模拟器复验牌面图标与拾取正常）。第二轮真机复验仍出现图标丢失/顺序混乱/点击迟滞，判定共用上下文隔离在设备实现上还有未覆盖面，默认关闭直绘（`platform.directScreenCanvas:false`）回退已验证纹理合成；重新启用前需完成渲染器自有 VAO 与更完整的状态隔离设计并逐项真机回归。**第三轮补记（2026-12-13）**：VAO 与快照字段（PixelBuffer/Renderbuffer/Sampler/CopyBuffer 绑定）已补齐，模拟器复验时发现此前忽略的错位：地面顶盖被画成土色（readPixels 证实帧缓冲即土色），uniform 上传探针显示 diffuse 顺序与值正确；六轮二分（恢复/快照/绘制/独立循环/重置/推迟创建/上下文属性）均未改变，根因未定，开关改回 `false`。教训：直绘模拟器验收必须逐像素核对场景（尤其地面/材质色块），截图“能看”不等于正确。详见 `WX-PERFORMANCE.md` 第 3.3 节。
- **深度根因定位（2026-12-13）**：替换探针（grassDark→品红、soil→青）+ draw 时回读证明顶盖以正确 diffuse 绘制、随后被 soil 侧壁覆盖；深度探针显示 three 全部 draw 时 `DEPTH_TEST=false`。机制：three 的 `enable/disable` 按 JS 缓存去重，typora 首帧绘制把深度测试关闭后 three 永不重新 enable，快照又把关状态锁存。修复：`resetGlStateToDefaults` 与 three WebGLState 构造初值对齐（DEPTH_TEST 与 CULL_FACE 开、LEQUAL、BACK），模拟器逐像素确认顶盖恢复草绿、拾取/入槽正常，真机渲染顺序恢复。
- **图标根因定位与最终修复（2026-12-13）**：真机随后仍只有透明图标缺失；纹理内容、上传、采样器、mapTransform、opacity、混合方程/因子、深度、program/FBO 均逐项排除。`iconTargets` 暴露 `elementBuf#0`：设备对 `ELEMENT_ARRAY_BUFFER_BINDING` 的对象查询返回 null，旧恢复逻辑又在 three 帧末的图标 VAO 上把 null 写回，真实清空索引缓冲；three `WebGLBindingStates` 缓存仍认为 index 已设置而跳过重绑，故 drawElements 静默落空。修复为 null 索引绑定不回写，利用 VAO 自身保存的元素缓冲恢复；真机已确认牌面图案出现。所有诊断与 texStorage/texSubImage 实验均已撤除，原生上传路径 + 最小 VAO 修复通过完整门禁，直绘保持开启。详见 `WX-DIRECT-ICON-ISSUE.md`。

### 4.15 排查经验（工具与方法的坑）

- **自动化探针 realm ≠ 游戏 realm**：`automation_evaluate` 执行环境里探到的全局（如 `WXWebAssembly` 为 undefined、`document.baseURI` 为空）与游戏 JSVM 子上下文不一致，不能据此下结论；它适合探 FS/wx API 这类宿主能力（本次就是靠它确认“包内 .js 读不到、json/wasm 可读”）。游戏内状态（`__typora`、`__sheep`）只能通过游戏自己的日志/截图观察。
- **控制台会截断长日志**（数百字符级）：诊断日志要短、要分页或定点输出，全量 dump 只会看到第一段。
- **阶段标记法**：在启动链路的关键点（compiled/gl/booted/kernel/script-loaded）打一次性日志，几轮即可把故障域从启动收窄到脚本执行；`simulator_refresh` 成功只表示“已触发刷新”，不等于编译/运行通过，必须以截图+控制台为准。
- **net 噪音**：`get_simulator_network` 的全量输出基本是宿主上报流量（SdkReport），排查游戏请求请用针对性 grep（如 `grep -n -i error`），无匹配返回空 ≠ 网络无异常、≠ 无日志系统。
- **点击延迟的假象**：真机上点牌后约 500ms 才看到飞行动画、且像是在此之后瞬移进槽，实测动画时钟健康（创建→首 tick 1–3ms、按 340ms 正常播完）——延迟在图片侧：ghost 用 `iconDataUrl()` 产出的 data URL 经 `wx.createImage` 异步解码，解码完成前 `bitmapForImage` 返回 null、元素不可见，牌块本体却已被拾取隐藏。修复在 compat 层：canvas 的 `toDataURL` 把产出画布登记，wx 平台 `loadImage` 命中时直接用画布作纹理源跳过解码（同为 dataURL 的卡槽图标一并受益）。连点时个别牌「出现在屏幕中央」多为发牌动画途中（牌块从中心生成点落下）被点中、起始坐标即在中央，并非渲染错位。
- **探针级联（2026-12-13 第二段根因）**：只修解码后点牌仍延迟约 500ms。第二轮分段数据显示命中 1–2ms、ghost 在整个分发末尾才创建，差额全在创建前：HUD 数字每次点击都变必然缓存未命中，而 `src/text/measure.js` 的 DOM 探针未命中时读矩形会触发整树同步排版（真机 55–65ms/次、约 175ms/个文本，三个数字 ≈525ms）。修复：wx 平台关闭 DOM 探针（`createTextMeasure({ domProbes: platform.name !== 'wx' })`），高度指标回零走 canvas 兜底、内核省略行盒字段；浏览器路径不变。通则：无真实 DOM 的宿主上探针读矩形 = 自我触发同步排版。完整复盘见 `WX-PERFORMANCE.md` 第 2 节。

### 4.16 分包规范（不走 CDN，每游戏一包）

- **决策**：不使用 CDN 或远程脚本；全部内容走微信原生分包。平台硬限制：主包 ≤ 4 MB、主包+全部分包总计 ≤ 30 MB，单普通分包无单独上限。100 合 1 在此约束下是内容预算问题，不是单纯压缩问题：全部游戏代码与资源合计必须 ≤ 30 MB，平均约 300 KB/款，任何一款大游戏都要在 CI 里做体积预算门。
- **主包单例**：根启动器只负责按当前选择调 `wx.loadSubpackage`；`shared/typora.js`（typora runtime + compat，第一轮约 607 KB 未压缩）与 `layout_kernel.wasm`（约 520 KB）只放一份。分包入口用相对路径 `require("../../shared/typora.js")` 复用，模拟器已验证该跨包 require 可行。
- **每游戏一包**：`games/<id>/game.js` 只含本游戏代码与启动参数，`compiled.json` 与 `assets/` 归本包。`wx-globals` 的 `packageRoot` 前缀让包内仍按网页相对路径请求 `assets/...` 时能找到分包内真实路径。
- **已验证样板（2026-12-13，模拟器）**：羊了个羊共享分包版未压缩时主包约 1128 KB、单包约 1305 KB；菜单→教程→牌局→点牌入槽全流程通过、控制台无错误。
- **正式压缩组合（已接入构建开关）**：`node tools/build-wx.mjs <game> --subpackage --minify --wasm-br --shared-three`。① JS 由 esbuild minify（共享 runtime 与每游戏入口同一开关）；② `compiled.json` 进包时做词典编码（键换字母短码 + 重复长字符串表）再 gzip 一层（216 KB → 66 KB → 10,392 B），网页产物仍是明文 JSON，`boot.js` 对 `.gz` URL 走内置 inflate 解压后经 `decodeCompiled` 还原（单包/分包均生效，wx-smoke 与模拟器已验证）；③ wasm 先去 `name` 自定义段（约 49 KB），再用 Brotli 11 生成 `layout_kernel.wasm.br`（532 KB → 135 KB），运行时走 `WXWebAssembly.instantiate("*.wasm.br")` 原生解压；④ `--shared-three` 从游戏源码（`src/main.*`）重打游戏 bundle，`three` 及子路径 import 经插件 stub 指向主包 `shared/three.js`（全线 three 锁定 0.160.0，addons 按源码扫描自动并入共享模块）。正式样板实测：主包原始约 1,169,575 B（启动器 + minify 后共享 runtime 321,728 B（含 inflate）+ 共享 three 708,665 B + wasm.br 137,820 B）、羊分包原始 71,179 B（游戏代码 minify 后 44,775 B + gzip 后 compiled 10,392 B + assets 16,012 B），模拟器菜单→牌局→点牌入槽全流程通过。gzip 只作低版本回退，不进默认管线；JS 不做运行时解压执行。微信包 esbuild 目标统一 `es2018`：开发者工具关闭「将 JS 编译成 ES5」后预览校验按 ES2018 检查语法，ES2020 的 `?.`/`??` 会报 `Unexpected token .`（实测），必须在打包时编译掉；正式设置定为 ES5 关、SWC 开（不勾「不使用 SWC 编译脚本文件」），预览总包实测从 1,446,567 B 降到 1,241,540 B。
- **加固配置已生成、执行待密钥**：分包 dist 根目录自动生成 `code.fortify.config.json`（每游戏 `game.js` Level 3 + 水印、共享 runtime Level 3）。实际加固需开发者工具插件或官方 CLI，并要求 MP 平台公钥与本地 `id_rsa.conf` 私钥配置（绝不进包、不进仓库）；执行前后必须做启动/帧率 A/B，未完成前不要把“已加固”写进发布结论。
- **发布加固**：正式包在分包生成后按游戏走微信官方深度保护（核心代码 Level 3、水印），本地开发与自动门禁不跑加固；加固前后必须做启动/帧率 A/B。JS 代码包不做运行时解压执行（JSVM 禁 `Function`/`eval`）；wasm `.wasm.br` 路径已实测（见上）。
- **集合版（N 合 1）**：`tools/build-collection.mjs` 一次构建全部游戏：主包为切换器入口 + GL 大厅页（DOM 两列平铺，经 typora boot 渲染、点选经 postMessage 交切换器；不再用 2D canvas 大厅——它会占住主画布的上下文类型）。切换全程同进程：切换器先在本代画面亮品牌加载页并等待分包加载，再拆除旧 boot（停循环/停代次/回收 GL 对象）启动新代，无 `wx.restartMiniProgram`、无系统启动页空窗；冷启直达游戏靠启动 query（旧版 storage 交接仅升级迁移时读一次即清）。单游戏构建（build-wx）仍保持旧重启语义不变。每款游戏按 4.16 规则单独分包；共享 three 模式从各游戏 `src/main.*` 重打（扫描 `three/addons/*` 并入共享模块），入口带顶层 await 的游戏要求内层函数为 async（metro-dash）。皇室战争一度因共享重打版标题页全黑而用 `--site-bundle-games clash-royale` 回退携带着一份重复 three；真根因是 4.18 的作用域视口缺失与 rAF 时间戳（与 three 共享无关），修复后已改回共享 three（分包 2431KB→1843KB，总包省约 603KB，模拟器标题/对战复验通过），该排除项不再需要。
- **顶层 await 游戏的直绘激活时机**：认领可能发生在入口顶层 await 之后（先加载模型再建 renderer），单次检查会错过；`activateDirectIfClaimed` 每帧懒检查，认领到的同一帧切换直绘呈现。另直绘模式必须每帧重绘 UI（three 每帧清共用帧缓冲），跳过脏检查会闪烁——两项均为皇室实测闪烁的根因。
- **多脚本入口打包**：compat `build-game` 按 HTML 中全部 `<script src>` 顺序生成临时入口依次 import 再打包（此前只打第一个脚本，盒子头的 `ui/*.js` + `demo/game-demo.js` 会丢掉 3D 代码只剩菜单文字）。
- **盒子头/皇室模型不可见（待真机确认）**：盒子头（自建 canvas + PMREM）与皇室战争（EffectComposer + PMREM）在 NW 模拟器里只剩天空色/黑底、模型不可见，浏览器对照正常，Direct 与纹理两种模式同样如此；boot 启动日志已证明模拟器支持 `EXT_color_buffer_float`，排除 HalfFloat 扩展缺失。模型 GLB 均为无扩展纯几何（无 meshopt/draco/贴图），与羊模型同格式且羊能正常显示。sculta（wrong-nebula/sculta）是离线 Rust 建模引擎，只负责生成这些 GLB，运行时不依赖它，不要集成进小程序包。待真机预览确认模型是否出现，再决定是否深挖 composer/PMREM 在 JSVM 转译后的状态问题。

### 4.17 开发者工具本地设置（正式管线定版）

截图式本地设置按以下定版（2026-12-13 实测）：

| 设置 | 定版 | 依据 |
| --- | --- | --- |
| 调试基础库 | 保持验证过的 3.18.1，不点「推送」 | 分包需 ≥2.1.0、`.wasm.br` 需 ≥2.14.0、预下载需 ≥3.4.9，3.18.1 全满足且与全部验证一致 |
| 启用游戏深度保护配置 | 关闭（发布加固时再开） | 开启会在编译/上传时触发官方加固（需插件 + MP 公钥 + `id_rsa.conf`），没配密钥会上传失败；配置本身已由构建生成在工程根目录 |
| 将 JS 编译成 ES5 | **关闭** | 微信包已由 esbuild 以 `es2018` 目标编译掉 `?.`/`??`，运行时不需要 ES5 降级；开着只会膨胀包体并增加转译层风险。关闭后预览校验按 ES2018 检查（这正是统一 es2018 目标的原因） |
| 不使用 SWC 编译脚本文件 | **不勾**（继续用 SWC） | SWC 是当前默认且全部验证基于它；勾上回退 Babel 老管线，编译更慢、无收益 |
| 上传代码时自动压缩脚本文件 | 正式构建关闭 | 构建期已 `--minify`，上传侧再压一遍是重复处理；未 minify 的开发包可开着 |
| 使用本地的插件 | 不勾 | 未自研插件 |
| 不校验合法域名 / TLS 证书 | 开发勾选，提审前取消 | 调试便利项，正式版必须走合法域名配置 |
| 预览时主包/分包上限调为 8M | 不勾 | 主包约 1.17 MB、分包约 74 KB，远低于 4 MB 上限；此项只放宽预览，不改变正式版限制 |
| 数据预拉取 / 自定义处理命令 / Less @plugin / 静态资源服务器 | 全部不勾 | 本管线都不用 |

改动任一开关后必须复跑模拟器全流程 + 真机预览再下结论（本节 ES5 关闭的实测：预览总包 1,446,567 B → 1,241,540 B，模拟器全流程通过）。

### 4.18 盒子头/皇室战争：菜单点不到、3D 全黑、开局崩溃（四个独立根因）

2026-12-13 集合模拟器复验时连续暴露（浏览器网页版全部正常，因为浏览器全局齐全）：

1. **Rust 内核 `rem` 解析序反了**（`layout-kernel/src/style.rs`）：`resolved_single` 先判 `em` 后缀，
   `"25rem"` 被截成 `"25r"` 解析失败返回 0，于是 `min(25rem, 100%)` 恒为 0——盒子头菜单 NAV 宽 0、
   按钮宽 0.22px（只剩左边框），物理点击永远落空，手动派发 click 却有效。改成 `rem` 先于 `em` 判；
   重编 wasm 后 `tools/wasm-layout.mjs --all` 仍 133/136（3 例为既有偏差，基线同偏移）、conformance 136/136。
   教训：后缀判定必须长后缀优先（`rem`>`em`、`vmin/vmax`>`vw/vh` 同理）。
2. **游戏作用域缺 `innerWidth/innerHeight`**：静态入口形参表漏了这两项，游戏读到 realm 全局——
   模拟器是哨兵值 1（设备 JSVM 则可能无定义），three 按 1×1 建画布/相机，整屏黑且无报错
   （盒子头/皇战自建画布在模拟器全黑）。修法：形参表补两项 + boot 在 wx 时按实时视口注入作用域
   （网页版不注入，浏览器全局本身准确）。启动日志同时打印排版视口与游戏内 inner 对照便于以后秒查。
3. **JSVM 缺 `AbortController` / 裸 `addEventListener` / `history`**：盒子头开局三连崩——
   `new AbortController()`（bindInput 的 signal）、宿主窗口对 shim AbortSignal 的品牌检查
   （`Failed to convert value to 'AbortSignal'`）、`history.replaceState`（session 建好后抛错被 catch，
   `in-game` 类没加上导致菜单盖住对局）。修法：wx-globals 预装 AbortController/AbortSignal shim；
   compat 的 UINode 与 shim 窗口 `addEventListener` 支持 `{signal}`；boot 把裸
   `addEventListener/removeEventListener/dispatchEvent` 注入 shim 窗口、`history` 注入 no-op 形状；
   形参表（build-wx 与 build-collection 两处）同步补齐。
4. **realm rAF 时间戳不可信**（皇战竞技场只剩清屏色）：按 `frame(now)` 算 dt 的游戏在模拟器里
   拿到 undefined/0 → dt 变 NaN 或大负数 → 相机位置被 NaN 污染（采样实测 `camPos=NaN,NaN,NaN`、
   `calls=1 tris=1`）或被 lerp 到 1e8 开外，全部几何剔除、只剩场景清屏色，且无任何报错
   （HUD 计时走固定步长照常走，更像「渲染坏了」）。修法：wx 平台 `raf()` 恒用 `performance.now()`
   注入时间戳（与游戏侧同一时钟）；boot 帧循环入口同步消毒 `now`（undefined/NaN/0 → performance.now()）。
   盒子头用 THREE.Clock（内部读 performance.now()），所以一直不受影响——按 rAF 参数算 dt 的游戏
   才是受害面。wx 节点 GL 上下文同时强制 `preserveDrawingBuffer:true`（压过 three 默认 false），
   纹理合成在 NW 不再读到任务间被清的黑帧。同轮真机还实测 JSVM 无 `Path2D` 全局
   （random-dice 画爱心图标时 ReferenceError 整局崩溃，水果忍者的刀光路径同受影响）：
   wx-globals 预装记录-回放式 Path2D shim（SVG 路径串解析 + 椭圆弧转换），compat 的 2D
   包装在 fill/stroke/clip 收到 shim 路径时回放绘制；原生存在时不覆盖、透传不变。
   强制删除原生 Path2D 的 Chrome mock 已验回放路径无崩溃且 glyph 正常。

复验（模拟器，2026-12-13 历史记录）：盒子头菜单布局/物理点击/快速开始对局、皇战标题竞技场/对战（低画质直渲与高画质
 composer 两路）、羊了个羊 wx-smoke 均正常；历史当轮 `npm test` 132/132、conformance 136/136、
 page-diff 羊 0.28% 与当时基线一致。当前完整门与微信状态见 `README.md` / `WX-PERFORMANCE.md`；本节设备复验为当时记录，最新同步包的模拟器证据仅覆盖皇室战争路线（见 `MINIGAME-1-SYNC.md`）。

### 4.19 全量竖屏 UI 重排（2026-12-13）：改游戏源 + 按 390 重编管线

集合定为**全部竖屏 390×844**，10 款游戏 UI 在各自游戏源码里重排（不是 typora 层覆盖），
外加操作层改造（盒子头新增 `ui/touch-controls.js` 双摇杆触控层）。可复现的管线约定：

- **改源位置**：每款游戏的入库源在仓库根目录（如 `ui/game.css`、`styles.css`、`game.html`），
  `games/<id>/site/` 是被 gitignore 的部署副本（typora 构建读它）。改完入库源后把文件同步进
  `site/` 对应位置再构建；只改 `site/` 副本不会入库、重跑游戏自身构建即被覆盖。
- **网页版必须按竖屏视口重编**（媒体查询在编译期按冻结视口求值，默认烘焙 800×997 会把桌面规则
  烧进产物）：`node tools/build-game.mjs <id> --out ../site/typora/<id> --viewport 390x844
  --wasm ../layout_kernel.wasm --compat-prefix ../compat/src --runtime-prefix ../src`，
  漏掉后三个参数时 boot 的 wasmUrl 会写成越出站点根的相对路径导致 404。
- **竖屏 CSS 的可复用写法**：主容器显式锁宽（`width:100%`/`max-width`）、网格/flex 项加
  `min-width:0`——内核在 flex 列里会按子项最大内容宽撑大单行交叉尺寸（实测 350px 容器量出
  559/740px），显式宽度让修正走确定路径；flex 列里避免直接放 button 项量高（返回 0/NaN），
  改块级堆叠。以上是内核既有行为的绕行，不是新契约。
- **page-diff 改按竖屏比**：`node tools/page-diff.mjs --width 390 --height 844`。默认 800×997
  与竖屏烘焙产物不可比（必然大面积假差异）；390 下的像素差主要来自背景 3D 演示动画相位，
  以看图仲裁为准（羊菜单构图与原版一致，重的只是动画背景）。
- 集合构建、同步微信工程、门禁（npm test / conformance / wx-smoke）照旧。
  盒子头返回游戏厅走其既有 `lowpoly:exit` 接线，switch-lab 新增同款按钮。

### 4.20 压缩是强制工作流（每款分包都要压）

包体纪律：**每个游戏分包的每个可压缩载荷都必须压缩后入包**，不允许明文大文件进包。
构建脚本已自动执行，新增资源类型必须显式归类（进下表某行或登记豁免理由）：

| 对象 | 算法 | 入包形态 | 运行时 |
| --- | --- | --- | --- |
| `compiled.json`（每游戏） | 词典编码 + gzip 9 | `compiled.json.gz` | boot 内置 inflate 解压 + `decodeCompiled` |
| 布局内核 wasm | 剥 name 段 + Brotli 11 | 主包单例 `layout_kernel.wasm.br` | `WXWebAssembly` 原生解压 |
| JS（runtime / three / 游戏代码） | esbuild minify | 明文 `.js` | JSVM 禁止解压后 eval，只能 minify，这是唯一例外 |
| assets：`.glb/.gltf/.json/.bin/.svg/.txt` | gzip 9 | 只存 `<原名>.gz`（如 `char_swat.glb.gz`） | wx-globals `fetch` 透明命中 `.gz` 并 inflate，游戏仍按原路径请求（`src/page/inflate.js` 为共用解码器，boot 与 wx-globals 同源） |
| assets：`.png/.jpg/.webp/.mp3` | 不再压缩 | 原样 | 本身已是压缩格式（实测 gzip 对 PNG 只省 0.3%），且图片/音频走原生直读路径（`wx.createImage`/InnerAudio），套 `.gz` 会断链 |

- 清单之外的**新未压缩格式**（如裸 `.bin` 已在清单内、新的二进制格式）必须先加进构建脚本的
  可压缩清单（`build-collection.mjs` 与 `build-wx.mjs` 两处 `COMPRESSIBLE_ASSET` 同步）并在
  本表登记，否则按明文入包视为构建违规。
- 验收：构建报告分包体积 + 模拟器冒烟覆盖 GLB 游戏（clash 标题竞技场、boxhead 角色舞台、
  sheep 棋盘、random-dice 骰子面）确认透明解压路径无误；`tools/wx-smoke.mjs` 对单包构建同样生效。
- 游戏切换加载界面（同进程切换，自有单页接管）：切换器在大厅点选/游戏退出时先让当前 boot
  亮起品牌加载页（`app.showBootLoading`）并等待分包加载完成，再拆除旧 boot 后启动新一代
  boot（新 boot 自带加载节点在首帧前接棒，游戏首帧后 450ms 摘除、5s 安全摘除兜底）——
  切换器持有的加载页是 sticky 的（不执行 450ms 自动摘除，顶到旧 boot 拆除为止；新 boot
  同尺寸时不重设画布尺寸以保留最后一帧），否则分包加载稍慢时旧加载页先消失、露出大厅
  再突兀切入新场景（真机实测盒子头首进）。全程我们的页面顶住，没有重启、没有系统启动页、
  也不调原生 `wx.showLoading`（用户拍板：
  只留自有加载页）。拆除纪律：`boot.stop()` 置代次 token 并停帧循环/wrappedRaf/paintFrame，
  平台随之停触摸分发与音频（wx 监听由切换器单例注册、按代分发），全局定时器/rAF 包装按同一
  token 过滤回调，GL 对象（渲染器与 three 共用上下文统一记账、compat 离屏上下文另行记账）
  在切换时统一删除并还原方法；`shaderCache` 等以 gl 为键的模块级缓存必须同步失效，否则
  下一代链接失败。注意 `wx.createCanvas()` 只有第一次返回上屏画布：平台模块级缓存首张
  上屏画布供各代 boot 复用，节点画布仍须拿离屏画布。
  spinner 用 rAF 时间驱动（300°/s、按真实经过时间算角度，装载完成摘除即停），
  别用固定步进定时器（掉帧时一顿一顿地跳）；加载等待的大头用分包预载消灭：
  入口在大厅稳定 1.5s 后按小→大顺序空闲逐个 `loadSubpackage`（间隔 1.2s 让开主线程），
  `game.json` 另带 `preloadRule.index`（官方配置格式，key 小游戏为启动页）双保险。
  入口脚本结束后**不同步摘**加载页，统一约 0.7s 可见窗口（二次进入同游戏已缓存很快时
  也能看见 loading）；大厅 boot 也有自己的加载页——回大厅由它接棒，否则退出方向没有 loading。
- 实测收益（2026-12-13）：GLB 81 个共 2.13MB → gzip 约 0.57MB；集合总包 6.04MB → 3.81MB
  （另一半来自盒子头改走共享 three：其入口在 `src/demo/gameDemo.ts`、UI 为独立经典脚本，
  构建扫描已支持该入口并把 ui 脚本作前置 import 一起重打；分包 983KB → 427KB）。
  代价是加载期一次性 inflate（Node 实测最大单件 arena.glb 265KB 约 16ms，真机 JSVM 更慢但仍是加载阶段）；
  wx-smoke 的 pacing 断言对这种启动尖峰敏感（random-dice 变更前亦有 79.9ms 的临界 FAIL 记录，
  且不在适配三款门禁内）。
- 共享 three 下自建 renderer 必须显式传 canvas：three 模块顶层作用域的裸 `document` 是 realm 全局
  （wx-globals 文档，没有 `createElementNS`），不传 canvas 时 three 自建画布必崩；盒子头 demo 已改
  `new WebGLRenderer({ canvas: document.createElement('canvas'), ... })`（作用域内是 shim 文档）。
- **backdrop-filter 是渲染效率头号坑（2026-12-13 水果忍者实测）**：合成层里 backdrop 项被强制每帧
  直绘，且 `backdropBlur` 按**整帧**快照+多趟模糊计价（与元素大小无关）。水果忍者 HUD 三块常驻
  `blur(12px)` → 对局 paint 130–170ms/帧（菜单 0.6ms），游戏自身 update+render 仅 0.7ms；
  结束页全屏 `blur(5px)` 同样 ~260ms/帧。修法两层：①游戏侧凡底色已近不透明（≥.74）的常驻/全屏
  元素直接删 backdrop-filter（水果忍者 HUD/toast/结束页三处已删，网页端视觉无差）；②平台侧
  `backdropBlur` 同帧去重（快照每帧一次、同半径模糊链单条缓存复用，`present()` 换代失效）。
  性能采样：wx 存储 `__typora_perf=1` 后 boot 每 120 帧打一行 `[typora-perf]`（游戏帧耗时 vs
  typora 合成/paint/collect/draw 分项，含 backdropWho 归属），默认关、关时仅 drawItem 多几次
  `performance.now()`。注意 build-collection 只吃 `site/typora/<id>` 网页产物，改游戏 CSS 后必须
  先重跑 `compat/tools/build-game.mjs <id> --viewport 390x844` 再打集合包，否则改动不生效。
- **第一刀卡顿＝静态段变体首次构建（同日水果忍者续测）**：得分 bump、掉命 heart 动画、combo/toast
  出现都会成为"活项"把静态段切成新构成；段缓存原先只存一个变体（头相同、项数不同即整段重建），
  而水果忍者的 HUD 与全屏 vignette/grain 同段，每次切换都要全屏重光栅（模拟器 ~250ms/次，
  第一刀最明显——之后构成重复命中才顺）。修法：段缓存改为多变体（同头按 item 序列存至多 8 个），
  外加删掉水果忍者 `.grain` 全屏噪点层（opacity .045 几乎不可见却是整段构建的大头开销，
  删除后单次构建降至 ~30ms 级、整场无 >40ms 尖峰）；续把 `.vignette` 全屏渐变层烘焙进游戏
  画布（`game.ts drawVignette`），HUD 自成顶部小段后开局切换也无可测尖峰。
- 子包 `<img>` 相对路径在 wx 图片加载里找不到文件（卡面图标在小游戏里从不显示的老问题）：
  wx-globals 的 Image shim 按 `packageRoot` 用 FS 读出相对路径文件字节转 data URL 再交给
  图片加载（<512KB，读不到退回带前缀路径）。皇战图标已由 512 原图重生成 256 调色板 PNG
  （641KB→131KB，画质在卡面尺寸下无损可辨）——WebP 虽更小但 wx 图片链路不认，勿用。
  另：图片解码完成必须触发重绘并清段缓存（scene `onImageReady`→boot `forceUi`），
  否则静态段在解码完成前就把空白烘焙进缓存纹理、之后永远命中缓存（卡面空白的真因）。
- 物理分辨率超采样（文字/图标发虚的根源）：boot 按真实 DPR（上限 3x、总像素 ≤340 万）建
  后备缓冲，渲染器内部放大像素面（FBO/视口/blit/scissor/拷贝按 PS，逻辑坐标与着色器不变），
  字形图集按 ≤2x 栅格（`ctx.setTransform` 缩放绘制、度量仍逻辑口径）、SVG 按倍率栅格。
  此前按逻辑像素出图在真机被整屏放大拉糊。NW 模拟器对高倍后备缓冲的呈现与真机不同
  （截图会显得放大），虚实以真机为准；存储 `__typora_dpr_cap` 可临时限倍数做对照。
  **注意配对**：凡按物理像素放大的矩形 uniform，其对应的画布 uniform 必须同步为物理尺寸
  （`shadowBlitRect`/`shadowBlitCanvas` 是一对；background-clip:text 的位置映射用逻辑
  `u_canvas`、背景采样另加 `u_paintSize` 传物理尺寸）。第一版漏了 `shadowBlitCanvas`，
  静态图层被二次放大 3 倍、真机呈现为"很大超出屏幕"，曾被误判为 wx 按后备缓冲 1:1 呈现
  而整体回退——实为 uniform 配对 bug，修正后满 DPR 比例与 1× 基线逐像素一致（模拟器实测）。`__typora_perf` 行内含 `[buildWho]` 标明
  正在重建的段（头元素+尺寸+项数），`[typora-perf-spike]` 为单帧 ≥40ms 尖峰行（含是否段重建）。
- 子包图片与内联 SVG 的真机加载（2026-12-16 真机复核）：Image shim 的 FS 读取只有在能拦截到
  `src` setter 时才生效；真机日志仍会出现裸 `assets/models/icons/*.png` 与
  `data:image/svg+xml;charset=utf-8,...` 的 `RET_NOT_EXISTS`。现在 scene 的 `<img>` 与
  background-image 注册表统一通过 `__typoraResolveImageSrc`（wx-globals）按 `packageRoot` 多候选
  + `.gz` 回退读包内文件，转 base64 data URL 后再赋给 Image；Image shim 也复用同一解析器并保留
  src getter 兜底（个别环境只有 setter 或 getter 回读为空）。内联 SVG 一律输出 base64
  `data:image/svg+xml;base64,...`（wx Image 文档只承诺 base64 Data URI，基础库 2.11+；URL 编码
  SVG data URI 会被当路径）。渲染器 `createTexture` 用调用方传入的 known src 判断是否 SVG 并
  先重画到 canvas 再 `texImage2D`：否则 `image.src` 回读为空时 SVG 图片会直接进 `texImage2D`
  抛 `TypeError`，整次 paint 中断，模拟器上表现为标题页 UI 完全消失。新增单测
  `compat/test/wx-image-resolve.test.js`（5 项）。
- 真机文字糊/串字：微信真机 WebGL 不兑现 `UNPACK_SKIP_PIXELS` / `UNPACK_SKIP_ROWS`，字形图集只传
  脏矩形 `texSubImage2D` 会把字形写到错误偏移；支持像素跳过的桌面/模拟器看不出来，真机截图是整页
  文字错位/碎片。`src/page/wx-entry.js` 在小游戏端默认 `__typoraDisableGlyphAtlasPartialUpload=true`
  （整图上传），网页端继续保留局部上传优化；三款 wx-smoke 均断言该开关为 `true`。
- 圣水条逐格充能不显示（2026-12-16）：并非 wx 专用，根因在编译器/变换解析——后继伪元素规则未写
  `content` 时伪造 `content:none` 盖掉前一条 `content:""`；运行时 JS 写入、样式表未声明的 `--p`
  带兜底时被编译期烘焙成 0；`transformMatrix` 把合法的 `scaleX(0)` 当成 1。修复在
  `compat/src/css/compile.js` 与 `compat/src/css/transform.js`，并补了 runtime-layout/golden 漏写
  伪元素 transform 矩阵的问题；判定集新增 #147 `elixir-bar-charge`。wx 包必须重新编译
  `compiled.json` 才能带上编译修复（本次已重建 minigame-1 的皇战 compiled；仅同步 runtime 不够）。

## 5. 真机模拟器冒烟清单（建议门）

工具链：微信开发者工具模拟器 + wechatide-skill（MCP 已连时优先用 MCP 工具；skill stub 的门禁/场景以其根入口为准，业务 scene 从 `skillPath` 读）。以下以 MCP 工具名记述。截至 2026-12-16 的最新完整门为 `full-2026-12-16T07-20-33-026Z.json`（27/27，766.9s）；本轮已用该清单完成新同步 `minigame-1` 的皇室战争模拟器路径冒烟（lobby → 标题 → 战斗卡组 → 对战，标题 UI、内联 SVG、卡组预览图标与卡面恢复，圣水条在 6/10 与 10/10 时逐格充能正常，console 无 TypeError / RET_NOT_EXISTS 图片错误；非全矩阵，用户真机 3.18.2 / 360×803 仍需重新预览确认）。

1. **门禁**：`check_wechatide_status --skill-version <stub 版本>`，确认 `versionRelation: equal`（或按 stub §3 处理落后）、`loginExpired: false`，记下 `skillPath`。
2. **开窗与刷新**：`project_list` 确认工程已导入 → `open_project_window` → `simulator_refresh`。窗口已开时 open 返回 reuse，不重复开窗。
3. **首屏证据**：`simulator_screenshot`（`wait` 给足启动时间，wasm+three 冷启动约数秒）+ `get_simulator_console grep -n -i error`。判断：黑屏=启动失败；只有 3D 没有 UI=查视口/屏幕画布（第 4.7/4.8 条）；UI 与 3D 齐全且无 error=通过。
4. **交互冒烟**：`automation_game_action tap` 用 `coordinateSpace: "image"` 并带与参照截图一致的 `imageWidth/Height`（截图返回的尺寸是优化后的像素尺寸，不是逻辑像素，别混用）。至少走一条主路径（如 开始 → 教程确认 → 点一张亮牌入槽并确认计数变化）再截图复核。
5. **回归门**（改共享代码时）：`node tools/wx-smoke.mjs <game>` 三款、`npm test`、conformance + pixel-probes、页面差**两个尺寸**。wx-smoke 在浏览器 mock 中记录 180 帧启动过渡，再等待 3.5s 后记录 180 帧稳定窗口，稳定窗口按 p99 < 60ms 判定；它不替代开发者工具模拟器或真机。失败时保留报告中的两段帧间隔、布局追踪与错误信息再定性。
6. **真机性能冒烟**：慢点一张牌看是否立即起飞；连点数张确认无“不飞”；飞行期间观察帧率。改直绘/上传/度量路径必须真机回归图标、渲染顺序与点击跟手，模拟器全绿不算通过。直绘索引缓冲根因与复验结论见 4.14 / `WX-DIRECT-ICON-ISSUE.md`。

## 6. 已知缺口

| 项 | 状态 |
| --- | --- |
| 真机 / iOS JSVM | 本轮同步后未重跑；模拟器通过不等于真机通过，上线前跑真机预览或云测 |
| 高 DPR | three 画布已恢复真实 `pixelRatio`（`min(dpr,2)` backing）；typora UI 层仍按逻辑视口尺寸建屏幕画布、宿主呈现时放大，UI 文字锐度待量化（README 既有缺口）；最新同步包未真机复测 |
| 飞行帧率 | 直绘已消除每帧整图上传，真机实测飞行明显恢复流畅；最终清理版的持续帧率数字仍需自动化量具补齐，见 `WX-PERFORMANCE.md` 第 3 节 |
| 诊断日志 | 临时探针（`[typora-diag]` 等）用后撤除；常驻低频日志仅 `[typora-wx] 启动视口=/包内读取未命中/fetch 失败`（每启动一行、未命中按 URL 去重） |
| 手机竖屏布局 | 历史观察：390×844 下教程卡文字右端裁切、棋盘在取景中占比偏小；后续完整门 page-diff 已降至 0.29%/0.26%，但最新同步包未重新做视觉点验，单独立项保留 |
| `--remote` 远程模式 | 脚本已恒为静态内联；compiled/资源可走远程，但远程 wasm 无法用 WXWebAssembly 路径加载，真机远程模式不可行，现按打包进包为准 |
| 作用域参数名单 | 手工维护三处：`build-wx.mjs` 与 `build-collection.mjs` 的 `GAME_SCOPE_NAMES`（必须一致）、compat shim aliases；wx 专属注入（innerWidth/AbortController/history 等）另在 boot 的 `providedPlatform` 分支，新增全局时同步检查三处 |
| minigame-1 最新包 | 2026-12-16 已同步 runtime/kernel；模拟器仅验证 lobby → 皇室战争标题 → 卡组 → 对战一条路径；九款全矩阵、真机与旧包羊了个羊卡槽图标问题未复核（见 `MINIGAME-1-SYNC.md`） |

## 7. 文件地图

| 文件 | wx 相关职责 |
| --- | --- |
| `tools/build-wx.mjs` | 生成静态内联入口、打 IIFE 包、复制 compiled/wasm/assets、写 game.json/工程配置模板 |
| `tools/build-collection.mjs` | 9 款游戏 N 合 1 合集构建（共享 runtime/three/wasm；读取 site/typora/<id> 与 site/typora/layout_kernel.wasm） |
| `docs/MINIGAME-1-SYNC.md` | minigame-1 同步记录、哈希、步骤与回滚 |
| `src/page/wx-entry.js` | 小游戏入口：装 globals → 建 wx 平台 → `startTypora({ runGame })` |
| `src/page/wx-globals.js` | document/window/fetch/WebAssembly/rAF 的浏览器形状 shim；包内文件优先读；Request/Headers/Response |
| `src/page/boot.js` | 运行时主干：URL 解析兜底、wasm 加载（WX 路径）、视口取值、屏幕画布取用、脚本执行（runGame / 网页 Function 兜底） |
| `compat/src/platform/wx.js` | wx 平台实现：画布（首次上屏）、触摸、存储、网络、图片、音频、系统信息 |
| `compat/src/dom/canvas.js` | canvas 节点与 GL 上下文补丁（纹理上传解包、绘制计数、WebGL2 判定补齐） |
| `tools/wx-smoke.mjs` | 浏览器 mock 冒烟门（快速回归，不替代真机模拟器冒烟） |
| `src/text/measure.js` | 文字量测（DOM 探针 + canvas 兜底）；宿主 `createRange` 不可用时回退 canvas 量宽，wx 平台经 `domProbes:false` 整关探针（见 4.15） |
