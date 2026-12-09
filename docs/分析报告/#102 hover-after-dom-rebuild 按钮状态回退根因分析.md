# #102 hover-after-dom-rebuild 按钮状态回退根因分析

日期：2026-12-10
范围：只分析，不改代码（游戏源码、兼容层、渲染器、判定集、golden、看板数据、总站均不动）。
观察入口：`https://fzcpp.github.io/lowpoly-game/#/game/sheep-sheep`（Typora 适配版）；
本地对照用同一份部署产物 `site/games/sheep-sheep/game.html`（原版）与
`site/typora/sheep-sheep/index.html`（适配版），静态服务 + Chrome/Playwright 实测。
编号 #102 只是沿用分析报告的序列，**没有**在 `conformance/cases.json` 登记新用例。

用户反馈：「主界面，点击第一关后，按钮没有像原版一样地状态切换，而是点击后移动鼠标一小下后才跟原版一致。」

## 1. 现象

菜单的四张 `.level-card` 是 `<button>`。鼠标停在第一关卡片上时，原版与适配版都显示
悬浮态（整体上移 3px、底色变亮）；点击后原版**悬浮态仍然保留**，只是再叠加
「当前选中关卡」的绿色边框/底色；适配版点击后悬浮态**整块消失**，卡片落回原位，
必须再挪一下鼠标（哪怕 2px）才恢复成和原版一样。

本地实测（1000×900，`localStorage` 预置 `unlocked=2`，鼠标移到第一关卡片中心后
`mouse.down()/up()` 点击，全程不再移动）读取卡片节点与计算样式：

| 时刻 | 原版 `game.html` | 适配版 `index.html` |
| --- | --- | --- |
| hover 后 | `class="level-card"`；`:hover` 命中；`transform: matrix(1,0,0,1,0,-3)`；`background: rgba(255,255,255,.09)` | `class="level-card active hover"`；`getHovered()` 指向该节点；`transform: translateY(-3px)` |
| click 后（鼠标未动） | `class="level-card active"`；`:hover` **仍命中**；`transform: matrix(1,0,0,1,0,-3)`；底色仍是 `.09` | `class="level-card active"`（`hover` 没了）；`transform: none`；`getHovered()` 指向**已脱离 DOM 的旧节点**（其 `className` 是 `level-card hover`，`parentElement` 为 `null`） |
| 再移 2px | 与 click 帧完全相同 | `class="level-card active hover"`；`transform: translateY(-3px)`；回到 click 之前的状态 |

对卡片区域（182×118 = 21476 px）逐像素比对：

| 对比 | 原版 | 适配版 |
| --- | --- | --- |
| click 帧 vs 再移 2px 帧 | **0 px（0.00%）** | **2386 px（11.11%）** |
| hover 帧 vs 再移 2px 帧 | 0 px | 0 px（说明微移后完全回到点击前的悬浮态） |

截图对照：`C:\Users\ScottMeyers\AppData\Local\Temp\opencode\adapted-click.png` 与
`adapted-move.png`——同一张卡片，前者整块低 3px、底色偏暗，后者上移 3px、底色偏亮。
用户说的「按钮状态没切换」指的就是这块悬浮视觉；「选中第一关」这个逻辑本身是好的
（两边 click 后 `.level-card.active` 里的 `strong` 都是「第一关 · 新手羊圈」）。

注：适配版的 `localStorage` 是页面内内存映射（`compat/src/dom/shim.js:761`），预置存档不生效，
所以它初始就选中第一关；原版初始选中第三关。这不影响上面的结论——两版点击后都正确
选中第一关，差异只在 hover。

## 2. 结论

一句话：**不是 `:hover` 编译错，也不是点击没送达，而是 `hover` 类只在 `touchmove` 里
更新；点击触发 `renderMenu()` 用 `innerHTML=''` 重建卡片后，新卡片没有拿到 `hover`
类，`hovered` 还指着被删掉的旧节点。浏览器会对光标下的新元素重新求值 `:hover`，
适配版不会，所以必须再动一下鼠标才追平。**

三点拆开说：

1. 适配版把 `:hover` 编译成 `.hover` 类（`compat/src/css/compile.js:435–438`），
   匹配时读的是节点上的 `_classes`（`compat/src/ui/tree.js:619`）。这是一个**静态类**，
   不会随光标位置自动重新计算。
2. 事件的 hover 维护只有一处写入：`createInput()` 里的 `setHover()`，而它**只在
   `onTouchMove` 回调里被调用**（`compat/src/ui/events.js:141–143`）。`onTouchStart`
   只管按下/焦点，`onTouchEnd` 只发 `pointerup`/`click` 然后清按下态，两者都不碰 hover。
3. 游戏的点击处理函数 `renderMenu()`（`games/sheep-sheep/src/main.ts:120–126`）会
   `grid.innerHTML = ''` 再新建全部按钮（`main.ts:107–119`）。旧节点连同它身上的
   `hover` 类一起被摘掉，新节点插在同一个坐标却没人给它加类；`hovered` 变量
   （`events.js:83`）仍持有旧节点引用，直到下一次 `touchmove` 才把类搬过去。

