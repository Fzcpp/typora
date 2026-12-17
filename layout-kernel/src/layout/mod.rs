//! 布局内核：按机制拆分的模块化实现（B18 v2 拆分 Step 1，行为与拆分前逐盒一致）。
//!
//! 入口：`layout_box`（`box_model.rs`）负责盒模型与按 display 分派；各机制拆到
//! `block/inline/text/flex/grid/table/multicol/positioning/intrinsic` 子模块。
//! 本文件保留核心类型、`Engine` 会话基座与 `run/run_nodes` 入口。
//! v2 协议设计见 `layout-kernel/docs/v2-protocol.md`。

use serde_json::Value;
use std::collections::HashMap;

use crate::input::{Box0, FirstLineText, InlineEntry, LineBox, Node, Request, Response};
use crate::style;

mod block;
mod box_model;
mod cache;
mod engine;
mod flex;
mod grid;
mod inline;
mod intrinsic;
mod multicol;
mod positioning;
mod table;
mod text;

pub use cache::{CachedSubtree, LayoutCache};

#[derive(Clone, Copy, Default)]
struct Edges {
    top: f32,
    right: f32,
    bottom: f32,
    left: f32,
}

impl Edges {
    fn horizontal(&self) -> f32 { self.left + self.right }
    fn vertical(&self) -> f32 { self.top + self.bottom }
}


/// collapse 模型下边框居中于格线：一个格子在水平方向实际占的边框宽是左右半边之和。
fn effective_border_h(border: &Edges, collapse: bool) -> f32 {
    if collapse {
        (border.left + border.right) / 2.0
    } else {
        border.left + border.right
    }
}

fn effective_border_v(border: &Edges, collapse: bool) -> f32 {
    if collapse {
        (border.top + border.bottom) / 2.0
    } else {
        border.top + border.bottom
    }
}

fn collapse(first: f32, second: f32) -> f32 {
    let positive = first.max(0.0).max(second.max(0.0));
    let negative = first.min(0.0).min(second.min(0.0));
    positive + negative
}

fn clamp_to(value: f32, min: Option<f32>, max: Option<f32>) -> f32 {
    let mut out = value;
    if let Some(limit) = max { if out > limit { out = limit; } }
    if let Some(limit) = min { if out < limit { out = limit; } }
    out
}

#[derive(Clone, Copy)]
enum CachedLength {
    /// 复杂表达式：运行时再解。
    Dynamic,
    /// 已解析；None 表示 auto/none/normal/空等无长度值。
    Known(Option<f32>),
    /// 纯百分比 / em / rem：只缓存系数，运行时乘 basis/font/16。
    Percent(f32),
    Em(f32),
    Rem(f32),
    Ch(f32),
}

fn cached_length(raw: &str) -> CachedLength {
    if raw.is_empty() || raw == "auto" || raw == "none" || raw == "normal" {
        return CachedLength::Known(None);
    }
    if let Some(number) = raw.strip_suffix('%') {
        return match number.trim().parse::<f32>() {
            Ok(value) => CachedLength::Percent(value),
            Err(_) => CachedLength::Dynamic,
        };
    }
    // 与 style::resolved_single 的判定顺序一致：rem 必须先于 em。
    if let Some(number) = raw.strip_suffix("rem") {
        return match number.trim().parse::<f32>() {
            Ok(value) => CachedLength::Rem(value),
            Err(_) => CachedLength::Dynamic,
        };
    }
    if let Some(number) = raw.strip_suffix("ch") {
        return match number.trim().parse::<f32>() {
            Ok(value) => CachedLength::Ch(value),
            Err(_) => CachedLength::Dynamic,
        };
    }
    if let Some(number) = raw.strip_suffix("em") {
        return match number.trim().parse::<f32>() {
            Ok(value) => CachedLength::Em(value),
            Err(_) => CachedLength::Dynamic,
        };
    }
    if raw.contains('%') || raw.contains("em") || style::contains_ch_unit(raw) {
        CachedLength::Dynamic
    } else {
        CachedLength::Known(style::resolved(raw, 0.0, 0.0, 0.0))
    }
}

#[derive(Clone, Copy)]
enum LineHeightKind {
    Normal,
    Factor(f32),
    Absolute(f32),
    Dynamic,
}

