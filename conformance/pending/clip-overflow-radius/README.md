# #156 clip-overflow-radius（整例复测仍 FAIL · 探针官 E5 发现 / P156R 复测定夺 2026-12-17）

**状态**：布局半边已修复、复合裁剪的 both 帧采样已对齐，但 `.cliponly` 子项进链缺口仍致整例 FAIL。保持 pending，不登记、不放宽判据。编号 **156** 由 Chief 预留（E5）。PR #49（README 更新单 aaf66ce）待本结论一并收口。

## 机制
frame 320×220，子块 `.kid` 360×240 溢出，`.row` 横排三帧：① both（`clip-path: inset(24px 32px round 40px)` + `overflow:hidden` + `border-radius:48px` + 文字）② cliponly（仅 clip-path）③ radiusonly（仅 overflow+圆角）。考双裁剪叠加与文字裁剪。

## 最小复现
`conformance/pending/clip-overflow-radius/index.html` + `style.css`。复制到 `conformance/cases/clip-overflow-radius` 并临时登记 #156 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case clip-overflow-radius
node tools\reference.mjs --case clip-overflow-radius
node tools\runtime-layout.mjs --case clip-overflow-radius --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=clip-overflow-radius --out verify-output\conformance-explore
```

## 整例复测读数（基线 1fdf43c，Chrome 159.0.8154.59）
- 运行时：**PASS**（三帧 want=got：① [16,16,208,220]、② [240,16,320,220]、③ [576,16,208,220]；flex 收缩缺陷 B 已由 PR #50 `1ea85f6` 修复）。
- 判定：**FAIL** · paint 7.07% · 连通块 38226px · 墨迹 0px · 墨重 0.6% · 盒 0/9 · 原因 `paint+blob`。未掩码总差 39845px；按原版帧框拆分：both 精确框 271px、cliponly 精确框 27800px、radiusonly 精确框 1054px，两帧间隙 3520px（cliponly 子项外溢污染）。
- 已对齐部分：both 圆角/环带/内色采样与原版一致（(30,30) 同为底 rgb(11,15,20)，内色 (120,126) rgb(120,126,167)）；radiusonly 圆角与内色一致（仅精确框内 1054px 描边类残差）。PR #51 `1fdf43c` 的祖先 inset(round) 复合裁剪在 both 帧生效。

## 残差机制（新定位：cliponly 进链缺口）
- `.cliponly` 帧（`overflow:visible`、无圆角）内子块 `.kid`（360×240）未被父级 `clip-path: inset(24px 32px round 40px)` 裁剪：适配图整块渐变矩形直角外溢，覆盖 ③ 帧左部并下探至 y256（帧下污染带 7200px）；原版 inset 环带将子块裁到内框（角点 (250,26) 为底 rgb(11,15,20)，适配 rgb(52,110,218)）。
- 对照：both 帧（同 clip-path + overflow:hidden）子项已正确进入裁剪链——说明缺口限于「无 overflow 裁剪的祖先 clip-path」时子项未进链（与 `1fdf43c` 标题所称祖先 inset(round) 进链的覆盖范围差一格），而非 clip-path 本体未实现。
- 建议渲染小修：祖先 clip-path 的裁剪链应对其普通流子项无条件生效（不依赖 overflow），并复测本例至全门 PASS 后再转正。

## 证据
`verify-output/conformance/clip-overflow-radius/reference.png`、`verify-output/conformance-explore/clip-overflow-radius/{adapted,diff}.png`、`verify-output/conformance-explore/report-p156r-clip-overflow-radius.json`。