原版 Chrome 的 `:hover` 是命中测试驱动的活动状态：光标不动但 DOM 换了元素，
浏览器照样会对新元素求值，所以新卡片立刻同时是「选中 + 悬浮」。这就是两边
「点击后状态切换」不一致的全部原因。

## 3. 证据链

### 3.1 实测把范围缩到 hover，排除事件丢失

点击确实送达：`renderMenu()` 跑了，两版选中关卡都变成第一关；`transform` 从
`none` 变成 `translateY(-3px)` 也说明 `.level-card.hover:not(:disabled)` 规则本身
没问题（`site/typora/sheep-sheep/compiled.json:5138` 确认编译产物）。缺的只是
「点击后到下一次移动之前」这段时间里的 `hover` 类。

`getHovered()` 的返回值是最直接的证据：click 后它指向的节点 `className` 是
`level-card hover`、`parentElement` 为 `null`——正是被 `innerHTML=''` 摘掉的那张旧卡；
新卡在树里却是 `level-card active`。

### 3.2 hover 的唯一更新入口

`typora/compat/src/ui/events.js`：

- `:83` `let hovered = null;`，`:107–112` `setHover(node)` 做 `classList.remove/add('hover')`；
- `:114–139` `onTouchStart`：只 `setPressed(target)` + `focus()`，不设 hover；
- `:141–151` `onTouchMove`：**唯一**调用 `setHover(...)` 的地方；
- `:153–170` `onTouchEnd`：`:164` 派发 `click`，`:167` `setPressed(null)`，中间没有
  `setHover`，派发完也没有再按当前指针位置重新命中。

`typora/compat/src/ui/tree.js:850–862` 还特意把 hover/active 归为「只改绘制属性、不必重排」
的类，所以切类后靠重绘就能生效——问题是这里根本没有切类。

### 3.3 点击把 hovered 变成悬空引用

`games/sheep-sheep/src/main.ts`：

```
106 function renderMenu(): void {
107   const grid = $('level-grid');
108   grid.innerHTML = '';                      // 旧按钮（含 hover 类）全部脱树
109   LEVELS.forEach((level, index) => {
111     const card = document.createElement('button');
113     card.className = `level-card${index === selectedLevel ? ' active' : ''}`; // 新卡没有 hover
120     card.addEventListener('click', () => {
122       selectedLevel = index;
125       renderMenu();                          // 点击处理里同步重建
126     });
```

事件层在 `pointerup` 之后向**旧节点**派发 `click`（`events.js:158–165`），旧节点的监听器
在同步栈里删掉自己、造出新节点；`setPressed(null)` 随后只清旧节点的 `active`。
整套流程没有任何一步去看「新树里光标下面是谁」。

### 3.4 为什么四道门和 hover-check 都没抓到

| 门 | 为什么看不见 |
| --- | --- |
| `tools/conformance-typora.mjs` / 判定集 | 没有鼠标；样式与 transform 矩阵取自 Chrome 的 golden，出图走 `render-golden`，不是页面路径。`ui-interactive` #60（`cases.json:300–322`）虽然真点按钮，但 b2（`case.js:9,19`）不被替换，hover 从头到尾都在同一个节点上；`conformance/README.md:127` 记的残差是「hover 生效但点击没送达」，与本次相反 |
| `tools/hover-check.mjs` | 这是页面路径的真鼠标门，但夹具 `tools/fixtures/hover-state/index.html:9–14` 的 `#target`/`#mover`是静态按钮，门里只 `mouse.move`（`:151`）、从不点击、从不重建 DOM；所以「hover 生效」这条一直绿 |
| `tools/golden.mjs:777–779`、`tools/reference.mjs:89–92` | 确实 `page.mouse.click`，但只用来产出点击后的静态帧；没有「点击后不再移动鼠标，与微移后帧对比」的断言 |
| `tools/frame-budget.mjs` | 只量空闲重排与点击延迟，不检查 hover 类 |

换言之：**所有现存的 hover 覆盖都假设「悬浮目标在点击后还是同一个节点」。** 一碰到
`innerHTML` 重建就漏。

### 3.5 附带发现（本次不是主因）：`active` 类名撞车

`tree.js:620` 用 `active` 类模拟 `:active`，`setPressed()`（`events.js:90–95`）在按下时加、
松开时删；而游戏把 `active` 当「当前选中关卡」类名用（`main.ts:113`、`styles.css:117`）。
两者共用同一个类名。实测中最终选择态正确，是因为 `renderMenu()` 在 click 里重建并
重新按 `selectedLevel` 加了 `active`；但只要某个点击处理不重建 DOM，松开时的
`setPressed(null)` 就会把游戏自己的 `active` 一起删掉。这是一个独立的潜在缺陷，
建议另案修（用 `pressed` 之类专用类编译 `:active`），不要和本次 hover 问题混在一起。

## 4. 修复方向（本次不实施）

