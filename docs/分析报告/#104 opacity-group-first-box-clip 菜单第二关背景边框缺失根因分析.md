# #104 opacity-group-first-box-clip 菜单第二关背景边框缺失根因分析

日期：2026-12-12
范围：根因分析；其后按既定工作流「先加测试用例复现、再修」新增判定用例 #134 并刷新 switch-lab 看板数据。渲染器修复未实施（游戏源码、兼容层、布局内核、总站均不动）。
观察入口：`https://fzcpp.github.io/lowpoly-game/#/game/sheep-sheep`（Typora 适配版）与同一部署的直达页
`https://fzcpp.github.io/lowpoly-game/typora/sheep-sheep/index.html`；
原版对照为同部署 `games/sheep-sheep/game.html`。浏览器实测，探针直接读 Typora shim DOM 与 `__typora.lastFrame`。
报告编号 #104 与判定用例编号无关；复现用例为判定集 #134（`opacity-group-clip-first`），登记在 `conformance/cases.json`（`next` 已递增到 135）。

用户反馈：「Typora 适配版渲染主菜单的第二关没有渲染出边框」。

## 1. 现象

默认存档（`unlocked=0`、选中第一关）下，四张关卡卡的状态如下（适配版）：

| 卡片 | 原版 | 适配版 |
| --- | --- | --- |
| 第一关 `active`（绿边框 + accent-soft 底） | 正常 | 正常 |
| 第二关 `.level-card:disabled` | 淡边框 + 微底色，整体压暗到 42% | **边框和底色渐变都没有**，只剩压暗后的文字/图案和右上角 `地狱` badge |
| 第三、四关 `.level-card:disabled` | 同第二关 | 淡边框 + 微底色在，与原版一致 |

也就是说缺的不是某一条边，而是整张卡的**盒（背景图层 + 边框 + 内阴影高光）**；卡内文字是独立元素，它们画出来了且正确压暗。

## 2. 结论

一句话：**`renderer.draw()` 为「opacity 组切换 FBO 后在新目标上重放裁剪链」准备的守卫条件永远不成立。`previousTarget` 在 `syncGroups()` 之后才捕获，组切换已经发生，比较恒等，重放被跳过；新组 FBO 的模板刚被 `pushGroup` 清零，却仍按旧目标留下的 `stencilFunc(EQUAL, 裁剪层数)` 做测试，于是组内第一个元素的全部盒片段被丢弃。**

不是第二关的内容、字形（`♣`）、badge 或 CSS 特有：把「第一个 `.42` 元素」的身份挪给谁，缺框就跟着挪到谁（见 3.1 迁移实验）。按测试先行流程补的判定用例 #134 `opacity-group-clip-first` 已在未修复的引擎上判红（paint 5.21%、连通块 55093px），全量 129/130 仅此一例失败（见第 6 节）。

## 3. 证据链

### 3.1 范围界定：四组对照把范围压到「组内第一个元素」

| 对照 | 结果 |
| --- | --- |
| 原版同存档 | 第二关边框/底色在，适配版才缺 |
| 适配版设 `globalThis.__typoraNoLayer = true` 后等待数帧 | `lastFrame.layer:false`、每帧直画 42 项，**仍然缺** → 排除静态段纹理（run cache）捕获不完整 |
| shim DOM 中只把第二关的 `disabled` 去掉（opacity 回 1），`__typora.refresh()` | 第二关边框恢复全亮；**缺框转移到第三关**（此时第三关是第一个 `.42` 元素），第四关仍正常 |
| 探针读四张卡的计算样式与布局 | 四张卡的边框/背景/尺寸完全同构（见 3.2）→ 排除样式、布局、内容差异 |

迁移实验的推论：缺失与卡片序号、文本、字形无关，只与「在绘制序列里第一个进入 `.42` 祖先透明度组」的位置有关。

### 3.2 样式与布局都是好的

对 shim DOM 的四张 `.level-card` 读 `getComputedStyle()`（第二关改 `disabled` 前后一致地验证过）：