fn line_height_kind(raw: &str) -> LineHeightKind {
    if raw.is_empty() || raw == "normal" {
        return LineHeightKind::Normal;
    }
    if let Ok(factor) = raw.parse::<f32>() {
        if factor > 0.0 && factor < 4.0 {
            return LineHeightKind::Factor(factor);
        }
    }
    match cached_length(raw) {
        // line-height: 0 is a real zero-height line box, not a missing value.
        CachedLength::Known(Some(value)) => LineHeightKind::Absolute(value),
        CachedLength::Known(None) => LineHeightKind::Dynamic,
        _ => LineHeightKind::Dynamic,
    }
}

struct StyleLengths {
    line_height: CachedLength,
    line_height_kind: LineHeightKind,
    width: CachedLength,
    height: CachedLength,
    min_width: CachedLength,
    min_height: CachedLength,
    max_width: CachedLength,
    max_height: CachedLength,
    top: CachedLength,
    right: CachedLength,
    bottom: CachedLength,
    left: CachedLength,
    column_width: CachedLength,
    column_gap: CachedLength,
    row_gap: CachedLength,
    flex_basis: CachedLength,
    flex_grow: CachedLength,
    flex_shrink: CachedLength,
    order: CachedLength,
    text_indent: CachedLength,
}

impl StyleLengths {
    fn new(text: &StyleText<'_>) -> Self {
        Self {
            line_height: cached_length(text.line_height),
            line_height_kind: line_height_kind(text.line_height),
            width: cached_length(text.width),
            height: cached_length(text.height),
            min_width: cached_length(text.min_width),
            min_height: cached_length(text.min_height),
            max_width: cached_length(text.max_width),
            max_height: cached_length(text.max_height),
            top: cached_length(text.top),
            right: cached_length(text.right),
            bottom: cached_length(text.bottom),
            left: cached_length(text.left),
            column_width: cached_length(text.column_width),
            column_gap: cached_length(text.column_gap),
            row_gap: cached_length(text.row_gap),
            flex_basis: cached_length(text.flex_basis),
            flex_grow: cached_length(text.flex_grow),
            flex_shrink: cached_length(text.flex_shrink),
            order: cached_length(text.order),
            text_indent: cached_length(text.text_indent),
        }
    }
}
/// 每个节点一次性缓存的布局热样式原文。布局一趟会反复读同一批键（payload 9 约 9.5 万次读 / 306 节点），
/// 缓存后每个热键每节点只查一次 serde_json Map；未列出的键仍走 style::text_of 兜底。
struct StyleText<'a> {
    line_height: &'a str,
    box_sizing: &'a str,
    width: &'a str,
    height: &'a str,
    min_width: &'a str,
    min_height: &'a str,
    max_width: &'a str,
    max_height: &'a str,
    margin_left: &'a str,
    margin_right: &'a str,
    margin_top: &'a str,
    margin_bottom: &'a str,
    container_type: &'a str,
    aspect_ratio: &'a str,
    webkit_line_clamp: &'a str,
    overflow: &'a str,
    float: &'a str,
    white_space: &'a str,
    direction: &'a str,
    text_align: &'a str,
    text_indent: &'a str,
    column_width: &'a str,
    columns: &'a str,
    column_count: &'a str,
    column_gap: &'a str,
    row_gap: &'a str,
    justify_content: &'a str,
    justify_items: &'a str,
    align_items: &'a str,
    align_self: &'a str,
    align_content: &'a str,
    justify_self: &'a str,
    flex_direction: &'a str,
    flex_wrap: &'a str,
    flex_grow: &'a str,
    flex_shrink: &'a str,
    flex_basis: &'a str,
    order: &'a str,
    grid_template_columns: &'a str,
    grid_template_rows: &'a str,
    grid_template_areas: &'a str,
    grid_auto_flow: &'a str,
    grid_auto_rows: &'a str,
    grid_auto_columns: &'a str,
    top: &'a str,
    right: &'a str,
    bottom: &'a str,
    left: &'a str,
}

