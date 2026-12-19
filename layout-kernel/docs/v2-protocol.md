# Layout Kernel v2 协议与架构设计（B18，Step 1）

> 状态：**设计稿已随 B18 Step1 合入（`origin/main` @ `880f279`，含 Stage1 `2f09de5`）**；本次为 Step2 前设计冻结修订（纯文档，不改协议实现/默认行为）。
> Stage V 收口注记（2026-12-20，基线 `origin/main` @ `828434e`）：Step2a–2d 与 Stage M/J/R 已全部合入，本文 §2/§8 中保留的「现状(v1) / 待删除」段落为设计期历史记录；现行旧 JSON ABI 与旧导出均已删除，wasm 唯一入口为 `kernel_step(ptr,len)`，Rust 导出仅 `alloc / kernel_step / result_ptr`（wasm 导出另含 memory 与 wasm globals）。
> 目标基线：`origin/main` @ `880f279`；Step2 实现涉及 `layout-kernel/*` 与 JS 编码层时按 Step2a–2d 分步落地。
> 决策依据：用户裁决（2026-12-17 11:35 B18）+ QA Step2 前 5 项必修 + 性能侧 13:10 设计对齐（`.team/work/perf/B18-kernel-v2-perf-design.md`）。

## 1. 目标、非目标与红线

**目标（v2 真增量引擎）**
1. 稳定节点 ID（`u32 NodeId`）取代 `path` 字符串作为输入/输出/缓存/失效的唯一身份。
2. 失效标记由 JS 侧 MutationObserver 按源头分类产出（文本/样式/结构/视口），内核按脏区传播 + 子树缓存复用；**不再每帧全树构造签名**。
3. 子树缓存与复用：按格式化上下文（BFC/flex/grid/table/inline/multicol/absolute）缓存结果；复用键覆盖所有约束，**浮点按 bit 精确比较**。
4. 二进制 delta 输入/输出：输入只发变化事件，输出只发变化盒（rect/content）与变化行盒；ABI 去掉 JSON 序列化/反序列化。
5. 编译后样式结构（`CompiledStyle`）替代 `serde_json::Value` 全透传；样式表只编译一次、按 `StyleId` 复用。

**保留**
- 现有 `layout-kernel` 几何计算逻辑（`layout_box / block_fill / inline_fill / flex_layout / grid_layout / table_layout / multicol_layout / layout_absolute` 及文本断行规则）**原样复用**，算法语义不变。
- 全量算法保留为**等价校验 oracle**与**自愈回退**（v2 帧校验失败/缓存不一致时用全量帧重算一次并重置缓存）。

**非目标 / 本步不做**
- 不做旧协议兼容层（未上线、无外部调用方）；`wasm-kernel.js` / `rust-backend.js` 在协议切换阶段同步切换（Step 2 落地）。
- 本步不改任何默认行为：无协议切换、无 JS 侧改动、无性能门计时。

**红线**
- 不改 `games/` 源码；不提交 `out/`、`verify-output/`、`target/`；不占 `chrome.lock`、不跑计时门。
- 行为零变化：本步拆分前后 `cargo test`、`npm test`、`runtime-layout --all` 逐盒一致（基线/对照存 `out/kernel-v2-*` 忽略目录）。

## 2. 整体数据流（现状 → v2）

> 历史标头：本节的「现状（v1）」及旧 `layout_len / layout_session_len / layout_delta_len` 数据流为 Step1 设计冻结时的历史现状记录；旧 JSON ABI/旧导出已在 Stage J/R 删除（正确删除记录见 §7 与 §8），现行传输统一为 `kernel_step` 二进制帧（v2 + legacy 非 observer 路径），geometry 语义与下方 v2 目标一致。

```
现状（v1）:
  compat/boot 树变更
    → rust-backend.buildRequest 每帧全树遍历 + styleFor(Value→字符串表) + 签名(delta)
    → JSON.stringify(全量/upsert 节点)
    → wasm-kernel.js → wasm: layout_len / layout_session_len / layout_delta_len
        └─ layout_delta_len: apply_delta(path 合并) → ordered_nodes_owned(HashMap+preorder 重建)
        └─ layout::run_nodes(全量 nodes[]) → 整树重排
    → JSON.stringify(Response{nodes:[{path,rect,content,lines}]})
    → rust-backend.applyBoxes 全量回写

v2（目标）:
  compat/boot 树变更
    → JS 侧 MutationObserver（唯一写入口：create/insert/remove/setText/setStyle/setViewport）
       产出 InvalidationRecord{kind: Text|Style|Structure|Viewport, node_id(s), rev}
    → wasm-kernel.js: 二进制 DeltaFrame（帧头 + 事件 + 新样式 id + 文本/度量 id）
    → wasm: kernel_step(in_ptr,len)  [一次调用]
        ├─ session: NodeSlot 表（NodeId → 槽位，父子/兄弟/样式/文本/脏位）
        ├─ 失效传播 → 受影响格式化上下文根
        ├─ 子树缓存命中复用（CacheKey 精确匹配）
        └─ 未命中：复用 layout 算法模块，仅重排脏子树
        → 与上一帧盒快照 diff → 只编码变化盒/行盒
    → 二进制 OutputFrame{changed_boxes, changed_lines, removed_ids, stats}
    → wasm-kernel.js 解码 → 局部 applyBoxes（仅变化节点）
```

## 3. 稳定节点 ID

- `type NodeId = u32`，每棵树（`tree_key`）内单调递增、不复用（直到显式 `Reset` 或整树销毁）。
- JS 侧在 compat 节点创建时分配并写入 `UINode._nodeId`（WeakMap/自有字段）；插入/移动/删除只改变父子关系，不改 ID。
- 内核 Session：按 `NodeId` 直接索引的槽表（`HashMap<NodeId, NodeSlot>` 或分页槽表；不再假设 `Vec` 下标=NodeId 的稠密分配；墓碑仅在 `Reset` 清空、归还回收）。`NodeSlot` 持有 `parent: Option<NodeId>`、`children: Vec<NodeId>`（有序）、`style_id: StyleId`、`text`、`metrics`、`dirty: u8`、`cache: Option<CacheRef>`、`last_box: Option<BoxRec>`、`last_lines_rev: u32`。
- 根节点 `NodeId` 由 JS 首次全量帧指定；`root_ids: Vec<NodeId>`（支持视口外游离根）。
- 路径字符串仅保留在 **oracle/调试** 层（现有 `layout::run_nodes` 与 `Box0.path`），v2 输出与缓存键不再使用路径；NodeId 与旧 path 的映射由 JS 侧调试/测试层维护。

**ID 生命周期约束（Step2 冻结，唯一口径）**
- `NodeId` 仅由 JS `TreeMutationObserver` 分配（`UINode._nodeId`），内核不分配、不重排、不改写 ID；合法范围 `1..=0xFFFF_FFFE`（`0` 保留无效；`0xFFFF_FFFF` 仅作 Full 节点 `parent_id` 的 root 哨兵）。每个 `tree_key` 一个独立命名空间，JS 分配严格单调递增、永不复用（含删除/隐藏/Full 自愈）。
- 内核每 `tree_key` 维护 `id_high_water`（该命名空间已接受过的最大 NodeId）与墓碑集合；`RemoveSubtree(id)` 将整棵子树槽位置墓碑；并发/重复事件按 `(node_id, rev)` 幂等，删除后 ID 永不复用直到该 `tree_key` 的显式 `Reset`。
- `FrameKind::Full`（加载/自愈）不分配新 ID 空间：**保留同一 `tree_key` 与全部存活 `UINode._nodeId`**，内核按快照精确重建 NodeSlot 表；快照中允许出现的 ID 仅限「当前 live ID」或严格 `> id_high_water` 的新 ID；不在快照中的旧 live ID 置墓碑。此前已墓碑/未分配但 `<= id_high_water` 的 ID 出现在 Full/Delta 中一律 `protocol_error=2`。`id_high_water` 只增不减（`Reset` 除外）。
- `Op 0x0B Reset` 清空该 `tree_key` 的 NodeSlot/墓碑/`id_high_water`（全局 TemplateCache 按版本规则保留）；`Reset` 必须是 Delta 帧唯一 op，且下一帧必须是 Full。JS 不得用 `Reset` 做自愈（否则须重编全树 NodeId）；页面重载/换树应使用新 `tree_key`（或显式 Reset 后重建 ID 分配器）。
- 预热模板会话（`FRAME_WARM_TEMPLATE`）必须使用与 live 不同的临时 `tree_key` 命名空间，结束后可销毁；TemplateCache 跨会话且与 NodeId 无关。同一 `tree_key` 混用 warm/live 帧一律 `protocol_error=2`。