| 卡 | class | disabled | opacity | border-top | layout |
| --- | --- | --- | --- | --- | --- |
| 第一关 | `level-card active` | false | 1 | `1px solid #a6e15c` | 167.25×100 |
| 第二关 | `level-card` | true | 0.42 | `1px solid rgba(180,240,200,.18)` | 167.25×100 |
| 第三关 | `level-card` | true | 0.42 | 同上 | 167.25×100 |
| 第四关 | `level-card` | true | 0.42 | 同上 | 167.25×100 |

编译产物 `site/typora/sheep-sheep/compiled.json` 的 `.level-card`（order 40）与 `.level-card:disabled`（order 43）规则也完整：边框四边 1px solid、`opacity:.42`。级联不是病灶。

### 3.3 关键代码：切换后重放裁剪链的条件是死条件

场景绘制方每次调用 `renderer.draw()` 前先设裁剪（`typora/src/page/scene.js:740,748`）：

```
740  renderer.setClip(item.clipChain);
748  const extra = { skipBox, skipText, ancestorOpacity: item.ancestorOpacity, skipOwnOpacity: true };
```

`setClip()`（`typora/src/gl/renderer.js:2102-2128`）在**当前**目标上清模板、按裁剪链 INCR 写入层数，然后停在 `stencilFunc(EQUAL, clips.length)`、`KEEP`。羊了个羊的 `html,body{overflow:hidden}`（`games/sheep-sheep/styles.css:16`）使所有后代的 `clipChain` 至少有 body 这一层，所以这里层数是 1。

随后 `draw()`（`renderer.js:2360-2408`）：

```
2369  syncGroups(ancestor);          // 祖先 opacity 不变才不切换；.42 首次进入时新建组
2372  const baseTarget = drawTarget;
...
2403  const previousTarget = drawTarget;   // ← 在 syncGroups 之后捕获
2404  if (ownGroup) drawTarget = ownGroup.target;
2405  else drawTarget = baseTarget;
2406  bindDrawTarget();
2408  if (drawTarget !== previousTarget && lastClips && lastClipTarget !== drawTarget) setClip(lastClips);
```

`previousTarget` 排在 `syncGroups` 后面：祖先组切换发生在第 2369 行，捕获时目标已经是新组缓冲。场景路径恒传 `skipOwnOpacity:true`，元素自身组不会新建（`own=1`，第 2373 行），于是第 2404-2405 行赋的也是同一个目标，`drawTarget !== previousTarget` 恒假，设计用来「在新目标上重放裁剪链」的那次 `setClip`（注释见 `renderer.js:2098-2099`）在祖先组路径上永远不会执行。第二个条件 `lastClipTarget !== drawTarget` 本来为真，死在第一个子句上。

而 `pushGroup()`（`renderer.js:1757-1767`）新建组时执行 `clear(COLOR_BUFFER_BIT | STENCIL_BUFFER_BIT)`，新 FBO 模板全 0；但 GL 全局状态仍停在上一目标 `setClip` 留下的 `EQUAL 1`。本趟盒绘制于是全部落空：纯色/渐变底（`renderer.js:2432` 的 `drawBackgrounds`）、内阴影（读目标 A 再复合，同样过模板测试）、边框（`renderer.js:2505` 的 `border()`）。

### 3.4 为什么只有第二关丢盒，其余都正常

- **第二关的文字/图案/badge 没丢**：它们是独立 item（`.glyph`/`<strong>`/`<small>` 及绝对定位的 `.badge`）。第二关盒子绘制结束时，`drawTarget` 已停留在组 FBO 上；下一个 item 的 `drawItem` 再调用 `setClip` 时正写入组目标，模板层数正确，于是文字/badge 全都正常（并在组复合时正确乘上 .42）。
- **第三、四关边框在**：进入第二关时组已建好，第三关 `syncGroups(.42)` 是无操作（栈顶绝对值相等，`renderer.js:1780`），目标没变、模板已被文字 item 重新写好，盒绘制照常通过。
- **迁移实验吻合**：去掉第二关的 `disabled` 后，第二关及其子项都以 opacity 1 直画到主目标；第三关成为切换点，它的盒在同样的空模板下被丢，子项随后恢复模板——现象逐项对上。

