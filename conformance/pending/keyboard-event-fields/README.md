# #157 keyboard-event-fields（巡检 PAT-01 / U-01 复现 · 探针官 E6）

**状态**：真实平台路径缺口（FAIL），但静态 conformance 夹具为 PASS 对照。未登记 `conformance/cases.json`；临时登记 #157 做本地验证后已恢复。编号 157 为 E5（155/156）之后的顺延号，请 Chief 确认。

## 机制
KeyboardEvent 构造器与叶子 handler 收到的 `key/code/keyCode/which`：Space（`' '`, `Space`, 32）、ArrowUp（`ArrowUp`, 38），以及 leaf handler 派发字段。夹具 `conformance/pending/keyboard-event-fields/`（index/style/case.js，格子断言，任一失败格变红）。

## 静态对照读数（Chrome 159.0.8154.59）
- 生成：`node tools/golden.mjs --case keyboard-event-fields`；`node tools/reference.mjs --case keyboard-event-fields`
- 运行时：`node tools/runtime-layout.mjs --case keyboard-event-fields --emit-dir out/runtime` → PASS
- 判定：`node tools/conformance-typora.mjs --only=keyboard-event-fields --out verify-output/conformance-explore` → PASS · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 6.9% · 盒 0/8
- 说明：静态路径里 case.js 与构造器在真实 Chrome 执行（golden/runtime 表），只证明构造器字段契约，不覆盖平台 emit 路径。

## 真实路径 FAIL 证据（巡检）
- 探针：`.team/work/patrol/P0/scripts/probe-key2.mjs`（本地构建层，1000×900）→ boxhead Escape、brick-breaker Space 均收到 `{key:'', code:'', kc:0, which:0, target:'BUTTON'}`；原版同探针收到真实字段（Space/ArrowUp/KeyA 的 key/code/keyCode/which 完整）。
- 对照图/日志：`.team/work/patrol/P0/diffs.md` PAT-01、`logs/brick-breaker-*.json`、证据根 `.team/work/patrol/P0/`。
- 原版读数（同探针，original）：Space `key=' ' code='Space' kc=32 which=32`；ArrowUp `38/38`；KeyA `key='a' code='KeyA' kc=65`。

## 怀疑层与修复建议
- `compat/src/platform/browser.js:197`：`win.addEventListener('keydown', (event) => emit('keydown', event))` 把原生事件直接交给平台。
- `compat/src/dom/shim.js:892-897`：`normalizeKeyEvent({ ...raw, type: 'keydown' })` 用展开读取字段；原生 KeyboardEvent 的 `key/code/keyCode/which` 是原型访问器，展开为空，于是 `normalizeKeyEvent`（shim.js:864-890）读到 undefined → 空/0。
- 建议：emit 前显式读取 `event.key/code/keyCode/which`（或在 browser.js 构造普通对象），不要靠 `{...raw}`；并补行为门：built 页 `page.keyboard.press('Space')` 后 shim window/document 监听收到非空字段（brick 发球、crossy ArrowUp）。
- 优先级：P1（跨 8 款；裸 `addEventListener` 走真实 window 正常，shim 通道全灭，形成双通道不一致）。

## 证据路径
`verify-output/conformance/keyboard-event-fields/reference.png`、`verify-output/conformance-explore/keyboard-event-fields/{adapted,diff}.png`（静态对照）；巡检证据 `.team/work/patrol/P0/diffs.md` PAT-01 与 `scripts/probe-key2.mjs` 输出。
