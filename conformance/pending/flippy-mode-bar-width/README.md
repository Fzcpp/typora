# #214 flippy-mode-bar-width（pending · 预留号 #214 · 2026-12-24，基线 c335c73）

**状态**：入 pending 不占 cases.json（199 例/`next=214` 不变，转正预留号 #214）。子仓最新 origin/main c335c73（含 #243/#246/#247/#249）。

## 真实页证据（390×844，play 态点开始后；1280 桌面同宽 235 无差）

- 原版 Chrome：#mode-bar [93.5,796,203,40] clientW 201；4 钮各 44px（min-width:44 钳制）；transform translateX(-50%) 后 x=93.5。
- Typora 构建页：#mode-bar [97.5,796,195,40] clientW 193；4 钮各仍 44px；layout.x=195（未含 −50% 平移读数口径差）但 visual x=97.5。合宽 = 4×44 + 3×5(gap) + 2×5(padding) + 2×1(border) = 176+15+10+2 = 203；Typora 得 195（少 8 = 2×4），子项坐标与钮宽逐值一致，差在容器合宽/内边距口径，非滚动条（祖先无纵向滚动占用，8px 滚动条假设排除：1280 下同结构同宽无差）。
- 可疑层：absolute + left:50% + translateX(-50%) 的 shrink-to-fit 宽在 Typora 以 contentLayout.w=183（195−2×(padding5+border1)=183）为基，父级合宽少算每侧 4px（疑 padding 误读为 1px border 或 fit-content 交叉口径同 #240 的镜像问题）。

## 夹具（Flippy #mode-bar 最小化，390×844）

- .app 定宽 390×844、#mode-bar absolute left:50%/translateX(-50%)、flex gap5/padding5/border1、四钮 min-width44/padding6x8/10px（「连击」.on 700 字重同真实页）。
- 断言（顶态只读）：bar-width-203（|w−203|≤2）、bar-centered（|x−93.5|≤2）、btn-width-44 对照格（两引擎均 44，证内容宽无漂移）。

## 实测对照

- 原版 Chrome（同静态页）：bar [93.5,796,203,40] clientW 201，四钮各 44，三格全绿 ok/ok/ok。
- Typora c335c73 构建页：bar [97.5,796,195,40] clientW 193、layout.w 195/contentW 183，四钮各仍 44 → bar-width-203/bar-centered 红，btn-width-44 对照绿（牙在容器合宽，已排除字体/滚动条）。

## 转正条件

修复后构建页三格全绿且原生同断言全绿，再转移达 #214 登记（next=max(214,215)=215）；不手改 golden 凑绿。
