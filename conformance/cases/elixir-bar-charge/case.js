// conformance case: elixir-bar-charge
// 圣水条充能值只存在于 JS 写入的 --p 自定义属性里（与皇战 updateHud 一致）。
globalThis.__case = 'elixir-bar-charge';
const values = [1, 1, 0.75, 0.5, 0.25, 0, 0, 0, 0, 0];
const segments = document.querySelectorAll('#elixir-bar i');
segments.forEach((segment, index) => {
  segment.style.setProperty('--p', String(values[index] || 0));
});