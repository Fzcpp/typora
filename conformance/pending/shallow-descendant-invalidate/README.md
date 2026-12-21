#184 shallow-descendant-invalidate（代码面 pending 说明）

- 夹具 `conformance/cases/shallow-descendant-invalidate` 双门 PASS（墨重 7.1% / 盒 0/10）：后代自身 class+文本变化后盒跟新。
- 代码面短路在 `src/layout/rust-backend.js:1872-1885`（skipShallowDescend + __typoraDisableShallowAncestorWalk 回退）。签名命中跳过空走与 on/off 逐字节一致由 `test/tree-mutation-v2.test.mjs` P99-Render A 锁，2026-12-22 复跑 17/17 PASS。
