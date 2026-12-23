# #179/#180 整例转正只读证据包（54ef689，2026-12-20）

- 基线：`54ef689`（origin/main）；分支 `explore/geo179180-eval54`（自 54ef689 切，工作树自 promote/182 已退回干净占位后新开）。
- 夹具：pending 四件取自 `40d9b73`（blob 逐件一致），本单仅临时登记复跑后恢复未登记（165 例/`next=177`），不转正、不 push。golden 原版 Chrome 159.0.8154.108 双视口整链现采（未手改），门未放宽（`inkMassMax=0.15`）。

## 双绿数值（runtime + conformance + built）

| 视口 | #179 hud-intrinsic-width | #180 rem-range-baseline |
| --- | --- | --- |
| 1000x900 | runtime PASS（盒 0/82，maxΔ 0.18）+ conformance PASS（paint 0% · blob 1 · 墨重 11.7% · 盒 0/82） | runtime PASS（盒 0/13，maxΔ 0.04）+ conformance PASS（paint 0% · blob 0 · 墨重 10.9% · 盒 0/13） |
| 390x844 | runtime PASS（盒 0/82，maxΔ 0.33）+ conformance PASS（paint 0% · blob 0 · 墨重 7.4% · 盒 0/82） | runtime PASS（盒 0/13，maxΔ 0.06）+ conformance PASS（paint 0% · blob 0 · 墨重 11.0% · 盒 0/13） |

- built 五格：双视口双例全绿（#179 格1–5 含根字号/宽/右缘/七行/上限；#180 格1–5 含根字号/type/range 宽高/probe）。关键盒：#h-p1 280.80/263.33、hud-tr 右缘 982.72/373.80、sheet-body 631.6×463.27/364.6×434.75、range 172.8×21.6/162.05×20.26（与原版一致）。
- 回归：`npm test` 537/537。
- 可登记草案（待总组长冻结另派）：`cases.json` 新增 179 hud-intrinsic-width、180 rem-range-baseline，`next` 177→179（165→167 例；181 为预留空号不动、182 已在列），其余登记不动；四件迁 `cases/`、golden 两份按惯例入仓。本单未登记、未入仓 golden。
