# #159 var-background-layer（待修/深化 · 探针官 E7 2026-12-17；E3/E3b 背景形态）

**状态**：底色层已恢复（E4 主例），仅剩 **E3b 径向残差**（`radial-gradient(100% 80% at 0 0, ...)` 显式椭圆尺寸+角点定位）致 FAIL（仅 blob）。未登记 `cases.json`（临时登记验证后已恢复，不留红门）。编号 **159** 由 Chief 预留（repro-bg 形态）。

## 机制（三卡对照）
- ① `.card-a`：`background: radial-gradient(100% 80% at 0 0, rgba(255,255,255,.75), transparent 55%), var(--cream)`（crossy `.card` 形态）；
- ② `.card-b`：`background: radial-gradient(110% 80% at 8% 0%, rgba(255,255,255,.9), transparent 55%), linear-gradient(160deg,#fffaf0,#ffefd1)`（crossy `.menu-panel` 形态）；
- ③ `.plain`：纯 `var(--cream)` 对照（无渐变层）。
考：含 var() 的多层 background 是否恢复绘制（底色层 + 渐变层）。

## 最小复现
`conformance/pending/var-background-layer/index.html` + `style.css`。复制到 `conformance/cases/var-background-layer` 并临时登记 #159 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case var-background-layer
node tools\reference.mjs --case var-background-layer
node tools\runtime-layout.mjs --case var-background-layer --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=var-background-layer --out verify-output\conformance-explore
```

## 原版 vs 适配（Chrome 159.0.8154.59）
- 运行时：PASS（盒 0/5）。判定：**FAIL** · paint 0.00%（门内）· 连通块 716px（>16px）· 墨迹 0px · 墨重 0.0% · 原因 `blob`。未掩码差异（>32/通道）总 996px，**全部在 card-a**（card-b、plain 均为 0，底色层与纯渐变多层均已正确绘制）。
- card-a 中心：原版 rgb(242,231,201)（var 底色，径向光斑已衰减到近透明）vs 适配 rgb(252,249,241)（偏亮）；左上角：原版 rgb(250,247,238)（光斑最亮）vs 适配 rgb(242,231,201)（底色）。即适配径向以盒中心附近为峰、左上无光斑——`100% 80% at 0 0` 的显式椭圆尺寸与角点未被识别（E3b）。
- golden 采集值：card-a `backgroundImage=radial-gradient(100% 80% at 0px 0px, ...), none`、`backgroundColor=rgb(242,231,201)`（var 已解析为底色），card-b 两层渐变结构化完整——采集无缺口，残差在渲染解析。

## 怀疑层与转正条件
- 渲染：`src/gl/renderer.js` 的 `parseRadial`（L953 附近）对显式尺寸（`100% 80%`）+ `at 0px 0px` 的椭圆定位处理与 Chrome 不一致（峰值位置/半径）；card-b 的 `110% 80% at 8% 0%` 已正确，故缺口限于 `at 0 0` 角点形态或显式尺寸解析路径。
- 转正条件：parseRadial 修复 `at 0 0` + 显式椭圆尺寸后，连通块 ≤16px 再登记；**不放宽 blob 门**（本例 paint 已为 0.00%，唯一原因是 blob 716px）。
- 优先级：P2（底色已恢复，仅光斑定位残差；PAT-14 的透明缺失主体已由 E4 修复承接）。

## 证据
`verify-output/conformance/var-background-layer/reference.png`、`verify-output/conformance-explore/var-background-layer/{adapted,diff}.png`、`verify-output/conformance-explore/report-e7-159-var-background-layer.json`。
