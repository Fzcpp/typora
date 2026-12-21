#181 sdf-bucket-reuse-guard（代码面 pending 说明）

- 编号回填：#181 原为既有空号，本批按总组长预留只追加回填（next=179 起顺延 #183–#185）。
- 判定夹具 `conformance/cases/sdf-bucket-reuse-guard` 已双门 PASS（paint 0.00% / 连通块 10px / 墨重 8.3% / 盒 0/6）。
- 代码面守卫在 `src/text/glyphs.js:617-621`：仅默认 RAS=2/BUCKETS=4 且 pad 足够时复用；非默认参数走直接光栅。由 `test/glyph-sdf.test.mjs` P99-Render B 用例锁（fillCalls 减半 + 开关回退逐字节一致），2026-12-22 复跑 7/7 PASS。
- 本夹具只考默认档像素等价；非默认档无浏览器级像素面，保留代码面锁定，不另造阈值豁免。
