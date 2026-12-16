# minigame-1 合集同步手册与记录（2026-12-16）

目标工程：`C:\Users\ScottMeyers\WeChatProjects\minigame-1`（微信小游戏 N 合 1 合集；本身不是 Git 仓库）。

本文记录把 Typora 最新运行时与布局内核同步进 `minigame-1` 的操作、校验和结果。游戏源码始终未改；每次同步实际替换了哪些文件见对应小节。

## 0. 2026-12-16 本轮再次同步（runtime/kernel 热修复）

- 目标工程：`C:\Users\ScottMeyers\WeChatProjects\minigame-1`。只替换 `shared/typora.js` 与 `layout_kernel.wasm.br`；游戏 wrapper / `compiled.json.gz` / assets 与 4 个自定义文件未动。
- 构建：当前 Typora 源码下 `node tools/build-collection.mjs --games sheep-sheep,brick-breaker,fruit-ninja --dist out/wx-runtime-tmp` 取共享 runtime 与 wasm。`site/typora/layout_kernel.wasm` 与 `layout-kernel/dist/layout_kernel.wasm` 已一致（SHA-256 `9D77AB9BF3A606E6…`），没有历史同步里的“站点内核滞后”问题。
- 写入：`shared/typora.js` 408,315 B，SHA-256 `8921B41E39B776C6…`；`layout_kernel.wasm.br` 141,531 B，SHA-256 `8F0C20D8F5C2787E…`（Brotli 解压 495,544 B，SHA-256 `11ac141ed4c8b03a…`）。
- 备份：`typora/out/minigame-1-backup-preyield-20261216-1219`（内含同步前可回滚的 runtime/kernel）；4 个自定义文件哈希与第 1 节一致。
- 模拟器验证：`simulator_refresh` 后 lobby → 皇室战争标题（卡组预览图标恢复）→ 战斗卡组（返回/开始对战文字恢复）；`get_simulator_console --command "grep -i error"` 为空。
- 本轮同步覆盖的引擎修复：负 z-index 伪元素绘制层序（按钮填充不再盖住文字）、kernel `<button>` 居中不再覆盖 flex 布局、`innerHTML` 片段解析的 void 标签/嵌套标签、CSS motion 简写里的 `var()` 归类。
- 范围说明：浏览器完整门 **27/27**、判定集 **140/140**、运行时布局 **140/140**、单测 **174/174**；这些仅覆盖网页/兼容层，不等同于真机与九款游戏全矩阵验证。

## 0.1 2026-12-16 追加同步：真机文字/图片渲染修复（当轮）

- 目标工程：`C:\Users\ScottMeyers\WeChatProjects\minigame-1`。只替换 `shared/typora.js` 与 `layout_kernel.wasm.br`；游戏 wrapper / `compiled.json.gz` / assets / 4 个自定义文件未动。
- 触发证据（用户真机）：WeChat Lib **3.18.2**、视口 `360×803`；截图显示标题页与战斗卡组页文字呈错位/碎片状、卡面图标与内联 SVG 缺失。console 大量 `wxClient: ... 未加载到该图片资源 ... RET_NOT_EXISTS`，失败地址包括 `data:image/svg+xml;charset=utf-8,...` 与 `assets/models/icons/unit_knight.png` 等卡面 PNG。
- 写入：`shared/typora.js` 409,982 B，SHA-256 `D8B313C45EADD3C25FD841B17F7A58D0DEFF98AA4E7218E5C9592E9297C9D858`；`layout_kernel.wasm.br` 仍为 141,531 B，SHA-256 `8F0C20D8F5C2787E7DFB8F8D009AED6762392F7F15F9EF54C922D500B1D15521`（Brotli 解压 495,544 B，`11ac141ed4c8b03a…`）。内核本轮未改。
- 备份：`typora/out/minigame-1-backup-wxfix-20261216-1300`（同步前 runtime 为 `8921B41E39B776C6…`）。
- 本轮修复：
  1. **文字糊/串字**：微信真机 WebGL 不兑现 `UNPACK_SKIP_PIXELS` / `UNPACK_SKIP_ROWS`，字形图集只传脏矩形会把 glyph 写到错误偏移（桌面模拟器正常、真机必现）。`src/page/wx-entry.js` 在小游戏端把 `__typoraDisableGlyphAtlasPartialUpload` 默认置 `true`，整图上传；网页端继续局部上传优化。三款 wx-smoke 均断言该开关为 `true`。
  2. **卡面 PNG 找不到**：`src/page/wx-globals.js` 新增并导出 `resolveLocalImageSrc`，运行时通过 `__typoraResolveImageSrc` 先按 `packageRoot` 多候选 + `.gz` 回退读包内文件，转 base64 data URL 再交给图片；`scene` 的 `<img>` 与 `background-images` 注册表都把已解析地址传给 `Image`，不再依赖全局 Image 一定被替换成功。Image shim 同时保留 src getter 兜底（部分运行环境只有 setter / getter 回读为空）。
  3. **内联 SVG 全部失败**：`wx.createImage` 文档承诺的是 base64 Data URI；URL 编码的 `data:image/svg+xml;charset=utf-8,` 会被 wxClient 当文件路径报 `RET_NOT_EXISTS`。`scene` 的内联 SVG 改为 base64，`resolveLocalImageSrc` 也会把游戏 CSS 里的 URL 编码 SVG data URI 归一为 base64。
  4. **渲染器 SVG 重光栅化**：`createTexture` 现在拿调用方传入的 known src 判断 SVG，并在 `texImage2D` 前重画进 canvas。此前若 `image.src` 回读为空，SVG 图片会直接进 `texImage2D`，抛 `TypeError: The provided value is not of type ...`，整次 paint 中断，模拟器上表现为**标题页 UI 完全消失**；这是本轮修 SVG 时暴露并一并修掉的次生问题。