## 4. 失效标记与传播（四类源头，JS 侧 MutationObserver 产出）

**唯一变更入口**：compat 的树 API（`appendChild/insertBefore/removeChild/setTextContent/setAttribute/style.setProperty/classList`）在写入前已做 dirty 标记；v2 在此统一挂 `TreeMutationObserver`，把变更聚合成 `InvalidationRecord`（不是每帧全树签名遍历）：

| 源头类 | 触发 | 记录 | 传播规则 |
|---|---|---|---|
| `Text` | `textContent`/文本节点写入、文本内容/字符步进变化 | `{kind:Text, node_id, text_id/rev}` | 影响自身行盒与最近 inline 格式化上下文；向上标记 inline/block 容器内容尺寸，直到 BFC/flex/grid item 边界 |
| `Style` | 内联样式/class/属性选择器导致计算样式变化、动画值叠加 | `{kind:Style, node_id, style_id, changed_mask}`（`changed_mask` 仅 JS 审计/对拍，不入 wire） | 自节点 + 受影响后代（继承属性如 font/color/line-height；非继承只自身）。`changed_mask` 不入 wire：内核以旧/新 `CompiledStyle` 按下方位表权威计算 `diff_style(old, new)` 判定是否触及继承/布局属性；JS `InvalidationRecord.changed_mask` 仅 debug/审计对拍，不得作为内核跳过失效的依据；未触及布局的只标 paint 层（内核忽略） |
| `Structure` | 节点插入/删除/移动、display:none 切换、order 变化 | `{kind:Structure, parent_id, child_id(s), op}` | 父容器 + 祖先格式化上下文；被删子树从缓存与快照中清除；移动=旧父+新父 |
| `Viewport` | 视口 resize/DPR/容器查询尺寸变化 | `{kind:Viewport, width, height, dpr}` | 全局根失效（container query 命中的祖先子树按容器尺寸键失效）；v2 仍保留全局 generation |

**内核脏位**（`NodeSlot.dirty: u8`）：`DIRTY_TEXT=1`、`DIRTY_STYLE=2`、`DIRTY_STRUCTURE=4`、`DIRTY_VIEWPORT=8`。合帧时每个源头记录只置对应脏位并记录 `rev`；传播按 `parent` 向上合并到最近缓存边界（BFC/flex/grid/table/inline-root/绝对定位包含块）。若传播到根（视口/根样式变化），整树重排但**仍复用未失效子树缓存**。

**`changed_mask`（u16）位表与计算口径（Step2 冻结，唯一口径）**
- `changed_mask` 是 `CompiledStyle` 字段差量的 u16 位集合，**仅用于失效传播/审计**；`Op 0x05 SetStyle{node_id, style_id}` 不携带该字段。内核以旧 `style_id`（或节点旧 `CompiledStyle`）与新 `style_id` 按本表**权威计算** `changed_mask = diff_style(old, new)`；JS `InvalidationRecord.changed_mask` 用同表（debug 对拍一致），不得作为内核跳过失效的依据。新插入节点由 `InsertNode` 携带完整 `style_id`，不产生 Style record；`SetStyle` 遇旧 `style_id` 未知/未注册 → `protocol_error=2`。
- 位表（`STYLE_ALL = 0x03FF`，bit10..15 保留必须为 0；字段未识别/无旧样式时取 `STYLE_ALL` 保守失效）：

| 位 | 名称 | CompiledStyle 字段 |
|---|---|---|
| `0x0001` | `STYLE_FONT` | `font_size, line_height, letter_spacing, text_transform, font_metrics_id` |
| `0x0002` | `STYLE_TEXT` | `white_space, text_align, text_indent` |
| `0x0004` | `STYLE_BOX` | `display, position, box_sizing_border, width, height, min_w, max_w, min_h, max_h, margin, padding, border_w, top, right, bottom, left, float, clear, overflow_clip_x, overflow_clip_y, intrinsic, transform_containing_block` |
| `0x0008` | `STYLE_FLEX` | `flex_dir, flex_wrap, flex_grow, flex_shrink, flex_basis` |
| `0x0010` | `STYLE_GRID` | `grid_cols, grid_rows, grid_auto_flow, grid_col, grid_row` |
| `0x0020` | `STYLE_ALIGN` | `justify, align_items, align_self, align_content, gap_row, gap_col, order` |
| `0x0040` | `STYLE_TABLE` | `table_layout_fixed, border_collapse, border_spacing` |
| `0x0080` | `STYLE_MULTICOL` | `column_count, column_width, column_fill_balance` |
| `0x0100` | `STYLE_CONTAINER` | `container_type, aspect_ratio, webkit_line_clamp` |
| `0x0200` | `STYLE_FIRST_LINE` | `first_line_style_id` |

- 传播规则：`changed_mask != 0` → 本节点盒/行缓存失效并向上传播到最近缓存边界；`changed_mask & (STYLE_FONT | STYLE_TEXT)`（`INHERITED_MASK = 0x0003`）→ 后代按继承依赖失效；`STYLE_FLEX | STYLE_GRID | STYLE_ALIGN | STYLE_TABLE | STYLE_MULTICOL | STYLE_CONTAINER` → 同时失效该容器/子树内布局缓存；`STYLE_FIRST_LINE` 仅本节点首行；`changed_mask == 0`（仅 paint 字段变化，`style_id` 不变）→ 内核忽略（JS 不应发 op）。内核可保守放大为 `STYLE_ALL`，不得缩小；`changed_mask==0` 但 `style_id` 不同时按 `STYLE_ALL` 失效并记审计。

**与现有 JS 侧差异**：删除 `rust-backend.js` 里每帧 `sig`（rawStyle/firstStyle/parentFontPx/vw/vh/...）与 `delta.visited` 遍历；MutationObserver 只在写操作发生时记事件，稳态帧零遍历。Gate1 的 scoped 增量刷新（`scene.js`）在 v2 落地后改为直接产出上述四类记录（本步不动 Gate1）。

## 5. 编译后样式结构（CompiledStyle）替代 serde_json::Value

**边界**
- JS 侧（compat 样式编译器，`compat/src/css/compile.js` / 运行时 `resolveComputedStyle`）在构建/运行时把长写计算样式编译为 `CompiledStyle` 二进制结构；每个唯一编译样式在帧内 `StyleTable` 去重，节点只带 `style_id: u32`。
- 内核不再逐节点读 `serde_json::Value`、不再做字符串→数值解析；内核用 `StyleArena: Vec<CompiledStyle>`，`style_of(node) = &arena[style_id]`（只读借用，O(1)）。
- `style.rs` 现有 `text_of/length/resolved` 数值解析仅保留给 **oracle/旧全量路径**；v2 路径的 `calc()/min()/max()/clamp()` 在 JS 编译侧折叠为 `MathOp` 树（或常量），内核只执行已结构化操作。

