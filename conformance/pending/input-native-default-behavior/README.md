# #215 input-native-default-behavior（pending · 预留号 #215 · 2026-12-24，基线 abaec55）

**级别**：P1（巡检 F1）。**状态**：入 pending 不占 cases.json（200 例/`next=215` 不变，转正预留号 #215）。

## 真实页证据（random-dice 设置页，390/1280 双视口）

- 原版：range 168×16（390）/298×16（桌面）青色轨道画出；checkbox 点击后 checked true→false。
- Typora：range **168×0 / 298×0** 不画轨道、点轨道+ArrowRight 后 value 不变（80→80）；checkbox click 监听触发 1 次但 checked 不翻转（true→true）；对照普通按钮点击正常。
- 本夹具裸形态复测（160px 定宽）：原版 checkbox 13×13、range 160×16；Typora checkbox **0×0**（inline-block）、range **160×0**（高塌 0）。动态面（真鼠标点中心翻转/轨道调值）无法静态表达：静态几何格已卡死（checkbox-box/range-height 红线），动态行为留组长单测 + QA 四臂实测（见巡检复现步骤）。

## 夹具（最小静态）

- checkbox checked + range width:160px 裸放；断言 checkbox-box（w/h>0）、range-height（h>0）、range-width 对照（|w−160|≤2）。

## 实测对照（本夹具）

- 原版 Chrome（同静态页）：checkbox 13×13、range 160×16，三格全绿 ok/ok/ok。
- Typora abaec55 构建页：checkbox **0×0**（x16,y26.5）、range **160×0** → checkbox-box/range-height 红、range-width 对照绿（160 宽对）。动态面另证：构建页 rg.value 读回 undefined（原生 80）。

## 转正条件

compat 补 input 默认激活行为（checked 翻转/value 步进）+ layout/render 补 range 固有高后，四臂同口径复测绿，再按预留号 #215 登记（next=max(215,216)=216，届时以主线当前 next 与 #218 批次规则单调计算）；不手改 golden 凑绿。转正步骤：复制到 cases/、cases.json 按 number 升序插入 215、官方 golden/reference 现采、runtime+conformance 含本例全 PASS 才入默认集。
