# #217 fit-content-text-indent（pending · 预留号 #217 · 2026-12-24，基线 abaec55）

**级别**：轻 P1（巡检 F3）。**状态**：入 pending 不占 cases.json（200 例/`next=215` 不变，转正预留号 #217）。

## 真实页证据（Boxhead 结算标题，390×844 四臂）

- 原版：#res-title 152.16×35.72 一行；Typora **146.56×71.44 两行**（「你已死/亡」）。字号/行高两臂同（31.0592/35.7181），text-indent 解析同 5.5907px。
- 算术闭合（<0.05px）：4 字步进 124.24 + 4×字距 22.36 = 146.60（Typora fit 宽）；+text-indent 5.59 = 152.19（原版 152.16）。fit-content 固有宽漏算 text-indent，首行排版仍扣 indent，剩余 140.97 装不下 146.60 → 折行。连锁：.res-card 高 415.11→451.08、重试钮 y +17.98。

## 夹具（三格）

- fit 格：column flex align-center 300px 子 h1（31.06px/35.72px/letter-spacing .18em/text-indent .18em/900「你已死亡」）— 目标格。
- max 格：同上 + width:max-content — 对照（max-content 路径若同漏则同红，预期两路径同漏；以实测为准）。
- plain 格：同上无 text-indent — 对照（无 indent 时固有宽自洽，应绿，证牙不在字体度量）。
- 直接用实测形态（字体栈同真实页）；高度 <40 判一行（真值 35.72，错版 71.44，卡差 33px）。

## 实测对照（本夹具）

- 原版 Chrome（同静态页）：fit/max/plain 三格高均 **35.72**（fit 宽 152.19、plain 146.61），三格全绿。
- Typora abaec55 构建页：fit **146.6×71.44** 红、max **146.6×71.44** 红（两路径同漏 text-indent）、plain 146.6×35.72 绿（无 indent 自洽）——坐实漏算点在固有宽含 indent 的两条路径。

## 转正条件

fit-content/max-content 固有宽计入 text-indent 后构建页三格全绿 + 原生同断言全绿，再按预留号 #217 登记（next 按届时 max 单调计算）；不手改 golden 凑绿。转正步骤：复制到 cases/、cases.json 按 number 升序插入 217、官方 golden/reference 现采、runtime+conformance 含本例全 PASS。