**结构草案（按布局域分组，全部定长/枚举，无 JSON）**
```rust
#[derive(Clone, Copy)] pub struct StyleId(pub u32);
#[derive(Clone, Copy)] pub enum CssLength { Auto, Px(f32), Percent(f32), Em(f32), Rem(f32), Expr(ExprId) }
#[derive(Clone, Copy)] pub enum Display { None, Block, Inline, InlineBlock, Flex, InlineFlex, Grid, InlineGrid, Table, InlineTable, TableRow, TableCell, TableCaption, ListItem }
#[derive(Clone, Copy)] pub enum Position { Static, Relative, Absolute, Fixed, Sticky }
#[derive(Clone, Copy)] pub enum FlexDir { Row, RowReverse, Column, ColumnReverse }
#[derive(Clone, Copy)] pub enum Align { Auto, Normal, Start, End, Center, Stretch, Baseline, SpaceBetween, SpaceAround }
#[derive(Clone)] pub struct CompiledStyle {
    // 盒模型：全部为 CssLength（border 宽为 px f32；颜色/圆角/阴影等 paint 字段不进内核）
    pub display: Display, pub position: Position, pub box_sizing_border: bool,
    pub width: CssLength, pub height: CssLength, pub min_w: CssLength, pub max_w: CssLength, pub min_h: CssLength, pub max_h: CssLength,
    pub margin: [CssLength; 4], pub padding: [CssLength; 4], pub border_w: [f32; 4],
    pub top: CssLength, pub right: CssLength, pub bottom: CssLength, pub left: CssLength,
    // flex/grid
    pub flex_dir: FlexDir, pub flex_wrap: bool, pub justify: Align, pub align_items: Align, pub align_self: Align,
    pub align_content: Align, pub flex_grow: f32, pub flex_shrink: f32, pub flex_basis: CssLength, pub order: i32,
    pub grid_cols: TrackListId, pub grid_rows: TrackListId, pub grid_auto_flow: GridFlowId,
    pub grid_col: GridLine, pub grid_row: GridLine, pub gap_row: CssLength, pub gap_col: CssLength,
    // text/inline
    pub font_size: CssLength, pub line_height: LineHeight, pub white_space: WhiteSpace, pub text_align: TextAlign,
    pub letter_spacing: CssLength, pub text_indent: CssLength, pub text_transform: u8,
    pub font_metrics_id: u32, pub first_line_style_id: Option<StyleId>,
    // table/multicol/container/float
    pub table_layout_fixed: bool, pub border_collapse: bool, pub border_spacing: [f32; 2],
    pub column_count: Option<u16>, pub column_width: CssLength, pub column_fill_balance: bool,
    pub float: FloatDir, pub clear: ClearDir, pub overflow_clip_x: bool, pub overflow_clip_y: bool,
    pub container_type: ContainerType, pub aspect_ratio: Option<(f32, f32)>, pub webkit_line_clamp: Option<u16>,
    pub intrinsic: Option<[f32; 2]>, pub transform_containing_block: bool,
}
```
- `TrackListId` / `GridAreaId` / `ExprId` 指向帧级表（与 StyleTable 一并去重）；字符串命名线在编译期转为 interned NameId；无运行时正则/字符串切分。
- **迁移边界**：`styleFor` 的 70+ 个键映射到上表字段；未列入布局的 paint 键（color/background/shadow/filter/clip-path 等）不进入内核（已由渲染层消费）。新字段仅通过 `CompiledStyle` 增加，禁止回到 `Value` 透传。
- 校验：编译期 `CompiledStyle::validate()` 检查非法/未知值回退默认；调试模式下保留 `DebugName` 表用于错误定位，不进入热路径。

## 6. 子树缓存与复用条件

**缓存粒度**
- 每个格式化上下文根（BFC 块容器、flex 容器、grid 容器、table wrapper、inline 根、multicol 容器、绝对/固定定位盒）可持有 `SubtreeCache`：相对内容坐标的结果（本盒 rect/content + 所有后代盒 + 行盒），以及 `CacheKey`。
- 父级只负责定位/对齐/拉伸；缓存内坐标相对本盒内容原点，复用后整体平移写入新盒快照（平移仅是 f32 加法，需保持与全量相同的运算顺序以确保 bit 等价）。

**CacheKey（所有影响结果的输入都入键，浮点按 bit）**
```rust
pub struct CacheKey {
    pub node: NodeId,
    pub style_id: StyleId,
    pub style_rev: u32,          // 运行时动画/变量覆盖后的样式版本
    pub children_rev: u32,       // 子结构/兄弟序版本（insert/remove/reorder 递增）
    pub text_rev: u32,           // 自身及后代文本聚合版本
    pub viewport_gen: u32,
    pub containing_width_bits: u32, pub containing_height_bits: u32,
    pub forced_w_bits: Option<u32>, pub forced_h_bits: Option<u32>,
    pub font_bits: u32,          // 当前字号（含继承）
    pub root_font_bits: u32,
    pub float_env: Vec<FloatConstraint>, // 归一化活动浮动约束（见下方规范）；空 Vec 表示无
    pub grid_track_bits: Option<GridConstraintKey>, // subgrid/父轨约束
    pub container_size_bits: Option<[u32; 2]>,
}
pub struct FloatConstraint {
    pub side: u8,        // 0=right float（float:right），1=left float（float:left）
    pub top_bits: u32, pub bottom_bits: u32, pub x_bits: u32, pub w_bits: u32,
}
```
- **`float_env` 变长键规范（Step2 冻结，唯一口径）**：
  - 坐标系：相对被缓存盒的**内容盒原点**（与 §6 相对几何同一坐标系）。对进入该盒格式化上下文的每个活动 `FloatBox` 取 `x_rel = f32(x − content_x)`、`top_rel = f32(top − content_y)`、`bottom_rel = f32(bottom − content_y)`、`w_rel = w`，存其原始 bits；`side=1` 左浮动、`0` 右浮动。
  - 过滤/归一化：丢弃 `bottom_rel <= 0.0` 的浮动（位于内容原点上方、不可能影响内容行盒；按 f32 比较）；其余全部保留（不做横向几何过滤，宁多 miss 不误命中）。任一字段非有限（NaN/±Inf）→ 该 `CacheKey` 标记 `UNUSABLE`（放弃缓存走正常重排，不是 protocol_error）。仅对键计算把 `-0.0` 归一为 `+0.0`（不改布局运算值）。
  - 排序/去重/上限：按 `(side, x_bits, top_bits, bottom_bits, w_bits)` 无符号升序排序并折叠逐字段全等的重复项；`MAX_FLOAT_ENV = 64`，超过 64 项则该 `CacheKey` `UNUSABLE`（不缓存，不报协议错）。
  - 规范二进制字节（CacheKey 比较与 TemplateKey constraintKey 共用）：`count: varint` + `count × { side: u8, x_bits: u32 LE, top_bits: u32 LE, bottom_bits: u32 LE, w_bits: u32 LE }`（17B/项；空为单字节 `0x00`）。相等要求 count 与全部字段 bits 全等；输入浮动顺序不同但归一化后集合相同则键相等。
- **精确键规则**：所有参与约束的 f32 用 `f32::to_bits()`；`-0.0` 与 `+0.0` 统一规范化为 `+0.0`（仅此规范化，不做 epsilon 近似）；NaN 视为不可缓存。百分比/em 先按实际 basis/font 解析为 f32 后再进键（或在键里带 origin 值 bits），禁止用字符串/十进制近似。
- 浮点演进（"约束浮点精确键"）：`forced`、float 排除盒、containing block、容器查询尺寸、grid 子网格父轨尺寸全部入键；只要任一位不同就 miss，绝不用容差复用。
- **复用条件**：`dirty` 子树内无任何脏位传播到该缓存根，且新 `CacheKey == cached.key`（逐字段/逐 bit 相等），且不依赖外部上下文（绝对定位包含块/跨 BFC 百分比/浮动依赖均纳入键或禁用缓存）。命中后只重建 `last_box` 快照（平移）并标记后代为 clean；未命中按原算法重排该子树并替换缓存。
- **失效**：结构/文本/样式记录把传播路径上的缓存标记 stale；视口/字体/容器尺寸变化使相应 generation 失配。缓存按 `NodeSlot` 生命周期持有，删除子树随墓碑释放；可选全局预算（按字节 LRU，默认不启用，先测命中率/内存）。
- **禁止缓存面（v2 首版保守）**：顶层含 `position: absolute/fixed` 且包含块在缓存根之外、跨根浮动交互、`subgrid` 父外依赖未提供 `GridConstraintKey` 时直接不缓存（正确性优先）。

