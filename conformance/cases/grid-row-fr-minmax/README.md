# #208 grid-row-fr-minmax（已转正 · 2026-12-23 · 正式 number 208）

修复 Rust grid 行方向 Fr 剩余分配与 minmax 下限解析后，fresh dist wasm 构建页 __typora.dom.document 三格全 ok（row1≈348、colA≈362、panelA y≈396 与原版一致），原版 Chrome 现采 golden/reference 未手改，默认不带 --only 的 conformance 含本例 194/194 PASS 且 runtime-layout 通过（inkMassMax=0.15 未动），按规范移入正式集并登记 cases.json（number=208，保留 #206 预留、#207 已占、next=210）。
