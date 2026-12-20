# PROMOTE-182-EVAL 405bc22 双绿证据包（只读，2026-12-20）

- 基线：`405bc22`（origin/main）；分支 `promote/182-main-menu-rem-width-rerun405`（自 405bc22 切）；工作树已恢复登记未动（164 例/`next=176`）。
- golden：原版 Chrome 159.0.8154.108 现采双视口（390x844 / 1000x900），未手改；层级根字号实测 16px（menu=min(25rem,col)=400）。

## 双绿数值（runtime + conformance + built，门未放宽）

| 视口 | runtime | conformance | built 五格 |
| --- | --- | --- | --- |
| 1000x900 | PASS（盒 0/27，maxΔ 0.12） | PASS（paint 0% · blob 1 · 墨重 12.6% · 盒 0/27） | 五格全绿（menu 65,336,400） |
| 390x844 | PASS（盒 0/27，maxΔ 0.08） | PASS（paint 0% · blob 1 · 墨重 12.6% · 盒 0/27） | 五格全绿（menu 19.5,333,222.3） |

- 1000 墨重 12.6%（worst cells「1」×1.125）已回到门内（#115 outset bevel 合入后），不再红；inkMassMax=0.15 未放宽、无豁免。`npm test` 532/532。
- 证据包（待总组长冻结后另派登记）：pending 四件（index/style/case/README，blob 与 133b478 一致、格1同口径）、cases.json 草案（新增 182、`next` 176→177、总数 164→165，其余登记不动）、golden 来源（本基点 Chrome 现采）。本单不自行登记、不 push。

## p99 尾部只读定位（405bc22 报告 §2/§3/§5/§7）

- 现象：idle p99 6.7 vs v1 3.9（+2.8）、active p99 16.0 vs v1 12.7（+3.3）；cleanP99 active 2.6 vs 2.3、idle 2.2 vs 2.0（略高）；active 全量签名 0/115（0%）已守住，非签名路径。
- 分段对照（steady 事件帧均值，405bc22-summary）：active 事件帧 v2 frame10.65/layout5.70/collect2.34/draw2.10/paint4.49 vs v1 7.96/3.78/1.42/2.36/3.83 —— 增量主要在 layout（+1.92）与 collect（+0.92），draw 反而 −0.26、paint +0.66；idle 事件帧 v2 6.86/3.59/1.38/1.62/3.04 vs v1 4.89/2.00/0.75/2.04/2.88 —— layout +1.59、collect +0.63。
- trace 和（active）：v2 kernel23.3/wasm13.4/enc1.2/ops7.5 vs v1 kernel27.7/wasm12.7/enc3.5/ops0 —— wasm 本体仅 +0.7，opsPrep（NewLoop 主导）+ encode/decode 往返为 JS 侧增量；idle trace 合计 v2 prep7.1/kernel14.2/wasm9.7 vs v1 build27.5/kernel14.3/wasm5.0/encode5.0。
- 区分：①可回收（非协议敏感）：事件帧 layout 增量（固定 misses 16/10 的 wasm 内部布局/探测）与 opsPrep NewLoop/State（§5 deck NewLoop 3.8 占 opsPrep 73%）；②协议敏感（碰 wire/会话语义）：单盒旁路/模板命中免 wasm 调用（报告 §2 已证结构上不可行、稳态 hits0 无收益）、全量签名路径（已 0/115，勿回退）、默认开关切换。
- 下一梯队候选与预估：压固定事件 wasm 内部（misses 16/10 布局+探测）与 opsPrep NewLoop，预计 idle p99 6.7→约 5.0–5.5、active p99 16.0→约 13.5–14.5（估算，须性能官持锁复跑验证）；cleanP99 差 0.2–0.3ms 属 GC/调度抖动观察项，不单列切口。