## 7. 二进制 delta 输入/输出格式

**字节序/编码约定**：小端；`f32` 直接 4 字节 IEEE-754（能接受 `NaN` 字段仅用于错误帧）；整数用 LEB128 varint（NodeId/StyleId/计数/字符偏移）；字符串 `varint len + UTF-8`；所有记录带 1 字节 tag；帧尾可校验 CRC32C（可选，Step 2 先开）。

**输入帧（wasm: `kernel_step(ptr,len)`）**
```
Header:
  magic "LK2\0" (4B) | version u16=2 | kind u8 (0=Full,1=Delta) | flags u8 | frame_id u32
  viewport: width f32, height f32, dpr f32 (bits)
  tree_key: varint len + utf8 (或 u64 tree_id 由 JS 分配)
  if Full:
    root_count: varint (可 0); root_ids: [varint NodeId ...]      // 顺序即根兄弟顺序
    style_table_count: varint; styles: [CompiledStyle 二进制定长/变长编码]
    expr/track/name 子表...
    texts: count + entries(text_len, utf8, metrics?)
    nodes: count + [NodeRecord{node_id: varint (1..=0xFFFF_FFFE), parent_id: varint (0xFFFF_FFFF=root), order: varint, style_id, text_ref, tag_id, flags, first_line_ref, intrinsic, col_span,row_span,transform_cb}]
  if Delta:
    ops_count: varint
    ops:
      Op 0x01 SetViewport {w f32,h f32,dpr f32}
      Op 0x02 InsertNode {node_id, parent_id, order, style_id, tag_id, flags, text_ref? ...}（含整子树按 preorder 依次 Insert）
      Op 0x03 RemoveSubtree {node_id}
      Op 0x04 MoveNode {node_id, new_parent, new_order}
      Op 0x05 SetStyle {node_id: varint, style_id: varint}   // changed_mask 不入 wire：内核按 §4 位表从旧/新 CompiledStyle 权威计算
      Op 0x06 SetText {node_id: varint, text_ref: varint, metrics?}  // 文本/度量可单独 intern
      Op 0x07 SetChildrenOrder {parent_id, count, child_ids...}
      Op 0x08 Invalidate {kind u8, node_id?}         // 显式失效标记（Style 的 changed_mask 仍由内核派生）
      Op 0x09 UpsertStyle {style_id, CompiledStyle}
      Op 0x0A UpsertText {text_id, bytes, metrics}
      Op 0x0B Reset {}                               // 仅可为 Delta 唯一 op；下一帧必须 Full
      Op 0x0C RESERVED (FullResync 已废除，不得出现；自愈唯一入口为 FrameKind::Full=0)
```
**Full 帧 ID 空间与校验（唯一口径，替代旧「清空 Session 重建 ID 表」表述）**
- `tree_key` 定义 NodeId 命名空间；Full 不清空/不重编 JS NodeId：内核保留该 tree_key 的 `id_high_water`，以快照 `NodeRecord.node_id` 原值建表，快照中缺失的旧 live ID 置墓碑；`parent_id=0xFFFF_FFFF` 仅用于根节点，根由 `root_ids` 校验；`0xFFFF_FFFF` 不得作为 `node_id`，`0` 非法。
- 合法性：快照内 `node_id` 不得重复；每个节点必须从某个 `root_id` 恰好可达一次（无环、无孤儿、无多重父）；未在 `parent_id` 出现的根须与 `root_ids` 集合/顺序一致；同父兄弟按 `order` 升序、同 `order` 按 NodeId 升序为稳定 tie-break。
- 已知 `tree_key` 的 Full：快照 ID ∈ (旧 live 集合 ∪ 新分配 ID `> id_high_water`)；其他（墓碑或未分配但 `<= id_high_water`）→ `protocol_error=2`；新 `id_high_water = max(旧 high_water, 快照最大 NodeId)`（单调不减）。未知 `tree_key` 的 Full：建立新命名空间，`id_high_water = max(snapshot NodeId)`。空树（`root_count=0`）允许并清除全部 live 槽。
- 任一校验失败/ID 冲突：返回 `status=2(protocol_error)`、输出 sections 全空，会话置不可继续 Delta；JS 只能以同一 `tree_key` 与现存 live NodeId 发 Full 自愈（新增节点取 `> high_water`）。`Reset` 语义见 §3。

节点记录不携带 `path`；标签用 `TagId` intern（内置常见 tag 枚举 + 自定义字符串表）；`style/line-height/measure` 分离（measure 属于文本/字体度量，变化走 `SetText` 或 `UpsertText`）。

**输出帧（`result_ptr()` 指向同一缓冲）**
```
Header: magic "LKO2" | version u16=2 | status u8 (0=ok,1=resync_needed,2=protocol_error) | frame_id u32 | flags u8 (bit0=full_snapshot; bits1..7=0)
stats: cache_hits varint, cache_misses varint, invalidated_nodes varint, reflow_nodes varint, template_hits varint, template_misses varint, template_entries varint, template_bytes varint
if full_snapshot:
  box_count: varint; boxes: [BoxDelta ...]       // 全部 live 节点，NodeId 升序
  line_count: varint; lines: [LineDelta ...]     // 全部 live 节点（无行 line_count=0），NodeId 升序
else:
  removed_count: varint; removed_ids: [varint NodeId ...]             // NodeId 升序
  changed_boxes_count: varint; changed_boxes: [BoxDelta ...]          // 仅变化节点，NodeId 升序
  changed_lines_count: varint; changed_lines: [LineDelta ...]         // 仅变化节点，NodeId 升序

BoxDelta {
  node_id: varint NodeId,      // 1..=0xFFFF_FFFE
  flags: u8,                   // bit0 RECT_CHANGED, bit1 CONTENT_CHANGED; bits2..7 必须为 0
  rect: [f32; 4],              // 永远必发（小端 IEEE-754 bits）
  content: [f32; 4]            // 永远必发
}                              // node_id + flags + 32B；无按 flags 省略字段

LineDelta {
  node_id: varint NodeId,
  lines_rev: u32 LE,           // 每节点单调行盒修订（Full 为条目值；Delta 变化时递增）
  line_count: varint,
  lines: [LineBox { start: varint, end: varint, x: f32, width: f32, baseline: f32 } ...]
}
```
- **`BoxDelta` 唯一口径（解决必发/省略矛盾）**：Full 输出全部 live 节点；Delta 仅输出 `last_box[NodeId]` 不存在或 rect/content 任一 bit 有变化的节点；无变化节点零输出。`rect[4]` 与 `content[4]` **永远必发、不得按 flags 省略**（flags 仅分类，不参与长度解析）；Full 条目 `flags=0x03`，Delta `flags` 非零；`order` 不再是 BoxDelta 字段（兄弟顺序由 Structure ops/NodeRecord.order 承载，盒输出不携带 order）。
- **`changed_lines` 唯一口径**：Full 含全部 live 节点（无行 `line_count=0`）；Delta 仅含行盒列表（start/end 与 f32 bits）与上次成功应用快照有变化的节点（含由有行变无行的 `line_count=0` 清除）。`lines_rev` 每节点自 0 起单调递增，仅当本帧输出行变化时递增；JS 保存每节点最后 `lines_rev`，收到 `<=` 已存值（重复/滞后）忽略。`removed_ids` 与同帧 `changed_boxes/changed_lines` 不得重叠；所有 section 按 NodeId 升序，节点内行按行序；Full 与 Delta 的 section 排序一致。
- 错误/自愈：`status=1(resync_needed)` 或 `status=2(protocol_error)` 时输出 sections 全空（count 均为 0），不得部分应用；JS 保留上一帧绘制，立即以**同一 tree_key 与现存 live NodeId**发 `FrameKind::Full`（不复位 NodeId、不重建 JS 映射；保留版本匹配的 TemplateCache、清除该 tree_key 的 NodeSlot/子树缓存）。`Reset` 不用于自愈。

