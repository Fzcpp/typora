# #168 pointer-charge-release（已转正 · PAT-32 探针官建例）

**状态**：已转正。编号 **168** 由 Chief 分配（`cases.json` 160 例 / `next=169`，末位追加，基线含 #167）。基线 `origin/main@2086852`（含 PAT-32 修复 `fcaf939` 与 PAT-09/#167 转正），Chrome 159.0.8154.59，800x600。

## 机制（最小复现）

crossy-road 蓄力链的最小形态：`pointerdown` 开始蓄力（显示 HUD）→ `pointerup`（同 `pointerId`）松手跳格并清除 HUD → `pointercancel`（同 `pointerId`）取消不跳。五格断言：1=down-up 跳格、2=down-cancel 不跳、3=up 异 id 不跳（守卫）、3b=同 id 清理跳格、4=无 pointerId 形态偶然匹配（undefined===undefined 钉住点）。

## 缺口与修复

- 修前（基线 `11d8540`）：真实平台链 FAIL——`compat/src/ui/events.js` 四处 pointer 派发均为 plain object 且不含 `pointerId`，游戏 `main.ts:821/828/836` 以 down 打戳的 id 守卫 up/cancel，静默退出致「松手不跳格 + HUD 残留」（接入复测 PAT-32 P0）。静态 conformance 为 PASS 对照（真实路径在平台触摸链，与 #158/#166 同类分层）。
- 修复（PR #70 / `fcaf939`）：compat 合成 pointer 事件统一 `pointerId=1`（及 `pointerType/isPrimary`、up 的 `button/buttons`），down/move/up/cancel 四派发一致。质检 built 页行为门 PASS。

## 转正复测读数（基线 2086852）

- 生成：19 节点（原版 Chrome 159.0.8154.59）；runtime **PASS**；conformance **PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 8.4% · 盒 0/19。
- built 页行为门：`build-page` 构建后五格断言 1,2,3,4,5 全绿，与原版逐格一致。
- 回归：`npm test` 286/286（含 `compat/test/pointer-event-identity.test.js` 身份门）。
- 两门分开记账：静态门 PASS 对照 + built 行为门 PASS + 平台身份门（单测），三者一致方转正。

## 复现命令

```powershell
node tools/golden.mjs --case pointer-charge-release
node tools/reference.mjs --case pointer-charge-release
node tools/runtime-layout.mjs --case pointer-charge-release --emit-dir out/runtime --verbose
node tools/conformance-typora.mjs --only=pointer-charge-release --out verify-output/conformance-explore
node tools/build-page.mjs --case pointer-charge-release
npm test
```

## 证据路径

`verify-output/conformance/pointer-charge-release/reference.png`、`verify-output/conformance-explore/pointer-charge-release/{adapted,diff}.png`、`out/pointer-charge-release/compiled.json`；接入证据 `.team/work/integrate/b12/B12-RETEST.md`（PAT-32 节）。

## 附注：PAT-09

难度弹层双形态（A 布局溢出已由 #167 转正 / B 命中几何）分号不变，B 待平台命中门定性，编号以 Chief 裁决为准。
