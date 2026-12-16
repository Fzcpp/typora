# 动态对拍门与新增回归测试（2026-12-16）

这组测试专门覆盖性能快速路径：同一份夹具、同一串 DOM 变更，在 Chrome
原版和 Typora 适配页里各跑一次，逐步比较截图、指定区域像素、盒子与语义状态。
它补充了静态判定集测不到的增量路径：隐藏子树剪枝、布局/绘制源集合、局部布局、
选择器缓存、字形批次/局部上传、阴影缓存、渐变缓存、CSS 动画与输入语义。

## 命令

```powershell
cd typora
$env:CHROME = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
node tools/dynamic-layout-check.mjs
node tools/dynamic-render-check.mjs
node tools/dynamic-input-check.mjs
node tools/touch-scroll-check.mjs
# 或 npm run check:dynamic:layout / check:dynamic:render / check:dynamic:input / check:touch-scroll
# 过滤：--only=text-same-width,pseudo-content-dynamic；调试：--verbose
```

这些门都需要 Playwright 的 Chromium/本机 Chrome，和现有 `hover-check` 等门一样。
失败时会保留 `out/dynamic-check/<工具>/<用例>/ref-*.png`、`<arm>-*.png` 和
`<arm>-errors.json`；汇总在 `verify-output/dynamic-<工具>.json`。

## 覆盖

- `dynamic-layout-check.mjs`：
  - `dynamic-layout` 夹具：文本同宽快路径、文本宽度/`:empty`、隐藏子树显示/再次隐藏、
    固定 HUD 局部布局和回退、class/属性选择器、伪元素内容、结构列表（`:has` /
    `:first-child` / 相邻兄弟）、querySelector 缓存、CSS 变量与背景、detach/mutate/reattach、
    `el.id = ...` 的样式失效、窗口 resize。
  - `dynamic-prune` 夹具：多层嵌套隐藏、隐藏期间改文本/加删子节点、absolute 后代、
    隐藏祖先期间 detach + reattach 子树、隐藏期间改字形文本不应触发图集上传；
    逐步与 Chrome 对拍，并用 `__typoraDisableHiddenSubtreePrune` 做 fast/legacy A/B。
  - 源集合快速路径：在单帧里批量改样式/布局，验证 `__typoraPaintSourceProbe`、
    `__typoraBackgroundScanProbe`、`__typoraDirtyClearProbe`、`__typoraLayoutPlanProbe`、
    `__typoraLayoutClearProbe` 都走了 tracked/source 路径而没有回退整树。
- `dynamic-render-check.mjs`：暂停的 CSS 动画（继承颜色 / 非快路径属性）、
  首帧后新字形与颜色、字形批次/局部上传探针、阴影纯平移缓存与旋转回退、
  class 与 CSS 变量驱动的渐变缓存、延迟渲染器的 fast/no-deferred/no-KHR 首帧。
- `dynamic-input-check.mjs`（夹具 `dynamic-input`）：绘制顺序 vs DOM 命中顺序、
  class `pointer-events`、overflow 裁剪命中、隐藏覆盖层点击穿透、
  点击后 class 重绘、只用 `onclick` 属性注册的处理器。
- `touch-scroll-check.mjs`（夹具 `touch-scroll`，视口 390×844、`hasTouch`）：
  CDP 触摸拖动纵向/横向滚动容器，对照原版 Chrome 的滚动距离（15px 触摸 slop）、
  点击抑制、像素，并验证轻点仍触发 click；`--break` 置
  `__typoraDisableTouchDragScroll` 复现旧行为失败。兼容层 `events.js` 的
  触摸拖动/惯性逻辑另有 `compat/test/touch-scroll.test.js` 单测。
- 单测：`compat/test/selector-cache.test.js`、`compat/test/dynamic-invalidation.test.js`、
  `compat/test/layout-plan.test.js`（源集合、祖先源抑制、未挂载源、DFS 回退）、
  `test/delta-layout.test.mjs` 中新增的隐藏子树与嵌套/隐藏期间增删子树的持久 session 用例。

## 本轮修复（2026-12-16）

原记录的动态失败已全部转绿，并新增了命中顺序单测与两个静态判定用例：

- 伪元素页面运行时未生成/排版/绘制：布局与场景统一走包含伪元素的 `_children`，
  `UINode` 暴露 `pseudo`；`pseudo-content-dynamic` 转绿。