impl<'a> StyleText<'a> {
    fn new(style: &'a Value) -> Self {
        Self {
            line_height: style::text_of(style, "lineHeight"),
            box_sizing: style::text_of(style, "boxSizing"),
            width: style::text_of(style, "width"),
            height: style::text_of(style, "height"),
            min_width: style::text_of(style, "minWidth"),
            min_height: style::text_of(style, "minHeight"),
            max_width: style::text_of(style, "maxWidth"),
            max_height: style::text_of(style, "maxHeight"),
            margin_left: style::text_of(style, "marginLeft"),
            margin_right: style::text_of(style, "marginRight"),
            margin_top: style::text_of(style, "marginTop"),
            margin_bottom: style::text_of(style, "marginBottom"),
            container_type: style::text_of(style, "containerType"),
            aspect_ratio: style::text_of(style, "aspectRatio"),
            webkit_line_clamp: style::text_of(style, "webkitLineClamp"),
            overflow: style::text_of(style, "overflow"),
            float: style::text_of(style, "float"),
            white_space: style::text_of(style, "whiteSpace"),
            direction: style::text_of(style, "direction"),
            text_align: style::text_of(style, "textAlign"),
            text_indent: style::text_of(style, "textIndent"),
            column_width: style::text_of(style, "columnWidth"),
            columns: style::text_of(style, "columns"),
            column_count: style::text_of(style, "columnCount"),
            column_gap: style::text_of(style, "columnGap"),
            row_gap: style::text_of(style, "rowGap"),
            justify_content: style::text_of(style, "justifyContent"),
            justify_items: style::text_of(style, "justifyItems"),
            align_items: style::text_of(style, "alignItems"),
            align_self: style::text_of(style, "alignSelf"),
            align_content: style::text_of(style, "alignContent"),
            justify_self: style::text_of(style, "justifySelf"),
            flex_direction: style::text_of(style, "flexDirection"),
            flex_wrap: style::text_of(style, "flexWrap"),
            flex_grow: style::text_of(style, "flexGrow"),
            flex_shrink: style::text_of(style, "flexShrink"),
            flex_basis: style::text_of(style, "flexBasis"),
            order: style::text_of(style, "order"),
            grid_template_columns: style::text_of(style, "gridTemplateColumns"),
            grid_template_rows: style::text_of(style, "gridTemplateRows"),
            grid_template_areas: style::text_of(style, "gridTemplateAreas"),
            grid_auto_flow: style::text_of(style, "gridAutoFlow"),
            grid_auto_rows: style::text_of(style, "gridAutoRows"),
            grid_auto_columns: style::text_of(style, "gridAutoColumns"),
            top: style::text_of(style, "top"),
            right: style::text_of(style, "right"),
            bottom: style::text_of(style, "bottom"),
            left: style::text_of(style, "left"),
        }
    }
}
fn cached_edge_px(style_value: &Value, keys: [&str; 4]) -> [Option<f32>; 4] {
    keys.map(|key| {
        let raw = style::text_of(style_value, key);
        if raw.is_empty() {
            return Some(0.0);
        }
        if raw.contains('%') || raw.contains("em") || style::contains_ch_unit(raw) {
            return None;
        }
        Some(style::resolved(raw, 0.0, 0.0, style::ch_width(style_value)).unwrap_or(0.0))
    })
}

fn resolve_edges(cached: &[Option<f32>; 4], style_value: &Value, keys: [&str; 4], basis: f32, font: f32) -> Edges {
    let side = |index: usize| {
        cached[index].unwrap_or_else(|| style::resolved_px(style_value, keys[index], basis, font))
    };
    Edges { top: side(0), right: side(1), bottom: side(2), left: side(3) }
}

struct Engine<'a> {
    nodes: &'a [Node],
    children: HashMap<Option<&'a str>, Vec<usize>>,
    /// path → 节点下标：inline 序列用 path 指回子盒。
    path_index: HashMap<&'a str, usize>,
    /// 每趟布局都会反复读的静态样式：display/position/fontSize 只解析一次。
    displays: Vec<&'a str>,
    positions: Vec<&'a str>,
    font_sizes: Vec<Option<f32>>,
    display_none: Vec<bool>,
    out_of_flow: Vec<bool>,
    /// transform 非 none 的元素：fixed 后代的包含块来源。
    transform_containers: Vec<bool>,
    /// 每个已排盒最终的 padding box（绝对坐标）：transform 祖先作为 fixed 包含块时取它。
    padding_boxes: Vec<Option<[f32; 4]>>,
    /// 每个已排节点解析后的字号：延后布局的 fixed 子盒继承父级字号。
    effective_fonts: Vec<Option<f32>>,
    flex_containers: Vec<bool>,
    grid_containers: Vec<bool>,
    /// 热样式原文缓存（每节点只查一次 serde_json Map）。
    texts: Vec<StyleText<'a>>,
    /// 热长度预解析：不含 %/em/ch 的键只解析一次，其余运行时 fallback。
    lengths: Vec<StyleLengths>,
    /// 每个节点当前 computed font 的 "0" advance（ch 单位）。
    ch_widths: Vec<f32>,
    /// 与 basis/font 无关的边距/内边距/边框宽（px 等）：只解析一次，百分比/em 留 None 运行时解。
    margin_px: Vec<[Option<f32>; 4]>,
    padding_px: Vec<[Option<f32>; 4]>,
    border_px: Vec<[Option<f32>; 4]>,
    out: Vec<Option<Box0>>,
    /// 行内流排出来的文字行：`record` 的时候并进 Box0。
    lines_of: HashMap<usize, Vec<LineBox>>,
    /// 祖先网格的已定尺寸轨道与命名线（栈）：subgrid 子容器从这里切片。
    grid_parents: Vec<GridInfo>,
    /// subgrid 子项的格子起源：节点下标 → (列线, 行线, 列跨, 行跨)，在父格定型时写入。
    subgrid_origins: HashMap<usize, (usize, usize, usize, usize)>,
    /// v2 子树缓存：None 时走旧的纯重排路径（oracle/v1/测试）。
    cache: Option<LayoutCache>,
}

