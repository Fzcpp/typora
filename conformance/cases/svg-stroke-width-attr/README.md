# #218 svg-stroke-width-attr（正式转正 · 2026-12-24，基线 abaec55→bf01239）

**状态**：修复 PR #258（10f21be，prepareSvgMarkup 属性名以空白为界 + stroke-width 保真）合入后正式转正登记（206 例/`next=219`，预留号 #218 正式入账；本批 215–218 一次转正）。

## 机制与真实页证据（Boxhead 菜单图标，390×844）

- 原版画矢量描边图标；Typora 修复前画成实心方块（#main-menu 裁剪跨臂 8.18%，自差均 0%）；svg 盒两臂同 16.88、path rect 几乎同，getComputedStyle stroke/strokeWidth/fill 在 Typora 全读回空串。
- 代码根因：`src/page/svg-markup.js` prepareSvgMarkup（:117-119）`/\\bwidth\\s*=/` 匹配进 `stroke-width`（- 与 w 间词边界），把 stroke-width="2" 改成 stroke-width="34" 且没补裸 width；serializeNode（:166）空值跳过未给 path 注回，path 继承误改的 34 单位粗描边糊成块。

## SVG 判定走线（已查清，确保真栅格）

- 现有 svg 用例 inline-svg-container-size（fill 图icon）在 conformance 走：harness 原生采样把 svg outerHTML 随运行时表带出（tools/runtime-layout.mjs svgMarkupByPath），render-golden 用生产 scene 的 inline SVG 光栅（prepareSvgMarkup）出 adapted.png 与 Chrome reference 比 paint/blob。本夹具同走 inline svg（无 width/height 属性、CSS 定 34px），判定出图必经 prepareSvgMarkup，不是浏览器原生直画绕过。

## 夹具（三格，顶态只读）

- stroke2：viewBox24、fill none、stroke #ffcc29、stroke-width=2、十字 path；stroke15：同但 1.5；fillrect：fill 实心矩形对照（无 stroke-width，证糊块只伤描边格）。svg 无裸 width/height，CSS 34px 定尺寸（同 BH.icon 形态）。
- case.js 格只钉 svg 盒 34（两引擎盒同，防误红）；糊块像素差由转正 conformance paint/blob 门（golden 对比）抓。

## 历史读数

- 原版 Chrome（同静态页）：三格盒均 34×34，中心十字描边色 (255,204,41)、十字臂背景 (72,62,25)，盒三格绿。
- Typora 修复前（abaec55 构建页）：盒三格亦绿（盒非牙面），但出图三格中心全为底色 (11,15,20)（描边/填充未画出，与原版中心金 (255,204,41) 差 244）；像素差 a 14.88%/b 7.96%/c 34.60%（>32/通道）——糊块牙在像素不在盒。

## 转正实测（bf01239，官方 Chrome golden 现采）

- runtime-layout 206/206 PASS；conformance PASS：paint 0.00% · blob 0px · inkMass 0.00% · 盒 0/18（rects 0，maxDelta 0，阈值 paint≤0.5%/blob≤16/inkMass≤0.15）。描边像素与原版逐像素一致（blob 0），三格全绿。
- 三件与 pending 原件逐字节一致（R100）；不手改 golden 凑绿。
