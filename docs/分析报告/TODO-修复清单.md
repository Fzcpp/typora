# 14 份分析报告 · 统一修复清单（2026-12-10）

把 14 份报告按**根因**合并，而不是按编号逐条修——同一处代码往往同时解释多份报告的现象。
顺序即计划顺序；每条都附「验证证据」，因为多数报告指出现有 paint/blob/ink 是**量具盲区**
（强梯度边缘涂白 + 阈值放过大差），修复前后判定数字可能都是绿的。

## P0 先补量具（否则修完无法证明修好）

| # | 任务 | 覆盖报告 | 验证 |
|---|---|---|---|
| 0.1 | 新增 `tools/pixel-probes.mjs`：绕过 `render-golden.mjs` 的边缘遮罩，对指定用例/坐标做 RGB 数值断言（圆角直边、底色平坦区、边框行、字形顶端） | #83 #93 #96 #97 #101 #67 | 修复前 probe 失败、修复后通过；不 weaken 其余用例阈值 |
| 0.2 | 虚线几何门：沿边框中线采样段起点，校验段长 / 间距 / 相位 / 末段不被截短 | #16 #100 | #16 首段 20、第 17 段 163、末段 774–779；#100 间距≈7.5、四边相位不同 |
| 0.3 | 数值色门：低 alpha 底色、opacity 元素文字/边框 modal RGB 逐通道 ±1 | #65 #96 #67 | #96 `.03 → 19,23,27`、#65 文字 → `90,95,101` |

## P1 渲染器（`src/gl/renderer.js`）— 单一所有者串行改

| # | 任务 | 覆盖报告 | 关键落点 | 验证 |
|---|---|---|---|---|
| 1.1 | `sceneTarget` 改真正多重采样（MAX_SAMPLES∩4），帧末 blit 解析到单采样纹理再 `present()`；backdrop 快照取解析后纹理 | #17 #56 | `makeTarget()`、`draw()`/`clear()`、`present()`、`snapshot()` | 中间覆盖像素：旋转 0→≈306、平行 0→≈116、缩放 0→≈400；原始差异 850/1138 明显下降；frame-budget 不回退 |
| 1.2 | 阴影内沿擦除尊重覆盖率：`ZERO/ZERO → blendFuncSeparate(ZERO, ONE_MINUS_SRC_ALPHA, ZERO, ONE_MINUS_SRC_ALPHA)`，偏移型 inset 同样处理 | #28 | `drawShadow()` 两处 `ZERO, ZERO` | x=51,y=220 从 `14,29,29` → `144,107,54`；环带大差 172→≈0 |
| 1.3 | 圆角等宽实线边框先把 rect `snapFrame()` 再交 `insetFill()`（**仅限该分支**） | #101 #83 #96(边框) | `border()` 快路径 / `insetFill():1344` | #101 x=300,y=18 满色 `166,225,92`、y=54 底色；#83 x=100,y=79/80 两行满色、y=78 底色 |
| 1.4 | 虚线按周长推进：段长固定 `2w`，间距 `(length − count·dashLen)/(count−1)` 分数化，角度计入弧长、跨角切段、四边相位连续，段端亚像素覆盖 | #16 #100 | `dashPattern()`、圆角 `border()` 分支、`side()` 分支 | 见 0.2；保留 `parseColorAlpha()` 的 alpha |
| 1.5 | 零宽圆角边框直接返回；四角 `ring()` 按对应边 `solid(index)`/`paintWidth>0` 过滤 | #93(四段弧) | `border():1102` 分支、`ring()` 调用 | `(44,37)` 从 `71,74,78` → `16,23,34`、`(42,38)` → `15,21,32`；黑框直边/`.mark` 不退化 |
| 1.6 | 真圆边界两端一致取整，SDF 直径与盒尺寸一致（保留 `list-markers` 等回归） | #67(拉长) | `:1056–1062` | 橘点核心 9 行、光晕 13×13，绿点不退化 |
| 1.7 | 元素 `opacity<1` 开离屏组，背景/边框/文字一次合成；祖先透明度仍走 `ancestorOpacity` | #65 #113 | `draw()` / `GROUP_FRAGMENT` | 禁用按钮文字 `98,117,147 → 90,95,101`、边框 `35,55,88 → 27,34,42`；`opacity-group` 跨元素继承不退化 |

## P2 文本 / 字体（`src/text/glyphs.js`）

| # | 任务 | 覆盖报告 | 验证 |
|---|---|---|---|
| 2.1 | 区分「内核量化到 .5 且真值 <.5」与「真值恰为 .5」：后者按 Chrome 向上落点，保住 #5 的 `72.48→72` 补偿 | #19 | r1/r3 墨迹峰值行与参考一致（+1px 修正），r2 保持 0；回归 #5 #73 #75 #77 |
| 2.2 | cell 高度按 `max(fontBoundingBoxAscent, actualBoundingBoxAscent)` 预留，基线位置与 `lineQuads().top` 同步上移 | #97 | y=93/94 各 55px 单向差异消失；全部字形贴块不裁切、图集不溢出 |
| 2.3 | 优先用 DOM 探针的逐字符 advance / `starts` 缩放 cell，而不只缩放步进，修复数字相对汉字偏小 | #93(数字) | `3` 墨迹 ~6×8px、首个「条」起点 x≈103 |

## P3 兼容层 / 事件

| # | 任务 | 覆盖报告 | 验证 |
|---|---|---|---|
| 3.1 | `currentColor` 统一解析为继承的 `color`，覆盖 values.js（阴影/背景）、compile.js、tree.js、painter.js、page/css.js、background.js、renderer.js，收敛三种黑色 fallback | #67(黑点) | `compiled.json` 的 `.eyebrow .dot` 阴影为绿而非 `rgba(0,0,0,.35)`；浏览器 eyebrow 圆点同原版 |
| 3.2 | click 派发后按最后指针位置 `refreshHover()`；hovered 指向新节点；`:active` 改专用 `pressed` 类，避免撞游戏自己的 `active` | #102 | 点击后不再移动鼠标，新卡含 hover、click 帧 vs 微移帧 2386px→0px；`hover-check.mjs` 保持全绿 |
| 3.3 | `hover-check.mjs` 夹具加「点击后自我重建」按钮并断言 | #102 | 原夹具与新目标都绿 |

## P4 验证与发布

| # | 任务 |
|---|---|
| 4.1 | typora 四门（conformance / runtime-layout / frame-budget / viewport-adapt）+ hover-check + page-diff 两尺寸 + 0.1–0.3 新门 |
| 4.2 | 浏览器 smoke：switch-lab #17/#28/#56/#67/#83/#93/#100/#101/#102/#65 并排对比；羊了个羊菜单 hover 与 eyebrow 绿点 |
| 4.3 | `games/switch-lab` 跑 refresh + build，提交刷新后的 `data/` |
| 4.4 | 更新 `docs/HANDOFF.md`，typora 与 switch-lab 各自提交推送，总站 bump 两个 gitlink，push main，等 `Deploy game hub` 成功 |

## 明确不做

- 不改任何游戏源码、不改 golden/判定用例期望、不动布局内核（盒判定口径必须保持）。
- 文字字形光栅化平台差异（Chrome LCD 亚像素 vs 我们灰度 AA）、阴影光晕宽度的盒式近似差距：属
  `docs/RENDER-GAPS.md` 已记录的平台限制，风险高收益低，保持现状。
- 不全局放宽 pixelmatch 阈值；新门只对指定用例生效。
- 不 bump gitlink / 不触发部署，直到全部门通过。
