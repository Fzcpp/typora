# #128 opacity-group-transform 左侧内侧矩形偏色与锯齿根因分析

日期：2026-12-12
范围：只分析，不改代码（游戏源码、兼容层、渲染器、布局内核、判定集、golden、看板数据、总站均不动）。
观察入口：机制判定实验室 #128 `opacity-group-transform` 的原版参考图与适配版图
（`games/switch-lab/data/opacity-group-transform/{reference,typora,typora-diff}.png`），
结论记录在 `games/switch-lab/data/report.json`；像素取样直接读上述 PNG（800×600）。
用例源码：`typora/conformance/cases/opacity-group-transform/{index.html,style.css}`，编号登记在
`typora/conformance/cases.json`（number 128）。

用户反馈：「switch-lab #128 里，适配版左侧最内侧的矩形颜色不同，并且锯齿感十分明显」。

## 1. 现象

用例结构（`style.css:3-7`）：

```css
.group{opacity:.38;transform:rotate(-4deg);width:260px;height:180px;background:#a6e15c;padding:20px}
.card{background:#e4572e;width:180px;height:120px;padding:14px;transform:translate(20px,10px)}
.inner{display:inline-block;opacity:.6;background:#2d6cdf;padding:8px 12px}
.plain{width:260px;height:180px;background:#a6e15c;padding:20px;opacity:.38}
.card2{background:#e4572e;width:180px;height:120px;padding:14px}
```

- 左侧是被考的机制：`.group`（opacity 0.38 + 旋转 -4°）里套 `.card`（橙色、带位移），
  橙卡左上再套最内侧的蓝块 `.inner`（opacity 0.6、约 25×18px），即用户所指「左侧最内侧的矩形」。
- 右侧 `.plain` 是同一用例内的对照组：只有一层 opacity 0.38，没有旋转、没有嵌套第二层透明度。

取样两张 PNG 的中心像素：

| 区域 | 参考图（Chrome） | 适配版 | 判定 |
| --- | --- | --- | --- |
| 绿底 `.group` / `.plain` | (70,95,47) | (70,95,47) | 一致 |
| 橙卡 `.card` / `.card2` | (93,42,30) | (93,42,30) | 一致 |
| 最内侧蓝块 `.inner` | **(52,47,70)** | **(82,57,74)** | **偏色** |

并且左侧所有旋转斜边（外框、橙卡、蓝块）在适配版上都是硬台阶，参考图则有平滑的抗锯齿过渡；
右侧无旋转区两边完全一致、无法区分。看板结论却报 `pass:true, paint:0, blob:0, maxDelta:0, compared:7`
（`games/switch-lab/data/report.json` #128 记录），与肉眼所见矛盾，原因见第 4 节。

## 2. 结论

**变色和锯齿是两个独立机制的缺陷，恰好被左侧的「旋转 + 嵌套不等值 opacity」同时触发，
右侧对照组两个条件都不占，所以完全正常：**

1. **偏色：嵌套 opacity 组被 `syncGroups` 按数值提前关掉，蓝块在脱离外组的缓冲上合成。**
   组内应先把蓝以 0.6 叠到橙上，再整组以 0.38 压暗；实际执行顺序是外组先以 0.38 合成到主缓冲，
   蓝块再以绝对值 0.38×0.6=0.228 直接盖在已压暗的主缓冲上。两种公式的计算结果与两张图的取样值
   逐整数吻合（见 3.1）。
2. **锯齿：opacity 组 FBO 是单采样的，斜边在组缓冲里被二值化成台阶，之后全屏合成到主 MSAA
   目标时每个像素都是满覆盖，覆盖率信息已无处可恢复。** 主场景目标专门做了 4× MSAA 正是为了
   避免这件事（`src/gl/renderer.js:1262-1268` 注释），但组目标没有走这条路。
3. **看板 PASS 与上述矛盾不冲突：门的口径恰好放过这两类差异**——边缘像素在比对前被参考图涂白，
   蓝块内侧最大通道差为 30、低于连通块门槛 32，也低于 pixelmatch 的 0.12 阈值；
   `maxDelta:0` 是盒偏差而非色差。

## 3. 证据链

### 3.1 偏色：两种合成公式分别算出参考值和适配值

