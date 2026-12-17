# Layout Kernel v2 协议与架构设计（B18，Step 1）

> 状态：**设计稿 + 模块拆分首步已落盘**；本分支（`fix/kernel-v2-modules`）**不改协议、不改默认行为**。
> 目标基线：`origin/main` @ `1494d8b`（含 Gate1 JS 侧 scoped 增量）；本单只动 `layout-kernel/*`，不碰 `boot.js/scene.js/wasm-kernel.js`。
> 决策依据：用户裁决（2026-12-17 11:35，`.team/sprint.md`「B18」节）——项目未上线，不留历史包袱；性能/增量 45 与可维护性 55 两项短板一次改干净。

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
- 内核 Session：`Vec<NodeSlot>` 或 `slotmap`（下标=NodeId，空闲表仅在 `Reset` 清空；不扫码回收）。`NodeSlot` 持有 `parent: Option<NodeId>`、`children: Vec<NodeId>`（有序）、`style_id: StyleId`、`text`、`metrics`、`dirty: u8`、`cache: Option<CacheRef>`、`last_box: Option<BoxRec>`、`last_lines_rev: u32`。
- 根节点 `NodeId` 由 JS 首次全量帧指定；`root_ids: Vec<NodeId>`（支持视口外游离根）。
- 路径字符串仅保留在 **oracle/调试** 层（现有 `layout::run_nodes` 与 `Box0.path`），v2 输出与缓存键不再使用路径；NodeId 与旧 path 的映射由 JS 侧调试/测试层维护。

**ID 生命周期约束**
- `RemoveSubtree(id)` 将整棵子树槽位置墓碑（id 不复用）；并发/重复事件按 `(node_id, rev)` 幂等。
- 全量快照帧（`FrameKind::Full`，加载/自愈）清空 Session 并重建 ID 表；之后增量帧沿用同一 ID 空间。

## 4. 失效标记与传播（四类源头，JS 侧 MutationObserver 产出）

**唯一变更入口**：compat 的树 API（`appendChild/insertBefore/removeChild/setTextContent/setAttribute/style.setProperty/classList`）在写入前已做 dirty 标记；v2 在此统一挂 `TreeMutationObserver`，把变更聚合成 `InvalidationRecord`（不是每帧全树签名遍历）：

| 源头类 | 触发 | 记录 | 传播规则 |
|---|---|---|---|
| `Text` | `textContent`/文本节点写入、文本内容/字符步进变化 | `{kind:Text, node_id, text_id/rev}` | 影响自身行盒与最近 inline 格式化上下文；向上标记 inline/block 容器内容尺寸，直到 BFC/flex/grid item 边界 |
| `Style` | 内联样式/class/属性选择器导致计算样式变化、动画值叠加 | `{kind:Style, node_id, style_id, changed_mask}` | 自节点 + 受影响后代（继承属性如 font/color/line-height；非继承只自身）。内核用 `changed_mask` 判断是否触及继承/布局属性，未触及布局的只标 paint 层（内核忽略） |
| `Structure` | 节点插入/删除/移动、display:none 切换、order 变化 | `{kind:Structure, parent_id, child_id(s), op}` | 父容器 + 祖先格式化上下文；被删子树从缓存与快照中清除；移动=旧父+新父 |
| `Viewport` | 视口 resize/DPR/容器查询尺寸变化 | `{kind:Viewport, width, height, dpr}` | 全局根失效（container query 命中的祖先子树按容器尺寸键失效）；v2 仍保留全局 generation |

**内核脏位**（`NodeSlot.dirty: u8`）：`DIRTY_TEXT=1`、`DIRTY_STYLE=2`、`DIRTY_STRUCTURE=4`、`DIRTY_VIEWPORT=8`。合帧时每个源头记录只置对应脏位并记录 `rev`；传播按 `parent` 向上合并到最近缓存边界（BFC/flex/grid/table/inline-root/绝对定位包含块）。若传播到根（视口/根样式变化），整树重排但**仍复用未失效子树缓存**。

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
    pub float_env: Vec<FloatConstraint>, // 约束浮动排除：[left,top,bottom,x,w] 全 bits；空 Vec 表示无
    pub grid_track_bits: Option<GridConstraintKey>, // subgrid/父轨约束
    pub container_size_bits: Option<[u32; 2]>,
}
pub struct FloatConstraint { pub left: bool, pub top: u32, pub bottom: u32, pub x: u32, pub w: u32 }
```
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
    root_count: varint; root_ids: [u32]
    style_table_count: varint; styles: [CompiledStyle 二进制定长/变长编码]
    expr/track/name 子表...
    texts: count + entries(text_len, utf8, metrics?)
    nodes: count + [NodeRecord{node_id, parent_id? (0xFFFFFFFF=root), order, style_id, text_ref, tag_id, flags, first_line_ref, intrinsic, col_span,row_span,transform_cb}]
  if Delta:
    ops_count: varint
    ops:
      Op 0x01 SetViewport {w f32,h f32,dpr f32}
      Op 0x02 InsertNode {node_id, parent_id, order, style_id, tag_id, flags, text_ref? ...}（含整子树按 preorder 依次 Insert）
      Op 0x03 RemoveSubtree {node_id}
      Op 0x04 MoveNode {node_id, new_parent, new_order}
      Op 0x05 SetStyle {node_id, style_id}
      Op 0x06 SetText {node_id, text_ref, metrics?}  // 文本/度量可单独 intern
      Op 0x07 SetChildrenOrder {parent_id, count, child_ids...}
      Op 0x08 Invalidate {kind u8, node_id?}         // 显式失效标记
      Op 0x09 UpsertStyle {style_id, CompiledStyle}
      Op 0x0A UpsertText {text_id, bytes, metrics}
      Op 0x0B Reset {}
      Op 0x0C FullResync { ...完整 Full 负载... }     // 自愈：JS 检测版本/ID 不一致时触发
```
节点记录不携带 `path`；标签用 `TagId` intern（内置常见 tag 枚举 + 自定义字符串表）；`style/line-height/measure` 分离（measure 属于文本/字体度量，变化走 `SetText` 或 `UpsertText`）。

