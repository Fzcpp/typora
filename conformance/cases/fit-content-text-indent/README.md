# #217 fit-content-text-indent（正式转正 · 2026-12-24，基线 abaec55→bf01239）

**状态**：修复 PR #259（ff4ee42，fit-content/max-content 固有宽计入 text-indent）合入后正式转正登记（206 例/`next=219`，预留号 #217 正式入账；本批 215–218 一次转正）。

## 机制与真实页证据（Boxhead 结算标题，390×844 四臂）

- 原版：#res-title 152.16×35.72 一行；Typora 修复前 **146.56×71.44 两行**（「你已死/亡」）。字号/行高两臂同（31.0592/35.7181），text-indent 解析同 5.5907px。
- 算术闭合（<0.05px）：4 字步进 124.24 + 4×字距 22.36 = 146.60（Typora fit 宽）；+text-indent 5.59 = 152.19（原版 152.16）。fit-content 固有宽漏算 text-indent，首行排版仍扣 indent，剩余 140.97 装不下 146.60 → 折行。连锁：.res-card 高 415.11→451.08、重试钮 y +17.98。

## 夹具（三格，顶态只读）

- fit 格：column flex align-center 300px 子 h1（31.06px/35.72px/letter-spacing .18em/text-indent .18em/900「你已死亡」）— 目标格。
- max 格：同上 + width:max-content — 对照（两路径同漏则同红，以实测为准）。
- plain 格：同上无 text-indent — 对照（无 indent 时固有宽自洽，应绿，证牙不在字体度量）。
- 高度 <40 判一行（真值 35.72，错版 71.44，卡差 33px）。

## 历史读数

- 原版 Chrome（同静态页）：fit/max/plain 三格高均 **35.72**（fit 宽 152.19、plain 146.61），三格全绿。
- Typora 修复前（abaec55 构建页）：fit **146.6×71.44** 红、max **146.6×71.44** 红（两路径同漏 text-indent）、plain 146.6×35.72 绿——坐实漏算点在固有宽含 indent 的两条路径。

## 转正实测（bf01239，官方 Chrome golden 现采）

- runtime-layout 206/206 PASS；conformance PASS：paint 0.00% · blob 0px · inkMass 1.86% · 盒 0/11（rects 0，maxDelta 0.01，阈值 paint≤0.5%/blob≤16/inkMass≤0.15）。三格全绿。
- 三件与 pending 原件逐字节一致（R100）；不手改 golden 凑绿。