### 3.5 完整触发链

1. `games/sheep-sheep/src/main.ts:110-114`：`renderMenu()` 按 `index > save.unlocked` 给关卡按钮置 `disabled`；默认 `unlocked=0`（`storage.ts:14`），故第二关是第一个 `.42` 卡，`selectedLevel=0`（`main.ts:24`）使第一关 `active`。
2. `games/sheep-sheep/styles.css:111-118`：`.level-card` 给 1px 边框与微底色，`:disabled` 给 `opacity:.42`；`styles.css:285-289` 后置规则把底换成双层微渐变 + 1px 内高光阴影。
3. `typora/src/page/scene.js:291-295`：`collect()` 计算 `groupOpacity = 祖先 × 自身`，锁定卡 item 的 `ancestorOpacity=.42`；`scene.js:321-323` 由 `overflow` 生成 `ownClip`，body 的 `overflow:hidden` 形成长度 1 的裁剪链，经 `clipChain`（`scene.js:340`）传给每张卡。
4. 绘制序列按树序：第一关（opacity 1）直画到主/层目标并在该目标写好模板层数；第二关 `drawItem` 先在主目标上 `setClip`，再在 `draw()` 内 `syncGroups` 切到新建组 FBO。
5. 第 2408 行守卫因 `previousTarget` 捕获时机不对而跳过重放；新组模板为 0、测试函数仍为 `EQUAL 1`，第二关盒片段全灭。
6. 后续文字/badge item 在组目标上重写模板而存活；末尾菜单按钮（opacity 1）触发 `popGroup`，把组内幸存内容以 .42 复合回主目标——所以第二关只缺盒、不缺内容，整体观感是「一张无框的透明卡」。

## 4. 四类门为什么都没抓到

| 门 | 为什么看不见 |
| --- | --- |
| 判定集（`conformance`） | 事发时缺「非空裁剪链 + 透明度组切换后首元素同时带背景/边框」的组合夹具（#65 修的是禁用按钮文字偏亮，夹具未必带裁剪祖先）。本轮已按第 6 节补上 #134，修复前判红 |
| `page-diff.mjs` | 它拍初始菜单，但第二关边框有效 alpha 约 `.18×.42≈.076`、底色渐变每层 `.025~.07` 再乘 `.42`，像素差在计数阈值（通道差 >12）边缘量级，整页占比远低于 2% 退出阈值 |
| `layer-check.mjs` | 静态段纹理与直画走的是同一个 `draw()`，两条路同样丢盒，对拍自然一致 |
| `hover-check.mjs` / `fly-animation.mjs` 等玩法门 | 悬浮/对局夹具不走菜单第二关这张 disabled 卡的绘制次序 |

换句话说，现有门要么没把「裁剪 × 透明度组切换」叠起来，要么恰好被这块区域的低对比度藏进了噪声里。

## 5. 与已有修复的关系

- 这是 #65（元素自身/祖先 `opacity` 整组先合成、再乘一次 alpha，禁用按钮文字不再偏亮偏蓝）引入的祖先组路径的副作用：守卫的重放分支只对元素自身组（判定出图的盒/文字两趟路径，此时新建 `ownGroup` 的目标与 `previousTarget` 不同）成立，场景页走的祖先组路径没被覆盖。
- 与 #103（hidden 菜单文字计划缓存键漏 `lines`）无关：本次盒与文字计划都健全，纯粹是片段在错误目标的空模板上被裁掉。
- 与 #102（DOM 重建后 hover 回退）、`2e9b155`（`color: inherit` 变黑）均无关。

## 6. 修复工作流（测试先行）

约定次序：**先加测试用例复现（红）→ 改渲染器 → 同一用例转绿 → 全量回归 → 刷新看板**。第 1 步已在本轮完成并确认红灯；第 2 步起待后续实施节点进行。

