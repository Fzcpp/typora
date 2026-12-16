# #163 inline-block-strut-align（已复测 PASS，待转正候选 · 探针官 E9 2026-12-17）

**状态**：在最新主线（基线 73e659b）单例复测 PASS。按派单先落 pending，是否直接转正登记请 Chief 定（本批未自行登记）。编号 **163** 由 Chief 预留（E9，PAT-22）。

## 机制
块流 `text-align:center` 内 inline-block（120×64，margin-bottom:12px，line-height:64）+ 大字号 strut：① 容器 16px/24px；② 容器 32px/40px 再叠「尾」字；③ 左对齐对照。考居中对齐与行盒 strut 是否同时生效（原版居中且行盒多 4px，Typora 贴左矮 4px 为 PAT-22 原报）。

## 最小复现
`conformance/pending/inline-block-strut-align/index.html` + `style.css`。复制到 `conformance/cases/inline-block-strut-align` 并临时登记 #163 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case inline-block-strut-align
node tools\reference.mjs --case inline-block-strut-align
node tools\runtime-layout.mjs --case inline-block-strut-align --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=inline-block-strut-align --out verify-output\conformance-explore
```

## 读数（Chrome 159.0.8154.59，基线 73e659b）
- 运行时：PASS（盒 0/8）。判定：**PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 2.9% · 盒 0/8。
- 截图：reference 与 adapted 三行形态一致（居中块 + 大字号尾字 + 左对齐对照），无贴左/矮 4px 现象。
- 证据：`verify-output/conformance/inline-block-strut-align/reference.png`、`verify-output/conformance-explore/inline-block-strut-align/{adapted,diff}.png`、`verify-output/conformance-explore/report-e9-163-inline-block-strut-align.json`。

## 结论与归因订正
- PAT-22（flippy shop 面板内 2–4px 纵向双影）在本最小形态下未复现：居中与 strut 均正确。可能原报双影来自游戏页更复杂的行盒/字形路径（非本夹具的 strut 形态），或已由后续主线修复；建议巡检在 flippy shop 原页复巡确认。
