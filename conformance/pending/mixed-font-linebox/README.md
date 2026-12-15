# 待办机制：混排字体行盒（mixed-font-linebox）

2026-12-16 新增静态判定用例时确诊失败，先放这里，不进 active 判定集。

- 运行时布局（`node tools/runtime-layout.mjs --case mixed-font-linebox --emit-dir out/runtime`）失败：
  - `body` Δ6：want `0,0,800,297`，got `0,0,800,303`；
  - `body/div[1]`（.stage）Δ6：want `20,20,560,245`，got `20,20,560,251`。
- 渲染对比（`node tools/render-golden.mjs --case mixed-font-linebox --golden out/runtime/mixed-font-linebox.json --report ... --text`）失败：
  - paint 0.01%；最大连通块 568px；
  - 墨重 8.4% @`body/div[1]/div[4]`（Arial 16px + 微软雅黑 18 + emoji 行）；
  - 行宽差 0.88px @`body/div[1]/div[5]`。

涉及多字体 fallback 的字体盒/基线/行高口径，以及 CJK/emoji 的已知残差；需后续会话拆分定位后转正。

原始 `index.html` / `style.css` 保留在同目录；转正时需重新生成 golden 和运行时表。
