# #153 backdrop-filter-combo（正式转正补登 · 2026-12-24，基线 070906f）

**状态**：backdrop 右缘采样修复 PR #254（0425afe，Skia kClamp 边界钳制）合入后正式转正。预留号 **153** 按 number 升序补登（152 与 154 之间）；`cases.json` 202 例/`next=215`（next 不回退）。

## 机制

高对比蓝 #2d6cdf/橙 #ff9f43 条纹底 + 半透明玻璃 rgba(255,255,255,.22) + backdrop-filter: blur(8px)。四格：baseline 单元素 backdrop、wrap-opacity 祖先 opacity .55 组、rounded 圆角裁剪、wrap-transform 祖先 translate(48,32)。

## 为何此前暂缓（右缘残差）

- 缺陷 A（判定路径 backdrop 采集，U13）与缺陷 B（margin 穿出，U14）修复后长期仅剩玻璃右缘内侧约 7px 带残差（paint 0.29% 门内、连通块 890px 超 16 门）——边缘回退采样偏中性色 vs Chrome clamp 贴近原像素；2026-12-23 abaec55 复测逐字复现（8 天无变化）。
- 修复后（PR #254 合并树 + 本单双门）：paint 0.00%、blob 0、盒 0/12、墨重 0.0%（见转正报告）。三件 index/style/case.js 与 pending 原件逐字节一致（R100）。

## 转正说明

golden/reference 由原版 Chrome 官方 tools 现采，不手改；不放宽 blob/paint 门。
