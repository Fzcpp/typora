# 布局内核（Rust）

`layout-kernel/` 是 T3 的布局内核：Rust 写、原生二进制、stdin/stdout 走 JSON。
浏览器里的 WASM 打包留到 T4 接线，现在先把「算得对不对」这条回路跑通。

## 契约

- 请求：`{ viewport: { width, height }, nodes: [{ path, parent, tag, text, style }] }`。
  `style` 是 Chrome 的计算样式原始字符串，一个坐标都不给。
- 结果：`{ version: 0, engine: "typora-layout-rust", nodes: [{ path, rect, content }] }`。
  `rect` 是 border box，`content` 是 content box。
- 判定：`node tools/layout-rust.mjs --all`，把结果喂给 `tools/verify-boxes.mjs`
  （`--skip-pseudo --layout-only --tolerance 0.5`），与黄金的 `rect` 逐节点比。

## 已落地机制

1. 静态块盒：宽度显式值/填充父内容宽、`box-sizing`、`min/max` 夹取。
2. 内边距与边框（`borderTopWidth` 这类带 `Width` 的键）。
3. **外边距穿透（margin collapsing）**：自身没有上边框/内边距/文本时，首个
   子盒的顶边距会塌到外面。`body` 的 `y=16` 就是这条；不做的话整棵树都往下错。
4. 相邻外边距合并（正取大、负取小再相加）、底边距按需外溢。
5. 绝对定位：containing block 是最近定位祖先的 **padding box**，支持
   `left/right/top/bottom` 与 `width/height` 的组合求解。
6. `display:none` 也产出 0 盒，免得判定把「没产出」算成「缺节点」。

## 当前分数

`node tools/layout-rust.mjs --all`：**25/60** 用例盒全对（容差 0.5px）。

失败样本的签名很有规律，指向下一步：

| 签名 | 机制 |
| --- | --- |
| 偏移恰好是兄弟宽度的整数倍（Δ104/160/200/320…） | **行内流**：`inline-block` / `inline` 元素要横向排、按可用宽度断行 |
| flex 用例整组偏移 | flex 容器（主轴分配 + 交叉轴对齐 + wrap） |
| grid 用例整组偏移 | grid 轨道与放置 |
| `body Δ12` 之类 | 外边距穿透的边界条件（html/body、`overflow` 建立 BFC） |
| 行内用例的高度差 | 行盒高度（strut 与 `line-height`、基线对齐） |

## 下一增量

行内格式化上下文：先把 `inline-block`/`inline` 排到一行、按容器宽度断行、
行高取行内盒与 strut 的最大值，再回头做 flex。