**ABI 变更（Stage J/R 已落地）**
- 保留 `alloc(len) / result_ptr()`；旧 `layout_len / layout_session_len / layout_delta_len` 已删除；唯一入口 `kernel_step(ptr,len) -> usize`（wasm 导出仅 `alloc/kernel_step/result_ptr/memory` + wasm globals）。
- `src/layout/wasm-kernel.js` 负责 Uint8Array 编码/解码、FrameId、StyleTable/NodeId 缓存、Resync 与探针计时；旧 JSON wrapper 已在 Stage J 删除，旧 Rust JSON 导出/`DeltaRequest`/`Request.tree` 已在 Stage R 删除。

## 8. 与现有算法/代码的接缝

**原样复用（几何语义不变）**
- Step 1 拆分后的模块：`box_model.rs`（`layout_box` 盒模型/尺寸夹取/分派）、`block.rs`（`block_fill`+浮动行内缩进）、`inline.rs`（`inline_fill`/行内项/伪元素文本）、`text.rs`（断行/strut/line-height）、`flex.rs`（`flex_layout`）、`grid.rs`（`grid_layout/place_grid`+轨道解析）、`table.rs`（`table_*`）、`multicol.rs`、`positioning.rs`（`layout_absolute/shift_subtree`）、`intrinsic.rs`（max-content 宽）、`engine.rs`（访问器/盒边/记录）。
- v2 在这些函数外层包 `Engine` 会话适配：`CompiledStyle` → 原算法读取的数值字段（可直接把模块内 `Value/style::text_of` 读取逐步替换为访问 `CompiledStyle`，几何逻辑与运算顺序保持）；`f32` 运算顺序/库函数保持不变以保证 bit-equal oracle。

**Step 2 删除（协议切换时）**
| 删除项 | 位置 | 替代 |
|---|---|---|
| `layout_len` / `layout_session_len` / `layout_delta_len` JSON ABI | `layout-kernel/src/lib.rs` | 单一 `kernel_step` 二进制 ABI；`respond/take_input` JSON 包装删除 |
| `DeltaRequest` + `apply_delta` 全树合并 | `input.rs` / `lib.rs` | 二进制 `ops` 直接写 NodeSlot；无中间 `Vec<Node>` 合并 |
| `ordered_nodes_owned`（HashMap+preorder 重建） | `lib.rs` | NodeSlot 兄弟数组有序维护，无 HashMap 重建 |
| `path` 字符串作为身份/缓存键/输出键 | `input.rs`/`lib.rs`/layout 输出 | `NodeId`；path 仅供 oracle/调试映射 |
| `rust-backend.js` 每帧全树遍历签名 + `styleFor` 字符串表 | `src/layout/rust-backend.js` | JS MutationObserver + StyleCompiler/二进制编码（Step 2 同步改） |
| `wasm-kernel.js` JSON.stringify/parse | Step2 新建 `src/layout/wasm-kernel.js`（旧 wrapper 过渡期保留） | 二进制编解码 + Frame/Resync/探针 |
| `serde_json::Value` 节点样式透传 | `input::Node.style` | `StyleId` + `CompiledStyle`（仅 oracle/旧路径保留 Value） |

**保留但降级**
- `layout::run` / `run_nodes` 与 `input::Request/Response/Box0/LineBox` 保留为 **oracle**（等价校验/回归测试/自愈全量帧可复用其计算，但不再走 JSON ABI）；`style.rs` 供 oracle 与 StyleCompiler 单元测试参考，不进入 v2 热路径。
- `layout-kernel/tests/` 现有 PAT 回归测试全部保留；新增模块级测试按模块覆盖。

## 9. 等价校验设计：随机变异对拍 harness（增量 vs 全量 oracle）

**接口（目标 v2；Step 1 先落骨架+10 例变异）**

```
                 ┌─────────────────────── seed + mutation script ───────────────────────┐
                 │  10+ 类变异：宽/高/盒模型/flex/grid/隐藏/文本度量/插入/删除/重排/视口 │
                 └───────────────┬──────────────────────────────────┬──────────────────┘
                                 │ 同一变异序列                       │
                 ┌───────────────▼──────────────┐   ┌───────────────▼─────────────────┐
                 │ FullOracle                   │   │ DeltaDriver (v2 目标; 现为 v1     │
                 │ 累计完整树状态 → layout::run  │   │ apply_delta + run_nodes 骨架)     │
                 │ 或 v2 Full 帧全量重算         │   │ 增量 ops → kernel_step → OutDelta │
                 └───────────────┬──────────────┘   └───────────────┬─────────────────┘
                                 │ FullSnapshot(NodeId→Box, Lines)   │ 初始 Full + 增量 OutDelta 累积
                                 └──────────────────┬────────────────┘
                                                    ▼
                             ExactComparator: 节点集合一致 && rect/content 各位 bit 相等
                                               && lines(start/end/x/width/baseline)逐字段 bit 相等
                                               && removed/added 一致；失败输出首个差异节点+seed+步骤
```

**Harness trait 骨架（Rust 侧；Step 1 落在 `src/v2_equiv.rs` `#[cfg(test)]`）**
```rust
pub trait LayoutDriver {
    fn bootstrap(&mut self, base: &[Node], viewport: &Viewport) -> Snapshot;
    fn apply(&mut self, mutation: &Mutation) -> Option<DeltaOut>; // v1 骨架返回 None(用全量结果), v2 返回增量盒
}
pub struct EquivalenceHarness { pub master_seed: u64, pub cases: u32, pub max_steps: u32 }
// 每个用例: (base_scene, [Mutation]) → full oracle snapshot vs delta driver accumulated snapshot → exact_compare
```
- 比较函数必须 **bit-exact**（`f32::to_bits`；禁止 epsilon），这样才能捕获运算顺序/缓存平移带来的 1 ULP 差。
- 变异生成器（Step2 冻结）：SplitMix64 PRNG + 固定 10 类/变体表，每个用例 `1..=max_steps` 步；`Step2bAcceptance` 配置 64 例、最后一例强制 128 步（满足 100+ 步要求）；Step1 已落 10 例具名单步变异保持为固定回归基线。
- 失败产物：打印 seed、步骤序号、mutation 列表、首个差异 NodeId/path、两端的 rect/content/lines bits，便于复现。

**Step 1 已落 10 例变异（`src/v2_equiv.rs`）**
1. `style_width`：根容器宽度 480→420
2. `style_height`：根容器高度 320→280
3. `box_edges`：子节点 padding/border/margin 同步变化
4. `flex_row_gap`：容器切为 `display:flex; flexDirection:row; columnGap:12px`
5. `flex_column`：容器切为 `display:flex; flexDirection:column; rowGap:8px`
6. `grid_three_col`：容器切为 `display:grid; gridTemplateColumns:repeat(3,1fr); columnGap:6px`
7. `hide_child`：子节点 `display:none`
8. `text_metrics_change`：带文本节点样式字号/行高与文本宽度变化
9. `insert_child`：结构新增子节点（upsert）
10. `remove_child`：结构删除子树（remove）及 `reorder` 兄弟顺序（`orderIndex` 交换）

