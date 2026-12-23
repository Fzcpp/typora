# #215 input-native-default-behavior（正式转正 · 2026-12-24，基线 abaec55→bf01239）

**状态**：修复 PR #261（bf01239，compat native input activation/value IDL/UA geometry）合入后正式转正登记（206 例/`next=219`，预留号 #215 正式入账；本批 215–218 一次转正）。

## 机制与真实页证据（random-dice 设置页，390/1280 双视口）

- 原版：range 168×16（390）/298×16（桌面）青色轨道画出；checkbox 点击后 checked true→false。
- Typora 修复前：range **168×0 / 298×0** 不画轨道、点轨道+ArrowRight 后 value 不变（80→80）；checkbox click 监听触发 1 次但 checked 不翻转（true→true）；对照普通按钮点击正常。本夹具裸形态：原版 checkbox 13×13、range 160×16；Typora checkbox **0×0**（inline-block）、range **160×0**（高塌 0）。动态面（真鼠标点中心翻转/轨道调值）无法静态表达，静态几何格卡死牙面（checkbox-box/range-height 红线），动态行为由 #261 单测 + QA 四臂实测守（见历史 README 口径）。

## 夹具（三格，顶态只读）

- checkbox checked + range width:160px 裸放；断言 checkbox-box（w/h>0）、range-height（h>0）、range-width 对照（|w−160|≤2）。

## 历史读数

- 原版 Chrome（同静态页）：checkbox 13×13、range 160×16，三格全绿 ok/ok/ok。
- Typora 修复前（abaec55 构建页）：checkbox **0×0**（x16,y26.5）、range **160×0** → checkbox-box/range-height 红、range-width 对照绿（160 宽对）。动态面另证：构建页 rg.value 读回 undefined（原生 80）。

## 转正实测（bf01239，官方 Chrome golden 现采）

- runtime-layout 206/206 PASS；conformance PASS：paint 0.00% · blob 0px · inkMass 5.32% · 盒 0/11（rects 0，maxDelta 0，阈值 paint≤0.5%/blob≤16/inkMass≤0.15）。三格全绿。
- 三件 index/style/case.js 与 pending 原件逐字节一致（R100）；不手改 golden 凑绿。