### 6.1 新增判定用例 #134 `opacity-group-clip-first`（已完成，红灯）

加用例的常规步骤（见 `typora/conformance/README.md`「新增用例」）：

1. 建目录 `conformance/cases/opacity-group-clip-first/`，含 `index.html`（样式链接 + `case.js` 引用）、`style.css`、`case.js`。页面模仿羊了个羊菜单次序但放大到「有牙齿」：`overflow:hidden` 祖先（body 与 `.wrap`）下依次三张 560×110 的卡，opacity 依次为 1、`.42`、`.42`，每卡带 6px 绿边框与亮蓝渐变底，文字放在子 `<span>` 里（和羊了个羊的卡结构一致，文字是独立 item）。
2. 在 `conformance/cases.json` 末尾登记 `{ "number": 134, "id": "opacity-group-clip-first", "added": "2026-12-12" }`，`next` 134→135。编号只追加。
3. 用原版 Chrome 产出期望值（任何实现都不能自产）：
   `node tools/golden.mjs --case opacity-group-clip-first`、
   `node tools/reference.mjs --case opacity-group-clip-first`（产物 `golden/opacity-group-clip-first.json` 提交进库，参考图与运行时表是本地产物）；
   再 `node tools/runtime-layout.mjs --case opacity-group-clip-first --emit-dir out/runtime` 生成运行时表（`$env:CHROME` 指本机 Chrome）。
4. 单跑判定：`node tools/conformance-typora.mjs --only=opacity-group-clip-first`。

本轮实测（未修复引擎）：

```
FAIL opacity-group-clip-first · paint 5.21% · 连通块 55093px · 墨迹 0px · 墨重 28.1% · 盒 0/11 · paint+blob+ink-mass
```

- `runtime-layout` 先行 1/1 通过：盒与文本与 Chrome 黄金零差，排除布局归因（写用例途中先后踩过 `.wrap` 外边距穿出 body、行内盒上外边距的两个布局差，都已在用例 CSS 里改掉：定位改 body 内边距、文字上移改卡片内边距）；
- 判定理由 `paint+blob+ink-mass`：paint 5.21% > 门槛 0.5%，最大连通差块 55093px（第二卡整盒）远大于 16px，墨重差 28.1% > 15%；`ink` 位移 0px、盒 0/11 不匹配——正是「盒丢、文字位置对」签名，与线上羊了个羊菜单截图逐项对应（`verify-output/conformance-typora/opacity-group-clip-first/adapted.png` 里第二卡只剩压暗文字）；
- 全量判定集随即为 **129/130**，仅此一例失败，其余（含 #133 `text-clip`）不受影响。

### 6.2 修渲染器（待实施）

把失效比较改对：`draw()` 在 `syncGroups()`（`renderer.js:2369`）之前捕获进入时的目标，与切换后目标比较；或干脆以 `lastClipTarget !== drawTarget` 为准（`lastClips` 非空时）。同时复核元素自身组路径不被双重重放影响（多写一遍模板是幂等的，代价可接受）。

### 6.3 转绿、全量回归与看板刷新（待实施；看板的红灯态已在本轮先行收录）

1. 重跑 `--only=opacity-group-clip-first` 应转 PASS（paint ≤0.5% 且连通块 ≤16px）；随后全量判定集与其它门不得退化（清单见第 7 节）。仍可加一条羊了个羊菜单定点探针（第二关边框中点像素）作页面级双保险。
2. 全量绿后再刷新看板：typora 侧全量 `node tools/conformance-typora.mjs` 产出结论，在 `games/switch-lab` 跑 `npm run refresh --collect-only` 收结论/截图/用例源码进 `data/`，再 `npm run build`。本轮已按同一路径先行刷新过一次红灯态：`data/report.json` 为 129/130，#134 的三张图与源码已收录（`data/opacity-group-clip-first/`），修复转绿后须再刷一次看板才显绿。

## 7. 验证方式（修复后）