1. **点击派发后按最后指针位置重算一次 hover。** 在 `createInput()` 里记住最近的
   `clientX/clientY`（touchstart/move/end 都更新），`onTouchEnd` 派发完 `click`
   （`events.js:164`）之后调用 `refreshHover()`：对**当前** `getRoot()` 再做一次
   `nearestInteractive(hitTest(...))` 并 `setHover(...)`。这样同步重建的节点立刻拿到类，
   与 Chrome 的「光标未动、DOM 换新元素后重求值」一致。
2. **更彻底：把 hover 维护挂到树变更上。** `MutationObserver` 监听 root 的 childList，
   或由 boot 在布局变脏的帧里调 `input.refreshHover()`；同时处理「hovered 节点被摘除」
   的情况（先清掉旧节点的类，再对新节点求值）。注意粗指针设备：tap 后不要留下粘住的
   hover，按 `pointerCoarse` / `(hover: none)`（已有 `browser.js:93`）门控。
3. **解耦 `:active` 的类名**（3.5 节），避免 `setPressed` 误删游戏自己的 `active`。
4. **补一道门。** 给 `tools/hover-check.mjs` 的夹具加一个「点击后自己重建」的按钮
   （click 里 `innerHTML=''` + 重建，带 `:hover` 位移），断言 `page.mouse.click()` 后
   **不再移动鼠标**时：适配版 hover 帧与 Chrome 一致（≤0.5%）、`getHovered()` 指向新节点。
   这正好覆盖现有夹具缺的那一格；判定集也可以在 `conformance/pending/` 按号追加一条
   「click + 替换自身 + hover」用例，但必须确认它不会让判定集变红。

## 5. 验证方式（修复后）

- 重跑本文的探针（临时脚本不入库）：click 后新卡 `className` 应含 `hover`、
  `getHovered() === 新卡`、`transform: translateY(-3px)`；
  `click 帧 vs 再移 2px 帧` 应从 **2386 px（11.11%）** 回落到 **0 px**，与原版一致。
- `node tools/hover-check.mjs`：原夹具保持全绿，新增的「自我重建」目标也要绿。
- 常规门不得退化：判定集全量（当前 97/97）、`runtime-layout --all`、
  `page-diff` 至少两个尺寸、`frame-budget`、`viewport-adapt` 全部保持当前结论。
- 浏览器 smoke（羊了个羊）：菜单点第一关，悬浮态在点击后不消失；点未选中关卡时，
  按下/松开/重建三段的选择态与原版一致；触屏（coarse pointer）模拟下 tap 不残留 hover。
- 看板刷新、gitlink bump、部署均不在本次范围。

## 6. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/compat/src/ui/events.js` | 83、107–112 | `hovered` 变量与 `setHover()` |
| `typora/compat/src/ui/events.js` | 114–139、141–151、153–170 | touchstart/touchmove/touchend；**只有 touchmove 设 hover**；click 后不重算 |
| `typora/compat/src/css/compile.js` | 435–438 | `:hover` → `.hover` 类编译 |
| `typora/compat/src/ui/tree.js` | 619–620 | `matchPseudo` 把 hover/active 读成类名 |
| `typora/compat/src/ui/tree.js` | 850–862 | hover/active 被标记为只改绘制属性 |
| `typora/compat/src/dom/shim.js` | 761 | 适配版 `localStorage` 是内存映射（存档预置不生效） |
| `typora/compat/src/platform/browser.js` | 93 | `pointerCoarse`，门控触屏粘滞 hover 用 |
| `games/sheep-sheep/src/main.ts` | 106–130 | `renderMenu()`：`innerHTML=''` + 重建卡片 |
| `games/sheep-sheep/src/main.ts` | 120–126 | 卡片 click 处理：改 `selectedLevel` 后再 `renderMenu()` |
| `games/sheep-sheep/styles.css` | 110–118 | `.level-card` 的 hover / active / disabled 规则 |
| `site/typora/sheep-sheep/compiled.json` | 5138 | 编译后的 `.level-card.hover:not(:disabled)` |
| `typora/conformance/cases/ui-interactive/{case.js,style.css}` | `case.js:9,19` | #60 的 b2 是静态节点，hover 覆盖不到重建 |
| `typora/conformance/README.md` | 127 | #60 残差记录（与本次症状方向相反） |
| `typora/tools/hover-check.mjs` | 12–16、123–175 | 页面路径真鼠标 hover 门；夹具无点击、无重建 |
| `typora/tools/fixtures/hover-state/index.html` | 9–14 | 静态 `#target` / `#mover` |
| `typora/tools/golden.mjs` / `reference.mjs` | 777–779 / 89–92 | 点击只产出静态帧，无 hover 后断言 |

## 7. 非目标

- 不改 `typora/compat/src/ui/events.js` 或其它任何代码；不登记新判定用例，不刷新
  `games/switch-lab/data/`，不 bump 任何 gitlink，不触发部署。
- 不把临时探针脚本与截图写进仓库（只在系统临时目录留证）。
- 本文只解释「点击后 hover 态不切换、微移后追平」这一条；#60 的「点击没送达」、
  #65 的组透明度偏色、字形光栅化平台差异等不在范围内。
- `active` 类名撞车（3.5）只做记录，不在本次修复范围。