设页面底色为 (11,15,20)（`#0b0f14`）、蓝 (45,108,223)（`#2d6cdf`）、橙 (228,87,46)（`#e4572e`）。

**正确的组隔离合成**（先在组离屏缓冲内叠层，再整组乘外层 opacity）：

```
组内叠蓝：0.6·蓝 + 0.4·橙 = (118,100,152)
整组压暗：0.38·(118,100,152) + 0.62·(11,15,20) = (52,47,70)   ← 参考图取样值
```

**适配版的实际合成**（外组提前合成，蓝块单独以绝对透明度盖在主缓冲上）：

```
外组先合成：橙色区域 = 0.38·橙 + 0.62·底色 = (93,42,30)        ← 两边一致，绿色亦然
蓝块直盖：  0.228·蓝 + 0.772·(93,42,30)      = (82,57,74)      ← 适配版取样值
```

两条公式都精确命中各自 PNG 的取样值，排除色域/显示缩放/取样位置误差。

代码路径（判定出图与生产共用同一口径）：

- 累计透明度在收集阶段算好：`src/page/scene.js:291-295` 定义 `groupOpacity = inheritedOpacity * ownOpacity`，
  并在 `scene.js:345` 以 `ancestorOpacity: groupOpacity` 挂到 item 上；刷新路径 `scene.js:564` 同口径；
  判定出图 `src/render-golden.js:205,225` 同样是父乘自身。两条路径调用 `renderer.draw` 时都传
  `skipOwnOpacity:true`（`scene.js:748`、`render-golden.js:251-262`），因此 `draw()` 内按元素
  自建 `ownGroup` 的分支（`src/gl/renderer.js:2373-2405`）被旁路，只剩 `syncGroups` 一条组管理路径。
- `syncGroups`（`src/gl/renderer.js:1775-1784`）：

  ```js
  const syncGroups = (ancestor) => {
    const want = clampOpacity(ancestor);
    while (groups.length && groups[groups.length - 1].absolute > want + 1e-6) popGroup();
    if (want >= 1) {
      while (groups.length) popGroup();
    } else if (!groups.length || Math.abs(groups[groups.length - 1].absolute - want) > 1e-6) {
      while (groups.length) popGroup();
      pushGroup(want);
    }
  };
  ```

本用例的执行序列（判定出图把 opacity<1 的元素标为 `atomic`，在阶段 5 按树序单趟绘制，
`src/render-golden.js:233,259-261`）：

| 元素 | want（累计） | syncGroups 行为 | 结果 |
| --- | --- | --- | --- |
| `.group` | 0.38 | 压栈开组 A | 在 A 内以不透明度画绿底 |
| `.card` | 0.38（自身 opacity 1） | 与栈顶相等，留在 A | 在 A 内画橙卡，正确 |
| `.inner` | 0.228（0.38×0.6） | 0.228 < 栈顶 0.38 → **弹出 A 并合成到主缓冲**，再开组 B=0.228 | 蓝块画进只含自身、背景透明的 B |
| `.plain` | 0.38 | 与栈顶不等 → 弹出 B（以 0.228 合成到主缓冲），重开 0.38 组 | — |

机制本质：`syncGroups` 只拿一个累计数字猜「进组/出组」。累计值变小被解释为"退出到更外层"，
于是嵌套的子组把父组整个关掉重新落回主缓冲，组隔离在子组起点断裂。它没有元素身份信息，
无法区分「`.inner` 是 `.group` 内部的嵌套层（累计 0.228）」与「某个上层兄弟（累计 0.228）」。
讽刺的是，嵌套的机械结构其实是齐的：`pushGroup`（`renderer.js:1757-1767`）已按
`absolute/parent` 计算相对 alpha 并记录 `baseTarget`——只要不弹父组、把 B 压在 A 之上
以相对值 0.6 合成回去，就是正确公式；被数值相等判定挡住的是"压栈"这一步本身。

绿底和橙卡之所以正确：它们在 `.inner` 触发弹组之前已经画进 A 并被正确地以 0.38 合成；
只有排在弹组点之后、仍属于外组子树的内容（本例只有蓝块）会以错误的基底和错误的 alpha 合成。

