# #169 hud-topbar-row（已转正 · PAT-34 探针官建例）

**状态**：已转正。编号 **169** 由 Chief 分配（`cases.json` 161 例 / `next=170`，末位追加）。基线 `origin/main@b9ed6ad`（含 PAT-34 修复 `73d11c1` 与 ink-mass 新口径 `b9ed6ad`），Chrome 159.0.8154.59，800x600。

## 机制（最小复现）

metro-dash HUD 顶栏横排二卡的 1:1 最小形态：`.hud{position:fixed;inset:0 0 auto;display:flex;justify-content:space-between}` 内 `.hud-stats{display:flex;gap:8px;flex-wrap:wrap}` 含 `.stat-main{min-width:122px}`（span+34px strong+small）与 `.stat{min-width:88px}`（span+25px strong），另 `.stat-best{display:none}` 与右侧 actions 为对照。

- 原版：二卡横排（stats 宽 274：122 卡 150 宽 + 8 gap + 88 卡 116 宽），金币卡在主卡右侧同行（y=18）。
- 修前（基线 `880f279`）：stats 宽 107 < 主卡 min-width 122，二卡纵叠、HUD 主信息不可读（用户截图实证，PAT-34 P0）。根因为 shrink-to-fit flex 项内在宽 min-width 未钳制。

## 转正复测读数（基线 b9ed6ad，新 ink-mass 口径）

- 生成：21 节点（原版 Chrome 159.0.8154.59），golden 未手改；新口径下 `inkMassOf` 背景由行带外扩环带统一估计（`tools/ink-mass.mjs`）。
- 静态门：runtime **PASS**（21 节点）；conformance **PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 7.8% · 盒 0/21（五门全绿；修前为 paint 1.01% · 连通块 3841px · 墨重 1616.2%/539.8% · 盒 5/21）。
- built 页对照：逐节点与原版最大差 0.020px。
- 回归：`npm test` 301/301（含 ink-mass 三例单测）。
- 两门分开记账：静态门 PASS + built 对照 PASS 后方转正；同族探边 #170/#171/#172 定宽路径无牙（`explore/pat34-edge`，供 B18 复用）。

## 与既有 flex 例的区别 / 同源判断

- PAT-22（#161 grid align-content）：grid 多轨道居中，与本例 row-flex 无关，非同源。
- PAT-25（#165 flex-shrink-default）：`flex-shrink` 默认 1 横轴收缩；本例原缺陷为 min-width 未钳制的内在宽问题，与之同族、已随 PAT-34 修复收口。
- PAT-09（#167 flex 列交叉夹取）：column 方向 line 交叉尺寸；本例 row 方向内在宽，同层异向的历史判断不变。

## 复现命令

```powershell
node tools/golden.mjs --case hud-topbar-row
node tools/reference.mjs --case hud-topbar-row
node tools/runtime-layout.mjs --case hud-topbar-row --emit-dir out/runtime --verbose
node tools/conformance-typora.mjs --only=hud-topbar-row --out verify-output/conformance-explore
node tools/build-page.mjs --case hud-topbar-row
```

## 证据路径

`verify-output/conformance/hud-topbar-row/reference.png`、`verify-output/conformance-explore/hud-topbar-row/{adapted,diff}.png`；来源证据 `.team/work/autoplay/validation/logs/`（PAT-34 sprint 登记）。
