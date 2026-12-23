# #212 grid-row-auto-shrink（pending · Chief 预留专号 · 2026-12-23，基线 ec6b4ee）

**级别**：P2 窄屏布局（巡检 recheck §2）。**状态**：入 pending 不占 cases.json。后修复后按 #212 登记转正。

## 机制

`.lobby`（390×632 定高、overflow-y:auto、padding 12/14、gap 14）行模板 `minmax(9rem,1fr) auto auto`：两 auto 行内容实测高约 301/249，容器扣除 fr 下限（144）与 gap/padding 后仅剩约 468，两 auto 按 Chrome 规则等值收缩至 218/218。Typora ec6b4ee（旧 dist wasm，行向无 Auto 负向收缩）给 301/249 超容器，maps 下移约 70px（真实页 492→562）。

## 夹具（Boxhead 390 lobby 最小化）

- 单列 grid，fr 行空，cast 行两面板 148+142（gap 11，总 301），maps 行单面板 249；列均为 min-height:0 纵向 flex（justify center），面板 flex:0 1 auto（与真实页一致）。
- 断言（顶态只读）：auto-equal 两 auto 轨高差 ≤4；auto-fit 任一 auto 轨高 ∈[200,236]（真值 218）；maps-y-fit maps 轨道顶 y=402±4。

## 实测对照（本夹具）

- 原版 Chrome：轨道 144/218/218，maps y=402，三格绿（阈值见 case.js 注）。
- Typora ec6b4ee 构建页（__typora.dom.document）：轨道 144/301/249，maps y=485（比原版 402 高 83px），三格全红。
- 真实页（巡检）：原版轨道 121.531/231.328/231.328、maps y 492.14；Typora 轨高 300.89/249.51、maps y 561.81（dy≈69.7）。

## 预期修复后值（布局组长规则对照）

行向补 Auto 负向收缩（used_h>ch 时向 min-content 收缩、不跌破下限）后：auto 两行约 218/218、maps y≈402、总轨道恰装容器。

## 转正条件

修复后构建页三格全绿且原生同断言全绿，再转移达 #212 登记；不手改 golden 凑绿。