修复前基线（本轮已测，作为对照）：#134 单跑判红（paint 5.21%、连通块 55093px、`paint+blob+ink-mass`），全量 129/130；线上菜单复现与迁移实验现象见第 3 节。

- 用例转绿：`node tools/conformance-typora.mjs --only=opacity-group-clip-first` 为 PASS，且全量回到全绿；`runtime-layout` 仍 1/1（布局本就没坏，不应被本次修复影响）。
- 重跑本文线上实验：默认存档第二关边框/底色恢复；把第二关临时启用后，第三关不再缺框（迁移消失）；`__typoraNoLayer` 开/关结论一致。
- 按本仓约定跑门：判定集、`runtime-layout --all`（至少羊了个羊相关页）、`pixel-probes`、`page-diff` 两个尺寸、`layer-check`、`hover-check`、`fly-animation` 的 `no-preference` 与 `prefers-reduced-motion` 两版。
- 羊了个羊 smoke：菜单四卡在锁定/解锁/选中各状态边框完整；切到第一关选中态与原版对拍；切 Typora 开关来回一次不变。

## 8. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `games/sheep-sheep/styles.css` | 16、111-118、285-289 | body `overflow:hidden`（裁剪链来源）；关卡卡边框/disabled 透明度；后置底色与阴影覆盖 |
| `games/sheep-sheep/src/main.ts` | 24、110-114 | 默认选中第一关；按 `unlocked` 置 `disabled`（第二关成为首个 `.42` 卡） |
| `games/sheep-sheep/src/storage.ts` | 14 | 默认存档 `unlocked:0` |
| `typora/src/page/scene.js` | 291-295 | `groupOpacity` 累乘，锁定卡 `ancestorOpacity=.42` |
| `typora/src/page/scene.js` | 321-323、340 | `ownClip` 生成与 `clipChain` 传递 |
| `typora/src/page/scene.js` | 740、748 | 每项绘制前 `setClip`；固定传 `skipOwnOpacity:true` 走祖先组 |
| `typora/src/gl/renderer.js` | **1757-1784** | **`pushGroup` 清空新组模板；`syncGroups` 切组** |
| `typora/src/gl/renderer.js` | 2098-2128 | `setClip` 记账与在当前目标写模板、停在 `EQUAL 层数` |
| `typora/src/gl/renderer.js` | **2369、2403、2408** | **`previousTarget` 在切组后捕获，守卫恒假，重放落空** |
| `typora/src/gl/renderer.js` | 2432、2505 | 底色层与边框绘制（均在组首元素趟中被模板拒绝） |
| `typora/conformance/cases/opacity-group-clip-first/` | 全部 | 复现用例 #134：三卡次序（opacity 1 / 组内首 `.42` / 组内后续 `.42`）+ `overflow:hidden` 祖先 |
| `typora/conformance/cases.json` | 尾部、`next` | 登记 #134，`next` 134→135 |
| `typora/golden/opacity-group-clip-first.json` | 全部 | Chrome 黄金样本（由 `tools/golden.mjs` 生成） |
| `games/switch-lab/data/` | `report.json`、`opacity-group-clip-first/` | 看板已收录的红灯态结论（129/130）、三张对比图与用例源码；转绿后须再刷新 |

## 9. 非目标

- 不改 `typora/src/gl/renderer.js`、`typora/src/page/scene.js`、`typora/compat/src/**` 或游戏任何代码（渲染器修复留待第 6.2 节的实施节点）；#134 用例与看板数据已按测试先行流程落地，不 bump 任何 gitlink，不触发总站部署。
- 实验中对 shim DOM 的临时状态修改（`__typoraNoLayer`、第二关 `disabled`）只在当次浏览器会话内，做完已恢复，未写进仓库。
- 本文只解释「菜单第二关背景与边框不画」这一条；其它卡片在不同存档状态下的选中态高亮、hover 位移等不在本次结论内（按同一机制可推得选中高亮若成为组首元素也应同样受保，但未实测，不下结论）。