**输出帧（`result_ptr()` 指向同一缓冲）**
```
Header: magic "LKO2" | version u16=2 | status u8 (0=ok,1=resync_needed,2=protocol_error) | frame_id u32 | flags u8 (bit0=full_snapshot)
stats: cache_hits varint, cache_misses varint, invalidated_nodes varint, reflow_nodes varint
if full_snapshot:
  box_count + all BoxDelta; line_count + all LineDelta
else:
  removed_ids: count + [u32]
  changed_boxes: count + [ BoxDelta { node_id u32, change_flags u8 (rect/content/order), rect[4] f32 (按 flags 省略?), content[4] f32 } ]
  changed_lines: count + [ LineDelta { node_id u32, lines_rev u32, count, [LineBox{start,end:varint; x,width,baseline:f32}] } ]
```
- `BoxDelta` 只对与上一帧快照 `last_box[NodeId]` 有差异（rect/content 任一 bit 不同）的节点输出；同时回传 `changed_lines` 仅覆盖行盒内容/几何变化的节点；无变化节点零输出。
- 顺序：按 `NodeId` 升序 / preorder 稳定排序，便于 JS 侧顺序回写与差分校验。
- 错误/自愈：内核返回 `status=1(resync_needed)` 时 JS 立即发 `Full` 帧重建 Session/缓存；不清空渲染（上一帧盒保留）。

**ABI 变更（Step 2 落地）**
- 保留 `alloc(len) / result_ptr()`；删除 `layout_len / layout_session_len / layout_delta_len`；新增 `kernel_step(ptr,len) -> usize`（或 `kernel_step_len` 命名，与 JS 同步）。
- `wasm-kernel.js` 负责 Uint8Array 编码/解码、FrameId、StyleTable/NodeId 缓存、Resync；本步不动。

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
| `wasm-kernel.js` JSON.stringify/parse | `src/layout/wasm-kernel.js`（本步不动） | 二进制编解码 + Frame/Resync |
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
pub struct EquivalenceHarness { pub seed: u64, pub steps: usize }
// 每个用例: (base_scene, [Mutation]) → full oracle snapshot vs delta driver accumulated snapshot → exact_compare
```
- 比较函数必须 **bit-exact**（`f32::to_bits`；禁止 epsilon），这样才能捕获运算顺序/缓存平移带来的 1 ULP 差。
- 变异生成器（确定性 seed，PCG/xorshift64）：每个用例 1..N 步；支持任意组合（本步落 10 例单步/小序列，后续扩到随机 100+ 步与随机样式/文本）。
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

> Step 1 骨架以当前 v1 公开语义跑通：全量 oracle `layout::run_nodes` vs 会话增量路径（`apply_delta` + `run_nodes`）逐盒/逐行 bit 全等；Step 2 只需把 `DeltaDriver::apply` 接到 v2 二进制 `kernel_step` 与累积 `OutDelta`。

## 10. 分步落地与验收

| 步骤 | 内容 | 验收 |
|---|---|---|
| **Step 1（本分支）** | `layout.rs` 按机制拆模块；lib.rs 保持会话/协议不动；设计文档落盘；等价 harness 骨架 + 10 例变异 | `cargo test` 全绿；`npm test` 不回退；wasm 重建 dist==target；`runtime-layout --all` 160/160 且 320 个输出文件与拆分前**逐字节一致**；本报告 |
| Step 2a | `input.rs` v2 二进制帧/StyleTable/CompiledStyle 编码 + JS StyleCompiler（保持 Full 帧可用） | 全量帧与 oracle 360° 对拍；160 例判定不回退 |
| Step 2b | NodeId + MutationObserver 四类失效 + NodeSlot 会话 | 随机变异对拍（含 100+ 步）；动态页行为门 PASS |
| Step 2c | 子树缓存 + 二进制 delta 输出（只发变化盒/行盒） | 对拍 bit 全等 + 缓存命中率/内核段耗时；chrome.lock A/B vs B0 |
| Step 2d | 删除旧 JSON ABI/DeltaRequest/ordered_nodes_owned/全树签名；JS/wasm 切换 v2；保留 Full 帧自愈 | conformance 160/160、dynamic 门全绿、性能验收（deck/battle 内核段 A/B） |

**回退口径**：Step 1 按分支 revert；Step 2 协议切换前保留 JS 侧 v2 开关（默认走全量帧自愈；异常返回 `resync_needed` 自动 Full 重算），验证通过后删开关与旧协议。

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
