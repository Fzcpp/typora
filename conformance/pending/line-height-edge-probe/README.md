# 待办机制：line-height 极值与混排行盒（line-height-edge-probe）

2026-12-16 新增静态判定用例时确诊失败，先放这里，不进 active 判定集。

- 运行时布局（`node tools/runtime-layout.mjs --case line-height-edge-probe --emit-dir out/runtime`）失败：
  - `body` Δ22.2：want `0,0,800,444`，got `0,0,800,466`；
  - `body/div[1]`（.stage）Δ22.2：want `20,20,560,395`，got `20,20,560,417`；
  - 其余行盒子没有单独列出差异，父盒高度多出约 22px。
- 渲染对比（`node tools/render-golden.mjs --case line-height-edge-probe --golden out/runtime/line-height-edge-probe.json --report ... --text`）失败：
  - paint 0.42%；最大连通块 654px；
  - 墨重 692.6% @`body/div[1]/div[10]/span[3]`（😀）；
  - 行宽差 3.00px @`body/div[1]/div[8]`（.spacing 行，letter-spacing/word-spacing/text-transform 同时存在）。

疑似有两类问题叠加：极端 line-height（0px / 1px）与父容器 auto height 的口径，以及emoji/字距的已知残差；需后续会话拆分确认后再转正。

原始 `index.html` / `style.css` 保留在同目录；转正时需重新生成 golden 和运行时表。
