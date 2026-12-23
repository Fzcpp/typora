# #184 shallow-descendant-invalidate（正式转正 · 2026-12-23）

- 夹具 `conformance/cases/shallow-descendant-invalidate` 双门 PASS（墨重 7.1% / 盒 0/10）：后代自身 class+文本变化后盒跟新。
- 代码面短路在 `src/layout/rust-backend.js` observer 浅构建 `buildShallow`（约 :1906-1920，`shallowAncestorShortCircuit` :1903 + `skipShallowDescend` :1913；回退开关 `__typoraDisableShallowAncestorWalk`）。签名命中跳过空走与 on/off 逐字节一致由现存 `test/tree-mutation-v2.test.mjs` 锁（2026-12-22 复跑 17/17 历史记）。
