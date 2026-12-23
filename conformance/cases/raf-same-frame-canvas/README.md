# #186 raf-same-frame-canvas（正式转正 · 2026-12-23）

- 编号：#186 为总组长为巡检 P2-RAF 预留号（登记在 #185 之后）；本用例已在 cases.json 登记 #186 转正。
- 判定夹具 `conformance/cases/raf-same-frame-canvas` 双门 PASS（paint 0.00% / 连通块 0px / 墨重 0.0% / 盒 0/9）：同步按帧计数绘到第 12 帧停帧 + rAF 单调旁路 + CSS paused 钉帧。
- spike：`probe-raf186-spike.mjs` 帧驱动冻结时钟（rAF 队列手动 pump、performance.now/Date.now 垫片、不动 setTimeout）双臂跑 metro-dash，120f/240f HUD 逐字一致（209/26m、422/52m），像素残差 10.14%/19.92% 归 bloom 辉光渲染差，非相位差。spike 成立。
- 巡检口径建议：动态游戏改用冻结时钟双臂对拍（同帧数步进 + 同步截图）再判像素；未冻帧的历史高差不回头登记 bug。spike 不改巡检脚本既有口径，升级与否由总组长裁决。
