# #148 float-inline-wrap（待修 · 探针官 E1 2026-12-16 发现）

**状态**：真实适配层缺口，未登记进 `conformance/cases.json`；编号 **148** 已由 Chief 分配并预留给本例。转正前 fixture 放这里，修好后移回 `conformance/cases/float-inline-wrap/` 并登记 #148 + 重生成 golden。

## 机制
左侧 `float: left` 140×140（margin-right/bottom 16 → 外盒 156×156）+ 24px/32px 多行中文大字段落（容器 480px）。
- **原版 Chrome**：前 5 行行盒缩短到 312px（x=172），第 5 行行盒（top 144 / bottom 176）仍与浮动盒外框底边（y=172，含 margin）相交所以继续避让；第 6 行起行盒完全越过浮动盒底边恢复整宽 480px；段落盒高 224（7 行），橙色色条 y=240。
- **typora 适配版**：行盒完全不避让 float，5 行都按整宽 480px 排（每行 20 字），段落盒高 160（5 行），色条被推到 y=176（上移 64px），文字直接画到蓝色浮动块上。

## 最小复现
`conformance/pending/float-inline-wrap/index.html` + `style.css`（case.js 仅占位）。

## 读数（原版 Chrome 159.0.8154.59）
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
# 临时登记到 conformance/cases.json（number 148, id float-inline-wrap）并把本目录复制到 conformance/cases/float-inline-wrap 后：
node tools\golden.mjs --case float-inline-wrap
node tools\reference.mjs --case float-inline-wrap
node tools\runtime-layout.mjs --case float-inline-wrap --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=float-inline-wrap --out verify-output\conformance-explore
```
- 原版黄金：`body/div[1]/p[1]` layout `[16,16,480,224]`；lines 前 5 行 `x=172 width=312`，后 2 行 `x=16 width=480`；色条 `[16,240,480,20]`。
- 运行时表（`runtime-layout.mjs`）：`p[1]` layout `[16,16,480,160]`（5 行整宽），色条 `[16,176,480,20]`；盒差 Δ64，4/5 节点超 3px，行文本 1 处不符。
- 判定：**FAIL** — `paint 3.73%`、最大连通块 `8604px`、`墨迹 0px`、`墨重 71.4%`、`盒 4/5（maxΔ 64）`、`text 1`（paint+blob+ink-mass+rects+text）。
- 证据：`verify-output\conformance\float-inline-wrap\reference.png`（原版）、`verify-output\conformance-explore\float-inline-wrap\adapted.png`、`diff.png`、`verify-output\conformance-explore\report-e1-148-149.json`。

## 怀疑层与优先级
- **怀疑层**：布局（inline 行盒建立时未按 float exclusion 缩短可用宽度）。内核请求 `out/runtime/float-inline-wrap.request.json` 里段落行盒按整宽 480 断行——内核 inline 布局（`layout-kernel/src/layout.rs`）不读 float 占位；若内核侧短期难做，也可在 `src/layout/rust-backend.js` / JS 布局回退里对 line box 做 float exclusion。
- **优先级**：P1（静态；图文环绕、缩略图旁标题/摘要是常见排版形态）。
- 现有 #33 `float-wrap` 只考 float 并排与 `clear`（已 PASS），未覆盖行盒环绕；`conformance/README.md`「还没做」清单也列了「浮动的行盒环绕」。