**随机变异生成器（Step2 冻结，唯一算法）**
1. **PRNG（SplitMix64）**：`state: u64` 初始化为 `case_seed`；`next_u64()` 精确为：
   ```rust
   state = state.wrapping_add(0x9E3779B97F4A7C15);
   let mut z = state;
   z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
   z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB);
   z ^ (z >> 31)
   ```
   `below(n) = next_u64() % (n as u64)`（n>0，无拒绝采样）；测试向量：`SplitMix64::new(0).next_u64() == 0xE220A8397B1DCDAF`，第二次 `0x6E789E6AA1B965F4`。
2. **用例流与步数**：`case_seed(i) = master_seed ^ (((i as u64) + 1).wrapping_mul(0x9E3779B97F4A7C15))`；先抽步数：`steps = if i + 1 == cases { max_steps } else { 1 + (below(max_steps as u64) as u32) }`。配置常量：`CiSmoke{cases:16, max_steps:32, master_seed:0xB18_2026_1217}`，`Step2bAcceptance{cases:64, max_steps:128, master_seed:0xB18_2026_1217}`。每步先 `kind = below(10)`，再 `variant = below(VARIANTS[kind].len())`；每步只消耗这 2 次 `next_u64()`。
3. **基础场景与 10 类变体表**：基础场景固定为 `src/v2_equiv.rs::base_scene()`；kind 0..9 依次对应 `style_width, style_height, box_edges, flex_row_gap, flex_column, grid_three_col, hide_child, text_metrics_change, insert_child, remove_child_and_reorder`；未被变体提及的字段保持基础场景/当前累计状态：
   - `style_width`：`body.width = [360, 384, 420, 456, 520, 560][variant]` px。
   - `style_height`：`body.height = [240, 280, 320, 360, 400, 440][variant]` px。
   - `box_edges`：四组 `(paddingTop, paddingRight, paddingBottom, paddingLeft, borderTopWidth, borderRightWidth, borderBottomWidth, borderLeftWidth, marginTop, marginLeft)`：`(4,4,4,4,1,1,1,1,4,4)`、`(10,8,10,8,3,2,3,2,12,6)`、`(0,2,0,2,1,1,1,1,0,0)`、`(6,6,12,6,2,1,2,1,8,4)`（px，作用于 `body/box`）。
   - `flex_row_gap`：`body/box` 置 `display:flex; flexDirection:row; alignItems:stretch; columnGap=[0,4,8,12,16,24][variant]` px。
   - `flex_column`：`body/box` 置 `display:flex; flexDirection:column; rowGap=[0,4,8,12,16,24][variant]` px。
   - `grid_three_col`：`body/box` 置 `display:grid; gridTemplateColumns:repeat(3,1fr); columnGap=[0,4,6,8,12,16][variant]` px。
   - `hide_child`：目标 `[body/box/leaf1, body/box/leaf2, body/box/leaf3][variant % 3]`；当前 `display != none` 则置 `display:none`，否则恢复 `display:block`。
   - `text_metrics_change`：`body/label` 取四组 `(fontSize, lineHeight, width, text)`：`(15,20,36,"ABD")`、`(18,24,54,"ABE")`、`(12,16,30,"ABF")`、`(20,28,48,"ABG")`；同步 `trimWidth=width`、`advances=[width/3.0; 3]`、`normalLineHeight=lineBoxHeight=lineHeight`、`lineAscent=lineHeight*0.6`、`ascent=lineAscent`、`descent=lineHeight-lineAscent`（inline[0] 与 textMetrics/fontMetrics 同步；text 替换原 3 字符）。
   - `insert_child`：四组 `(parent, width, height)`：`(body/box,80,24)`、`(body/box,48,20)`、`(body,100,30)`、`(body,64,16)`；新节点 path=`<parent>/gen_<case_idx>_<step_idx>`，`orderIndex`=当前父子女数（追加），`display:block; box-sizing:border-box; margin:0`；NodeId 由驱动器按单调分配器分配（oracle 映射 path↔id）。
   - `remove_child_and_reorder`：先按 `[body/box/leaf1, body/box/leaf2, body/box/leaf3][variant % 3]` 选目标，存在则删除（不存在则跳过删除）；再对 `body/box` 当前子女按 `(order, NodeId/path)` 排序，若 ≥2 取 `k = below(len)`、`l = (k + 1 + below(len - 1)) % len`，交换两者 `orderIndex`（此处 `below` 在上述两次抽取后继续消耗 RNG）。
4. **失败诊断**：必须输出 `master_seed, case_idx, step_idx, rng_state_before_step, kind, variant, mutation list` 与首个差异 NodeId/path、两端 rect/content/lines bits；`rng_state_before_step` 是抽取该步 `kind` 前的 `state` 值，可单步重放。验收测试：`src/v2_equiv.rs` 中 `splitmix64_known_vectors`、`mutation_generator_reproducible`、`random_equivalence_ci_smoke`（16 例）、`random_equivalence_step2b_acceptance`（64 例，含 128 步末例；可 `#[ignore]` 由 Step2b 验收门显式跑）；失败样例注入 1-bit 差异断言诊断字段。

> Step 1 骨架以当前 v1 公开语义跑通：全量 oracle `layout::run_nodes` vs 会话增量路径（`apply_delta` + `run_nodes`）逐盒/逐行 bit 全等；Step 2 只需把 `DeltaDriver::apply` 接到 v2 二进制 `kernel_step` 与累积 `OutDelta`。

## 10. 分步落地与验收

| 步骤 | 内容 | 验收 |
|---|---|---|
| **Step 1（本分支）** | `layout.rs` 按机制拆模块；lib.rs 保持会话/协议不动；设计文档落盘；等价 harness 骨架 + 10 例变异 | `cargo test` 全绿；`npm test` 不回退；wasm 重建 dist==target；`runtime-layout --all` 160/160 且 320 个输出文件与拆分前**逐字节一致**；本报告 |
| Step 2a | `input.rs` v2 二进制帧/StyleTable/CompiledStyle 编码 + JS StyleCompiler（保持 Full 帧可用） | 全量帧与 oracle 360° 对拍；160 例判定不回退 |
| Step 2b | NodeId + MutationObserver 四类失效 + NodeSlot 会话 | 随机变异对拍（含 100+ 步）；动态页行为门 PASS |
| Step 2c | 子树缓存 + 二进制 delta 输出（只发变化盒/行盒） | 对拍 bit 全等 + 缓存命中率/内核段耗时；chrome.lock A/B vs B0 |
| Step 2d（Stage J/R 已落地） | 删除旧 JSON ABI/DeltaRequest/ordered_nodes_owned/全树签名；JS/wasm 切换 v2；保留 Full 帧自愈 | conformance 160/160、dynamic 门全绿、性能验收（deck/battle 内核段 A/B） |

**回退口径**：Step 1 按分支 revert；Step 2 协议切换前保留 JS 侧 v2 开关（默认走全量帧自愈；异常返回 `resync_needed` 自动 Full 重算），验证通过后删开关与旧协议。

## 11. Step2 前设计冻结补遗总表与性能侧对齐（QA 5 项）

