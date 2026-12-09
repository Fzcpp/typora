// conformance case: attr-reflection
globalThis.__case = "attr-reflection";
// 两条方向：取消禁用（应恢复可用样式）、禁用（应急变灰）。
document.getElementById("on").disabled = false;
document.getElementById("off").disabled = true;
