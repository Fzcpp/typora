# 动态对拍门与新增回归测试（2026-12-16）

这组测试专门覆盖第 18–24 轮的性能快速路径：同一份夹具、同一串 DOM 变更，在 Chrome
原版和 Typora 适配页里各跑一次，逐步比较截图、指定区域像素、盒子与语义状态。
它补充了静态判定集测不到的增量路径：页面运行时、局部布局、选择器缓存、字形批次/
局部上传、阴影缓存、渐变缓存、CSS 动画与输入语义。

## 命令

```powershell
cd typora
$env:CHROME = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
node tools/dynamic-layout-check.mjs
node tools/dynamic-render-check.mjs
node tools/dynamic-input-check.mjs
# 或 npm run check:dynamic:layout / check:dynamic:render / check:dynamic:input
# 过滤：--only=text-same-width,pseudo-content-dynamic；调试：--verbose
```

三个门都需要 Playwright 的 Chromium/本机 Chrome，和现有 `hover-check` 等门一样。
失败时会保留 `out/dynamic-check/<工具>/<用例>/ref-*.png`、`<arm>-*.png` 和
`<arm>-errors.json`；汇总在 `verify-output/dynamic-<工具>.json`。

## 覆盖

- `dynamic-layout-check.mjs`（夹具 `dynamic-layout`）：文本同宽快路径、文本宽度/`:empty`、
  隐藏子树显示/再次隐藏、固定 HUD 局部布局和回退、class/属性选择器、伪元素内容、
  结构列表（`:has` / `:first-child` / 相邻兄弟）、querySelector 缓存、CSS 变量与背景、
  detach/mutate/reattach、`el.id = ...` 的样式失效、窗口 resize。
- `dynamic-render-check.mjs`：暂停的 CSS 动画（继承颜色 / 非快路径属性）、
  首帧后新字形与颜色、字形批次/局部上传探针、阴影纯平移缓存与旋转回退、
  class 与 CSS 变量驱动的渐变缓存、延迟渲染器的 fast/no-deferred/no-KHR 首帧。
- `dynamic-input-check.mjs`（夹具 `dynamic-input`）：绘制顺序 vs DOM 命中顺序、
  class `pointer-events`、overflow 裁剪命中、只用 `onclick` 属性注册的处理器。
- 单测：`compat/test/selector-cache.test.js`、`compat/test/dynamic-invalidation.test.js`、
  `test/delta-layout.test.mjs` 中新增的隐藏子树持久 session 用例。

## 当前失败（2026-12-16，本会话只加测试，未修）

来自动态门（未接入 `verify:perf:full`，先保持独立运行）：

- `pseudo-content-dynamic`：适配页首帧就不画 `::before` 内容。
- `structure-list`：remove `.hot` 后列表仍保留 `:has(.hot)` 的绿色边框。
- `style-vars-background` / `gradient-var-change`：在祖先/元素上改自定义属性，
  `var()` 的使用方没有更新（两者均 fast/legacy 失败）。
- `id-property-selector-style`：`el.id = ...` 只失效了选择器缓存，计算样式缓存仍是旧的；
  同样的变更走 `setAttribute('id')` 能正确刷新。
- `animation-color-inheritance`：暂停在负 delay 帧的 CSS 颜色动画没有出现在页面运行时；
  `animation-fallback-properties`：动画改 `width` 后 Typora 盒宽少 20px。
- `hit-order-paint-vs-dom`：点击重叠区命中的是 DOM 后序元素而非绘制上层；
  `clip-overflow-hit`：被 overflow 裁剪的子元素仍被命中；
  `onclick-property-target`：仅 `el.onclick = ...` 的元素点击没有送达（`addEventListener` 的
  `click` 正常）。

静态判定用例另有两个已放 `conformance/pending/`：`line-height-edge-probe` 与
`mixed-font-linebox`（运行时布局与出图同时失败，详见各自的 README）。
通过的新增静态用例为 `glyph-mixed-tint`（#143）。

动态门当前不接入全量门，等这些失败修掉后再评估是否并入；单测 `npm test` 当前 153/153。