- 新增单测：`compat/test/wx-image-resolve.test.js`（包内路径、`.gz`、SVG data URI 归一、透传与兜底，共 5 项），`npm test` 现为 **179/179**。
- 真机模拟器复核（WeChat DevTools，iPhone 12/13 Pro，DPR 3，SDK 3.18.1）：`simulator_refresh` 后 lobby → 皇室战争标题，徽章/品牌皇冠/标题/开始对战/8 张卡组预览/底栏按钮全部出现；再入战斗卡组，文字与 22 张卡面图标正常；退出回大厅，9 款游戏 tile 图标正常；`get_simulator_console` 对 `TypeError` / `RET_NOT_EXISTS` / `wxClient` 图片错误无命中。`wx-smoke` 羊/砖/果三款 PASS，均显示 `glyph full-atlas=true`。
- 范围与未验证项：完整门 `full-2026-12-16T05-12-06-820Z.json` **27/27**（830.9s），其中单测 **179/179**、判定集 **140/140**、运行时布局 **140/140**、像素探针 **69/69**、羊了个羊页面对拍 0.38%/0.32%，三款 wx-smoke PASS 且均 `glyph full-atlas=true`；动态 render 门 **21/21**（单独）。**用户真机（3.18.2 / 360×803）本轮无法从其设备直接复测**，仍需用户在重新编译/预览 `minigame-1` 后确认真机文字、卡面与 SVG 图标恢复；九款全矩阵与 iOS 真机仍待复验。

## 0.2 2026-12-16 追加：皇战圣水条充能修复（最新）

- 触发：用户截图显示皇战对局 HUD 的圣水条 10 格全部未充能；要求补 switch-lab 判定用例、复现并修掉。
- 本轮替换：`shared/typora.js` 与 `games/clash-royale/compiled.json.gz`；`layout_kernel.wasm.br` 未改（仍 141,531 B，SHA-256 `8F0C20D8F5C2787E7DFB8F8D009AED6762392F7F15F9EF54C922D500B1D15521`），游戏 wrapper / 其他游戏 `compiled.json.gz` / assets / 4 个自定义文件未动。
- 写入：`shared/typora.js` 410,026 B，SHA-256 `2B1CC204DDB69B06F87D9188CAE433BC781130FC4AC151924C4750C36D6DC858`（旧 `D8B313C45EADD3C2…`）；皇战 `compiled.json.gz` 26,575 B，SHA-256 `8392A906550916B2DC0C6046476C386327E29976D6D70435719D83FDF97B47E3`（旧 26,982 B / `368F323356543450…`）。
- 备份：`typora/out/minigame-1-backup-elixir-20261216-1535`（同步前 runtime/kernel 与皇战 compiled）。4 个自定义文件哈希与此前一致（`project.config.json` ec5a…、`project.private.config.json` b52e…、`README.md` 0df4…、`.eslintrc.js` ade4…）。
- 根因与修复：
  1. `compat/src/css/compile.js` 为没写 `content` 的后继伪元素规则生成了 `content:none`，把前一条 `.elixir-bar i::after { content:""; ... }` 冲掉，伪元素根本不生成；改为只有源规则真的声明 `content` 才发射该字段。
  2. 同一文件里，`--p` 这类只由 JS 运行时 `style.setProperty` 写入、样式表里从未声明的自定义属性，带兜底的 `var(--p, 0)` 会在编译期被替换成 0；现在未声明的运行时变量继续保留 `var()` 到元素解析。
  3. `compat/src/css/transform.js` 用 `parseFloat(...) || 1`，把合法的 `scaleX(0)`/`scale(0)` 兜成 1，导致 0 格仍画满；改为有限数判断，保留 0。
  4. 判定链路：`tools/golden.mjs` 与 `tools/runtime-layout.mjs` 的伪元素节点漏采 transform 矩阵；补 matrix/origin 后 #147 才能真实对拍。新增判定集 #147 `elixir-bar-charge`（首跑红：paint 1.25% / blob 1054px，修后 PASS）；switch-lab 看板数据已刷新到 141/141（switch-lab 提交 `1c6c084`）。