- `:has` 祖先缓存：类/属性变化时聚合脏链把祖先标成绘制受影响源（不进入 layoutPlan），
  场景刷新祖先 item；`structure-list` 转绿。
- 动态 `var()`：所有自定义属性保留到运行时解析，`style-vars-background` /
  `gradient-var-change` / `gradient-class-change` 转绿。保留 raw 值后 `border` 等简写必须在
  运行时按规则顺序展开（否则羊了个羊菜单边框消失、卡片/按钮各差 2px）；`border` / 四边、
  box/gap/place/flex/grid/font 简写都走运行时展开，并补了自定义属性与规则覆盖的单测。
- 直接改 `el.id`：`id` setter 同时失效选择器与计算样式/布局；`id-property-selector-style` 转绿。
- CSS 动画：颜色可按继承/`currentColor` 重解析；宽度等盒长度按布局属性插值并触发重排；
  `animation-color-inheritance`、`animation-fallback-properties` 转绿。
- 命中顺序按绘制阶段和 z-index，而不是 DOM 倒序；仅 `el.onclick = ...` 也视为可交互目标；
  `hit-order-paint-vs-dom`、`onclick-property-target` 转绿。
- 命中层读取计算样式的 `pointer-events`（不再读 boot 拍平的 `style`），并新增
  `pointer-events-class-toggle` 覆盖运行时增删 `.blocked` 的双向点击。
- 同一帧既有局部布局源又有布局外的样式源时，场景不再只重收布局子树而漏掉绘制源；
  `click-class-repaint` 转绿。
- 静态判定：`line-height-edge-probe`（#144）、`mixed-font-linebox`（#145）从 pending 转正；
  内核修复 `line-height:0` 被当作 normal、`line-height:normal` 的主字体 strut 口径、
  混排行内文本/空格的盒高与 `<br>` 基线；`flex-column-text-ink` 仍留在 pending 观察。
- 新增单测：`compat/test/hit-test-visual.test.js` 覆盖定位元素压过 DOM 后序普通流、
  z-index 命中与负 z-index 层级；`compat/test/cascade-runtime.test.js` 覆盖 var() border 与
  box/gap/font 简写的运行时展开、规则顺序与自定义属性更新。
- 触摸拖动滚动（移动端适配）：`compat/src/ui/events.js` 在 `overflow-y/x: auto|scroll`
  容器上接管触摸拖动——15px 触摸 slop（首段扣除，与 Chrome 原生距离一致）、按上一
  触摸点增量更新 `scrollTop/scrollLeft`、边界钳制后反向立即回滚、开始拖动时派发
  `pointercancel` 并抑制 click、按松手前 100ms 轨迹计算速度并用 rAF 惯性（每 16.67ms
  ×0.95，撞边界或速度 <0.02px/ms 停止）；开关 `__typoraDisableTouchDragScroll`，
  探针 `__typoraDragScrollProbe`。
  `src/page/scene.js` 的裁剪同时识别 `overflow` 简写与 `overflow-x/y` 长写（之前只认
  简写，`overflow-y:auto` 的列表滚出内容不裁剪）；`src/page/boot.js` 给画布
  `touch-action: none`，避免 Chrome 在触摸拖动开始后发 `pointercancel` 抢走 pointermove。
  新增单测 `compat/test/touch-scroll.test.js`（8 项）与动态门
  `tools/touch-scroll-check.mjs`（夹具 `touch-scroll`，3 场景，`--break` 可复现失败）。

本轮新增 render 场景 `pseudo-negative-z-controls`（夹具 `dynamic-pseudo`）：flex 按钮/静态块的
负 z-index 填充伪元素不能盖住 label，并覆盖 `--fill` 变量切换；render 门 **20→21**。

当前门：动态 layout **29/29**、render **21/21**、input **7/7**、touch-scroll **3/3**；
conformance **140/140**、runtime-layout **140/140**、单测 **179/179**（2026-12-16）。
touch-scroll 已并入 `verify:perf:full`；layout/render/input 三个动态门仍单独运行。

早期曾把 clip 误报为失败，复核时是输入夹具里 `.clicked` 视觉样式本身的点击重绘问题；
现在命中语义类用例只看结果文本/state，`.clicked` 不再带视觉样式，另由 `click-class-repaint`
单独覆盖该重绘问题。