### 3.2 锯齿：组目标单采样，覆盖率在第一道栅格化就丢了

- 主场景目标 `mainTarget` 走 `makeMsaaTarget()`（`renderer.js:1274-1292`）：WebGL2 下 4× 多重采样
  颜色 + stencil 渲染缓冲，帧末 `resolveScene()` blit 到单采样纹理。其注释（`renderer.js:1262-1268`）
  明确写道：旋转/倾斜的斜边在单采样 FBO 里会被二值判决成台阶，默认帧缓冲的抗锯齿救不回来，
  因为最后贴回屏幕的全屏四边形每像素都是 100% 覆盖、拿不到图元边缘覆盖率。
- 组目标 `makeGroupTarget()`（`renderer.js:1716-1726`）却直接复用普通 `makeTarget()`
  （`renderer.js:1217-1233`）：单采样 RGBA8 纹理附件 + 单宽 stencil 渲染缓冲，**没有 multisample、
  没有 resolve**。纹理过滤为 LINEAR（`renderer.js:1221-1222`），但组合成是 1:1 全屏贴图
  （`compositeGroup`，`renderer.js:1734-1755`；混合公式见 GROUP_FRAGMENT，`renderer.js:462-474`），
  采样点落在纹素中心附近，LINEAR 无法凭空生成纹素之间不存在的中间覆盖值。
- 左侧的旋转由 `.group` 的世界矩阵带给全部后代，因此绿框、橙卡、蓝块三层斜边全在组缓冲里单采样栅格化；
  组再以全屏四边形合成到主 MSAA 目标——四边形在每个目标像素上满覆盖，主目标的 MSAA 采样
  对这一步全部看到同一纹素色，台阶被原样固化。

PNG 层面的量化证据（对两张图做颜色直方图统计）：

| 裁剪区 | 参考图 | 适配版 |
| --- | --- | --- |
| 左半区 (0,0)-(345,270) 独立颜色数 | **261** | **4** |
| 左半区非前三色像素（即边缘过渡像素） | 2162 | 0（除 4 个平色块外无任何过渡色） |
| 蓝块区 (60,60)-(110,105) 独立颜色数 | 76 | 3 |
| 右半区 (355,20)-(675,260) | 3 色，计数 35216/30784/10800 | 3 色，计数完全相同 |

结论：适配版左侧的每一层都只有二值硬边——这与「组缓冲单采样 → 全屏满覆盖合成」在像素层面
严丝合缝；右侧轴对齐、整数像素边不存在斜边采样问题，故逐像素一致。这也排除了显示缩放或 PNG
保存方式的解释：差异在 800×600 原生像素里就存在。

蓝块只有约 25×18px（黄金表 `rect:[73.63,73.18,25.06,17.64]`，`typora/golden/opacity-group-transform.json`），
周长/面积比很高，台阶占可见像素的比例天然最大；再叠上 3.1 的错误平色（(82,57,74) 偏红偏亮，
与橙卡的区分主要靠蓝通道），主观上就是"颜色不对 + 毛边明显"。

### 3.3 为什么绿/橙正确而蓝块错误（对照组排除法）

同一页内四种组合互为对照，单变量地把范围压到两个触发条件：

| 组合 | opacity 结构 | 旋转 | 结果 |
| --- | --- | --- | --- |
| `.group` 绿底 | 一层 0.38 | -4° | 颜色对，边缘有台阶（锯齿 3.2 与偏色 3.1 可分离） |
| `.card` 橙卡 | 随外层 0.38 | -4° | 颜色对（在弹组点之前画完），边缘有台阶 |
| `.inner` 蓝块 | 外层 0.38 × 自身 0.6 | -4° | **颜色错 + 台阶最大** |
| `.plain`/`.card2` | 一层 0.38 | 无 | 颜色、边缘全部逐像素一致 |

即：颜色错误只发生在「累计值变化点之后仍属于外组的子树」，锯齿只发生在「经过组 FBO 栅格化的
旋转图元」；两者在蓝块上重合。

## 4. 为什么看板报 PASS（机制已修好单层，但两个残余都落在门外）