- 单测：新增编译回归 2 项（伪元素 content 合并 + 运行时变量带兜底保留）和 transform 0 缩放 1 项；`npm test` 182/182。
- 模拟器验证（WeChat DevTools，iPhone 12/13 Pro，DPR 3，SDK 3.18.1）：刷新后 lobby → 皇战标题 → 战斗卡组 → 对战；圣水 6 时进度条 6/10、圣水 10 时 10/10，逐格按比例充能；标题/卡组 UI 与图标均正常，console 无 `TypeError` / `RET_NOT_EXISTS`。
- 范围：完整门 `full-2026-12-16T07-20-33-026Z.json` **27/27（766.9s）**，单测 182/182、判定集 141/141、运行时布局 141/141、像素探针 69/69、页面对拍 0.38%/0.32%、三款 wx-smoke PASS（均 `glyph full-atlas=true`）；动态 render 门 21/21（单独）。本轮只重建了皇战 compiled；编译器修复要在其他 8 款游戏/大厅生效，需要按同样流程重编它们的 Typora 网页产物并同步 `compiled.json.gz`。用户真机（3.18.2 / 360×803）仍需重新预览确认。

## 1. 本次同步结果

| 项 | 值 |
| --- | --- |
| Typora 引擎代码基线 | `7b29000eabfd1597b7b8b512f2ca8a95cfb98a07`（main） |
| 集合构建产物 | `typora/out/wx-collection`（2026-12-16 重建） |
| 更新前备份 | `typora/out/minigame-1-backup-20261216-001600` |
| 生成文件比对 | 186 个生成文件；2 个变化，其余 184 个逐字节一致 |
| 自定义文件 | `project.config.json` / `project.private.config.json` / `README.md` / `.eslintrc.js` 全部保留原样 |

实际写入 `C:\Users\ScottMeyers\WeChatProjects\minigame-1\shared\typora.js` 与 `C:\Users\ScottMeyers\WeChatProjects\minigame-1\layout_kernel.wasm.br`：

| 文件 | 旧 | 新 |
| --- | --- | --- |
| `shared/typora.js` | 367,794 B，SHA-256 `daa28f40b0784118…` | 391,570 B，SHA-256 `ae6ae67528893932…` |
| `layout_kernel.wasm.br` | 137,932 B，SHA-256 `dcdbbfdee6478a6d…` | 152,473 B，SHA-256 `b1668c97c27f9d19…` |
| 解压后的 kernel | 旧内核 | 544,419 B，SHA-256 `47669540df82725256b843ff1fbeca2575c44ef0374494cc882ff956aafe0847` |

新 runtime 包含至 Round 24 的源码更新，可用 `__typoraDisableSimpleSelectorCache` / `__typoraQueryProbe` 等源码标记核对；新内核与 `layout-kernel/dist/layout_kernel.wasm` 一致。

保留的自定义文件哈希（更新前后相同）：

- `project.config.json`：`ec5a5bce5d7b0619f59939c90e74e42fd4012116aa41cf3095d3435066ea09c8`（保留真实 AppID 与本机开发设置）
- `project.private.config.json`：`b52e05b0744419a89426ea4da7561a76e4824d79ff68b0bc854f5fb19d25f80d`
- `README.md`：`0df44808bde81b494c38aa8b6f201a600bbf272851a998ee88a551c49a50cc93`
- `.eslintrc.js`：`ade498e34a85117314bdf5317ea27b73a546fff5946fae46e29f79de31d3b260`

