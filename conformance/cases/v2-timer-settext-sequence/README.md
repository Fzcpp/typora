# #197 v2-timer-settext-sequence（改写 · 探针官续单 2026-12-22，基线 53e3c2f）

> **改写（2026-12-22）**：去掉 setInterval/setTimeout settle 依赖，改为确定性同步序列（10 步同步改文本 + offsetWidth 强制布局读推进，每步格子累积记录、终态 `__caseDone=true`）。双 rAF 窗口内必达终态依据：harness 采样在双 rAF 后取样（runtime-layout.mjs 冻动画后双 rAF），同步序列在脚本执行期即终态。等待机制对比：改写前墙钟 16ms×10 + settle 120ms（间歇超窗），改写后零真实计时等待。

## 机制

Timer 形态 SetText 连发十步确定性推进：中帧逐格断言（step-1..10）+ 终值 10 + 兄弟不变，抓连发下增量漂移。原 #197 机制意图保留（timer 序列），等待机制已换同步口径。

## 复测读数（53e3c2f 亲跑）

- single（两轮）：runtime PASS×2（节点 16）+ conformance PASS×2（paint 0.00%/墨重 9.1%/盒 0/16）。
- full（全量枚举一次）：见批次回报（只跑一次如实记录，不连跑挑绿）。
- 构建页：12 格全 ok（step-1..10 + final-ten + sib-intact），`__caseDone=true`，证据 `.team/work/patrol/batch3-built/built-results.json`。
- golden：原版 Chrome 159.0.8154.113 按新夹具重采（16 节点），未手改期望。
