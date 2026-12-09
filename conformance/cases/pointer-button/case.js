// conformance case: pointer-button
// 判定集在 (140,90) 点一次左键（见 cases.json 的 clicks）：命中 → pointerdown →
// event.button === 0 → data-button="0" → 变绿。缺 button 字段就停在深灰。
globalThis.__case = "pointer-button";
const pad = document.getElementById("pad");
pad.addEventListener("pointerdown", (event) => {
  pad.dataset.button = event.button === 0 ? "0" : "other";
});
