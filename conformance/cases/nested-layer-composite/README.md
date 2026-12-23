# #155 nested-layer-composite（正式转正补登 · 2026-12-24，基线 070906f）

**状态**：随 #153 同批由 PR #254（0425afe）修复后正式转正。预留号 **155** 按 number 升序补登（154 与 156 之间）；`cases.json` 202 例/`next=215`（next 不回退）。

## 机制

三层嵌套：条纹底 + 玻璃（rgba .22 + backdrop blur 8px）+ 内层亮色块（#2d6cdf + filter: brightness(1.8)）。p1 祖先 opacity .55 组、p2 无组对照、p3 宽面板复核——考组内 backdrop 采样、组内 filter 先应用再组透明度合成、组外 filter 独立生效。

## 为何此前暂缓（右缘残差）

- U4 修复组内/组外 filter 链（顺序正确）后仅剩与 #153 同族的玻璃右缘带残差（paint 0.26%、连通块 674px 超门）；2026-12-23 abaec55 复测逐字复现。
- 修复后（PR #254）：paint 0.00%、blob 0、盒 0/18、墨重 0.0%（见转正报告）。三件与 pending 原件逐字节一致（R100）。

## 转正说明

golden/reference 由原版 Chrome 官方 tools 现采，不手改；不放宽门。