## 2. 模拟器验证（2026-12-16）

- WechatIDE 门禁：`wechatide -c dsh check_wechatide_status --skill-version 0.4.2` → `success: true`、`versionRelation: equal`、`loginExpired: false`、`skillPath` 可用。
- `open_project_window --project C:\Users\ScottMeyers\WeChatProjects\minigame-1` 返回 `type: reuse`；随后 `simulator_refresh` 成功。
- 通过模拟器截图 + 画布坐标点击（`coordinateSpace=image`，截图尺寸 457×988）：lobby → 皇室战争标题 → 战斗卡组 → 开始对战，画面正常。
- `get_simulator_console --command "grep -iE 'error|失败|exception'"` 返回空；最终复核仍为空。
- 结论范围：只验证了最新包启动、大厅、皇室战争一条主路径与对战；**未验证**九款游戏全矩阵、真机、iOS JSVM、旧包羊了个羊卡槽图标问题。浏览器完整门不代表模拟器/真机通过。

## 3. 本次构建方式

1. 以 Typora 当前源码（`7b29000`）构建九款合集：

```powershell
cd D:\Projects2027\lowpoly-game\typora
node tools/build-collection.mjs --games boxhead,brick-breaker,clash-royale,crossy-road,flippy-knife,fruit-ninja,metro-dash,random-dice,sheep-sheep --dist out/wx-collection
```

2. **内核来源注意**：`tools/build-collection.mjs` 当前读取 `../site/typora/layout_kernel.wasm`，该文件可能滞后于 `layout-kernel/dist/layout_kernel.wasm`（本次就滞后）。本次在集合构建后，用当前 `layout-kernel/dist/layout_kernel.wasm` 按 build-collection 相同的 strip-name + Brotli 11 逻辑覆盖 `out/wx-collection/layout_kernel.wasm.br`，并解压校验为 `47669540…`。
   - 正式全站重建时，根目录 `npm run build` 会把最新内核复制到 `site/typora/layout_kernel.wasm`；只做引擎同步时必须自己校验这个来源，不能只看 `build-collection` 的压缩时间。
3. 备份 `minigame-1`（用 `robocopy` 复制到 `out/minigame-1-backup-<timestamp>`），比较新旧集合的生成文件与自定义文件。
4. 因为本次客户端/游戏 wrapper/compiled/assets 与旧集合逐字节一致，只替换了 `shared/typora.js` 与 `layout_kernel.wasm.br`；如未来生成文件有差异，需同步替换对应生成文件，但永远保留第 1 节列出的 4 个自定义文件。
5. 用文件哈希复核：新集合 186 个生成文件与 `minigame-1` 全部一致；4 个自定义文件哈希不变。

## 4. 以后的快速同步步骤

1. 确认 Typora 源码与内核：`git -C typora status`、`git -C typora rev-parse HEAD`，比对 `layout-kernel/dist/layout_kernel.wasm` 与 `site/typora/layout_kernel.wasm` 的 SHA-256。
2. 重建 `out/wx-collection`；如站点内核滞后，按第 3 节处理内核并验证解压 hash。
3. 先备份 `minigame-1`；再只覆盖生成文件，不要覆盖 `project.config.json`、`project.private.config.json`、`README.md`、`.eslintrc.js`。
4. 用 WeChatIDE 重新登录状态检查后 `simulator_refresh`，至少跑 lobby → 一款游戏主路径与对战/交互；`get_simulator_console` 过滤 error。
5. 需要回滚时，从备份复制回 `shared/typora.js`、`layout_kernel.wasm.br` 及任何被替换的生成文件；`minigame-1` 无本地 Git 可回退。

## 5. 关联文档

- 微信打包与踩坑：[WX-MINIGAME.md](WX-MINIGAME.md) 第 2 节、4.16–4.20。
- 微信性能/模拟器：[WX-PERFORMANCE.md](WX-PERFORMANCE.md) 第 4 节、4.1。
- 直绘根因：[WX-DIRECT-ICON-ISSUE.md](WX-DIRECT-ICON-ISSUE.md)。
- 九份报告状态：[ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md)。
