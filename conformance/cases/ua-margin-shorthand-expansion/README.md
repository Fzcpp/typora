# #219 ua-margin-shorthand-expansion（pending · 预留号 #219 · 2026-12-24，基线 fff015e）

**级别**：P2 布局（巡检 R-P2-1）。**状态**：入 pending 不占 cases.json（206 例/`next=219` 不变，转正预留号 #219；cases.json 0 diff）。

## 机制

UA 样式表 `margin`/`padding` 简写未展开成四长手送达内核：compat/src/ui/tree.js:3626-3627 对 UA 调 applyEntries(uaStyle, false, null, false)（展开关），简写只落 `computed.margin` 串；src/src/layout/rust-backend.js:70-112 styleFor 只遍历长手白名单（marginTop/Right/Bottom/Left），无 margin 简写 → 内核按 0 处理。作者长手若已覆盖对应边则只缺未覆盖边。#271 只特判了 checkbox/radio 的 UA 边距写入，本例卡的是「简写展开成四长手」通用机制；radio 精确边值一并归入牙面。

## Chrome 真值（官方 getComputedStyle 实测，390/1280 同，800x600 harness 同值）

- checkbox `margin: 3px 3px 3px 4px`、radio `3px 3px 0px 5px`、range `2px 2px 2px 2px`；行高：checkbox 行 26（20+3+3）、range 行 22.5（标签行高决定）。
- 作者覆盖对照：margin:0 行四边全 0；margin-top:0 单边覆盖后其余三边仍为 UA 值（3/3/4）。

## 夹具（6 行 grid，顶态只读，五格）

- cb-row-height（行高>=25.5）、cb-left-gap（cb.x-m0.x>=2.5）、radio-left-gap（>=4.5）、range-left-gap（>=1.5）、cb-margin-readback（computed marginTop=3px 且 marginLeft=4px）。注：m0 基准行 x 受 5px 左边距影响，Chrome 相对差：cb 4、radio 5、range 2。

## 修前实测（fff015e）

- 原生 Chrome：五格全绿 ok×5（800x600 与 390x844 同）；UA 边距逐值 3/3/3/4、3/3/0/5、2/2/2/2。
- Typora fff015e：conformance FAIL · paint 0.02% · blob 68px · inkMass 9.49% · 盒 0/32 · maxDelta 0（reason=blob）；runtime PASS（盒比未覆盖 UA 边距缺口的形变差即该牙）。golden layout 剥 transform 比内部 layout，UA margin 在 harness 采样（原生 DOM Full）正确，而内核侧 UA 边距丢失——本例牙面即计数：修复后 conformance blob 应清零、五格全绿。

## 转正判据

UA 简写展开长手并送达内核（或 styleFor 兼容简写分解）后：五格全绿 + conformance PASS（paint<=0.5%/blob<=16/inkMass<=0.15），再按预留号 #219 登记（next=max(当前next,220)）；不手改 golden 凑绿。转正步骤：复制到 cases/、cases.json 按 number 升序插入 219、官方 golden/reference 现采、runtime+conformance 含本例全 PASS。
