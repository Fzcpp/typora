# 待分配编号 · flex-column-cross-width（PAT-09 / B13 E8 最小形态）

**状态**：修复已在本分支完成（fix/pat09-flex-line-cross），编号待 Chief 分配（申请 #167），未登记 cases.json（本地临时登记验证后已还原）。静态判定路径可直接复现（kernel 缺陷，runtime-layout 修前 FAIL / 修后 PASS）。

## 机制（单行 flex 列 line 交叉尺寸被子项 max-content 顶大）
- CSS Flexbox §9.4：nowrap 单行 flex 容器且交叉轴尺寸确定时，flex line 的交叉尺寸 = 容器内交叉尺寸；align-items: stretch 子项应被夹到该宽度，而不能再被某个子项的 max-content 自然宽撑大。
- 夹具：`.diff-grid{display:grid;grid-template-columns:repeat(3,1fr)}` 三列 + `.diff-card{display:flex;flex-direction:column;padding:14px;gap:8px}`，卡片含 h3 / 长 CJK 段落 p / meta / deck / 出战按钮，自身宽度 auto 由 grid 拉伸到 259px 内容宽（外宽 289）。
- 旧 kernel `flex_layout` 在计算 `line_cross` 时先取 `cross_extent`（容器内容宽 280）再对所有子项取 `max(natural)`；长段落的 max-content（364）把 line_cross 顶到 364，随后所有 stretch 子项（h3/p/meta/deck/btn）被强制成 364 宽，横向穿出卡片并压邻卡；按钮命中盒随布局盒错位。
- 修法：`layout.rs` 在 `!wrap && cross_extent > 0` 时不再用 natural 扩大 line_cross；仅 wrap 或交叉轴未定（cross_extent<=0）才取 natural 最大值。需重建 wasm（dist==target）。

## 读数（Chrome 159.0.8154.59，viewport 1000×900）
- 夹具：`golden` 44 节点；修前 `runtime-layout` FAIL（23 处盒差：子项宽 364 vs 应 259，Δ105.34）；修后 `runtime-layout` PASS · 44 节点；`conformance-typora` PASS · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 13.4% · 盒 0/44（修前 paint 0.51% · 连通块 452px · 墨重 48.4% · 盒 24/44）。
- random-dice 真实页（build-game 后 `show('difficulty')`）：修后 .diff-card 289×298.5、子项宽 258.67（原版 258.66）、出战按钮 258.67×40（原版 258.66×40.5），(199,555)/(200,545) 命中 button 并进入 battle（mode battle/screen none）。修前子项宽 336~364 溢出卡片，按钮命中盒与视觉错位。
- 回归：cargo test 全部通过；npm test 284 pass；flex/布局相关 26 个判定例 runtime-layout 26/26 通过（296 节点）。

## 命令
```powershell
node tools/golden.mjs --case flex-column-cross-width
node tools/reference.mjs --case flex-column-cross-width
node tools/runtime-layout.mjs --case flex-column-cross-width --emit-dir out/runtime --verbose
node tools/conformance-typora.mjs --only=flex-column-cross-width --out verify-output/conformance-explore
```
