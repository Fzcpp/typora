# #181 sdf-bucket-reuse-guard（正式转正 · 2026-12-23）

- 编号回填：#181 原为既有空号，本批按总组长预留只追加回填（next=179 起顺延 #183–#185）。
- 判定夹具 `conformance/cases/sdf-bucket-reuse-guard` 已双门 PASS（paint 0.00% / 连通块 10px / 墨重 8.3% / 盒 0/6）。
- 本夹具只考默认档像素等价；非默认档无浏览器级像素面，保留代码面锁定，不另造阈值豁免。

## 代码面守卫（现行，abaec55 核实）

- 字形桶复用守卫在 `src/text/glyphs.js` 的 `cellFor`/`prepare`（约 :518 cellFor 键含 bucket/raster boost、:622 prepare 按桶预光栅并经 `prepared` Set 整串跳过重复 prepare，:612-625）；`BUCKETS=4`（:86）、位图光栅倍率 `glyphRasterBoostOf`（:61）与行键 `lineQuadKeyOf`（:640 起）共同决定复用键。仅默认参数路径复用；非默认走直接光栅。
- 历史 SDF 单测 `test/glyph-sdf.test.mjs` 已随 SDF 移除（d4c580b / #201，bitmap-only）删除，不再存在；现存同面单测为 `test/glyph-bitmap.test.mjs`（位图字形面）。本夹具像素面仍锁默认档等价；历史 fillCalls 减半断言随 SDF 路径一并退役，不再引用。