### 11.1 QA 5 项唯一口径与验收落点
| # | 风险/议题 | 唯一推荐定义（详见） | 字节级格式/位表落点 | 验收用例落点（Step2 计划） |
|---|---|---|---|---|
| 1 | BoxDelta 必发/省略矛盾 | `changed_boxes` 固定 `node_id varint + flags u8 + rect[4] + content[4]`；rect/content 永远必发不省略；Full 含全部 live、Delta 仅变化；NodeId 升序；删除 `order` 标志 | §7 输出帧（33B+varint id；flags bit0/bit1）；LineDelta 固定字段与 `lines_rev` | `layout-kernel/tests/v2_protocol_freeze.rs`：定长解析/Full-Delta 集合/清行/排序/截断；`v2_equiv.rs` 累积快照比较 |
| 2 | changed_mask 位定义缺失 | `changed_mask: u16` 10 位表（`STYLE_ALL=0x03FF`）；内核从旧/新 `CompiledStyle` 权威计算，不入 SetStyle wire | §4 位表；`SetStyle{node_id varint, style_id varint}` 不变 | `v2_protocol_freeze.rs`：逐字段 toggle↔位、旧/新 diff、保留位、paint-only 忽略、继承/容器传播 |
| 3 | Full 帧 ID 空间冲突 | JS 独占 NodeId（`1..=0xFFFFFFFE`）；Full 保留同 `tree_key`/live NodeId 与 `id_high_water`；只接受旧 live ∪ `>high_water`；墓碑/未分配 `<=high_water` 报错；Reset 唯一 op 且下一帧 Full；warm 独立 tree_key；废除 Op 0x0C | §3 ID 生命周期、§7 Full 校验与 `Reset`/`0x0C RESERVED` | `v2_protocol_freeze.rs`：fresh/sparse、resync 保留与墓碑拒绝、低 ID 新节点拒绝、Reset 顺序、warm 隔离、重复/孤儿/环 |
| 4 | float_env 变长键语义 | 相对内容盒原点、`side`+4×bits；过滤 `bottom_rel<=0`；NaN/Inf 或 >64 → UNUSABLE；排序去重；规范字节与 TemplateKey 共用 | §6 规范字节（`count varint` + 17B/项，空 `0x00`） | `v2_protocol_freeze.rs`：排序无关/重复折叠/平移键等价/边界/超限/非有限；`v2_equiv.rs` 浮动变异+缓存命中；#148 类 conformance |
| 5 | 变异生成器算法未定 | SplitMix64 固定常量与向量；`case_seed(i)`/步数规则（末例=max_steps）；`kind=below(10)`、`variant=below(len)` 查固定变体表；诊断含 `rng_state_before_step` | §9 算法（非 wire）；PRNG 测试向量 `0xE220A8397B1DCDAF`/`0x6E789E6AA1B965F4` | `v2_equiv.rs`：`splitmix64_known_vectors`、`mutation_generator_reproducible`、`random_equivalence_ci_smoke`（16 例≤32 步）、`random_equivalence_step2b_acceptance`（64 例，末例 128 步）；`tools/runtime-layout.mjs --all` |

### 11.2 与性能侧设计对齐（`.team/work/perf/B18-kernel-v2-perf-design.md` 13:10 版）
- **I1**：Step2 新建 `src/layout/wasm-kernel.js` 作为唯一二进制 ABI/FrameId/resync/计时与 `__typoraKernelV2Probe` 收集层；`boot.js:328–357` 仅薄调用；§2/§7/§8 中 `wasm-kernel.js` 按新建模块理解。
- **I5/I8/I9/I14**：采用内核跨会话 `TemplateCache`（不采用 JS WarmSeed blob）；输入头 flags `0x01=FRAME_WARM_TEMPLATE`、`0x02=FRAME_DISABLE_TEMPLATE`、`0x04=FRAME_TYPED_STYLE`（C6）；Op `0x0D TemplateMark{node_id varint, template_id varint}`，warm Full 帧带 trailing template_marks 段；`0x0E` 保留；TemplateKey 的全字节/逐 bit 比较与 `constraintKey` 字段：`containing_width_bits, containing_height_bits, forced_w_bits?, forced_h_bits?, font_bits, root_font_bits, viewport_gen, container_size_bits?, float_env 规范字节, grid_track_bits?, engine_rev, font_metrics_rev, style_schema_rev`（u32；其中 `viewport_gen` 按 §11.4 纳入）；LRU 上限 512 条/2MB；输出 stats 已列 `template_*`。
- **Step2c C3 补遗（TemplateCache）**：warm/live 模式由该 `tree_key` 首帧 flags 决定，同 key 混用 → `protocol_error=2`；warm Full 末尾带 `template_marks: count varint + count×{node_id varint, template_id varint}`；`Op 0x0D TemplateMark` 仅 warm 帧合法（重复标同一 node / 同帧重复 template_id / 未知 node 均 `status=2`）；`0x0C/0x0E`/未知 op 仍 `protocol_error=2`。全局 `TemplateCache` 512 条 / 2 MiB LRU，`TemplateKey = structureCanonicalBytes + constraintKey` 逐字节比较（digest 仅索引）；warm 只写、live 只查、`FRAME_DISABLE_TEMPLATE`/`__typoraDisableTemplateCache` 不查不写且不删旧条目；输出 `template_hits/misses/entries/bytes` 为真实统计（Reset 保留全局条目）。
- **Step2c C1 补遗（metrics_rev）**：`TextBundle` 末尾追加 bundle-level `metrics_rev: u32 LE`（位于 `font_metrics` 之后；空/无 metrics bundle 也写当前 metricsRev）；`VERSION=2` 与帧/op 结构不变；同 `text_id` 重复 `UpsertText` 若 `metrics_rev` 不同按 `protocol_error=2`；JS `TextRegistry` 为全局内容寻址（含 metricsRev）并由 `wasm-kernel.js` 复用。
- **Step2c C5 补遗（失效闭环）**：`measure.invalidateFontMetrics`/`measure.clear()` → `onMetricsRevChange` 同步 `TextRegistry.setMetricsRev`（清旧 revision preload、旧 preload 拒绝 `stale-metrics-rev`）、`TreeMutationObserver.bumpMetricsRev`（批属性真实值）、置 fullRemeasure；下一布局帧由 boot 触发、`rust-backend.js` 消费一次 fullRemeasure，以**同 `tree_key`/同 live NodeId**发 `FrameKind::Full`（`kernel.layout` 全量 entries，**不发送 Reset、不计 resync**），`build_session_from_full` 保留 `id_high_water`、清该会话 NodeSlot/subtree cache、保留全局 `TemplateCache`；旧模板因 `font_metrics_rev` 失配必 miss 并重算。P3 `fonts-not-ready` pending 在 fonts ready + revision 稳定后由 adapter 重放。trace 条目在计划内 Full 重测时带 `fullRemeasure:true`（仅此场景，不改既有 reset/delta 字段）；运行期功能门见 `tools/template-gate.mjs`（只占 `.team/slots`，不占 `.team/chrome.lock`；输出 `out/template-gate/report.json`）。
- **Step2c C6 补遗（typed `CompiledStyle` + `font_metrics_id`）**：帧 flags bit2 `0x04=FRAME_TYPED_STYLE` 时该帧所有 `StyleRecord` 使用 typed 格式（legacy 帧仍为 key/value 字符串表；同一帧禁止混用，混用/字节不符按 `protocol_error=2`）：`marker u8=0xFF, schema_rev u8=2, font_metrics_id u32 LE, known_count varint, [field_index varint asc + TaggedValue]..., extra_count varint, [key str + TaggedValue]...`；`Field` 枚举按 Rust `CompiledStyle` 90 键表顺序（未知键保留 extra，不允许 extra 复用已知键名）；`TaggedValue` 沿用 0=null/1=str/2=f64le/3=bool。`font_metrics_id = FNV-1a32(canonical FontSignature key bytes)`（空 key 保留 0）；Rust 解码由 style 字段重算 `FontSignature.key` 校验，非默认样式 `0` 或不匹配 → `protocol_error=2`；`fontSignatureOf` 新增 `hash32`（不改既有字段名）；JS 回退开关 `__typoraDisableTypedCompiledStyle=true` 退回 legacy StyleRecord；`style_schema_rev` 递增为 `2`（TemplateCache 约束键，旧模板条目失配）；`changed_mask` 位表不变（字体字段/`font_metrics_id` 变化 `STYLE_FONT`，`lineHeight` 变化 `STYLE_FONT` 但不改 `font_metrics_id`，paint-only=0）。
- **I7/I16/I17**：`TextMetricsRecord` 按已确认接口冻结（f32 原始 bits；`opt_mask` 按 v1 出现语义见 §11.4；`advances` varint count+f32[]；`width/ascent/descent/strutAscent/normalLineHeight?/naturalLineHeight?/xHeight/lineAscent/lineBoxHeight?/trimWidth?/firstLine?` + `FontMetricsRecord`）；`metricsRev` 与 `fontMetricsRev` 同计数器；TextId 为 JS 内容寻址分配的不透明 u32；`TextBatch.begin/prefetch/finalize` 两阶段钩子预留，`TextRegistry.preload(entries)` 接口冻结（实现按 Chief 挂起）；`text_offset` 与 LineBox `start/end` 单位见 §11.4。
- **I11**：过渡开关 `__typoraKernelV2`（默认关；A2=true）/ `__typoraDisableKernelV2`（true 强制 v1，优先级更高；Step2d 后 A1=true）；预热/模板开关 `__typoraDisablePrewarm`/`__typoraDisableTemplateCache`；status=1/2 由 `wasm-kernel.js` 用同 tree_key/NodeId 发 Full 自愈（§7），保留上一帧不黑屏；**单帧最多自动重试 1 次，连续/重复 protocol_error 且 v1 可用则回退 v1 并记录**（可按开关控制）。
- **I10/I12/I13/I15**：输出 `changed_boxes/changed_lines/removed_ids/full_snapshot` 契约与 JS 应用语义按 §7 固定；stats 字段只增不改；随机变异 `Step2bAcceptance` 64 例含 128 步满足 100+ 步；其余 I4/I6 映射与 §4/§7 一致（Style 无需 wire mask），无新增分歧。
- **I2/I3（待确认标注，随 Step2a/Step2b 编码层确认）**：I2 分步节奏与 I3 `TreeMutationObserver` 同步写漏斗语义（compat 级同步漏斗、非仅浏览器 MO；覆盖清单 `appendChild/insertBefore/removeChild/setTextContent/setAttribute/style.setProperty/classList` 等写入路径；`takeInvalidations()`/pending 计数；记录聚合上限 overflow → Full 自愈）待确认；与 I4/I6/I10/I12/I13/I15 合为剩余八项待确认（I2/I3/I4/I6/I10/I12/I13/I15），不影响 §11.1 五项已冻结口径。