/// 一层父网格的可继承信息：定尺寸后的轨道尺寸与每条线的名字。
struct GridInfo {
    col_sizes: Vec<f32>,
    row_sizes: Vec<f32>,
    col_lines: Vec<Vec<String>>,
    row_lines: Vec<Vec<String>>,
}

#[derive(Clone, Copy)]
struct Laid {
    rect: [f32; 4],
    content: [f32; 4],
    bottom_margin: f32,
}

/// flex item 的主轴/交叉轴尺寸覆盖：.0 = 内容宽，.1 = 内容高（None 表示按样式/内容）。
type Forced = Option<(f32, Option<f32>)>;

/// grid 里的匿名文本项：它没有自己的节点下标，用哨兵值表示。
const ANON: usize = usize::MAX;

/// grid 的 justify-items / align-items 归一化：normal 就是 stretch。


pub fn run(request: &Request) -> Response {
    run_nodes(&request.viewport, &request.nodes)
}


/// Layout a preorder node slice directly (session-backed callers avoid cloning nodes).
pub fn run_nodes(viewport: &crate::input::Viewport, nodes: &[Node]) -> Response {
    let (response, _) = run_nodes_impl(viewport, nodes, None);
    response
}

/// v2 会话入口：带跨帧子树缓存与失效集合（脏路径不命中并重算覆盖）。
pub fn run_nodes_cached(viewport: &crate::input::Viewport, nodes: &[Node], cache: LayoutCache) -> (Response, LayoutCache) {
    let (response, cache) = run_nodes_impl(viewport, nodes, Some(cache));
    (response, cache.expect("cached layout must return cache"))
}

