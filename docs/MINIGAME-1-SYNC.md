# minigame-1 合集同步手册与记录（2026-12-16）

目标工程：`C:\Users\ScottMeyers\WeChatProjects\minigame-1`（微信小游戏 N 合 1 合集；本身不是 Git 仓库）。

本文记录把 Typora 最新运行时与布局内核同步进 `minigame-1` 的操作、校验和结果。游戏源码、游戏编译产物（`compiled.json.gz`、assets、游戏 wrapper）本次**没有升级**；实际只有 Typora runtime 与 kernel 变化。

## 0. 2026-12-16 本轮再次同步（runtime/kernel 热修复）

- 目标工程：`C:\Users\ScottMeyers\WeChatProjects\minigame-1`。只替换 `shared/typora.js` 与 `layout_kernel.wasm.br`；游戏 wrapper / `compiled.json.gz` / assets 与 4 个自定义文件未动。
- 构建：当前 Typora 源码下 `node tools/build-collection.mjs --games sheep-sheep,brick-breaker,fruit-ninja --dist out/wx-runtime-tmp` 取共享 runtime 与 wasm。`site/typora/layout_kernel.wasm` 与 `layout-kernel/dist/layout_kernel.wasm` 已一致（SHA-256 `9D77AB9BF3A606E6…`），没有历史同步里的“站点内核滞后”问题。
- 写入：`shared/typora.js` 408,315 B，SHA-256 `8921B41E39B776C6…`；`layout_kernel.wasm.br` 141,531 B，SHA-256 `8F0C20D8F5C2787E…`（Brotli 解压 495,544 B，SHA-256 `11ac141ed4c8b03a…`）。
- 备份：`typora/out/minigame-1-backup-preyield-20261216-1219`（内含同步前可回滚的 runtime/kernel）；4 个自定义文件哈希与第 1 节一致。
- 模拟器验证：`simulator_refresh` 后 lobby → 皇室战争标题（卡组预览图标恢复）→ 战斗卡组（返回/开始对战文字恢复）；`get_simulator_console --command "grep -i error"` 为空。
- 本轮同步覆盖的引擎修复：负 z-index 伪元素绘制层序（按钮填充不再盖住文字）、kernel `<button>` 居中不再覆盖 flex 布局、`innerHTML` 片段解析的 void 标签/嵌套标签、CSS motion 简写里的 `var()` 归类。
- 范围说明：浏览器完整门 **27/27**、判定集 **140/140**、运行时布局 **140/140**、单测 **174/174**；这些仅覆盖网页/兼容层，不等同于真机与九款游戏全矩阵验证。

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
