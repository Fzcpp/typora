# #214 flippy-mode-bar-width（正式转正 · 2026-12-24，基线 03776d2）

**状态**：修复 PR #251（03776d2，absolute shrink-to-fit 宽 min-content 下限）合入后正式转正登记（200 例/`next=215`，预留号 #214 正式入账）。

## 真实页证据（390×844，play 态点开始后；1280 桌面同宽 235 无差）

- 原版 Chrome：#mode-bar [93.5,796,203,40] clientW 201 offsetW 203，4 钮各 44px，transform translateX(-50%) 后 x=93.5。
- Typora 修复前（c335c73）：#mode-bar [97.5,796,195,40] clientW 193，layout.w 195/contentW 183，四钮各仍 44px。合宽差 8px（每侧少 4）：4×44 + 3×5(gap) + 10(padding) + 2(border) = 203；修复前容器合宽少计 padding 口径。修复后金标核对 bar 宽 203 与原版一致（见转正报告）。
- 根因（#251 定位）：absolute shrink-to-fit 宽须取 min-content 下限，修复前合宽少算；非滚动条（祖先无纵向滚动、桌面无差）、非字体（钮宽逐值一致）。

## 夹具（Flippy #mode-bar 最小化，390×844）

- .app 定宽 390×844、#mode-bar absolute left:50%/translateX(-50%)、flex gap5/padding5/border1、四钮 min-width44/padding6×8/10px（「连击」.on 700 字重同真实页）。
- 断言（顶态只读）：bar-width-203（|w−203|≤2）、bar-centered（|x−93.5|≤2）、btn-width-44 对照格（证内容宽无漂移）。三件 index/style/case.js 与 pending 原件逐字节一致（转正仅迁位 + 本 README 更新）。

## 历史读数

- 原版 Chrome（同静态页）：bar [93.5,796,203,40]，三格全绿 ok/ok/ok。
- Typora 修复前（c335c73 构建页）：bar [97.5,796,195,40] → bar 两格红、btn 对照绿。
- 修复后（03776d2）：双门 200/200，本例三格绿（见转正报告）。

## 转正说明

不手改 golden 凑绿；golden/reference 由原版 Chrome 官方 tools 现采。