fn run_nodes_impl<'a>(
    viewport: &crate::input::Viewport,
    nodes: &'a [Node],
    cache: Option<LayoutCache>,
) -> (Response, Option<LayoutCache>) {
    let mut children: HashMap<Option<&'a str>, Vec<usize>> = HashMap::new();
    for (index, node) in nodes.iter().enumerate() {
        children.entry(node.parent.as_deref()).or_default().push(index);
    }
    let path_index: HashMap<&str, usize> = nodes
        .iter()
        .enumerate()
        .map(|(index, node)| (node.path.as_str(), index))
        .collect();
    let displays: Vec<&str> = nodes
        .iter()
        .map(|node| style::keyword(&node.style, "display", "block"))
        .collect();
    let positions: Vec<&str> = nodes
        .iter()
        .map(|node| style::keyword(&node.style, "position", "static"))
        .collect();
    let display_none = displays.iter().map(|value| *value == "none").collect();
    let out_of_flow = positions.iter().map(|value| matches!(*value, "absolute" | "fixed")).collect();
    let transform_containers = nodes.iter().map(|node| node.transform_containing_block).collect();
    let flex_containers = displays.iter().map(|value| value.contains("flex")).collect();
    let grid_containers = displays.iter().map(|value| value.contains("grid")).collect();
    let texts: Vec<StyleText> = nodes.iter().map(|node| StyleText::new(&node.style)).collect();
    let lengths: Vec<StyleLengths> = texts.iter().map(StyleLengths::new).collect();
    let ch_widths: Vec<f32> = nodes.iter().map(|node| style::ch_width(&node.style)).collect();
    let margin_px: Vec<[Option<f32>; 4]> = nodes
        .iter()
        .map(|node| cached_edge_px(&node.style, ["marginTop", "marginRight", "marginBottom", "marginLeft"]))
        .collect();
    let padding_px: Vec<[Option<f32>; 4]> = nodes
        .iter()
        .map(|node| cached_edge_px(&node.style, ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"]))
        .collect();
    let border_px: Vec<[Option<f32>; 4]> = nodes
        .iter()
        .map(|node| cached_edge_px(&node.style, ["borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth"]))
        .collect();
    let font_sizes: Vec<Option<f32>> = nodes
        .iter()
        .map(|node| {
            let raw = style::text_of(&node.style, "fontSize");
            // px/百分比/无 em/ch 的数学函数与 fallback 无关；含相对单位的字号仍按老路径解。
            if raw.is_empty() || raw.contains("em") || style::contains_ch_unit(raw) {
                return None;
            }
            style::resolved(raw, 16.0, 16.0, style::ch_width(&node.style)).filter(|size| *size > 0.0)
        })
        .collect();
    let mut engine = Engine {
        nodes,
        children,
        path_index,
        displays,
        positions,
        font_sizes,
        display_none,
        out_of_flow,
        transform_containers,
        padding_boxes: (0..nodes.len()).map(|_| None).collect(),
        effective_fonts: (0..nodes.len()).map(|_| None).collect(),
        flex_containers,
        grid_containers,
        texts,
        lengths,
        ch_widths,
        margin_px,
        padding_px,
        border_px,
        out: (0..nodes.len()).map(|_| None).collect(),
        lines_of: HashMap::new(),
        grid_parents: Vec::new(),
        subgrid_origins: HashMap::new(),
        cache,
    };
    for index in 0..engine.nodes.len() {
        if engine.is_display_none(index) {
            engine.record(index, [0.0, 0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 0.0]);
        }
    }
    let viewport_base = [0.0, 0.0, viewport.width, viewport.height];
    let roots: Vec<usize> = engine.children.get(&None).cloned().unwrap_or_default();
    for root in &roots {
        let root = *root;
        if engine.is_fixed(root) {
            // fixed 根不参与普通流；主流程结束后按 ICB 布局。
            continue;
        }
        if engine.is_out_of_flow(root) {
            engine.layout_absolute(root, viewport_base, 16.0);
            continue;
        }
        let root_style = engine.style_of(root);
        let root_margin = engine.margin_edges(root, &root_style, viewport.width, 16.0);
        let root_y = engine.escaping_top(root, viewport.width, 16.0);
        // 根节点没有定位祖先：绝对定位的包含块是**初始包含块**（视口大小的盒），
        // 不是根元素自己的 padding box（body 高度为 0 时会把 top+bottom 解成 0）。
        let initial = [0.0, 0.0, viewport.width, viewport.height];
        engine.layout_box(root, root_margin.left, root_y, viewport.width, viewport.height, 16.0, Some(initial), None, &[]);
    }
    // position:fixed 统一后置布局：无 transform 祖先时包含块是初始包含块（视口），
    // 不受 positioned 祖先/根边距穿透影响；有 transform 祖先时取最近 transform 祖先的
    // padding box，随其 world matrix 绘制。按祖先深度排序，支持 fixed 嵌套。
    let mut fixed_nodes: Vec<(usize, usize)> = engine
        .positions
        .iter()
        .enumerate()
        .filter(|(_, position)| **position == "fixed")
        .map(|(index, _)| (engine.depth_of(index), index))
        .collect();
    fixed_nodes.sort_by_key(|(depth, index)| (*depth, *index));
    for (_, index) in fixed_nodes {
        if engine.is_display_none(index) || engine.has_display_none_ancestor(index) {
            continue;
        }
        let base = engine
            .nearest_transform_ancestor(index)
            .and_then(|ancestor| engine.padding_boxes[ancestor])
            .unwrap_or(viewport_base);
        let parent_font = engine.nodes[index]
            .parent
            .as_deref()
            .and_then(|path| engine.path_index.get(path))
            .and_then(|parent| engine.effective_fonts[*parent])
            .unwrap_or(16.0);
        engine.layout_absolute(index, base, parent_font);
    }
    // 兜底：没被任何容器排到的节点补零盒（Chrome 对它们也给 0 盒），
    // 否则判定会把「路径没产出」算成「缺节点」。
    let cache_out = engine.cache.take();
    let nodes_out: Vec<Box0> = engine
        .out
        .into_iter()
        .enumerate()
        .map(|(index, slot)| match slot {
            Some(item) => item,
            None => Box0 {
                path: engine.nodes[index].path.clone(),
                rect: [0.0, 0.0, 0.0, 0.0],
                content: [0.0, 0.0, 0.0, 0.0],
                lines: Vec::new(),
            },
        })
        .collect();
    (Response { version: 0, engine: "typora-layout-rust".to_string(), nodes: nodes_out }, cache_out)
}
