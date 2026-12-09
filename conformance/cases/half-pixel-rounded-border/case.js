// conformance case: 半像素 y 上的 1px 圆角实线边框（俯视按钮缺上边）
// 上面 .hud 高 73px，38px 按钮垂直居中落在 y=17.5；下面 72px 是整像素对照。
// 局限：缺口只有 1px 高，render-golden 的边缘遮罩会把整行盖白，paint/blob 口径
// 抓不到它；本例的价值在 golden/reference 的逐行像素与盒数据，可给 page-diff 的
// 定点探针复核。不要用「本例 PASS」证明该缺陷不存在。
globalThis.__case = 'half-pixel-rounded-border';