### 11.3 输出字节预算分歧 Chief 裁决（已冻结：保持固定必发）
- **Chief 裁决（已冻结，保持固定必发）**：`BoxDelta` 固定必发 `node_id varint + flags u8 + rect[4] f32 + content[4] f32`，**永不按 flags 省略**；`flags` bit0=`RECT_CHANGED`、bit1=`CONTENT_CHANGED`，bits2..7 保留必须为 0。
  - **理由**：按位省略对新节点无理论节省（新节点 rect/content 均必发），且省略会引入解码歧义。
  - **与 I10 / 性能设计 §2.2 的对应关系**：对应 §11.2 **I10** 的输出契约与性能设计 §2.2 的「输出 ≤10KB」目标基线（非协议硬约束）。deck 308 新节点仅 `changed_boxes` 即 308×(34–35B)=10,472–10,780B ≈10.2–10.5KiB（另加 `changed_lines`/stats）属预期；性能侧按原型实测数据校准 §2.2 目标，**不静默放宽、不改协议语义**；确需压缩时另案帧压缩，不在本单扩散。

### 11.4 性能侧 14:24 编码备注确认（布局官 14:37 定稿）
- **Option 存在性（v1 JSON 原始出现语义，不做统一 0→absent 粗化）**：`normalLineHeight`、`naturalLineHeight`、`primaryNormalLineHeight`、`primaryLineAscent` 仅在 v1 JSON truthy（非 0/非 undefined）时出现，0/缺省即 absent；`FontMetricsRecord.primaryLineAscent` 仅在 `primaryNormalLineHeight` 存在时伴随出现（opt_mask bit2 与 bit1 同置，取 `primary.lineAscent`）；`line_ascent`、`line_box_height`、`strut_ascent` 作为必选 f32 承载（缺省写 0.0）；`trimWidth` 在 v1 `InlineEntry::Text` **始终写出**（含 whitespace 的 `trimWidth: 0`），`opt_mask bit0` 恒置 1，不得按 truthy 省略；`node.textMetrics` v1 仅消费 `width/ascent/descent/normalLineHeight/xHeight/strutAscent/lineAscent/lineBoxHeight`，其余可按 absent 编码。
- **偏移单位**：v2 `text_offset` 与输出 `LineBox.start/end` 统一沿用 v1 的 **UTF-16 code-unit 索引**；`advances[]` 保持按 **Unicode scalar（`chars()`）顺序**（长度=Unicode scalar 数）；编码器维护 scalar→UTF-16 索引映射，非 BMP/emoji 文本必须加入 bit-exact 验收，不得静默改为 UTF-8 byte 偏移。
- **`constraintKey.viewport_gen`**：**纳入** `viewport_gen: u32`。与 §6 CacheKey 对齐并防固定定位/视口相关路径/容器查询等任何依赖视口代际的模板跨代命中；warm 与 live 同页面共享同一 `viewport_gen`，视口 resize/DPR 变更导致 gen 递增即失配重算（宁可多 miss，不误命中）。
## 附录 A：Step 1 模块拆分清单（`layout-kernel/src/layout/`）

| 文件 | 行数 | 机制 |
|---|---|---|
| `mod.rs` | 520 | 模块声明、核心类型（Edges/CachedLength/StyleLengths/StyleText/Engine/GridInfo/Laid/Forced）、`run/run_nodes` 入口 |
| `engine.rs` | 279 | 样式/长度访问器（style_of/raw/length_key/resolved_px_key/font_size_of）、记录 record、边距/内边距/边框边计算 |
| `box_model.rs` | 356 | `layout_box` 盒模型/尺寸夹取/分派、`escaping_top`、`is_bfc_root`、`is_flex_or_grid_item` |
| `block.rs` | 307 | `block_fill`、`FloatBox`/`float_line_insets`、行内测试模块 |
| `inline.rs` | 823 | 行内项类型、`inline_text_item/inline_element_item/first_text_item/push_text_units/inline_fill`、`has_inline_content` |
| `text.rs` | 182 | 断行规则（CJK/避头尾/`push_unit`）、`strut_of/first_line_strut/line_height_of` |
| `flex.rs` | 647 | `flex_content_min_width/flex_min_main/clamp_main_size` + `flex_layout` |
| `grid.rs` | 1123 | 轨道/区域解析、命名线、subgrid、`grid_layout/place_grid`、`is_grid_container` |
| `table.rs` | 540 | `TCell/TableGrid` + 全部 `table_*` |
| `multicol.rs` | 236 | `multicol_params/multicol_layout` |
| `positioning.rs` | 107 | `layout_absolute/shift_subtree` |
| `intrinsic.rs` | 158 | `intrinsic_width/intrinsic_chrome/anonymous_text_width` |

**等价 harness 骨架**：`layout-kernel/src/v2_equiv.rs`（277 行，`#[cfg(test)]`，不进入 wasm）——`FullOracle`（`ordered` + `layout::run_nodes`）vs `DeltaDriver`（`apply_delta` + `run_nodes`），10 例变异（`ALL_MUTATIONS`）+ bit-exact `assert_equivalent`。
> 原 `layout.rs`（5159 行）删除；`lib.rs` 仅加 `#[cfg(test)] mod v2_equiv;` 一行，wasm 会话/协议代码原样未动。
