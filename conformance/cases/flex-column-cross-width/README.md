# #167 flex-column-cross-width（已转正 · PAT-09 / B13 E8 最小形态）

**状态**：已转正。编号 **167** 由 Chief 分配（`cases.json` 159 例 / `next=168`，末位追加）。基线 `origin/main@f955944`（PAT-09 修复 `单行 flex 列 line 交叉尺寸夹到容器宽`，PR #71），Chrome 159.0.8154.59，800x600。

## 机制（单行 flex 列 line 交叉尺寸被子项 max-content 顶大）

- CSS Flexbox §9.4：nowrap 单行 flex 容器且交叉轴尺寸确定时，flex line 的交叉尺寸 = 容器内交叉尺寸；align-items: stretch 子项应被夹到该宽度，不能被某个子项的 max-content 自然宽撑大。
- 夹具：`.diff-grid{display:grid;grid-template-columns:repeat(3,1fr)}` 三列 + `.diff-card{display:flex;flex-direction:column}`，含 h3 / 长 CJK 段落 / meta / deck / 出战按钮，卡宽 auto 由 grid 拉伸到外宽 289（内容宽 259）。
- 旧 kernel `flex_layout` 先取容器内容宽再对所有子项取 `max(natural)`；长段落 max-content（364）把 line_cross 顶到 364，所有 stretch 子项被强制 364 宽横向穿出（修前 Δ105.34、23 处盒差）。
- 修法（PR #71 / `f955944`）：`layout.rs` 在 `!wrap && cross_extent > 0` 时不再用 natural 扩大 line_cross；仅 wrap 或交叉轴未定才取 natural 最大值。wasm 已重建（dist==target）。

## 转正复测读数（基线 f955944）

- 生成：`golden` 44 节点（原版 Chrome 159.0.8154.59）；主线未带 golden，本轮补采生成，未手改。
- 静态门：`runtime-layout` **PASS**（44 节点）；`conformance-typora` **PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 13.4% · 盒 0/44（修前 paint 0.51% · 连通块 452px · 墨重 48.4% · 盒 24/44）。
- built 页对照：`build-page` 构建后逐节点与原版 golden 对照，44 节点最大差 0.004px、零差异节点；子项宽 258.66 量级（与真实页原版 258.66 一致），卡外宽 289 未穿出。
- 回归：`npm test` 286/286（含 `pat_09_flex_line_cross` 内核回归）。
- 两门分开记账：静态判定门 PASS + built 页逐节点对照 PASS，均已实测，方转正。

## 复现命令

```powershell
node tools/golden.mjs --case flex-column-cross-width
node tools/reference.mjs --case flex-column-cross-width
node tools/runtime-layout.mjs --case flex-column-cross-width --emit-dir out/runtime --verbose
node tools/conformance-typora.mjs --only=flex-column-cross-width --out verify-output/conformance-explore
node tools/build-page.mjs --case flex-column-cross-width
```

## 证据路径

`verify-output/conformance/flex-column-cross-width/reference.png`、`verify-output/conformance-explore/flex-column-cross-width/{adapted,diff}.png`、`out/flex-column-cross-width/compiled.json`。
