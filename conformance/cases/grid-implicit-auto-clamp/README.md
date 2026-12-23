# #209 grid-implicit-auto-clamp（已转正 · 2026-12-23 · 正式 number 209）

修复 Rust grid 定宽容器 Auto 列超宽负向收缩（min-content 下限保护）并用最终列宽量行高后，fresh dist wasm 构建页 __typora.dom.document 三格全 ok（step≈304、p≈236 折行高度与原版一致、right≈306），原版 Chrome 现采 golden/reference 未手改，默认不带 --only 的 conformance 含本例 194/194 PASS 且 runtime-layout 通过（inkMassMax=0.15 未动），按规范移入正式集并登记 cases.json（number=209，#206 预留保留、next=210）。
