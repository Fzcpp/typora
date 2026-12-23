# #216 abs-left50-margin-auto-coord（pending · 预留号 #216 · 2026-12-24，基线 abaec55）

**级别**：P1（巡检 F2）。**状态**：入 pending 不占 cases.json（200 例/`next=215` 不变，转正预留号 #216）。

## 真实页证据（random-dice 对局底栏，390×844 四臂）

- 原版：.btn.summon 视觉 [196,704.81,179,51.19]，中心真实 mouse.click 触发 1 次（费用 10→20）；layout.x 与视觉一致。
- Typora：视觉盒 [196,723.80,179,51.20]（y 另差 19px 为 .powers 高差附带），但 **layout.x=385 vs 视觉 196（+189）**、底栏 layout.x=195 vs 视觉 6（+189），视觉中心 mouse.click 监听 0 次；`__typora.input.hitTest` 采样 32 点全 null；`elementFromPoint(285.5,749.4)` 返回左侧 sp-box 子元素。键盘 Space 正常（不经鼠标命中）。
- 机制：absolute left:50% + translateX(-50%) 居中底栏的子树 layout.x 写回坐标系错位 +189px（疑似绝对定位包含块/变换换算叠加或漏减），视觉 rect（后加 translate 矩阵，visualRectOf tree.js:536）正确但内部 layout 错，命中链（events.js hitTest→containsPoint）按内部坐标落空。

## 判定口径（先摸清再写，关键）

- golden `layout`（tools/golden.mjs:638-654）：恒等 transform 窗口剥离祖先链变换量得未变换布局盒；runtime-layout 比对 node.layout 同层（:505-516）。只比视觉 getBoundingClientRect 抓不到本错（视觉正确）。
- 本夹具双抓：① elementFromPoint(视觉中心) 命中按钮本身（用户可见面，错版落 sp-box 子元素红）；② conformance 盒比剥 transform 的内部 layout（错版 +189 必红于 rects）。两面同源、互相印证，不是假牙。

## 夹具（最小：定宽 absolute 居中底栏）

- .stage 390×844 relative；.bottombar absolute left:50%/bottom:10/translateX(-50%)、宽 min(930px,100%−16px)、padding10/border1、内 sp-box 96 定宽 + summon 179 定宽按钮；断言 hit-center + bar-width-fit 对照。
- 以固定子宽避免内容度量干扰；条高固定 80 避免 .powers 高差附带项混入。

## 实测对照（本夹具）

- 原版 Chrome（同静态页）：bar [8,754,374,80]、btn [125,765,179,58]，elementFromPoint(中心) 命中 BUTTON.btn#summon 本身，两格全绿。
- Typora abaec55 构建页：视觉盒同原版（bar 374/btn 179），但 **btn layout.x=312 vs 视觉 125（+187）**、bar layout.x=195 vs 视觉 8（+187），elementFromPoint 落 DIV.cell → hit-center 红（复现真实页 +189 机制，差 2px 为夹具宽口径）。

## 转正条件

layout 写回坐标系修复（底栏子树 layout.x 与视觉一致、命中恢复）后构建页双格全绿 + conformance 盒比 PASS，再按预留号 #216 登记（next 按届时 max 单调计算）；不手改 golden 凑绿。转正步骤：复制到 cases/、cases.json 按 number 升序插入 216、官方 golden/reference 现采、runtime+conformance 含本例全 PASS。