`conformance/README.md:2` 记录本轮把 `opacity-group-transform` 作为「组透明度隔离」机制缺口补齐转正：
对应的修复让单层组语义成立——绿/橙与纯单层组（右侧）确实正确。但 #128 当前仍有上述两个残余，
且判定门的三处口径恰好都放过它们（门实现在 `typora/tools/conformance-typora.mjs:34-41,124-131`
与 `typora/tools/render-golden.mjs`）：

1. **盒维度与颜色无关**：看板的 `compared:7, maxDelta:0` 是 7 个节点 layout 与黄金的偏差
   （容差 3px，`conformance-typora.mjs:58-85`），布局本来就全对，不测颜色。
2. **边缘在比对前被涂白**：`tools/render-golden.mjs:370-401` 以参考图相邻像素通道差 >8 标记强梯度
   像素并在两张图上都涂成白色，然后才做 pixelmatch 与连通块统计（注释自述与 pixelmatch
   `includeAA:false` 同口径）。旋转斜边的台阶全部落在被涂白集合内，`paint` 与 `blob` 都不再计数。
3. **蓝块内侧的色差低于两道阈值**：最大通道差为 R 通道 |82−52|=30，连通块门槛 `blobDelta=32`
   （`tools/render-golden.mjs:28,409-419`），只差 2 级；剩余部分再经 `pixelmatch threshold:0.12`
   （`tools/render-golden.mjs:405`）——用仓库内 pixelmatch 对 (52,47,70) 与 (82,57,74) 单像素实测，
   `changed=0`（差分图内侧因此是浅灰而非标记色的全白）。

所以 `paint:0, blob:0` 应读作「涂白边缘后、无超过阈值的可见色差块」，不应读作像素一致。

## 5. 修复方向（仅方向，本报告不改代码）

1. **嵌套组**：给 `renderer.draw` 的 opacity 组管理传元素维度的组身份/开合信号（或按元素建组缓存、
   以压栈顺序合成），使累计值下降时**向下压一层子组**而非弹掉父组；相对 alpha 已有
   `absolute/parent` 的现成计算（`pushGroup`）与 `baseTarget` 落点，子组应合成回父组缓冲。
   需要同时覆盖两条调用路径（`scene.js` 生产递归收集与 `render-golden.js` 分阶段绘制），
   两边目前都已传 `ancestorOpacity` + `skipOwnOpacity:true`，只差把"数值猜进出"换成显式栈信号。
2. **组目标抗锯齿**：让 `makeGroupTarget` 与主目标同规格——多重采样颜色+stencil 渲染缓冲，
   合成前 resolve 到单采样纹理；或退而求其次对组做超采样。注意成本口径：组目标按深度池化复用，
   且 `ownGroup` 路径还有区域裁剪（`renderer.js:2383-2398`），改规格时需连带处理池化与区域。
3. **门**：建议 #128 这类用例至少补一道不经边缘涂白的定点色差探针（例如在蓝块中心取样断言通道差），
   或把连通块的 `blobDelta` 对组内平色区单独收紧，避免 30 与 32 这种"差 2 级漏过"的静默通过；
   边缘涂白口径本身可保留（字形/圆角的覆盖率噪声需要豁免），但应与定点探针并行。

## 6. 复现与验证方法（供后续修复者）

- 像素取样：读 `games/switch-lab/data/opacity-group-transform/reference.png` 与 `typora.png`，
  在 (86,82) 取蓝块中心、(200,140) 取橙卡、(50,150) 取绿底，应分别得到上表数值；
  对左半区做颜色直方图，应数到参考图 261 色 / 适配版 4 色。
- 合成公式：见 3.1 两式，可纸面复算到整数取整。
- 代码触发点：`renderer.js:1775-1784`（数值式组栈）、`renderer.js:1716-1726`（组目标构造）、
  `renderer.js:1262-1292`（主目标 MSAA 对照）；调用口径 `scene.js:345,748` 与
  `render-golden.js:225,251-262`。
- 修复后回归口径：#128 应在不涂白边缘的情况下只剩亚像素级残差；蓝块中心应回到 (52,47,70)；
  左半区独立颜色数应从 4 回升到与参考图同数量级；同时跑既有组相关门
  （`opacity-group-clip-first` #134 等用例与 `tools/pixel-probes.mjs`）确认单层组语义不回退。
