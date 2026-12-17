//! 块流 + flex 的布局内核（T3，第三段）。
//!
//! 结构：`layout_box` 是唯一入口，负责盒模型（边框/内边距/宽高/夹取），
//! 然后按 display 分派到 `block_fill`（普通流堆叠）或 `flex_layout`（主轴/交叉轴）。
//! `forced` 用来让父级（flex 的 grow/shrink/stretch）覆盖子盒的内容尺寸。
//!
//! 未落地：grid、行内格式化上下文、行盒高度与基线对齐、reverse 方向。

use serde_json::Value;
use std::collections::HashMap;

use crate::input::{Box0, FirstLineText, InlineEntry, LineBox, Node, Request, Response};
use crate::style;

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
    if let Some(number) = raw.strip_suffix("em") {
        return match number.trim().parse::<f32>() {
            Ok(value) => CachedLength::Em(value),
            Err(_) => CachedLength::Dynamic,
        };
    }
    if raw.contains('%') || raw.contains("em") {
        CachedLength::Dynamic
    } else {
        CachedLength::Known(style::resolved(raw, 0.0, 0.0))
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
        if raw.contains('%') || raw.contains("em") {
            return None;
        }
        Some(style::resolved(raw, 0.0, 0.0).unwrap_or(0.0))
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
    /// 热长度预解析：不含 %/em 的键只解析一次，其余运行时 fallback。
    lengths: Vec<StyleLengths>,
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
fn grid_align_keyword(value: &str) -> &'static str {
    match value {
        "" | "normal" | "stretch" => "stretch",
        "start" | "flex-start" | "flow-start" | "self-start" | "left" | "baseline" => "start",
        "end" | "flex-end" | "flow-end" | "self-end" | "right" => "end",
        "center" | "safe center" | "unsafe center" => "center",
        _ => "stretch",
    }
}

/// align-content / justify-content 归一化：normal 在 grid 里等价 stretch。
fn grid_content_keyword(value: &str) -> &'static str {
    match value {
        "" | "normal" | "stretch" => "stretch",
        "start" | "flex-start" | "left" | "top" => "start",
        "end" | "flex-end" | "right" | "bottom" => "end",
        "center" | "safe center" | "unsafe center" => "center",
        _ => "stretch",
    }
}

/// 主轴内容 min-content 宽：flex 自动最小尺寸的 content size suggestion。
/// 固定宽子盒按 border-box 外宽计入；块容器取各在流子盒最大贡献；文字取整段宽（保守上界）。
fn flex_content_min_width(engine: &Engine, index: usize, containing_width: f32, font: f32) -> f32 {
    let font_size = engine.font_size_of(index, font);
    let mut widest = 0.0f32;
    if !engine.nodes[index].text.trim().is_empty() {
        if let Some(metrics) = &engine.nodes[index].text_metrics {
            widest = widest.max(metrics.width);
        }
        if let Some(entries) = &engine.nodes[index].inline {
            let mut inline_w = 0.0f32;
            for entry in entries {
                if let InlineEntry::Text { width, trim_width, .. } = entry {
                    inline_w += trim_width.unwrap_or(*width).max(0.0);
                }
            }
            widest = widest.max(inline_w);
        }
    }
    for kid in engine.kids_of(index) {
        if engine.is_display_none(kid) || engine.is_out_of_flow(kid) { continue; }
        let kid_style = engine.style_of(kid);
        let kid_font = engine.font_size_of(kid, font_size);
        let kid_margin = engine.margin_edges(kid, &kid_style, containing_width, kid_font);
        let kid_padding = engine.padding_edges(kid, &kid_style, containing_width, kid_font);
        let kid_border = engine.border_edges(kid, &kid_style, containing_width, kid_font);
        let chrome = kid_padding.horizontal() + kid_border.horizontal();
        let border_box = engine.keyword(kid, "boxSizing", "content-box") == "border-box";
        let outer = match engine.length_key(kid, "width", containing_width, kid_font) {
            Some(value) => if border_box { value.max(0.0) } else { value.max(0.0) + chrome },
            None => {
                let inner = if engine.is_flex_container(kid) || engine.is_grid_container(kid) {
                    engine.intrinsic_width(kid, containing_width, kid_font)
                } else {
                    flex_content_min_width(engine, kid, containing_width, kid_font)
                };
                inner + chrome
            }
        };
        widest = widest.max(outer + kid_margin.horizontal());
    }
    widest
}

/// flex item 主轴的有效最小值：显式 min-width/min-height 优先，缺省（auto）回落到自动最小值。
fn flex_min_main(engine: &Engine, index: usize, row_axis: bool, chrome_main: f32, basis: f32, font: f32, auto_min: f32) -> f32 {
    let border_box = engine.keyword(index, "boxSizing", "content-box") == "border-box";
    let (min_key, _) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
    let shrink = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_main).max(0.0) } else { px });
    shrink(engine.length_key(index, min_key, basis, font)).unwrap_or(auto_min)
}

/// flex item 的主轴尺寸按 min/max 夹一遍（box-sizing 语义与 layout_box 一致：
/// border-box 时 min/max 含 padding+border）。
fn clamp_main_size(engine: &Engine, index: usize, row_axis: bool, chrome_main: f32, basis: f32, font: f32, main: f32, auto_min: f32) -> f32 {
    let border_box = engine.keyword(index, "boxSizing", "content-box") == "border-box";
    let (_, max_key) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
    let shrink = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_main).max(0.0) } else { px });
    let min = Some(flex_min_main(engine, index, row_axis, chrome_main, basis, font, auto_min));
    let max = shrink(engine.length_key(index, max_key, basis, font));
    clamp_to(main, min, max)
}

enum TrackSpec {
    Fixed(f32),
    Fr(f32),
    Auto,
}

fn clone_track(spec: &TrackSpec) -> TrackSpec {
    match spec {
        TrackSpec::Fixed(value) => TrackSpec::Fixed(*value),
        TrackSpec::Fr(value) => TrackSpec::Fr(*value),
        TrackSpec::Auto => TrackSpec::Auto,
    }
}

/// grid 里的一格：哪个节点（ANON = 容器自己的匿名文本）、占第几行列、跨几格、是否显式指定。
struct Cell {
    index: usize,
    col: usize,
    col_span: usize,
    row: usize,
    row_span: usize,
    explicit_col: bool,
    explicit_row: bool,
}

/// 顶层括号外的空白切分：`repeat(3, 1fr)` 里的空格不算分隔。
fn split_top(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut buffer = String::new();
    for ch in text.chars() {
        match ch {
            '(' => { depth += 1; buffer.push(ch); }
            ')' => { depth -= 1; buffer.push(ch); }
            c if c.is_whitespace() && depth == 0 => {
                if !buffer.is_empty() { out.push(std::mem::take(&mut buffer)); }
            }
            _ => buffer.push(ch),
        }
    }
    if !buffer.is_empty() { out.push(buffer); }
    out
}

/// 轨道的最小尺寸：`minmax(a,b)` 取 a，固定长度/百分比按可用宽，`auto`/`fr` 记 0。
fn track_min(token: &str, available: f32) -> f32 {
    let text = token.trim();
    if let Some(inner) = text.strip_prefix("minmax(") {
        let first = inner.trim_end_matches(')').splitn(2, ',').next().unwrap_or("0px");
        return track_min(first, available);
    }
    if text == "auto" || text == "none" {
        return 0.0;
    }
    if let Some(value) = text.strip_suffix('%') {
        return available * value.trim().parse::<f32>().unwrap_or(0.0) / 100.0;
    }
    if let Some(value) = text.strip_suffix("px") {
        return value.trim().parse::<f32>().unwrap_or(0.0);
    }
    if let Some(value) = text.strip_suffix("fr") {
        let _ = value;
        return 0.0;
    }
    style::length(text).unwrap_or(0.0)
}

/// 轨道列表：支持 `Npx`、`Nfr`、`auto`、`minmax(a,b)`、`repeat(N, ...)`，
/// 以及 `repeat(auto-fill/auto-fit, minmax(...))` 的轨道数计算（需要 gap）。
/// 方括号命名线词条在这里直接跳过（命名轨道走 parse_named_tracks）。
fn parse_tracks(text: &str, available: f32, font: f32, gap: f32) -> Vec<TrackSpec> {
    let mut out: Vec<TrackSpec> = Vec::new();
    for token in split_track_tokens(text.trim()) {
        if token.starts_with('[') {
            continue;
        }
        if let Some(inner) = token.strip_prefix("repeat(") {
            let inner = inner.trim_end_matches(')');
            let mut parts = inner.splitn(2, ',');
            let head = parts.next().unwrap_or("1").trim();
            let rest = parts.next().unwrap_or("");
            let single = parse_tracks(rest, available, font, gap);
            if head == "auto-fill" || head == "auto-fit" {
                // auto-fill 的轨道数：满足“所有轨道 + 轨道间 gap”不超过可用宽度。
                // 例如 752 宽、gap 8、minmax(90px,1fr)：floor((752+8)/(90+8)) = 7。
                let inner_tokens = split_top(rest.trim());
                let inner_count = inner_tokens.len().max(1);
                let min_total: f32 = inner_tokens.iter().map(|item| track_min(item, available)).sum();
                let per_repeat = min_total + gap * inner_count as f32;
                let count = if per_repeat > 0.01 {
                    (((available + gap) / per_repeat).floor() as usize).max(inner_count)
                } else {
                    inner_count
                };
                let repeats = (count / inner_count).max(1);
                for _ in 0..repeats {
                    out.extend(single.iter().map(|spec| match spec {
                        TrackSpec::Fixed(value) => TrackSpec::Fixed(*value),
                        TrackSpec::Fr(value) => TrackSpec::Fr(*value),
                        TrackSpec::Auto => TrackSpec::Auto,
                    }));
                }
                continue;
            }
            let count = head.parse::<usize>().unwrap_or(1);
            for _ in 0..count.max(1) {
                out.extend(single.iter().map(|spec| match spec {
                    TrackSpec::Fixed(value) => TrackSpec::Fixed(*value),
                    TrackSpec::Fr(value) => TrackSpec::Fr(*value),
                    TrackSpec::Auto => TrackSpec::Auto,
                }));
            }
            continue;
        }
        // minmax(a, b) 取上限：布局上按 b 走，收缩留给 min-width。
        let token = if let Some(inner) = token.strip_prefix("minmax(") {
            inner.trim_end_matches(')').splitn(2, ',').nth(1).unwrap_or("0px").trim().to_string()
        } else {
            token.clone()
        };
        out.push(match token.as_str() {
            "auto" => TrackSpec::Auto,
            "none" => TrackSpec::Auto,
            _ => {
                if let Some(value) = token.strip_suffix("fr") {
                    TrackSpec::Fr(value.trim().parse::<f32>().unwrap_or(0.0))
                } else if let Some(value) = token.strip_suffix('%') {
                    TrackSpec::Fixed(available * value.trim().parse::<f32>().unwrap_or(0.0) / 100.0)
                } else if let Some(value) = token.strip_suffix("px") {
                    TrackSpec::Fixed(value.trim().parse::<f32>().unwrap_or(0.0))
                } else {
                    TrackSpec::Fixed(style::length(&token).unwrap_or(0.0))
                }
            }
        });
    }
    let _ = font;
    out
}

/// 轨道分词：空白分隔，但 `(...)` 与 `[...]` 内部不切（`[main-start other]` 是一个词条）。
fn split_track_tokens(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut buffer = String::new();
    for ch in text.chars() {
        match ch {
            '(' | '[' => { depth += 1; buffer.push(ch); }
            ')' | ']' => { depth -= 1; buffer.push(ch); }
            c if c.is_whitespace() && depth == 0 => {
                if !buffer.is_empty() { out.push(std::mem::take(&mut buffer)); }
            }
            _ => buffer.push(ch),
        }
    }
    if !buffer.is_empty() { out.push(buffer); }
    out
}

/// 单条轨道尺寸：`minmax(a,b)` 取上限（收缩留给 min-width），其余按后缀分发。
fn parse_track_token(token: &str, available: f32) -> TrackSpec {
    let token = if let Some(inner) = token.strip_prefix("minmax(") {
        inner.trim_end_matches(')').splitn(2, ',').nth(1).unwrap_or("0px").trim().to_string()
    } else {
        token.to_string()
    };
    match token.as_str() {
        "auto" | "none" => TrackSpec::Auto,
        _ => {
            if let Some(value) = token.strip_suffix("fr") {
                TrackSpec::Fr(value.trim().parse::<f32>().unwrap_or(0.0))
            } else if let Some(value) = token.strip_suffix('%') {
                TrackSpec::Fixed(available * value.trim().parse::<f32>().unwrap_or(0.0) / 100.0)
            } else if let Some(value) = token.strip_suffix("px") {
                TrackSpec::Fixed(value.trim().parse::<f32>().unwrap_or(0.0))
            } else {
                TrackSpec::Fixed(style::length(&token).unwrap_or(0.0))
            }
        }
    }
}

fn copy_track(spec: &TrackSpec) -> TrackSpec {
    match spec {
        TrackSpec::Fixed(value) => TrackSpec::Fixed(*value),
        TrackSpec::Fr(value) => TrackSpec::Fr(*value),
        TrackSpec::Auto => TrackSpec::Auto,
    }
}

/// 带命名线的轨道列表解析：返回轨道与每条线（0 基，共轨道数+1 条）的名字表。
/// `[a b] 100px [c]`：a、b 挂在 0 号线，c 挂在 1 号线。repeat 内部的命名线随复制展开。
fn parse_named_tracks(text: &str, available: f32, font: f32, gap: f32) -> (Vec<TrackSpec>, Vec<Vec<String>>) {
    let mut tracks: Vec<TrackSpec> = Vec::new();
    let mut lines: Vec<Vec<String>> = vec![Vec::new()];
    for token in split_track_tokens(text.trim()) {
        if token.starts_with('[') && token.ends_with(']') {
            let names = token[1..token.len() - 1].split_whitespace().map(|s| s.to_string());
            lines.last_mut().unwrap().extend(names);
            continue;
        }
        if let Some(inner) = token.strip_prefix("repeat(") {
            let inner = inner.trim_end_matches(')');
            let mut parts = inner.splitn(2, ',');
            let head = parts.next().unwrap_or("1").trim();
            let rest = parts.next().unwrap_or("");
            let (inner_tracks, inner_lines) = parse_named_tracks(rest, available, font, gap);
            let repeats = if head == "auto-fill" || head == "auto-fit" {
                let inner_tokens = split_track_tokens(rest.trim());
                let inner_count = inner_tokens.iter().filter(|t| !t.starts_with('[')).count().max(1);
                let min_total: f32 = inner_tokens.iter().filter(|t| !t.starts_with('[')).map(|item| track_min(item, available)).sum();
                let per_repeat = min_total + gap * inner_count as f32;
                let count = if per_repeat > 0.01 {
                    (((available + gap) / per_repeat).floor() as usize).max(inner_count)
                } else {
                    inner_count
                };
                (count / inner_count).max(1)
            } else {
                head.parse::<usize>().unwrap_or(1).max(1)
            };
            for _ in 0..repeats {
                for (i, spec) in inner_tracks.iter().enumerate() {
                    lines.last_mut().unwrap().extend(inner_lines[i].iter().cloned());
                    tracks.push(copy_track(spec));
                    lines.push(Vec::new());
                }
                lines.last_mut().unwrap().extend(inner_lines[inner_tracks.len()].iter().cloned());
            }
            continue;
        }
        tracks.push(parse_track_token(&token, available));
        lines.push(Vec::new());
    }
    let _ = font;
    (tracks, lines)
}

/// 解析 `grid-template-areas`：返回 名称 → (行起点, 列起点, 行跨, 列跨)，0 基。
/// 形如 `"head head side" "body body side"`；`.` 是空位。
fn parse_areas(text: &str) -> HashMap<String, (usize, usize, usize, usize)> {
    let mut out: HashMap<String, (usize, usize, usize, usize)> = HashMap::new();
    let mut row = 0usize;
    let mut quote: Option<char> = None;
    let mut buffer = String::new();
    for ch in text.chars() {
        if let Some(active) = quote {
            if ch == active {
                quote = None;
                let mut col = 0usize;
                for name in buffer.split_whitespace() {
                    if name != "." {
                        let entry = out.entry(name.to_string()).or_insert((row, col, 1, 1));
                        entry.0 = entry.0.min(row);
                        entry.1 = entry.1.min(col);
                        entry.2 = entry.2.max(row + 1 - entry.0);
                        entry.3 = entry.3.max(col + 1 - entry.1);
                    }
                    col += 1;
                }
                row += 1;
                buffer.clear();
            } else {
                buffer.push(ch);
            }
        } else if ch == '"' || ch == '\'' {
            quote = Some(ch);
        }
    }
    out
}

/// 放置词条的一侧：整数线号（可负）、span 计数、名字（第 n 条）、span 名字、auto。
#[derive(Clone)]
enum LineTok {
    Auto,
    Index(i64),
    SpanCount(usize),
    Name(String, i64),
    SpanName(String, i64),
}

fn parse_line_token(token: &str) -> LineTok {
    let parts: Vec<&str> = token.split_whitespace().filter(|p| !p.is_empty()).collect();
    match parts.as_slice() {
        [] | ["auto"] => LineTok::Auto,
        ["span"] => LineTok::SpanCount(1),
        ["span", value] => match value.parse::<i64>() {
            Ok(n) => LineTok::SpanCount(n.max(1) as usize),
            Err(_) => LineTok::SpanName(value.to_string(), 1),
        },
        ["span", name, nth] => LineTok::SpanName(name.to_string(), nth.parse::<i64>().unwrap_or(1)),
        [value] => match value.parse::<i64>() {
            Ok(n) => LineTok::Index(n),
            Err(_) => LineTok::Name(value.to_string(), 1),
        },
        [name, nth] => LineTok::Name(name.to_string(), nth.parse::<i64>().unwrap_or(1)),
        _ => LineTok::Auto,
    }
}

/// 第 nth 条（nth>0 从头数、nth<0 从末尾倒数）带该名字的线，0 基。
fn find_named(lines: &[Vec<String>], name: &str, nth: i64) -> Option<usize> {
    if nth == 0 {
        return None;
    }
    let hits: Vec<usize> = lines.iter().enumerate()
        .filter(|(_, ns)| ns.iter().any(|n| n == name))
        .map(|(i, _)| i)
        .collect();
    if nth > 0 {
        hits.get((nth - 1) as usize).copied()
    } else {
        let at = hits.len() as i64 + nth;
        if at >= 0 { hits.get(at as usize).copied() } else { None }
    }
}

/// `span <name>` 的搜索：从指定线之后（nth>0）或之前（nth<0）找第 nth 条同名线。
fn find_named_span(lines: &[Vec<String>], name: &str, nth: i64, from: usize) -> Option<usize> {
    if nth == 0 {
        return None;
    }
    if nth > 0 {
        let mut seen = 0i64;
        for (i, ns) in lines.iter().enumerate().skip(from + 1) {
            if ns.iter().any(|n| n == name) {
                seen += 1;
                if seen == nth { return Some(i); }
            }
        }
        None
    } else {
        let mut seen = 0i64;
        for i in (0..from.min(lines.len())).rev() {
            if lines[i].iter().any(|n| n == name) {
                seen += 1;
                if seen == -nth { return Some(i); }
            }
        }
        None
    }
}

/// 解析一根轴的起止词条：返回 (0 基起点, 跨度)。整数（含负数）、span 计数、
/// 命名线（`name`、`name 2`、`span name`）都认；解析不出的名字按 auto 处理。
fn resolve_grid_axis(start: &str, end: &str, lines: &[Vec<String>], explicit: usize) -> (Option<usize>, usize) {
    let resolve_index = |n: i64| -> Option<usize> {
        if n > 0 {
            Some((n - 1) as usize)
        } else if n < 0 {
            // -1 是最后一条显式线（线数 = 轨道数 + 1）。
            Some((explicit as i64 + 1 + n).max(0) as usize)
        } else {
            None
        }
    };
    let start_tok = parse_line_token(start);
    let end_tok = parse_line_token(end);
    let absolute = |tok: &LineTok| -> Option<usize> {
        match tok {
            LineTok::Index(n) => resolve_index(*n),
            LineTok::Name(name, nth) => find_named(lines, name, *nth),
            _ => None,
        }
    };
    let start_abs = absolute(&start_tok);
    match (&start_tok, &end_tok) {
        // `grid-column: span 2`：跨度写在起点一侧，起点自动（沿用旧行为）。
        (LineTok::SpanCount(n), _) => (None, *n),
        (LineTok::SpanName(..), _) => (None, 1),
        (_, LineTok::SpanCount(n)) => (start_abs, *n),
        (LineTok::Index(_) | LineTok::Name(..), LineTok::SpanName(name, nth)) => {
            match start_abs {
                Some(i) => match find_named_span(lines, name, *nth, i) {
                    Some(j) if j > i => (Some(i), j - i),
                    _ => (Some(i), 1),
                },
                None => (None, 1),
            }
        }
        (_, LineTok::Index(_) | LineTok::Name(..)) => match (start_abs, absolute(&end_tok)) {
            (Some(i), Some(j)) => (Some(i), if j > i { j - i } else { 1 }),
            (Some(i), None) => (Some(i), 1),
            // 起点 auto、终点定线：旧行为是自动放置跨 1（不回推起点），保持一致。
            _ => (None, 1),
        },
        _ => (start_abs, 1),
    }
}

/// 模板值是否是 subgrid（`subgrid` 后可跟命名线组，走宽松匹配：词边界）。
fn template_is_subgrid(raw: &str) -> bool {
    let text = raw.trim();
    text == "subgrid"
        || text.starts_with("subgrid ")
        || text.starts_with("subgrid\t")
        || text.starts_with("subgrid[")
}

/// `subgrid [a b] ...` 里关键字之后的名字：并入子网格第一条线。
fn subgrid_extra_names(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = raw.trim();
    if let Some(stripped) = rest.strip_prefix("subgrid") {
        rest = stripped;
    }
    for token in split_track_tokens(rest) {
        if token.starts_with('[') && token.ends_with(']') {
            out.extend(token[1..token.len() - 1].split_whitespace().map(|s| s.to_string()));
        }
    }
    out
}

/// 区域名生成隐式命名线：`<name>-start` / `<name>` 落在起点线，`<name>-end` 落在终点线。
fn add_area_names(lines: &mut Vec<Vec<String>>, areas: &HashMap<String, (usize, usize, usize, usize)>, is_row: bool) {
    for (name, (row, col, row_span, col_span)) in areas {
        let (start, span) = if is_row { (*row, *row_span) } else { (*col, *col_span) };
        while lines.len() <= start + span {
            lines.push(Vec::new());
        }
        lines[start].push(format!("{}-start", name));
        lines[start].push(name.clone());
        lines[start + span].push(format!("{}-end", name));
    }
}

/// ::first-line 下的同一单元的宽度与垂直度量。
#[derive(Clone)]
struct FirstLineMetrics {
    width: f32,
    ascent: f32,
    descent: f32,
    line_metrics: Option<(f32, f32)>,
}

/// 行内项：文本单元（index 为 None）或 inline 级子盒。
#[derive(Clone)]
struct InlineItem {
    /// ::first-line 样式下的宽度与行盒度量（没有首行样式时为 None）。
    first: Option<FirstLineMetrics>,
    index: Option<usize>,
    /// 纯空白（折叠空格）：行首行尾要裁掉。
    is_space: bool,
    width: f32,
    /// 定位用：盒顶到基线的距离（含边框/内边距，行内元素的外溢也算）。
    ascent: f32,
    descent: f32,
    /// 行盒增长用：非原子行内盒只按 line-height 算，垂直边框/内边距不撑行盒
    /// （CSS 2.1 §10.8；inline-boxes 的 kbd 上下各 1px 内边距 + 2px 底边框，撑出来就多 1px）。
    /// 为 None 时就用 ascent/descent。
    line_metrics: Option<(f32, f32)>,
    margin_left: f32,
    margin_right: f32,
    valign: String,
    /// 文本单元：属于哪一段（inline 序列里的序号）。
    run: Option<usize>,
    /// 单元在 node.text 里的字符区间（结束不含）。
    start: usize,
    end: usize,
    /// 折叠空白：行尾不计宽，行首裁掉。
    space: bool,
    /// 强制换行（white-space: pre 里的 \n）。
    force_break: bool,
}

/// 浮动盒的 margin box（绝对坐标，已经含四边 margin）：行盒需要避让的区域。
#[derive(Clone, Copy)]
struct FloatBox {
    left: bool,
    top: f32,
    bottom: f32,
    x: f32,
    w: f32,
}

/// 给定行盒纵向区间 [top, bottom]，返回相对包含块内容宽度 cw 的左右内缩。
/// 与 float 外盒纵向相交才避让：左浮动累加最大右边界，右浮动取最小左边界。
fn float_line_insets(floats: &[FloatBox], cx: f32, cw: f32, top: f32, bottom: f32) -> (f32, f32) {
    if floats.is_empty() || bottom <= top {
        return (0.0, 0.0);
    }
    let mut left_edge = cx;
    let mut right_edge = cx + cw;
    for item in floats {
        if top < item.bottom - 0.01 && bottom > item.top + 0.01 {
            if item.left {
                left_edge = left_edge.max(item.x + item.w);
            } else {
                right_edge = right_edge.min(item.x);
            }
        }
    }
    let left = (left_edge - cx).clamp(0.0, cw.max(0.0));
    let right = ((cx + cw) - right_edge).clamp(0.0, cw.max(0.0));
    (left, right)
}

/// CJK 与全角标点：这些字符之间可以逐字断行。
fn is_cjk(ch: char) -> bool {
    matches!(ch as u32,
        0x2E80..=0x9FFF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
        | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFFEF | 0x3000..=0x303F)
}

/// 不能出现在行首的字符（避头点）。
const NO_BREAK_BEFORE: &str = "。、，．：；！？）］｝〉》」』】〕…‥％‰℃,.:;!?)]}%";
/// 不能出现在行尾的字符（避尾点）。
const NO_BREAK_AFTER: &str = "（［｛〈《「『【〔([{";

/// 两个字符之间能不能断开。拉丁整词不断、CJK 逐字可断、标点遵守避头尾。
fn can_break_between(prev: char, cur: char) -> bool {
    if prev.is_whitespace() || cur.is_whitespace() { return true; }
    if NO_BREAK_BEFORE.contains(cur) || NO_BREAK_AFTER.contains(prev) { return false; }
    if prev == '-' || prev == '/' { return true; }
    is_cjk(prev) || is_cjk(cur)
}
/// 把一段字符区间做成一个行内单元。
fn push_unit(
    items: &mut Vec<InlineItem>,
    template: &InlineItem,
    run: usize,
    offset: usize,
    start: usize,
    end: usize,
    width: f32,
    first_width: f32,
    space: bool,
    strut: f32,
) {
    let mut unit = template.clone();
    unit.run = Some(run);
    unit.start = offset + start;
    unit.end = offset + end;
    unit.width = width;
    if let Some(first) = unit.first.as_mut() {
        first.width = first_width;
    }
    unit.space = space;
    unit.is_space = space;
    // 纯空白段没有墨迹，但它的行内盒照样参与行盒增长：按 line-height（strut）算。
    // 按字身 content area 算的话，font-size:96px / line-height:.84 的标题行盒会从
    // 80.64 涨到 108.3——真实页面里 h1 与 span 之间的换行缩进就是一个纯空白段。
    if space {
        // A space inside a text run is still part of that run's inline box. Using
        // the container strut here made whitespace carry the parent's half-leading
        // instead of the run's (normal line-height mixed-size rows grew 3px).
        unit.line_metrics = Some((unit.ascent, unit.descent));
        if let Some(first) = unit.first.as_mut() {
            first.line_metrics = Some((first.ascent, first.descent));
        }
    }
    items.push(unit);
}

/// 表格网格放置结果：单元格格子坐标/跨度、源行、行组范围、caption 分组。
struct TCell {
    node: usize,
    real: bool,
    row: usize,
    col: usize,
    colspan: usize,
    rowspan: usize,
}

struct TableGrid {
    cells: Vec<TCell>,
    row_nodes: Vec<Option<usize>>,
    groups: Vec<(usize, usize, usize)>,
    caps_top: Vec<usize>,
    caps_bottom: Vec<usize>,
    ncols: usize,
    nrows: usize,
    collapse: bool,
    fixed: bool,
}

impl<'a> Engine<'a> {
    /// 借出计算样式：布局一遍要读几十次，克隆 serde_json 的 BTreeMap 会成为热点。
    fn style_of(&self, index: usize) -> &'a Value {
        &self.nodes[index].style
    }

    /// 借出行内序列：advances 是逐字符的 f32 向量，克隆它比布局本身还贵。
    fn inline_of(&self, index: usize) -> &'a [InlineEntry] {
        self.nodes[index].inline.as_deref().unwrap_or(&[])
    }

    fn kids_of(&self, index: usize) -> Vec<usize> {
        self.children.get(&Some(self.nodes[index].path.as_str())).cloned().unwrap_or_default()
    }

    fn display_of(&self, index: usize) -> &str {
        self.displays[index]
    }

    fn is_display_none(&self, index: usize) -> bool {
        self.display_none[index]
    }

    fn position_of(&self, index: usize) -> &str {
        self.positions[index]
    }

    fn is_out_of_flow(&self, index: usize) -> bool {
        self.out_of_flow[index]
    }

    fn is_fixed(&self, index: usize) -> bool {
        self.positions[index] == "fixed"
    }

    /// 固定定位元素向上找最近的 transform 祖先（元素自身不算）。
    fn nearest_transform_ancestor(&self, index: usize) -> Option<usize> {
        let mut parent = self.nodes[index].parent.as_deref();
        while let Some(path) = parent {
            let ancestor = *self.path_index.get(path)?;
            if self.transform_containers[ancestor] {
                return Some(ancestor);
            }
            parent = self.nodes[ancestor].parent.as_deref();
        }
        None
    }

    fn has_display_none_ancestor(&self, index: usize) -> bool {
        let mut parent = self.nodes[index].parent.as_deref();
        while let Some(path) = parent {
            let ancestor = match self.path_index.get(path) {
                Some(value) => *value,
                None => break,
            };
            if self.is_display_none(ancestor) {
                return true;
            }
            parent = self.nodes[ancestor].parent.as_deref();
        }
        false
    }

    /// 祖先链深度：fixed 延后布局时按深度升序，保证 fixed 父级的 padding box 先落定。
    fn depth_of(&self, index: usize) -> usize {
        let mut depth = 0usize;
        let mut parent = self.nodes[index].parent.as_deref();
        while let Some(path) = parent {
            let ancestor = match self.path_index.get(path) {
                Some(value) => *value,
                None => break,
            };
            depth += 1;
            parent = self.nodes[ancestor].parent.as_deref();
        }
        depth
    }

    fn is_flex_container(&self, index: usize) -> bool {
        self.flex_containers[index]
    }

    /// 该盒是不是 flex/grid 容器里**在流**的项。这类项的 width:auto 由父级对齐决定
    /// （默认 stretch 到整条轨道），不吃表单控件的 fit-content。
    /// 反过来，普通块流里的 <button> width:auto 就是收缩到内容宽（dom-runtime 的 .btn）。
    fn is_stretched_item(&self, index: usize) -> bool {
        if self.is_out_of_flow(index) {
            return false;
        }
        let parent_path = match self.nodes[index].parent.as_deref() {
            Some(path) => path,
            None => return false,
        };
        let parent = match self.path_index.get(parent_path).copied() {
            Some(value) => value,
            None => return false,
        };
        self.is_flex_container(parent) || self.is_grid_container(parent)
    }

    fn font_size_of(&self, index: usize, fallback: f32) -> f32 {
        if let Some(size) = self.font_sizes[index] {
            return size;
        }
        let style_value = self.style_of(index);
        let size = style::resolved_px(style_value, "fontSize", 16.0, fallback);
        if size > 0.0 { size } else { fallback }
    }

    #[inline]
    fn raw(&self, index: usize, key: &str) -> &'a str {
        let text = &self.texts[index];
        match key {
            "lineHeight" => text.line_height,
            "boxSizing" => text.box_sizing,
            "width" => text.width,
            "height" => text.height,
            "minWidth" => text.min_width,
            "minHeight" => text.min_height,
            "maxWidth" => text.max_width,
            "maxHeight" => text.max_height,
            "marginLeft" => text.margin_left,
            "marginRight" => text.margin_right,
            "marginTop" => text.margin_top,
            "marginBottom" => text.margin_bottom,
            "containerType" => text.container_type,
            "aspectRatio" => text.aspect_ratio,
            "webkitLineClamp" => text.webkit_line_clamp,
            "overflow" => text.overflow,
            "float" => text.float,
            "whiteSpace" => text.white_space,
            "direction" => text.direction,
            "textAlign" => text.text_align,
            "textIndent" => text.text_indent,
            "columnWidth" => text.column_width,
            "columns" => text.columns,
            "columnCount" => text.column_count,
            "columnGap" => text.column_gap,
            "rowGap" => text.row_gap,
            "justifyContent" => text.justify_content,
            "justifyItems" => text.justify_items,
            "alignItems" => text.align_items,
            "alignSelf" => text.align_self,
            "alignContent" => text.align_content,
            "justifySelf" => text.justify_self,
            "flexDirection" => text.flex_direction,
            "flexWrap" => text.flex_wrap,
            "flexGrow" => text.flex_grow,
            "flexShrink" => text.flex_shrink,
            "flexBasis" => text.flex_basis,
            "order" => text.order,
            "gridTemplateColumns" => text.grid_template_columns,
            "gridTemplateRows" => text.grid_template_rows,
            "gridTemplateAreas" => text.grid_template_areas,
            "gridAutoFlow" => text.grid_auto_flow,
            "gridAutoRows" => text.grid_auto_rows,
            "gridAutoColumns" => text.grid_auto_columns,
            "top" => text.top,
            "right" => text.right,
            "bottom" => text.bottom,
            "left" => text.left,
            _ => style::text_of(self.style_of(index), key),
        }
    }

    #[inline]
    fn keyword(&self, index: usize, key: &str, fallback: &'a str) -> &'a str {
        let value = self.raw(index, key);
        if value.is_empty() { fallback } else { value }
    }

    #[inline]
    fn length_key(&self, index: usize, key: &str, basis: f32, font: f32) -> Option<f32> {
        let lengths = &self.lengths[index];
        let slot = match key {
            "lineHeight" => Some(lengths.line_height),
            "width" => Some(lengths.width),
            "height" => Some(lengths.height),
            "minWidth" => Some(lengths.min_width),
            "minHeight" => Some(lengths.min_height),
            "maxWidth" => Some(lengths.max_width),
            "maxHeight" => Some(lengths.max_height),
            "top" => Some(lengths.top),
            "right" => Some(lengths.right),
            "bottom" => Some(lengths.bottom),
            "left" => Some(lengths.left),
            "columnWidth" => Some(lengths.column_width),
            "columnGap" => Some(lengths.column_gap),
            "rowGap" => Some(lengths.row_gap),
            "flexBasis" => Some(lengths.flex_basis),
            "flexGrow" => Some(lengths.flex_grow),
            "flexShrink" => Some(lengths.flex_shrink),
            "order" => Some(lengths.order),
            "textIndent" => Some(lengths.text_indent),
            _ => None,
        };
        match slot {
            Some(CachedLength::Known(value)) => value,
            Some(CachedLength::Percent(value)) => Some(basis * value / 100.0),
            Some(CachedLength::Em(value)) => Some(value * font),
            Some(CachedLength::Rem(value)) => Some(value * 16.0),
            _ => style::resolved(self.raw(index, key), basis, font),
        }
    }

    #[inline]
    fn resolved_px_key(&self, index: usize, key: &str, basis: f32, font: f32) -> f32 {
        self.length_key(index, key, basis, font).unwrap_or(0.0)
    }

    /// 只覆盖盒子、保留已排出来的行盒：表格格内由 layout_box 排好文字后，
    /// table_layout 还要按列宽/行高再调一次盒子，直接 record 会把行盒清掉。
    fn record_keep_lines(&mut self, index: usize, rect: [f32; 4], content: [f32; 4]) {
        let lines = self.out[index]
            .as_ref()
            .map(|entry| entry.lines.clone())
            .unwrap_or_default();
        self.out[index] = Some(Box0 { path: self.nodes[index].path.clone(), rect, content, lines });
    }

    fn record(&mut self, index: usize, rect: [f32; 4], content: [f32; 4]) {
        let lines = self.lines_of.remove(&index).unwrap_or_default();
        self.out[index] = Some(Box0 { path: self.nodes[index].path.clone(), rect, content, lines });
    }

    /// flex/grid item 建立独立格式化上下文（Flexbox §3 / Grid §4）：其自身与子盒的
    /// margin 不能穿出到容器外。匿名文本项不在这里（它们没有节点）。
    fn is_flex_or_grid_item(&self, index: usize) -> bool {
        if self.is_out_of_flow(index) {
            return false;
        }
        let Some(parent_path) = self.nodes[index].parent.as_deref() else {
            return false;
        };
        let Some(parent) = self.path_index.get(parent_path).copied() else {
            return false;
        };
        self.is_flex_container(parent) || self.is_grid_container(parent)
    }

    /// 建 BFC 的盒不会和自己的子盒合并外边距（CSS 2.1 §8.3.1）。
    /// 少了这一条：`overflow:hidden` 的面板会把子元素的 12px 边距顶到 body 外面。
    fn is_bfc_root(&self, index: usize) -> bool {
        let style_value = self.style_of(index);
        let display = self.display_of(index);
        let overflow = self.keyword(index, "overflow", "visible");
        let float_value = self.keyword(index, "float", "none");
        let position = self.position_of(index);
        !matches!(overflow, "visible")
            || float_value != "none"
            || matches!(position, "absolute" | "fixed")
            || display.contains("inline-block")
            || display.contains("inline-flex")
            || display.contains("inline-grid")
            || display.contains("inline-table")
            || display == "flow-root"
            || display == "table-cell"
            || display == "flex"
            || display == "grid"
            || self.is_flex_or_grid_item(index)
    }

    /// 可穿透到父级外面的顶边距（自身没有上边框/内边距/文本、且不建 BFC 时）。
    fn escaping_top(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let margin = self.margin_edges(index, &style_value, containing_width, font_size);
        let padding = self.padding_edges(index, &style_value, containing_width, font_size);
        let border = self.border_edges(index, &style_value, containing_width, font_size);
        if border.top > 0.0 || padding.top > 0.0 || !self.nodes[index].text.trim().is_empty() || self.is_bfc_root(index) {
            return margin.top;
        }
        for kid in self.kids_of(index) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            if self.display_of(kid).contains("inline") {
                return margin.top;
            }
            return collapse(margin.top, self.escaping_top(kid, containing_width, font_size));
        }
        margin.top
    }

    /// strut 行盒：优先用平台给的字体度量（ascent/descent 或 normal 行高），
    /// 没有再退回 font*1.2 的估计。
    fn strut_of(&self, index: usize, font: f32) -> (f32, f32) {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let line_height = self.line_height_of(index, font_size);
        let raw = self.raw(index, "lineHeight");
        // CSS line-height:normal resolves its strut from the element's primary
        // font. Content fallback metrics (CJK on a Latin stack) must grow only
        // the lines that use them, not every line of the block.
        if matches!(self.lengths[index].line_height_kind, LineHeightKind::Normal) {
            if let Some(metrics) = &self.nodes[index].font_metrics {
                if let Some(natural) = metrics.primary_normal_line_height.filter(|value| *value > 0.0) {
                    let ascent = metrics.primary_line_ascent.unwrap_or(metrics.ascent);
                    if ascent > 0.0 {
                        return (ascent, natural - ascent);
                    }
                }
            }
        }
        let (ascent, descent) = match &self.nodes[index].font_metrics {
            // 平台量过基线偏移：上沿用实测值，盒高仍是容器的 line-height。
            // 试过改回半行距公式：行盒判定 55 → 50、盒 61 → 59，所以实测整体更准。
            // 它在少数样本上偏低（transform-units 96px 字号差 6.8px、13px 差 1px），另记。
            Some(metrics) if metrics.line_ascent > 0.0 => {
                (metrics.line_ascent, line_height - metrics.line_ascent)
            }
            Some(metrics) if metrics.strut_ascent > 0.0 || metrics.ascent > 0.0 || metrics.descent > 0.0 => {
                // 上沿优先用 DOM 探针量的（CJK 回退字体只有探针量得对）。
                let base_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                let natural = metrics.normal_line_height.unwrap_or(base_ascent + metrics.descent);
                // line-height: normal 就是自然行盒，没有半行距；显式行高才算半行距。
                let line_box = if raw == "normal" || raw.is_empty() { natural } else { line_height };
                let half = (line_box - natural) / 2.0;
                (half + base_ascent, half + (natural - base_ascent).max(0.0))
            }
            _ => (line_height * 0.8, line_height * 0.2),
        };
        // 下沿不夹到 0：line-height 小于字身时它是负的，夹了行盒就会高出来。
        (ascent.max(0.0), descent)
    }

    /// 首行行盒：按节点的 ::first-line 样式与字体度量算 (line-height, 上沿, 下沿)。
    /// 无首行样式时返回 None，首行沿用基础 strut。
    fn first_line_strut(&self, index: usize, fallback_font: f32) -> Option<(f32, f32, f32)> {
        let first = self.nodes[index].first_line.as_ref()?;
        let font_size = style::resolved_px(&first.style, "fontSize", 16.0, fallback_font);
        let raw = style::text_of(&first.style, "lineHeight");
        let kind = line_height_kind(raw);
        let normal = matches!(kind, LineHeightKind::Normal);
        let metrics = first.font_metrics.as_ref();
        let mut line_height = match kind {
            LineHeightKind::Normal => metrics
                .and_then(|m| m.normal_line_height)
                .filter(|value| *value > 0.0)
                .unwrap_or(font_size * 1.2),
            LineHeightKind::Factor(factor) => factor * font_size,
            LineHeightKind::Absolute(value) => value,
            LineHeightKind::Dynamic => {
                let value = style::resolved_px(&first.style, "lineHeight", font_size * 1.2, font_size);
                if value > 0.0 { value } else { font_size * 1.2 }
            }
        };
        let mut measured_ascent: Option<f32> = None;
        if normal {
            if let Some(metrics) = metrics {
                if let Some(natural) = metrics.primary_normal_line_height.filter(|value| *value > 0.0) {
                    line_height = natural;
                    let ascent = metrics.primary_line_ascent.unwrap_or(metrics.ascent);
                    if ascent > 0.0 { measured_ascent = Some(ascent); }
                }
            }
        }
        let ascent = if let Some(ascent) = measured_ascent {
            ascent
        } else if let Some(metrics) = metrics {
            if metrics.line_ascent > 0.0 {
                metrics.line_ascent
            } else if metrics.strut_ascent > 0.0 || metrics.ascent > 0.0 || metrics.descent > 0.0 {
                let base_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                let natural = metrics.normal_line_height.unwrap_or(base_ascent + metrics.descent);
                let line_box = if raw == "normal" || raw.is_empty() { natural } else { line_height };
                let half = (line_box - natural) / 2.0;
                half + base_ascent
            } else {
                line_height * 0.8
            }
        } else {
            line_height * 0.8
        };
        let ascent = ascent.max(0.0);
        Some((line_height, ascent, line_height - ascent))
    }

    fn line_height_of(&self, index: usize, font: f32) -> f32 {
        let font_size = self.font_size_of(index, font);
        // line-height: normal 用平台量到的自然行高（DOM 探针版，CJK 回退字体才对）；
        // 退回 font*1.2 会让行内盒半行距多算 2px（line-height-normal 的 p[5]/span）。
        match self.lengths[index].line_height_kind {
            LineHeightKind::Normal => {
                if let Some(metrics) = &self.nodes[index].font_metrics {
                    if let Some(natural) = metrics.normal_line_height {
                        if natural > 0.0 { return natural; }
                    }
                }
                font_size * 1.2
            }
            // 无单位 line-height 是**倍数**（`font: 14px/1.5` → 21px）。
            LineHeightKind::Factor(factor) => factor * font_size,
            LineHeightKind::Absolute(value) => value,
            LineHeightKind::Dynamic => {
                let value = self.resolved_px_key(index, "lineHeight", font_size * 1.2, font_size);
                if value > 0.0 { value } else { font_size * 1.2 }
            }
        }
    }

    /// 唯一入口：盒模型 + 尺寸覆盖 + 分派到块流或 flex。
    fn layout_box(
        &mut self,
        index: usize,
        border_x: f32,
        border_y: f32,
        containing_width: f32,
        containing_height: f32,
        font: f32,
        base: Option<[f32; 4]>,
        forced: Forced,
        // 同一块级格式化上下文中、当前仍可能影响行盒的浮动排除区（绝对坐标）。
        floats: &[FloatBox],
    ) -> Laid {
        if self.is_display_none(index) {
            return Laid { rect: [0.0, 0.0, 0.0, 0.0], content: [0.0, 0.0, 0.0, 0.0], bottom_margin: 0.0 };
        }
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let margin = self.margin_edges(index, &style_value, containing_width, font_size);
        let padding = self.padding_edges(index, &style_value, containing_width, font_size);
        let border = self.border_edges(index, &style_value, containing_width, font_size);
        let box_sizing = self.keyword(index, "boxSizing", "content-box");
        let chrome = padding.horizontal() + border.horizontal();
        let chrome_v = padding.vertical() + border.vertical();

        let is_cell = self.display_of(index) == "table-cell";
        let width_css = self.length_key(index, "width", containing_width, font_size);
        let mut content_w = match forced {
            Some((value, _)) => value,
            None => match width_css {
                // 表格格子的 width 也是边框盒（见 cell_outer_width）。
                Some(value) if box_sizing == "border-box" || is_cell => value - chrome,
                Some(value) => value,
                None => containing_width - margin.horizontal() - chrome,
            },
        };
        if content_w < 0.0 { content_w = 0.0; }
        // min/max-width 也受 box-sizing 影响：border-box 时它包含 padding+border，
        // 直接当内容宽 clamp 会让 `min-width:131px; padding:0 24px` 的按钮宽出 50px。
        let shrink = |value: Option<f32>| value.map(|px| if box_sizing == "border-box" { (px - chrome).max(0.0) } else { px });
        let min_w = shrink(self.length_key(index, "minWidth", containing_width, font_size));
        let max_w = shrink(self.length_key(index, "maxWidth", containing_width, font_size));
        content_w = clamp_to(content_w, min_w, max_w);
        // 表格 auto 宽是 shrink-to-fit（列自然宽 + 间距），不是填满包含块。
        if self.is_table_container(index) && width_css.is_none() && forced.is_none() {
            let natural = self.table_natural_width(index, containing_width, font_size);
            let avail = (containing_width - margin.horizontal() - chrome).max(0.0);
            content_w = clamp_to(natural.min(avail).max(0.0), min_w, max_w);
        }
        // 容器尺寸 containment（container-type: size/inline-size）：auto 宽按 0 内容尺寸算
        // （spec §尺寸 containment 不看内容）。显式 width / forced 不受影响。
        let container_type = self.keyword(index, "containerType", "normal");
        if (container_type == "size" || container_type == "inline-size") && width_css.is_none() && forced.is_none() {
            content_w = clamp_to(0.0, min_w, max_w);
        }
        // min/max-height 同样是边框盒语义（CSS 2.1 §10.7）：border-box 时先减掉 padding+border。
        // 直接当内容盒夹会让 `min-height:84px; padding:16px 18px; border:1px` 的卡片高 118
        // 而不是 84（打砖块/水果忍者的模式卡整体高 34px，并把整页往下推）。
        let shrink_v = |value: Option<f32>| value.map(|px| if box_sizing == "border-box" { (px - chrome_v).max(0.0) } else { px });
        let min_h_raw = self.raw(index, "minHeight");
        let min_h_css = match self.length_key(index, "minHeight", containing_height, font_size) {
            // 百分比 min-height 按包含块内容高度解；包含块高度不确定时按 auto（不夹）。
            Some(value) if min_h_raw.contains('%') && containing_height <= 0.0 => None,
            other => shrink_v(other),
        };
        let max_h_raw = self.raw(index, "maxHeight");
        let max_h_css = match self.length_key(index, "maxHeight", containing_height, font_size) {
            Some(value) if max_h_raw.contains('%') && containing_height <= 0.0 => None,
            other => shrink_v(other),
        };

        // `margin-left/right: auto`：定宽/受限宽块级盒的水平居中（CSS 2.1 §10.3.3）。
        // 少了它，`max-width:540px; margin:0 auto` 的文字整体贴左。
        let auto_left = self.raw(index, "marginLeft") == "auto";
        let auto_right = self.raw(index, "marginRight") == "auto";
        let mut border_x = border_x;
        // 只在**普通块流**里做：flex/grid 项的主轴 auto 外边距由父级的 flex 算法吸收
        // （§9.5），这里再按整行宽居中会叠加两次。
        if (auto_left || auto_right) && !self.is_stretched_item(index) {
            let free = (containing_width - margin.horizontal() - chrome - content_w).max(0.0);
            border_x += if auto_left && auto_right { free / 2.0 } else if auto_left { free } else { 0.0 };
        }
        let content_x = border_x + border.left + padding.left;
        let content_y = border_y + border.top + padding.top;
        // 百分比高度按包含块的内容高度解；包含块高度不确定（auto）时按 CSS 语义退回 auto。
        let height_raw = self.raw(index, "height");
        let height_css = match self.length_key(index, "height", containing_height, font_size) {
            Some(value) if height_raw.contains('%') && containing_height <= 0.0 => None,
            other => other,
        };
        let forced_h = match forced { Some((_, value)) => value, None => None };
        let mut content_h = match forced_h {
            Some(value) => value.max(0.0),
            None => match height_css {
                Some(value) if box_sizing == "border-box" => (value - chrome_v).max(0.0),
                Some(value) => value.max(0.0),
                None => 0.0,
            },
        };

        // 表单控件（button/input/select/textarea）的 width:auto 是 shrink-to-fit，不是填满容器：
        // Chrome 把控件当「按内容定宽」的盒子，一个按钮在块流里不会横跨父级。
        let form_control = matches!(self.nodes[index].tag.as_str(), "button" | "input" | "select" | "textarea");
        // 表单控件「收缩到内容宽」只适用于**行内级**盒子（inline-block 的 button/input）。
        // 块级或网格/弹性项上的 width:auto 是填满/拉伸：Chrome 里 display:grid 的
        // <button> 作为网格项会被 stretch 到列宽。不加这个判断，模式卡会先被量成
        // 99.15 宽（46 + 12 + 9.15）并把行高算成 113.5，外层再按它定行高——
        // 打砖块与水果忍者的模式卡都因此高 45px。
        let inline_level = self.display_of(index).starts_with("inline");
        // 收缩到内容宽适用于「行内级」以及「不在 flex/grid 容器里的块级」控件；
        // 被父级 stretch 的项（网格/弹性项）由对齐算宽，不能在这里先量一遍内容宽。
        let shrinkable_control = inline_level || !self.is_stretched_item(index);
        if form_control && shrinkable_control && width_css.is_none() && !matches!(forced, Some(_)) {
            let fit = self.intrinsic_width(index, containing_width, font_size);
            if fit > 0.0 && fit < content_w {
                content_w = fit;
            }
        }

        // replaced 元素：固有尺寸当默认内容尺寸，只给一个轴时按固有宽高比缩放另一个轴
        // （CSS 2.1 §10.3.2 / §10.6.2）。canvas 的 width/height 属性就是它的固有尺寸。
        let mut replaced_h: Option<f32> = None;
        if let Some([intrinsic_w, intrinsic_h]) = self.nodes[index].intrinsic {
            let ratio = if intrinsic_w > 0.0 && intrinsic_h > 0.0 { intrinsic_h / intrinsic_w } else { 0.0 };
            match (width_css, height_css) {
                (Some(_), None) => {
                    if forced_h.is_none() {
                        replaced_h = Some(if ratio > 0.0 { content_w * ratio } else { intrinsic_h });
                    }
                }
                (None, Some(value)) => {
                    let inner_h = if box_sizing == "border-box" { (value - chrome_v).max(0.0) } else { value };
                    let width = if ratio > 0.0 { inner_h / ratio } else { intrinsic_w };
                    content_w = clamp_to(
                        width,
                        self.length_key(index, "minWidth", containing_width, font_size),
                        self.length_key(index, "maxWidth", containing_width, font_size),
                    );
                }
                (None, None) => {
                    content_w = clamp_to(
                        intrinsic_w,
                        self.length_key(index, "minWidth", containing_width, font_size),
                        self.length_key(index, "maxWidth", containing_width, font_size),
                    );
                    replaced_h = Some(intrinsic_h);
                }
                _ => {}
            }
        }
        // aspect-ratio：高定算宽、宽定算高、两轴都 auto 时按宽度算高度。
        // 比例作用在**内容盒**上（border-box 的宽高已经在上面折算过了）。
        if replaced_h.is_none() {
            let ratio_text = self.raw(index, "aspectRatio");
            if !ratio_text.is_empty() && ratio_text != "auto" {
                let mut parts = ratio_text.split('/');
                let rw = parts.next().unwrap_or("").trim().parse::<f32>().unwrap_or(0.0);
                let rh = match parts.next() {
                    Some(value) => value.trim().parse::<f32>().unwrap_or(0.0),
                    None => 1.0,
                };
                if rw > 0.0 && rh > 0.0 {
                    let per_width = rh / rw;
                    let width_auto = width_css.is_none() && !matches!(forced, Some(_));
                    // 高度是否是「确定的」：CSS 写了 height，或外面强制给了高度。
                    let height_definite = height_css.is_some() || forced_h.is_some();
                    if !height_definite {
                        replaced_h = Some(content_w * per_width);
                    } else if width_auto {
                        content_w = clamp_to(
                            content_h / per_width,
                            self.length_key(index, "minWidth", containing_width, font_size),
                            self.length_key(index, "maxWidth", containing_width, font_size),
                        );
                    }
                }
            }
        }

        if let Some(value) = replaced_h {
            content_h = value.max(0.0);
        }

        // 高度 auto 时 min-height 先定下内容高度：交叉轴对齐（align-items:center）、
        // stretch 的拉伸目标与绝对定位基准都按它算，否则子盒会对齐进 0 高的内容盒、贴顶。
        if height_css.is_none() && forced_h.is_none() && replaced_h.is_none() {
            if let Some(value) = min_h_css {
                content_h = content_h.max(value);
            }
        }

        let positioned = self.position_of(index) != "static";
        let abs_base = [
            border_x + border.left,
            border_y + border.top,
            content_w + padding.horizontal(),
            content_h + padding.vertical(),
        ];
        self.padding_boxes[index] = Some(abs_base);
        self.effective_fonts[index] = Some(font_size);
        let child_base = if positioned { Some(abs_base) } else { base };

        let inline_content = self.has_inline_content(index);
        let (mut used_h, mut escaped_bottom) = if self.is_flex_container(index) {
            // 只有显式 height / forced 才算“确定高度”；height:auto 时 content_h 可能被
            // min-height 预置成下限，但那不是确定交叉尺寸（row flex 的 line 仍可长大）。
            let height_definite = height_css.is_some() || forced_h.is_some();
            (self.flex_layout(index, content_x, content_y, content_w, content_h, font_size, child_base, height_definite), 0.0)
        } else if self.is_table_container(index) {
            (self.table_layout(index, content_x, content_y, content_w, content_h, font_size, child_base), 0.0)
        } else if self.is_grid_container(index) {
            (self.grid_layout(index, content_x, content_y, content_w, content_h, font_size, child_base), 0.0)
        } else if self.multicol_params(index, content_w, font_size).is_some() {
            self.multicol_layout(index, content_x, content_y, content_w, content_h, font_size, child_base)
        } else if inline_content {
            (self.inline_fill(index, content_x, content_y, content_w, content_h, font_size, child_base, false, floats), 0.0)
        } else {
            self.block_fill(index, content_x, content_y, content_w, content_h, font_size, child_base, floats)
        };
        // 控件（button）的内容在内容盒里垂直居中：Chrome 的 UA 样式给按钮内部块
        // align-items: center。高度被外面定住（flex stretch 或固定高）时，内容上下各留一半。
        // ui-controls 的 .btn：内容盒 18、行盒 16，基线因此比内容盒顶低 1+12。
        if self.nodes[index].tag == "button"
            // Flex/grid/table buttons already center their contents through their
            // own layout algorithm and the CSS align-items/justify-content. Running
            // the inline fallback here would overwrite that layout with an inline
            // flow (e.g. .btn { display:inline-flex; align-items:center } loses both
            // axes and its label lands at the content-box's left/top edge).
            && !self.is_flex_container(index)
            && !self.is_grid_container(index)
            && !self.is_table_container(index)
            && (forced_h.is_some() || height_css.is_some())
            && content_h > used_h + 0.01
        {
            let shifted = content_y + (content_h - used_h) / 2.0;
            if inline_content {
                used_h = self.inline_fill(index, content_x, shifted, content_w, content_h, font_size, child_base, false, floats);
            } else {
                let (height, escaped) = self.block_fill(index, content_x, shifted, content_w, content_h, font_size, child_base, floats);
                used_h = height;
                escaped_bottom = escaped;
            }
        }

        // replaced 元素的高度已经由固有尺寸定下来了，别再按子内容算一遍。
        if forced_h.is_none() && replaced_h.is_none() {
            let has_text = !self.nodes[index].text.trim().is_empty();
            let text_h = if has_text { self.line_height_of(index, font_size) } else { 0.0 };
            content_h = match height_css {
                Some(value) if box_sizing == "border-box" => (value - chrome_v).max(0.0),
                Some(value) => value.max(0.0),
                // size containment：auto 高的内容尺寸为 0（子盒照常排、溢出可见），min/max 随后仍夹。
                None if container_type == "size" => 0.0,
                None => used_h.max(text_h).max(0.0),
            };
            // -webkit-line-clamp：盒高被夹到 N 行（Chrome 只在 overflow 裁切时才钳）。
            if let Ok(limit) = self.raw(index, "webkitLineClamp").parse::<f32>() {
                if limit > 0.0 {
                    content_h = content_h.min(limit * self.line_height_of(index, font_size));
                }
            }
            content_h = clamp_to(content_h, min_h_css, max_h_css);
        }

        let rect = [border_x, border_y, content_w + chrome, content_h + chrome_v];
        self.record(index, rect, [content_x, content_y, content_w, content_h]);

        let abs_base = [
            border_x + border.left,
            border_y + border.top,
            content_w + padding.horizontal(),
            content_h + padding.vertical(),
        ];
        let base_for_abs = if positioned { abs_base } else { base.unwrap_or(abs_base) };
        for kid in self.kids_of(index) {
            if self.is_out_of_flow(kid) && !self.is_display_none(kid) {
                // fixed 一律延后到主流程结束后按包含块规则统一布局（相对视口或最近 transform 祖先）。
                if self.is_fixed(kid) { continue; }
                self.layout_absolute(kid, base_for_abs, font_size);
            }
        }

        let escapes_self = border.bottom == 0.0 && padding.bottom == 0.0 && !self.is_bfc_root(index);
        let bottom_margin = if escapes_self { collapse(margin.bottom, escaped_bottom) } else { margin.bottom };
        Laid { rect, content: [content_x, content_y, content_w, content_h], bottom_margin }
    }
    /// 自己带文本，或**所有**在流子盒都是 inline 级 → 走行内格式化。
    ///
    /// 只看第一个子盒不够：.brand 的首个子盒是 p.eyebrow（inline-flex），整块被降级成
    /// 行内流，后面的块级 h1 / p.lead 被行内流直接跳过——打砖块的标题区整块消失就是这个
    /// 原因（h1 连 layout_box 都没进过）。CSS 的语义是：有块级子盒时容器是块格式化上下文。
    fn has_inline_content(&self, index: usize) -> bool {
        let mut saw_inline = false;
        for kid in self.kids_of(index) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            if !self.display_of(kid).contains("inline") {
                return false;
            }
            saw_inline = true;
        }
        if saw_inline {
            return true;
        }
        !self.nodes[index].text.trim().is_empty()
    }

    /// 内容宽度：显式宽度优先，否则取「文本宽度 / 子盒最大宽度」当最大内容宽。
    fn intrinsic_width(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let padding = self.padding_edges(index, &style_value, containing_width, font_size);
        let border = self.border_edges(index, &style_value, containing_width, font_size);
        let chrome = padding.horizontal() + border.horizontal();
        let box_sizing = self.keyword(index, "boxSizing", "content-box");
        if let Some(value) = self.length_key(index, "width", containing_width, font_size) {
            return if box_sizing == "border-box" { (value - chrome).max(0.0) } else { value.max(0.0) };
        }
        // 尺寸 containment：auto 宽的 max-content 就是 0（不看内容）。
        let container_type = self.keyword(index, "containerType", "normal");
        if container_type == "size" || container_type == "inline-size" {
            return 0.0;
        }
        // 表格的 max-content 就是自然列宽总和（+间距/半边框）。
        if self.is_table_container(index) {
            return self.table_natural_width(index, containing_width, font);
        }
        // flex 容器的 max-content 按 inline 序列算：文本段用**裁掉首尾空白**的宽度
        // （匿名 flex item 就是裁过的，直接拿 text_metrics 会多算一截空白），
        // 行方向是各 item 之和 + gap；列方向取最宽的那一项。
        if self.is_flex_container(index) {
            let row_flex = self.keyword(index, "flexDirection", "row").starts_with("row");
            let mut single = 0.0f32;
            let mut total = 0.0f32;
            let mut count = 0usize;
            for entry in self.inline_of(index) {
                let outer = match entry {
                    InlineEntry::Text { width, trim_width, .. } => {
                        let trimmed = trim_width.unwrap_or(*width);
                        if trimmed <= 0.01 {
                            continue;
                        }
                        trimmed
                    }
                    InlineEntry::Element { path } => {
                        let kid = match self.path_index.get(path.as_str()).copied() {
                            Some(value) => value,
                            None => continue,
                        };
                        if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                            continue;
                        }
                        let kid_style = self.style_of(kid);
                        let kid_font = self.font_size_of(kid, font_size);
                        let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                        self.intrinsic_width(kid, containing_width, kid_font)
                            + kid_margin.horizontal()
                            + self.intrinsic_chrome(kid, containing_width, kid_font)
                    }
                };
                single = single.max(outer);
                total += outer;
                count += 1;
            }
            if row_flex {
                let gap = self.resolved_px_key(index, "columnGap", 0.0, font_size);
                if count > 1 {
                    total += gap * (count as f32 - 1.0);
                }
                return total;
            }
            return single;
        }
        // replaced 元素（canvas/img/svg/video）没有 CSS 宽时，max-content 就是固有宽：
        // 漏了它，行内项会按 0 宽推进（svg 图标互相叠在同一起点上），
        // 弹性项里量到的宽也会是 0。盒尺寸本身由 layout_box 的 replaced 分支定，不受影响。
        if let Some([intrinsic_w, _]) = self.nodes[index].intrinsic {
            return intrinsic_w.max(0.0);
        }
        // 行内格式化上下文的 max-content 是全部行内项之和（空白段取折叠后的单个空格宽）：
        // 绝对定位/浮动的面板 width:auto 按它收缩，只取最宽子项会把一排图标挤成竖排。
        if self.has_inline_content(index) {
            let mut total = 0.0f32;
            let entries = self.inline_of(index);
            if !entries.is_empty() {
                for entry in entries {
                    match entry {
                        InlineEntry::Text { width, .. } => total += *width,
                        InlineEntry::Element { path } => {
                            let kid = match self.path_index.get(path.as_str()).copied() {
                                Some(value) => value,
                                None => continue,
                            };
                            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                                continue;
                            }
                            let kid_style = self.style_of(kid);
                            let kid_font = self.font_size_of(kid, font_size);
                            let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                            total += self.intrinsic_width(kid, containing_width, kid_font)
                                + kid_margin.horizontal()
                                + self.intrinsic_chrome(kid, containing_width, kid_font);
                        }
                    }
                }
                return total;
            }
            for kid in self.kids_of(index) {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                let kid_style = self.style_of(kid);
                let kid_font = self.font_size_of(kid, font_size);
                let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                total += self.intrinsic_width(kid, containing_width, kid_font)
                    + kid_margin.horizontal()
                    + self.intrinsic_chrome(kid, containing_width, kid_font);
            }
            if total > 0.0 {
                return total;
            }
        }
        let mut widest = 0.0f32;
        if let Some(metrics) = &self.nodes[index].text_metrics {
            widest = widest.max(metrics.width);
        }
        for kid in self.kids_of(index) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            let kid_style = self.style_of(kid);
            let kid_font = self.font_size_of(kid, font_size);
            let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
            widest = widest.max(self.intrinsic_width(kid, containing_width, kid_font) + kid_margin.horizontal());
        }
        widest
    }

    /// 行内项：文本段或 inline 级子盒。
    /// 文本项的上下沿：优先用 DOM 探针量到的行盒上沿（CJK 回退字体才对），
    /// 没有就用 canvas 的 fontBoundingBox。
    fn inline_text_item(&self, width: f32, ascent: f32, descent: f32, strut: f32, normal: Option<f32>, strut_ascent: f32) -> InlineItem {
        let base_ascent = if strut_ascent > 0.0 { strut_ascent } else { ascent };
        // CSS 的半行距模型：inline box 高 = line-height，上沿 = 半行距 + 字身上沿。
        // line-height 小于字身时半行距是负的，下沿也会是负的（Chrome 同样如此）。
        let natural = normal.unwrap_or(ascent + descent);
        let half = (strut - natural) / 2.0;
        InlineItem {
            first: None,
            index: None,
            is_space: false,
            width,
            ascent: half + base_ascent,
            descent: half + (natural - base_ascent).max(0.0),
            margin_left: 0.0,
            margin_right: 0.0,
            valign: "baseline".to_string(),
            line_metrics: None,
            run: None,
            start: 0,
            end: 0,
            space: false,
            force_break: false,
        }
    }

    fn inline_element_item(&mut self, kid: usize, cw: f32, ch: f32, font_size: f32, base: Option<[f32; 4]>) -> InlineItem {
        let kid_style = self.style_of(kid);
        let kid_font = self.font_size_of(kid, font_size);
        let kid_margin = self.margin_edges(kid, &kid_style, cw, kid_font);
        let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
        let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
        let content_w = self.intrinsic_width(kid, cw, kid_font);
        let laid = self.layout_box(kid, 0.0, 0.0, cw, ch, kid_font, base, Some((content_w, None)), &[]);
        let outer_h = laid.rect[3] + kid_margin.top + kid_margin.bottom;
        // 平台实测的「行盒顶到基线」距离：有它就直用（已含半行距，且用的是这段文本
        // 真正解析到的字体）。它挂在 fontMetrics 上（每个节点都有），textMetrics 只兜底。
        let measured_line_ascent = self.nodes[kid]
            .font_metrics
            .as_ref()
            .map(|font| font.line_ascent)
            .unwrap_or(0.0)
            .max(self.nodes[kid].text_metrics.as_ref().map(|metrics| metrics.line_ascent).unwrap_or(0.0));
        let kid_line_box = self.line_height_of(kid, kid_font);
        // 非原子行内盒（display: inline）的垂直内边距与边框只外溢，不撑行盒。
        let line_metrics = if self.display_of(kid) == "inline" && measured_line_ascent > 0.0 && kid_line_box > 0.0 {
            Some((measured_line_ascent, kid_line_box - measured_line_ascent))
        } else {
            None
        };
        // 基线：
        // - inline-flex / inline-grid：取**第一个 item** 的基线（flex 规范如此）；
        // - 有文本的 inline-block：取它第一行的基线（含半行距）；
        // - 都没文本：底外边距边。
        let mut ascent = if self.is_flex_container(kid) || self.is_grid_container(kid) {
            let mut item_base = outer_h;
            let entries = self.inline_of(kid);
            for entry in entries {
                match entry {
                    InlineEntry::Text { ascent: text_ascent, trim_width, width, strut_ascent, .. } => {
                        if trim_width.unwrap_or(*width) <= 0.01 {
                            continue;
                        }
                        // 只用行盒上沿（CJK 回退字体）算基线；交叉尺寸仍走 normalLineHeight。
                        let base_ascent = if *strut_ascent > 0.0 { *strut_ascent } else { *text_ascent };
                        item_base = kid_border.top + kid_padding.top + base_ascent;
                        break;
                    }
                    InlineEntry::Element { path } => {
                        let node = match self.path_index.get(path.as_str()).copied() {
                            Some(value) => value,
                            None => continue,
                        };
                        if self.is_display_none(node) || self.is_out_of_flow(node) {
                            continue;
                        }
                        // 基线 = item 在容器里的纵向偏移 + item 自身的基线：
                        // 有文本取它的文字基线（含自己的边框/内边距/半行距），没文本取它的底边。
                        // 偏移直接取 flex 已经排好的结果（measure 那一趟写进了 out）。
                        let child_rect = self
                            .out
                            .get(node)
                            .and_then(|slot| slot.as_ref())
                            .map(|item| item.rect)
                            .unwrap_or([0.0, 0.0, 0.0, 0.0]);
                        let offset_in_container = child_rect[1] - laid.rect[1];
                        let node_style = self.style_of(node);
                        let node_font = self.font_size_of(node, kid_font);
                        let node_padding = self.padding_edges(node, &node_style, cw, node_font);
                        let node_border = self.border_edges(node, &node_style, cw, node_font);
                        let inner_baseline = match &self.nodes[node].text_metrics {
                            Some(metrics) => {
                                let line_box = metrics.normal_line_height.unwrap_or(node_font * 1.2);
                                let half_leading = (line_box - (metrics.ascent + metrics.descent)) / 2.0;
                                node_border.top + node_padding.top + half_leading + metrics.ascent
                            }
                            None => child_rect[3],
                        };
                        item_base = offset_in_container + inner_baseline;
                        break;
                    }
                }
            }
            item_base
        } else {
            match &self.nodes[kid].text_metrics {
                Some(metrics) => {
                    // 行内盒的 ascent 直接用平台实测的「行盒顶到基线」距离（line_ascent）：
                    // 它已含半行距，且用的是这段文本真正解析到的字体（CJK 走回退字体，
                    // 自然行高里还带 line gap）。退回公式时半行距用元素自己的 line-height。
                    // inline-boxes 的 .tall：实测 19，公式 (20-31)/2+25 = 19.5，整行基线差 0.5–1.5。
                    // 实测值挂在 fontMetrics 上（每个节点都有）；textMetrics 只在没有它时兜底。
                    let base_ascent = if measured_line_ascent > 0.0 {
                        measured_line_ascent
                    } else {
                        let font_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                        let natural = metrics.normal_line_height.unwrap_or(font_ascent + metrics.descent);
                        let line_box = self.line_height_of(kid, kid_font);
                        (line_box - natural) / 2.0 + font_ascent
                    };
                    kid_border.top + kid_padding.top + base_ascent
                }
                None => outer_h,
            }
        };
        let mut line_metrics = line_metrics;
        let mut valign = style::keyword(&kid_style, "verticalAlign", "baseline").to_string();
        // 嵌套行内扁平化（单子情形）：display:inline 包装本身不建行盒（CSS 行内盒扁平化），
        // 它唯一的行内级原子子项的对齐与基线应直接作用于外层行：
        // `<span><svg style="vertical-align:middle">` 里 svg 按外层行盒 middle 对齐，
        // 在这里按 span 自己的小行盒排会整体偏低一截。
        if self.display_of(kid) == "inline" && self.nodes[kid].text.trim().is_empty() {
            let kids: Vec<usize> = self.kids_of(kid).into_iter()
                .filter(|k| !self.is_display_none(*k) && !self.is_out_of_flow(*k))
                .collect();
            if kids.len() == 1 && self.display_of(kids[0]).contains("inline") {
                let inner = self.inline_element_item(kids[0], cw, ch, font_size, base);
                ascent = kid_border.top + kid_padding.top + inner.ascent;
                valign = inner.valign;
                line_metrics = None;
            }
        }
        InlineItem {
            first: None,
            index: Some(kid),
            is_space: false,
            width: content_w + kid_padding.horizontal() + kid_border.horizontal(),
            ascent,
            descent: (outer_h - ascent).max(0.0),
            margin_left: kid_margin.left,
            margin_right: kid_margin.right,
            valign,
            line_metrics,
            run: None,
            start: 0,
            end: 0,
            space: false,
            force_break: false,
        }
    }

    /// ::first-line 文本项的模板：按首行样式量出的上沿/下沿与自然行高。
    fn first_text_item(&self, first: &FirstLineText, strut: f32) -> InlineItem {
        let natural = first.natural_line_height.or(first.normal_line_height);
        let mut item = self.inline_text_item(first.width, first.ascent, first.descent, strut, natural, first.strut_ascent);
        if first.line_ascent > 0.0 {
            item.ascent = first.line_ascent;
            item.descent = (if first.line_box_height > 0.0 { first.line_box_height } else { strut }) - first.line_ascent;
        }
        item
    }

    /// 把一段文本按断行规则切成单元。
    ///
    /// `advances` 是逐字符步进（按字符边界切）：断行只用它，内核不碰字体。
    /// 非 `pre` 模式下连续空白折叠成一个空格；`pre` 模式下 `\n` 是强制换行。
    #[allow(clippy::too_many_arguments)]
    fn push_text_units(
        &self,
        items: &mut Vec<InlineItem>,
        run: usize,
        text: &str,
        advances: &[f32],
        first_line: Option<&FirstLineText>,
        first_strut: f32,
        offset: usize,
        ascent: f32,
        descent: f32,
        normal: Option<f32>,
        strut: f32,
        strut_ascent: f32,
        preserve: bool,
        line_ascent: f32,
        line_box_height: f32,
    ) {
        let mut template = self.inline_text_item(0.0, ascent, descent, strut, normal, strut_ascent);
        if line_ascent > 0.0 {
            template.ascent = line_ascent;
            // The probe's box height belongs to this text run (normal line-height
            // uses the real font box, not the container's strut). Subtracting the
            // container strut inflated mixed-size lines by the difference.
            template.descent = (if line_box_height > 0.0 { line_box_height } else { strut }) - line_ascent;
        }
        if let Some(first) = first_line {
            let first_item = self.first_text_item(first, first_strut);
            template.first = Some(FirstLineMetrics {
                width: first_item.width,
                ascent: first_item.ascent,
                descent: first_item.descent,
                line_metrics: first_item.line_metrics,
            });
        }
        let first_advances = first_line.and_then(|first| first.advances.as_deref());
        let total = text.chars().count();
        // (字符, 步进, 首行步进, 原文本里的字符序号)
        let mut chars: Vec<(char, f32, f32, usize)> = Vec::new();
        for (index, ch) in text.chars().enumerate() {
            if ch == '\r' { continue; }
            let advance = *advances.get(index).unwrap_or(&0.0);
            let first_advance = first_advances
                .and_then(|list| list.get(index).copied())
                .unwrap_or(advance);
            if ch.is_whitespace() && !preserve {
                if let Some((prev, _, _, _)) = chars.last() {
                    if prev.is_whitespace() { continue; }
                }
                chars.push((' ', advance, first_advance, index));
                continue;
            }
            chars.push((ch, advance, first_advance, index));
        }
        let mut start_original = chars.first().map(|entry| entry.3).unwrap_or(0);
        let mut unit_space = chars.first().map(|entry| entry.0.is_whitespace()).unwrap_or(false);
        let mut width = 0.0f32;
        let mut first_width = 0.0f32;
        let mut open = false;
        let mut prev: Option<char> = None;
        for (ch, advance, first_advance, original) in &chars {
            if *ch == '\n' && preserve {
                if open && *original > start_original {
                    push_unit(items, &template, run, offset, start_original, *original, width, first_width, unit_space, strut);
                }
                let mut forced = template.clone();
                forced.run = Some(run);
                forced.start = offset + *original;
                forced.end = offset + *original;
                forced.width = 0.0;
                if let Some(first) = forced.first.as_mut() { first.width = 0.0; }
                forced.force_break = true;
                items.push(forced);
                open = false;
                width = 0.0;
                first_width = 0.0;
                prev = None;
                start_original = original + 1;
                unit_space = false;
                continue;
            }
            let space = ch.is_whitespace();
            let breakable = match prev {
                Some(previous) => can_break_between(previous, *ch),
                None => false,
            };
            if open && breakable {
                push_unit(items, &template, run, offset, start_original, *original, width, first_width, unit_space, strut);
                start_original = *original;
                unit_space = space;
                width = 0.0;
                first_width = 0.0;
            } else if !open {
                start_original = *original;
                unit_space = space;
                width = 0.0;
                first_width = 0.0;
            }
            open = true;
            width += *advance;
            first_width += *first_advance;
            prev = Some(*ch);
        }
        if open {
            push_unit(items, &template, run, offset, start_original, total, width, first_width, unit_space, strut);
        }
    }

    /// 行内格式化上下文（IFC）。
    ///
    /// 文字度量由平台给（`textMetrics` / `inline` 段），这里负责：按逐字符步进切成断行单元
    /// → 按可用宽度装行（CJK 逐字可断、拉丁整词不断、标点不落行首）→ 行盒上下沿取
    /// 「行内各项与容器 strut 的最大值」→ 逐项落位 → 把每段文字的行盒回填给绘制端。
    /// 未做：双向文字、跨元素的行内盒子折断（inline 元素整体不可分）。
    fn inline_fill(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
        // 只排容器自己的文本段：grid 的匿名网格项用（元素子盒另有自己的格子）。
        text_only: bool,
        // 同一 BFC 内当前可能影响本块行盒的浮动排除区。
        floats: &[FloatBox],
    ) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let mut strut = self.line_height_of(index, font_size);
        if matches!(self.lengths[index].line_height_kind, LineHeightKind::Normal) {
            if let Some(metrics) = &self.nodes[index].font_metrics {
                if let Some(natural) = metrics.primary_normal_line_height.filter(|value| *value > 0.0) {
                    strut = natural;
                }
            }
        }
        let white_space = self.keyword(index, "whiteSpace", "normal");
        let preserve = white_space.contains("pre");
        let nowrap = white_space.contains("nowrap") || white_space == "pre";
        // text-align 的 start/end 取决于书写方向：rtl 下 start 就是右对齐。
        let rtl = self.keyword(index, "direction", "ltr") == "rtl";
        let align = match self.keyword(index, "textAlign", "start") {
            "start" => if rtl { "right".to_string() } else { "left".to_string() },
            "end" => if rtl { "left".to_string() } else { "right".to_string() },
            // Blink 给 <caption> 的 UA 值是内部关键字 -webkit-center，计算样式原样带出。
            "-webkit-center" => "center".to_string(),
            other => other.to_string(),
        };
        let indent = self.length_key(index, "textIndent", cw, font_size).unwrap_or(0.0);
        let x_height = match &self.nodes[index].text_metrics {
            Some(metrics) if metrics.x_height > 0.0 => metrics.x_height,
            _ => font_size * 0.5,
        };
        let (strut_ascent, strut_descent) = self.strut_of(index, font_size);
        // ::first-line 的行盒 strut（没有首行样式时为 None，沿用基础 strut）。
        let first_strut = self.first_line_strut(index, font_size);
        let first_strut_line = first_strut.map(|(height, _, _)| height).unwrap_or(strut);
        let (first_ascent, first_descent) = first_strut
            .map(|(_, ascent, descent)| (ascent, descent))
            .unwrap_or((strut_ascent, strut_descent));

        let mut items: Vec<InlineItem> = Vec::new();
        let entries = self.inline_of(index);
        let mut run = 0usize;
        if !entries.is_empty() {
            for entry in entries {
                match entry {
                    InlineEntry::Text { width, ascent, descent, normal_line_height, trim_width, strut_ascent, text, text_offset, advances, natural_line_height, line_ascent, line_box_height, advance_only, first_line: first_line_opt } => {
                        let offset = (*text_offset).unwrap_or(0);
                        if *advance_only {
                            // 生成内容占位：只推进游标，不发行盒（伪元素盒由判定口径侧直接量）。
                            let mut item = self.inline_text_item(*width, *ascent, *descent, strut, natural_line_height.or(*normal_line_height), *strut_ascent);
                            if *line_ascent > 0.0 {
                                item.ascent = *line_ascent;
                                item.descent = (if *line_box_height > 0.0 { *line_box_height } else { strut }) - *line_ascent;
                            }
                            item.run = None;
                            items.push(item);
                            continue;
                        }
                        let units = advances.as_ref().filter(|list| !list.is_empty());
                        // 纯空白文本段（span 之间的换行缩进）：它没有墨迹，只推进游标。
                        let blank_text = text.as_deref().map(|value| value.trim().is_empty()).unwrap_or(false);
                        // 字身自然高：按这段真实文本量出来的那个（缺口就退回 normal 行高）。
                        let natural = natural_line_height.or(*normal_line_height);
                        match (text.as_deref(), units) {
                            (Some(value), Some(list)) if !value.is_empty() => {
                                self.push_text_units(&mut items, run, value, list, first_line_opt.as_ref(), first_strut_line, offset, *ascent, *descent, natural, strut, *strut_ascent, preserve, *line_ascent, *line_box_height);
                            }
                            _ => {
                                // 没有逐字符步进：整段当原子项（断点由外面保证）。
                                let mut item = self.inline_text_item(*width, *ascent, *descent, strut, natural, *strut_ascent);
                                if *line_ascent > 0.0 {
                                    item.ascent = *line_ascent;
                                    item.descent = (if *line_box_height > 0.0 { *line_box_height } else { strut }) - *line_ascent;
                                }
                                // 纯空白段（span 之间的换行缩进）：平台给的 ascent/descent 是 0/0，
                                // 走半行距公式会得到 (strut/2, strut/2)，再和 strut 自身的上沿 68
                                // 取 max，行盒就涨成 68+40.32=108.32（该是 80.64）。
                                // 空白段对行盒的贡献就是容器 strut 本身。
                                item.is_space = (*trim_width == Some(0.0) || blank_text) && *width > 0.0;
                                item.space = item.is_space;
                                if item.is_space {
                                    // 用**容器**的 strut 上沿：空白段自己的 strutAscent 常缺（没有墨迹），
                                    // 拿 0.8*strut 兜底会和容器上沿 68 取 max，行盒仍多出 3.5px。
                                    let (sa, _) = self.strut_of(index, font_size);
                                    item.ascent = if sa > 0.0 { sa } else { strut * 0.8 };
                                    item.descent = strut - item.ascent;
                                    item.line_metrics = Some((item.ascent, item.descent));
                                }
                                if let Some(first) = first_line_opt.as_ref() {
                                    let first_item = self.first_text_item(first, first_strut_line);
                                    let space = item.is_space;
                                    item.first = Some(FirstLineMetrics {
                                        width: first.width,
                                        ascent: if space { first_ascent } else { first_item.ascent },
                                        descent: if space { first_descent } else { first_item.descent },
                                        line_metrics: if space {
                                            Some((first_ascent, first_descent))
                                        } else {
                                            first_item.line_metrics
                                        },
                                    });
                                }
                                item.run = Some(run);
                                item.start = offset;
                                item.end = offset;
                                items.push(item);
                            }
                        }
                        run += 1;
                    }
                    InlineEntry::Element { path } => {
                        if text_only {
                            continue;
                        }
                        let kid = match self.path_index.get(path.as_str()) {
                            Some(value) => *value,
                            None => continue,
                        };
                        if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                            continue;
                        }
                        if !self.display_of(kid).contains("inline") {
                            continue;
                        }
                        // <br> 是**强制换行**：它把当前行封掉，后面的内容另起一行。
                        // 不认它时两句话接成一长串（羊了个羊的提示行差 8142px）。
                        let mut item = self.inline_element_item(kid, cw, ch, font_size, base);
                        if self.nodes[kid].tag == "br" {
                            item.force_break = true;
                        }
                        items.push(item);
                    }
                }
            }
        } else {
            // 退路：没有 inline 序列时用「自身文本 + inline 子盒」。
            if let Some(metrics) = self.nodes[index].text_metrics.clone() {
                let mut item = self.inline_text_item(metrics.width, metrics.ascent, metrics.descent, strut, metrics.normal_line_height, metrics.strut_ascent);
                item.run = Some(0);
                items.push(item);
            }
            for kid in self.kids_of(index) {
                if text_only {
                    break;
                }
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                if !self.display_of(kid).contains("inline") {
                    continue;
                }
                let mut item = self.inline_element_item(kid, cw, ch, font_size, base);
                if self.nodes[kid].tag == "br" {
                    item.force_break = true;
                }
                items.push(item);
            }
        }

        // 装行：单元级贪心。空白单元不参与「这一行是否超宽」，行首行尾的空白要裁掉。
        // group_line_top/group_ascent/group_descent 维护当前行的纵向区间，用来判断当前行
        // 是否与同一 BFC 的 float 外盒相交（float 行盒避让，CSS 2.1 §9.5）。
        let width_for = |item: &InlineItem, on_first: bool| -> f32 {
            if on_first {
                if let Some(first) = &item.first {
                    return first.width;
                }
            }
            item.width
        };
        let line_metrics_for = |item: &InlineItem, on_first: bool| -> (f32, f32) {
            if on_first {
                if let Some(first) = &item.first {
                    return first.line_metrics.unwrap_or((first.ascent, first.descent));
                }
            }
            item.line_metrics.unwrap_or((item.ascent, item.descent))
        };
        let ascent_descent_for = |item: &InlineItem, on_first: bool| -> (f32, f32) {
            if on_first {
                if let Some(first) = &item.first {
                    return (first.ascent, first.descent);
                }
            }
            (item.ascent, item.descent)
        };
        let mut lines: Vec<Vec<usize>> = Vec::new();
        let mut current: Vec<usize> = Vec::new();
        let mut used = 0.0f32;
        let mut pending_gap = 0.0f32;
        let mut first_line = true;
        let mut group_line_top = cy;
        let mut group_ascent = first_ascent;
        let mut group_descent = first_descent;
        let note_vertical = |item: &InlineItem, item_ascent: f32, item_descent: f32, ascent: &mut f32, descent: &mut f32| {
            let height = item_ascent + item_descent;
            match item.valign.as_str() {
                "middle" => {
                    let above = height / 2.0 + x_height / 2.0;
                    *ascent = ascent.max(above);
                    *descent = descent.max(height - above);
                }
                "top" | "text-top" | "bottom" | "text-bottom" => {}
                _ => {
                    *ascent = ascent.max(item_ascent);
                    *descent = descent.max(item_descent);
                }
            }
        };
        for (slot, item) in items.iter().enumerate() {
            let base_extra = item.margin_left + item.width + item.margin_right;
            let first_extra = item.margin_left + width_for(item, true) + item.margin_right;
            let extra = if first_line { first_extra } else { base_extra };
            if item.force_break {
                // <br> 自己的盒子落在**本行行尾**（宽 0、高为字体盒）：先把它挂进本行再封行，
                // 否则它的 rect 停在 (0,0,0,0)，盒对拍恒差一个。
                if item.index.is_some() && !current.is_empty() { current.push(slot); }
                if !current.is_empty() {
                    lines.push(std::mem::take(&mut current));
                    group_line_top += group_ascent + group_descent;
                }
                group_ascent = strut_ascent;
                group_descent = strut_descent;
                used = 0.0;
                pending_gap = 0.0;
                first_line = false;
                continue;
            }
            if item.space {
                // 行首空白：折叠模式下裁掉；pre 模式下它是真实宽度，要保留（影响 x）。
                if current.is_empty() && !preserve { continue; }
                let (item_ascent, item_descent) = line_metrics_for(item, first_line);
                if preserve {
                    used += extra;
                    current.push(slot);
                    note_vertical(item, item_ascent, item_descent, &mut group_ascent, &mut group_descent);
                    continue;
                }
                pending_gap += extra;
                current.push(slot);
                note_vertical(item, item_ascent, item_descent, &mut group_ascent, &mut group_descent);
                continue;
            }
            let (inset_left, inset_right) = float_line_insets(
                floats, cx, cw, group_line_top, group_line_top + group_ascent + group_descent,
            );
            let available = (cw - inset_left - inset_right).max(0.0);
            let limit = if nowrap { f32::INFINITY } else if first_line { (available - indent).max(0.0) } else { available };
            let need = used + pending_gap + extra;
            // 容差 0.25px：逐字符步进是 2 位小数的量，累加后会比强制宽度多出零点几像素，
            // 不放这点余量，一个 fit-content 的 inline 元素自己会「多换一行」。
            if !nowrap && !current.is_empty() && need > limit + 0.25 {
                // 行尾的空白不带进下一行，也不计入这一行的宽度。
                while let Some(last) = current.last() {
                    if items[*last].space { current.pop(); } else { break; }
                }
                if !current.is_empty() { lines.push(std::mem::take(&mut current)); }
                group_line_top += group_ascent + group_descent;
                group_ascent = strut_ascent;
                group_descent = strut_descent;
                used = base_extra;
                pending_gap = 0.0;
                first_line = false;
            } else {
                used = need;
                pending_gap = 0.0;
            }
            current.push(slot);
            let (item_ascent, item_descent) = line_metrics_for(item, first_line);
            note_vertical(item, item_ascent, item_descent, &mut group_ascent, &mut group_descent);
        }
        if !current.is_empty() {
            lines.push(current);
        }

        // 行盒：先按基线组与 middle 求上下沿，再让 top/bottom 贴到行盒边缘。
        let mut line_top = cy;
        let mut emitted: Vec<LineBox> = Vec::new();
        let mut is_first_line = true;
        for line in &lines {
            let mut ascent = if is_first_line { first_ascent } else { strut_ascent };
            let mut descent = if is_first_line { first_descent } else { strut_descent };
            for slot in line {
                let item = &items[*slot];
                let (item_ascent, item_descent) = line_metrics_for(item, is_first_line);
                let height = item_ascent + item_descent;
                match item.valign.as_str() {
                    "middle" => {
                        let above = height / 2.0 + x_height / 2.0;
                        ascent = ascent.max(above);
                        descent = descent.max(height - above);
                    }
                    "top" | "text-top" | "bottom" | "text-bottom" => {}
                    _ => {
                        ascent = ascent.max(item_ascent);
                        descent = descent.max(item_descent);
                    }
                }
            }
            // top/bottom 只贴行盒边缘：行盒本来就够高就不动它，只有装不下才往上/往下长。
            for slot in line {
                let item = &items[*slot];
                let (item_ascent, item_descent) = ascent_descent_for(item, is_first_line);
                let height = item_ascent + item_descent;
                let line_height = ascent + descent;
                if height <= line_height + 0.01 {
                    continue;
                }
                match item.valign.as_str() {
                    "top" | "text-top" => descent = descent.max(height - ascent),
                    "bottom" | "text-bottom" => ascent = ascent.max(height - descent),
                    _ => {}
                }
            }
            let line_height = ascent + descent;
            let (inset_left, inset_right) = float_line_insets(floats, cx, cw, line_top, line_top + line_height);
            let line_avail = (cw - inset_left - inset_right).max(0.0);
            let line_limit = if nowrap { line_avail } else if is_first_line { (line_avail - indent).max(0.0) } else { line_avail };
            // 可见宽度：首尾空白之后的区间，对齐只用它。
            let first_vis = line.iter().position(|slot| !items[*slot].space).unwrap_or(line.len());
            let last_vis = line.iter().rposition(|slot| !items[*slot].space).map(|value| value + 1).unwrap_or(first_vis);
            let mut visible = 0.0f32;
            if first_vis < last_vis {
                for slot in &line[first_vis..last_vis] {
                    let item = &items[*slot];
                    visible += item.margin_left + width_for(item, is_first_line) + item.margin_right;
                }
            }
            let aligned = match align.as_str() {
                "center" => ((line_limit - visible) / 2.0).max(0.0),
                "right" | "end" => (line_limit - visible).max(0.0),
                _ => 0.0,
            };
            let mut cursor = cx + inset_left + if is_first_line { indent } else { 0.0 } + aligned;
            // 同一文本段在同一行里的连续单元合并成一个行盒（Chrome 也是按文本节点报）。
            let mut open: Option<(usize, usize, usize, f32, f32)> = None;
            let mut spanned: Option<(usize, f32)> = None;
            let flush = |open: &mut Option<(usize, usize, usize, f32, f32)>, emitted: &mut Vec<LineBox>, baseline: f32| {
                if let Some((_, start, end, x, width)) = open.take() {
                    if end > start && width > 0.0 {
                        emitted.push(LineBox { start, end, x, width, baseline });
                    }
                }
            };
            for slot in line {
                let item = &items[*slot];
                cursor += item.margin_left;
                if let Some(kid) = item.index {
                    let height = item.ascent + item.descent;
                    let offset = match item.valign.as_str() {
                        "middle" => ascent - (height / 2.0 + x_height / 2.0),
                        "top" | "text-top" => 0.0,
                        "bottom" | "text-bottom" => line_height - height,
                        _ => ascent - item.ascent,
                    };
                    let y = line_top + offset;
                    let content_w = (item.width - self.intrinsic_chrome(kid, cw, font_size)).max(0.0);
                    self.layout_box(kid, cursor, y, cw, ch, font_size, base, Some((content_w, None)), &[]);
                    // 行内盒对外报的是**字体盒**（ascent + descent）再套上内边距与边框，不是内容盒：
                    // Chrome 的 client rect 对 inline 元素就是各片段字体盒的并集；line-height 只决定
                    // 行盒，不决定这个盒自己的高度（gradient-text 的 .tag 因此差 4px）。
                    if self.display_of(kid) == "inline" {
                        if let Some(metrics) = self.nodes[kid].text_metrics.clone() {
                            let kid_style = self.style_of(kid);
                            let kid_font = self.font_size_of(kid, font_size);
                            let padding = self.padding_edges(kid, &kid_style, cw, kid_font);
                            let border = self.border_edges(kid, &kid_style, cw, kid_font);
                            let content_top = y + item.ascent - metrics.ascent;
                            let content_h = metrics.ascent + metrics.descent;
                            let content_x = cursor + border.left + padding.left;
                            if let Some(entry) = self.out[kid].as_mut() {
                                entry.rect = [
                                    cursor,
                                    content_top - border.top - padding.top,
                                    content_w + padding.horizontal() + border.horizontal(),
                                    content_h + padding.vertical() + border.vertical(),
                                ];
                                entry.content = [content_x, content_top, content_w, content_h];
                            }
                        }
                    }
                    // <br>：Chrome 报的是行尾处「宽 0、高为字体盒」的盒子，垂直居中在本行的行盒里，
                    // 不是它自己排出来的内容盒（12px + line-height 1.6 时是 16 高、下沉 1.575）。
                    if self.nodes[kid].tag == "br" {
                        let kid_font = self.font_size_of(kid, font_size);
                        let (font_ascent, font_descent) = match self.nodes[kid].font_metrics.as_ref() {
                            Some(metrics) => (metrics.ascent, metrics.descent),
                            None => (kid_font * 0.8, kid_font * 0.2),
                        };
                        let font_box = if font_ascent + font_descent > 0.0 {
                            font_ascent + font_descent
                        } else {
                            kid_font
                        };
                        // Chrome aligns the zero-width <br> box on the line baseline, not
                        // centered in the line box: normal line-height rows offset it by
                        // (line ascent - font ascent), while the old centering formula was
                        // 1px off when the primary strut differed from fallback metrics.
                        let _ = (line_height, font_box);
                        let br_y = line_top + ascent - font_ascent;
                        if let Some(entry) = self.out[kid].as_mut() {
                            entry.rect = [cursor, br_y, 0.0, font_box];
                            entry.content = [cursor, br_y, 0.0, font_box];
                        }
                    }
                    cursor += item.width + item.margin_right;
                    continue;
                }
                let selected_width = width_for(item, is_first_line);
                let Some(run_index) = item.run else {
                    cursor += selected_width + item.margin_right;
                    continue;
                };
                if item.space {
                    // 行内空白：先记成「待提交」，同一段后面还有字才算进这一行。
                    if let Some((run_now, _, end, _, width)) = open {
                        if run_now == run_index {
                            // 连续多个空白要**累加**：从 open 的 end 重算会把前面几个空白覆盖掉，
                            // pre-wrap 里连续三个空格只有第一个算进行宽（行也少切两个字）。
                            let (base_end, base_width) = spanned.unwrap_or((end, width));
                            spanned = Some((base_end + (item.end - item.start), base_width + selected_width));
                        }
                    }
                    cursor += selected_width + item.margin_right;
                    continue;
                }
                match open {
                    Some((run_now, start, end, x, width)) if run_now == run_index => {
                        let (end, width) = spanned.take().unwrap_or((end, width));
                        open = Some((run_now, start, end + (item.end - item.start), x, width + selected_width));
                    }
                    _ => {
                        flush(&mut open, &mut emitted, line_top + ascent);
                        spanned = None;
                        open = Some((run_index, item.start, item.end, cursor, selected_width));
                    }
                }
                cursor += selected_width + item.margin_right;
            }
            flush(&mut open, &mut emitted, line_top + ascent);
            line_top += line_height;
            is_first_line = false;
        }
        self.lines_of.insert(index, emitted);
        (line_top - cy).max(0.0)
    }
    fn intrinsic_chrome(&self, index: usize, cw: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let padding = self.padding_edges(index, &style_value, cw, font_size);
        let border = self.border_edges(index, &style_value, cw, font_size);
        padding.horizontal() + border.horizontal()
    }

    fn is_grid_container(&self, index: usize) -> bool {
        self.grid_containers[index]
    }

    fn margin_edges(&self, index: usize, style_value: &Value, basis: f32, font: f32) -> Edges {
        resolve_edges(
            &self.margin_px[index],
            style_value,
            ["marginTop", "marginRight", "marginBottom", "marginLeft"],
            basis,
            font,
        )
    }

    fn padding_edges(&self, index: usize, style_value: &Value, basis: f32, font: f32) -> Edges {
        resolve_edges(
            &self.padding_px[index],
            style_value,
            ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"],
            basis,
            font,
        )
    }

    fn border_edges(&self, index: usize, style_value: &Value, basis: f32, font: f32) -> Edges {
        resolve_edges(
            &self.border_px[index],
            style_value,
            ["borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth"],
            basis,
            font,
        )
    }

    /// 匿名网格项的最大内容宽：容器自己的文本段（裁掉首尾空白）之和。
    fn anonymous_text_width(&self, index: usize) -> f32 {
        match &self.nodes[index].inline {
            Some(entries) => entries
                .iter()
                .map(|entry| match entry {
                    InlineEntry::Text { width, trim_width, .. } => trim_width.unwrap_or(*width),
                    InlineEntry::Element { .. } => 0.0,
                })
                .sum(),
            None => self.nodes[index].text_metrics.as_ref().map(|metrics| metrics.width).unwrap_or(0.0),
        }
    }

    /// grid：轨道（fixed / fr / auto）+ gap + 显式放置 + 行优先自动填充。
    /// 未做：`grid-auto-flow: column`、命名线、`subgrid`、自动行高按内容分配（按最大项近似）。
    /// subgrid 切片：取父网格在子容器所跨线段上的已定轨道尺寸与命名线（改写成 Fixed 轨道）。
    fn subgrid_slice(&self, index: usize, is_col: bool) -> Option<(Vec<TrackSpec>, Vec<Vec<String>>)> {
        let parent = self.grid_parents.last()?;
        let &(origin_col, origin_row, span_col, span_row) = self.subgrid_origins.get(&index)?;
        let (sizes, all_lines, origin, span) = if is_col {
            (&parent.col_sizes, &parent.col_lines, origin_col, span_col)
        } else {
            (&parent.row_sizes, &parent.row_lines, origin_row, span_row)
        };
        let end = (origin + span).min(sizes.len());
        let start = origin.min(end);
        let tracks: Vec<TrackSpec> = sizes[start..end].iter().map(|v| TrackSpec::Fixed(*v)).collect();
        let line_end = (end + 1).min(all_lines.len());
        let line_start = (start + 1).min(all_lines.len());
        let mut lines: Vec<Vec<String>> = if line_start <= line_end && line_end > 0 {
            all_lines[start.min(line_end.saturating_sub(1))..line_end].to_vec()
        } else {
            Vec::new()
        };
        while lines.len() < tracks.len() + 1 {
            lines.push(Vec::new());
        }
        lines.truncate(tracks.len() + 1);
        Some((tracks, lines))
    }

    fn grid_layout(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
    ) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let column_gap = self.resolved_px_key(index, "columnGap", 0.0, font_size);
        let row_gap = self.resolved_px_key(index, "rowGap", 0.0, font_size);
        let cols_raw = self.raw(index, "gridTemplateColumns");
        let rows_raw = self.raw(index, "gridTemplateRows");
        // subgrid：沿父网格的轨道与命名线切片（起源在父格定型时已登记在 subgrid_origins）；
        // 没有父网格信息时退回普通模板解析（auto 轨道）。
        let (mut columns, mut col_lines) = if template_is_subgrid(&cols_raw) {
            match self.subgrid_slice(index, true) {
                Some((tracks, mut lines)) => {
                    lines.first_mut().map(|first| first.extend(subgrid_extra_names(&cols_raw)));
                    (tracks, lines)
                }
                None => parse_named_tracks(&cols_raw, cw, font_size, column_gap),
            }
        } else {
            parse_named_tracks(&cols_raw, cw, font_size, column_gap)
        };
        let (mut rows, mut row_lines) = if template_is_subgrid(&rows_raw) {
            match self.subgrid_slice(index, false) {
                Some((tracks, mut lines)) => {
                    lines.first_mut().map(|first| first.extend(subgrid_extra_names(&rows_raw)));
                    (tracks, lines)
                }
                None => parse_named_tracks(&rows_raw, ch, font_size, row_gap),
            }
        } else {
            parse_named_tracks(&rows_raw, ch, font_size, row_gap)
        };
        let explicit_cols = columns.len();
        let explicit_rows = rows.len();

        let areas = parse_areas(&self.raw(index, "gridTemplateAreas"));
        add_area_names(&mut col_lines, &areas, false);
        add_area_names(&mut row_lines, &areas, true);
        let mut cells: Vec<Cell> = Vec::new();
        for kid in self.kids_of(index) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            let kid_style = self.style_of(kid);
            let area_name = style::text_of(&kid_style, "gridArea");
            let row_start_raw = style::text_of(&kid_style, "gridRowStart");
            let row_end_raw = style::text_of(&kid_style, "gridRowEnd");
            let col_start_raw = style::text_of(&kid_style, "gridColumnStart");
            let col_end_raw = style::text_of(&kid_style, "gridColumnEnd");
            let named = if !area_name.is_empty() && area_name != "auto" && !area_name.contains('/')
                && area_name.parse::<usize>().is_err() && !area_name.starts_with("span")
            {
                areas.get(area_name)
            } else if !row_start_raw.is_empty() && row_start_raw != "auto"
                && row_start_raw.parse::<usize>().is_err() && !row_start_raw.starts_with("span")
            {
                areas.get(row_start_raw)
            } else {
                None
            };
            if let Some((row, col, row_span, col_span)) = named {
                cells.push(Cell {
                    index: kid,
                    col: *col,
                    col_span: *col_span,
                    row: *row,
                    row_span: *row_span,
                    explicit_col: true,
                    explicit_row: true,
                });
                continue;
            }
            let (col_start, col_span) = resolve_grid_axis(&col_start_raw, &col_end_raw, &col_lines, explicit_cols);
            let (row_start, row_span) = resolve_grid_axis(&row_start_raw, &row_end_raw, &row_lines, explicit_rows);
            cells.push(Cell {
                index: kid,
                col: col_start.unwrap_or(0),
                col_span,
                row: row_start.unwrap_or(0),
                row_span,
                explicit_col: col_start.is_some(),
                explicit_row: row_start.is_some(),
            });
        }

        // 匿名网格项：容器自己的非空白文本会变成一个匿名 item 参与排格
        // （CSS Grid §4；纯空白文本序列不渲染，不生成 item）。
        let has_anon_text = match &self.nodes[index].inline {
            Some(entries) => entries.iter().any(|entry| match entry {
                InlineEntry::Text { width, trim_width, .. } => trim_width.unwrap_or(*width) > 0.01,
                InlineEntry::Element { .. } => false,
            }),
            None => !self.nodes[index].text.trim().is_empty(),
        };
        if has_anon_text {
            cells.push(Cell {
                index: ANON,
                col: 0,
                col_span: 1,
                row: 0,
                row_span: 1,
                explicit_col: false,
                explicit_row: false,
            });
        }

        // 占用表：行优先自动填充时跳过已被显式项占掉的格。
        let mut occupied: Vec<Vec<bool>> = Vec::new();
        let ensure = |occupied: &mut Vec<Vec<bool>>, rows: usize, cols: usize| {
            while occupied.len() < rows { occupied.push(vec![false; cols.max(1)]); }
            for row in occupied.iter_mut() { while row.len() < cols.max(1) { row.push(false); } }
        };
        let take = |occupied: &mut Vec<Vec<bool>>, row: usize, col: usize, row_span: usize, col_span: usize| {
            ensure(occupied, row + row_span, col + col_span);
            for r in row..row + row_span { for c in col..col + col_span { occupied[r][c] = true; } }
        };
        let free = |occupied: &Vec<Vec<bool>>, row: usize, col: usize, row_span: usize, col_span: usize| -> bool {
            for r in row..row + row_span {
                for c in col..col + col_span {
                    if let Some(line) = occupied.get(r) {
                        if *line.get(c).unwrap_or(&false) { return false; }
                    }
                }
            }
            true
        };

        let mut column_count = columns.len();
        // 按 CSS Grid §8.5 的自动放置顺序：
        //   1) 行列都有号的先落位；
        //   2) 只定行的：行固定，列从 0 找第一个放得下的；
        //   3) 其余（自动 + 只定列）**按文档顺序**走同一个游标。
        //
        // 第 3 步不能拆成「先放只定列的、再放自动的」——那会让只定列的子项插到
        // 它前面的自动项之前。水果忍者的模式卡就是反例：glyph(grid-row:1/3)、
        // copy(自动)、best(grid-column:2)；提前放 best 会把它按在第 2 列第 1 行，
        // copy 掉到第 1 列第 2 行，整张卡多一行（高 101.5 而非 80.3，整块内容顶高 14px）。
        let mut placed: Vec<usize> = Vec::new();
        for (slot, cell) in cells.iter().enumerate() {
            if cell.explicit_col && cell.explicit_row {
                column_count = column_count.max(cell.col + cell.col_span);
                take(&mut occupied, cell.row, cell.col, cell.row_span, cell.col_span);
                placed.push(slot);
            }
        }
        let mut row_count = occupied.len();
        for slot in 0..cells.len() {
            if placed.contains(&slot) { continue; }
            let (row, row_span, col_span, explicit_row, explicit_col) = {
                let cell = &cells[slot];
                (cell.row, cell.row_span, cell.col_span, cell.explicit_row, cell.explicit_col)
            };
            if !explicit_row || explicit_col { continue; }
            let mut col = 0usize;
            while !free(&occupied, row, col, row_span, col_span) { col += 1; }
            cells[slot].col = col;
            column_count = column_count.max(col + col_span);
            take(&mut occupied, row, col, row_span, col_span);
            placed.push(slot);
        }
        // 自动填充：行优先，从左到右找第一个放得下的位置（只定列的项把游标移到那一列）。
        let flow = self.raw(index, "gridAutoFlow").to_lowercase();
        let column_flow = flow.split_whitespace().any(|part| part == "column");
        let dense = flow.split_whitespace().any(|part| part == "dense");
        if column_flow {
            // 列优先：沿一列向下填，行数由显式行模板决定（没有模板时按 1 行），
            // 一行满了再开下一列。Chrome 在无显式行时会把 5 项排成 5 列 1 行。
            let row_limit = rows.len().max(1);
            let mut cursor_col = 0usize;
            let mut cursor_row = 0usize;
            for slot in 0..cells.len() {
                if placed.contains(&slot) { continue; }
                let (col_span, row_span, explicit_col, cell_col) = {
                    let cell = &cells[slot];
                    (cell.col_span, cell.row_span, cell.explicit_col, cell.col)
                };
                let (mut row, mut col) = if explicit_col {
                    (0, cell_col)
                } else if dense {
                    let mut found = (0usize, 0usize);
                    'search: for candidate_col in 0.. {
                        for candidate_row in 0..row_limit {
                            if free(&occupied, candidate_row, candidate_col, row_span, col_span) {
                                found = (candidate_row, candidate_col);
                                break 'search;
                            }
                        }
                    }
                    found
                } else {
                    loop {
                        if cursor_row + row_span > row_limit {
                            cursor_col += 1;
                            cursor_row = 0;
                        }
                        if free(&occupied, cursor_row, cursor_col, row_span, col_span) {
                            break (cursor_row, cursor_col);
                        }
                        cursor_row += 1;
                    }
                };
                if col_span > 1 && explicit_col && !dense {
                    // 只定列的项仍从当前列向下找，游标按它的行推进。
                    row = cursor_row;
                    while !free(&occupied, row, col, row_span, col_span) { row += 1; }
                }
                cells[slot].row = row;
                cells[slot].col = col;
                column_count = column_count.max(col + col_span);
                take(&mut occupied, row, col, row_span, col_span);
                cursor_col = col;
                cursor_row = row + row_span;
                if cursor_row >= row_limit { cursor_col += 1; cursor_row = 0; }
                placed.push(slot);
            }
        } else {
        let mut cursor_row = 0usize;
        let mut cursor_col = 0usize;
        for slot in 0..cells.len() {
            if placed.contains(&slot) { continue; }
            let (col_span, row_span, explicit_col, cell_col) = {
                let cell = &cells[slot];
                (cell.col_span, cell.row_span, cell.explicit_col, cell.col)
            };
            if explicit_col {
                // 游标列往回退就换行，然后在这一列向下找空位（sparse 语义）。
                if cell_col < cursor_col { cursor_row += 1; }
                cursor_col = cell_col;
                let mut explicit_row_at = cursor_row;
                while !free(&occupied, explicit_row_at, cursor_col, row_span, col_span) { explicit_row_at += 1; }
                cells[slot].row = explicit_row_at;
                cells[slot].col = cursor_col;
                column_count = column_count.max(cursor_col + col_span);
                take(&mut occupied, explicit_row_at, cursor_col, row_span, col_span);
                cursor_row = explicit_row_at;
                placed.push(slot);
                continue;
            }
            let (row, col) = if dense {
                let mut found = (0usize, 0usize);
                'search: for candidate_row in 0.. {
                    for candidate_col in 0..column_count.max(1) {
                        if candidate_col + col_span > column_count.max(1) { continue; }
                        if free(&occupied, candidate_row, candidate_col, row_span, col_span) {
                            found = (candidate_row, candidate_col);
                            break 'search;
                        }
                    }
                }
                found
            } else {
                let mut row = cursor_row;
                let mut col = cursor_col;
                loop {
                    if col + col_span > column_count.max(1) {
                        col = 0;
                        row += 1;
                        continue;
                    }
                    if free(&occupied, row, col, row_span, col_span) { break; }
                    col += 1;
                    if col > column_count.max(1) { col = 0; row += 1; }
                }
                (row, col)
            };
            cells[slot].col = col;
            cells[slot].row = row;
            take(&mut occupied, row, col, row_span, col_span);
            cursor_row = row;
            cursor_col = col + col_span;
            placed.push(slot);
        }
        }
        for cell in &cells {
            column_count = column_count.max(cell.col + cell.col_span);
            row_count = row_count.max(cell.row + cell.row_span);
        }

        // subgrid 子容器的格子起源：它切片时按 (列线, 行线, 列跨, 行跨) 取父轨道。
        // 必须在定尺寸探针之前登记——探针会调 layout_box 进子容器。
        for cell in &cells {
            if cell.index == ANON { continue; }
            let kid_style = self.style_of(cell.index);
            if template_is_subgrid(&self.raw(cell.index, "gridTemplateColumns"))
                || template_is_subgrid(&self.raw(cell.index, "gridTemplateRows")) {
                self.subgrid_origins.insert(cell.index, (cell.col, cell.row, cell.col_span, cell.row_span));
            }
        }

        // auto-fit：没有用到的尾部轨道会塌缩，剩余空间分给有内容的轨道。
        // auto-fill 保留空轨道（本函数上面已按可用宽算好数量）。
        if self.raw(index, "gridTemplateColumns").contains("auto-fit") {
            let used_columns = cells.iter().map(|cell| cell.col + cell.col_span).max().unwrap_or(0);
            if used_columns > 0 && used_columns < columns.len() {
                columns.truncate(used_columns);
                column_count = used_columns;
            }
        }

        // 隐式轨道：模板不够长时优先用 grid-auto-rows / grid-auto-columns，
        // 否则退回 auto。`repeat(auto-fill)` 已经展开成显式轨道，这里只补放置产生的额外行列。
        let explicit_columns = columns.len();
        let explicit_rows = rows.len();
        let auto_columns = parse_tracks(&self.raw(index, "gridAutoColumns"), cw, font_size, column_gap);
        let auto_rows = parse_tracks(&self.raw(index, "gridAutoRows"), ch, font_size, row_gap);
        while columns.len() < column_count {
            let index = columns.len() - explicit_columns;
            columns.push(if auto_columns.is_empty() {
                TrackSpec::Auto
            } else {
                clone_track(&auto_columns[index % auto_columns.len()])
            });
        }
        while rows.len() < row_count {
            let index = rows.len() - explicit_rows;
            rows.push(if auto_rows.is_empty() {
                TrackSpec::Auto
            } else {
                clone_track(&auto_rows[index % auto_rows.len()])
            });
        }

        // 列宽：auto 先按占用项的最大内容宽，fr 再分剩下的空间。
        // 模板可能比格子占用到的行列更长（例如只有文本子项、或显式模板行多于自动放置），
        // 尺寸表按「占用数」与「模板长度」的较大者分配，否则下面按模板写回时会越界 panic。
        let mut column_sizes: Vec<f32> = vec![0.0; column_count.max(columns.len())];
        for (col, spec) in columns.iter().enumerate() {
            if let TrackSpec::Fixed(value) = spec { column_sizes[col] = *value; }
        }
        for (slot, cell) in cells.iter().enumerate() {
            if columns.get(cell.col).map(|spec| matches!(spec, TrackSpec::Auto)).unwrap_or(false) {
                let width = if cell.index == ANON {
                    self.anonymous_text_width(index)
                } else {
                    self.intrinsic_width(cell.index, cw, font_size)
                };
                column_sizes[cell.col] = column_sizes[cell.col].max(width);
                let _ = slot;
            }
        }
        let gaps_w = column_gap * (column_count as f32 - 1.0).max(0.0);
        let fixed_w: f32 = column_sizes.iter().sum();
        let fr_sum: f32 = columns.iter().map(|spec| match spec { TrackSpec::Fr(value) => *value, _ => 0.0 }).sum();
        if fr_sum > 0.0 {
            let leftover = (cw - fixed_w - gaps_w).max(0.0);
            for (col, spec) in columns.iter().enumerate() {
                if let TrackSpec::Fr(value) = spec { column_sizes[col] = leftover * value / fr_sum; }
            }
        }
        // auto 列先按 justify-content（normal≈stretch）吃掉剩余宽度，再量 auto 行高：
        // 行高预量必须用最终列宽，否则单一 auto 列按 max-content 窄宽换行算出的行高
        // 会在列拉伸后留下幻影空白（PAT-23 菜单行 +60 / PAT-24 教程步 +34）。
        let gaps_w = column_gap * (column_count as f32 - 1.0).max(0.0);
        let used_w: f32 = column_sizes.iter().sum::<f32>() + gaps_w;
        let mut offset_x = 0.0f32;
        let free_w = if cw > 0.0 { (cw - used_w).max(0.0) } else { 0.0 };
        if free_w > 0.5 {
            match grid_content_keyword(&self.keyword(index, "justifyContent", "normal")) {
                "stretch" => {
                    let autos: Vec<usize> = columns.iter().enumerate().filter(|(_, spec)| matches!(spec, TrackSpec::Auto)).map(|(index, _)| index).collect();
                    if !autos.is_empty() {
                        let share = free_w / autos.len() as f32;
                        for index in autos { column_sizes[index] += share; }
                    }
                }
                "center" => offset_x = free_w / 2.0,
                "end" => offset_x = free_w,
                _ => {}
            }
        }

        // 把本层网格信息压栈，供 subgrid 子容器切片（列尺寸此刻已定；行尺寸先给固定值，
        // 定尺寸结束后在 place_grid 前刷新为最终值）。
        let grid_depth = self.grid_parents.len();
        self.grid_parents.push(GridInfo {
            col_sizes: column_sizes[..columns.len().min(column_sizes.len())].to_vec(),
            row_sizes: rows.iter().map(|spec| match spec { TrackSpec::Fixed(v) => *v, _ => 0.0 }).collect(),
            col_lines: col_lines.clone(),
            row_lines: row_lines.clone(),
        });

        // 行高：模板固定值 + 其余按内容（显式高度或量一次）。
        let mut row_sizes: Vec<f32> = vec![0.0; row_count.max(rows.len())];
        for (row, spec) in rows.iter().enumerate() {
            if let TrackSpec::Fixed(value) = spec { row_sizes[row] = *value; }
        }
        for cell in &cells {
            if row_sizes[cell.row] > 0.0 { continue; }
            // 跨行项不参与 per-row 的 max：它按 CSS Grid §8.5 均摊（见下面那趟）。
            if cell.row_span > 1 { continue; }
            let height = if cell.index == ANON {
                self.line_height_of(index, font_size)
            } else {
                let kid_style = self.style_of(cell.index);
                let kid_font = self.font_size_of(cell.index, font_size);
                match self.length_key(cell.index, "height", 0.0, kid_font) {
                    Some(value) => value,
                    None => {
                        let laid = self.layout_box(cell.index, 0.0, 0.0, column_sizes[cell.col].max(0.0), ch, kid_font, base, None, &[]);
                        laid.rect[3]
                    }
                }
            };
            row_sizes[cell.row] = row_sizes[cell.row].max(height);
        }

        // 跨行项：按跨度从小到大，把超出已占高度的部分均摊到它跨的这几行（CSS Grid §8.5 第 3 步）。
        let mut spanning: Vec<&Cell> = cells.iter().filter(|cell| cell.row_span > 1).collect();
        spanning.sort_by_key(|cell| cell.row_span);
        for cell in spanning {
            let height = if cell.index == ANON {
                self.line_height_of(index, font_size) * cell.row_span as f32
            } else {
                let kid_style = self.style_of(cell.index);
                let kid_font = self.font_size_of(cell.index, font_size);
                match self.length_key(cell.index, "height", 0.0, kid_font) {
                    Some(value) => value,
                    None => {
                        let col_last = (cell.col + cell.col_span).min(column_sizes.len());
                        let mut col_w = column_gap * (col_last.saturating_sub(cell.col).saturating_sub(1) as f32);
                        for col in cell.col..col_last { col_w += column_sizes[col]; }
                        let laid = self.layout_box(cell.index, 0.0, 0.0, col_w.max(0.0), ch, kid_font, base, None, &[]);
                        laid.rect[3]
                    }
                }
            };
            let last = (cell.row + cell.row_span).min(row_sizes.len());
            if last <= cell.row { continue; }
            let mut current = row_gap * ((last - cell.row).saturating_sub(1) as f32);
            for row in cell.row..last { current += row_sizes[row]; }
            if height > current + 0.01 {
                let share = (height - current) / (last - cell.row) as f32;
                for row in cell.row..last { row_sizes[row] += share; }
            }
        }
                // 剩余空间分配：`align-content` / `justify-content`。
        //
        // 默认值 normal 在 grid 里等价 stretch：**auto 轨道**吃掉剩余空间。少这一步，
        // 单一 auto 轨道就永远等于内容尺寸，`place-items:center` 因此没有着力点——
        // 羊了个羊的菜单卡会贴在容器左上角，而不是居中。
        let gaps_h = row_gap * (row_count as f32 - 1.0).max(0.0);
        let used_h: f32 = row_sizes.iter().take(row_count).sum::<f32>() + gaps_h;
        let mut offset_y = 0.0f32;
        let free_h = if ch > 0.0 { (ch - used_h).max(0.0) } else { 0.0 };
        if free_h > 0.5 {
            match grid_content_keyword(&self.keyword(index, "alignContent", "normal")) {
                "stretch" => {
                    let autos: Vec<usize> = rows.iter().enumerate().filter(|(_, spec)| matches!(spec, TrackSpec::Auto)).map(|(index, _)| index).collect();
                    if !autos.is_empty() {
                        let share = free_h / autos.len() as f32;
                        for index in autos { row_sizes[index] += share; }
                    }
                }
                "center" => offset_y = free_h / 2.0,
                "end" => offset_y = free_h,
                _ => {}
            }
        }

        // 定尺寸已全量完成：把最终轨道尺寸刷回栈，供 place_grid 两趟探针里的 subgrid 子容器切片。
        if let Some(info) = self.grid_parents.get_mut(grid_depth) {
            info.col_sizes = column_sizes[..columns.len().min(column_sizes.len())].to_vec();
            info.row_sizes = row_sizes[..rows.len().min(row_sizes.len())].to_vec();
        }

        // 第一趟：按自然尺寸排，只为拿到真实内容高。        // 第一趟：按自然尺寸排，只为拿到真实内容高。
        self.place_grid(&cells, &rows, &column_sizes, &row_sizes, column_gap, row_gap, cx + offset_x, cy + offset_y, ch, font_size, base, index, false);

        // 自动行高回算：容器靠 auto 行定尺时，行高必须由**落位后**的实际外框撑起来。
        // 少了这一步，菜单卡只有 padding 那么高，子盒溢出格子外——底板不画，命中测试
        // 落到祖先上，按钮点不动。
        let mut grew = false;
        for cell in &cells {
            if cell.index == ANON { continue; }
            // 跨行项同样跳过：它的 rect[3] 是自己的高，拿来抬单行最小值会把均摊结果作废。
            if cell.row_span > 1 { continue; }
            if !rows.get(cell.row).map(|spec| matches!(spec, TrackSpec::Auto)).unwrap_or(false) { continue; }
            let used = match self.out.get(cell.index).and_then(|slot| slot.as_ref()) {
                Some(entry) => {
                    let kid_style = self.style_of(cell.index);
                    let kid_font = self.font_size_of(cell.index, font_size);
                    let margin = self.margin_edges(cell.index, &kid_style, cw, kid_font);
                    entry.rect[3] + margin.vertical()
                }
                None => 0.0,
            };
            if used > row_sizes[cell.row] + 0.01 {
                row_sizes[cell.row] = used;
                grew = true;
            }
        }
        // 第二趟：行高已定，stretch 的项这时才撑到行高（居中/靠端也按最终尺寸算）。
        let _ = grew;
        self.place_grid(&cells, &rows, &column_sizes, &row_sizes, column_gap, row_gap, cx + offset_x, cy + offset_y, ch, font_size, base, index, true);

        self.grid_parents.truncate(grid_depth);
let total_rows: f32 = row_sizes.iter().sum::<f32>() + row_gap * (row_count as f32 - 1.0).max(0.0);
        if ch > 0.0 { ch } else { total_rows.max(0.0) }
    }


    /// 把格子里的项摆到各自的位置上。
    ///
    /// 三条语义缺一不可（羊了个羊的菜单卡三条全踩过）：
    ///  - 显式 width/height 优先，不能被格子的可用尺寸覆盖；
    ///  - justify-items / align-items 不是 stretch 时尺寸取 fit-content 并居中/靠端；
    ///  - 高度 auto 时**不**强制成行高，否则回算自然高度拿到的只是被压扁后的值。
    #[allow(clippy::too_many_arguments)]
    fn place_grid(
        &mut self,
        cells: &[Cell],
        rows: &[TrackSpec],
        column_sizes: &[f32],
        row_sizes: &[f32],
        column_gap: f32,
        row_gap: f32,
        cx: f32,
        cy: f32,
        ch: f32,
        font_size: f32,
        base: Option<[f32; 4]>,
        container: usize,
        // 第一趟按自然尺寸排（行高要靠它回算），第二趟才把 stretch 的项撑到行高。
        final_pass: bool,
    ) {
        let style_value = self.style_of(container);
        let justify = grid_align_keyword(&self.keyword(container, "justifyItems", "normal"));
        let align = grid_align_keyword(&self.keyword(container, "alignItems", "normal"));
        let _ = rows;
        for cell in cells {
            let mut x = cx;
            for col in 0..cell.col { x += column_sizes[col] + column_gap; }
            let mut y = cy;
            for row in 0..cell.row { y += row_sizes[row] + row_gap; }
            let mut width = 0.0f32;
            for offset in 0..cell.col_span {
                if let Some(size) = column_sizes.get(cell.col + offset) { width += *size; }
            }
            width += column_gap * (cell.col_span as f32 - 1.0).max(0.0);
            let mut height = 0.0f32;
            for offset in 0..cell.row_span {
                if let Some(size) = row_sizes.get(cell.row + offset) { height += *size; }
            }
            height += row_gap * (cell.row_span as f32 - 1.0).max(0.0);

            if cell.index == ANON {
                // 匿名文本项：justify-items / align-items 决定它在格子里的位置；
                // 不是 stretch 时尺寸是 shrink-to-fit（宽取最大内容宽，高取行盒高）。
                let max_content = self.anonymous_text_width(container);
                let natural_h = self.line_height_of(container, font_size);
                let item_w = if justify == "stretch" { width } else { max_content.min(width) };
                let item_h = if align == "stretch" { height } else { natural_h.min(height) };
                let item_x = x + match justify {
                    "center" => (width - item_w) / 2.0,
                    "end" => width - item_w,
                    _ => 0.0,
                };
                let item_y = y + match align {
                    "center" => (height - item_h) / 2.0,
                    "end" => height - item_h,
                    _ => 0.0,
                };
                self.inline_fill(container, item_x, item_y, item_w, item_h, font_size, base, true, &[]);
                continue;
            }

            let kid_font = self.font_size_of(cell.index, font_size);
            let kid_style = self.style_of(cell.index);
            let self_justify = self.keyword(cell.index, "justifySelf", "auto");
            let self_align = self.keyword(cell.index, "alignSelf", "auto");
            let cell_justify = if self_justify.is_empty() || self_justify == "auto" || self_justify == "normal" {
                justify
            } else {
                grid_align_keyword(self_justify)
            };
            let cell_align = if self_align.is_empty() || self_align == "auto" || self_align == "normal" {
                align
            } else {
                grid_align_keyword(self_align)
            };
            let kid_margin = self.margin_edges(cell.index, &kid_style, width, kid_font);
            let kid_padding = self.padding_edges(cell.index, &kid_style, width, kid_font);
            let kid_border = self.border_edges(cell.index, &kid_style, width, kid_font);
            let chrome = kid_padding.horizontal() + kid_border.horizontal();
            let chrome_v = kid_padding.vertical() + kid_border.vertical();
            let border_box = self.keyword(cell.index, "boxSizing", "content-box") == "border-box";
            let avail_w = (width - kid_margin.horizontal()).max(0.0);
            let declared_w = self.length_key(cell.index, "width", width, kid_font);
            let declared_h = self.length_key(cell.index, "height", height, kid_font);
            let content_w = match declared_w {
                Some(value) => if border_box { (value - chrome).max(0.0) } else { value.max(0.0) },
                None if cell_justify == "stretch" => (avail_w - chrome).max(0.0),
                None => self
                    .intrinsic_width(cell.index, avail_w, kid_font)
                    .min((avail_w - chrome).max(0.0))
                    .max(0.0),
            };
            let content_h = match declared_h {
                Some(value) => Some(if border_box { (value - chrome_v).max(0.0) } else { value.max(0.0) }),
                // 第一趟不撑：撑了子项就永远只有行高那么高，回算自然高度时拿到的是
                // 自己被压扁后的值（菜单卡 60px → 内容溢出格子外）。
                None if final_pass && cell_align == "stretch" => Some((height - kid_margin.vertical() - chrome_v).max(0.0)),
                None => None,
            };
            let forced = Some((content_w, content_h));
            let laid = self.layout_box(cell.index, x + kid_margin.left, y + kid_margin.top, avail_w, ch, kid_font, base, forced, &[]);
            let used_w = laid.rect[2] + kid_margin.horizontal();
            let used_h = laid.rect[3] + kid_margin.vertical();
            let dx = match cell_justify {
                "center" => (width - used_w) / 2.0,
                "end" => width - used_w,
                _ => 0.0,
            };
            let dy = match cell_align {
                "center" => (height - used_h) / 2.0,
                "end" => height - used_h,
                _ => 0.0,
            };
            if dx.abs() > 0.01 || dy.abs() > 0.01 {
                self.layout_box(cell.index, x + kid_margin.left + dx, y + kid_margin.top + dy, avail_w, ch, kid_font, base, forced, &[]);
            }
        }
    }

    fn is_table_container(&self, index: usize) -> bool {
        matches!(self.display_of(index), "table" | "inline-table")
    }

    /// 单元格的 max-content 宽：内容宽度 + 内边距 + 边框。
    /// 单元格的边框盒宽：指定 width 时按 box-sizing 折算（border-box 直接用，
    /// content-box 加 padding+border）；没指定取 max-content + chrome。
    /// collapse 模型下边框居中于格线，格内只含半边框（左右各半），按半边算外宽。
    fn cell_outer_width(&self, cell: usize, cw: f32, font: f32, collapse: bool) -> f32 {
        let style_value = self.style_of(cell);
        let font_size = self.font_size_of(cell, font);
        let padding = self.padding_edges(cell, &style_value, cw, font_size);
        let border = self.border_edges(cell, &style_value, cw, font_size);
        if let Some(value) = self.cell_specified_width(cell, cw, font, collapse) {
            return value.max(0.0);
        }
        let inner = self.intrinsic_width(cell, cw, font_size);
        inner + padding.horizontal() + effective_border_h(&border, collapse)
    }

    fn cell_specified_width(&self, cell: usize, cw: f32, font: f32, collapse: bool) -> Option<f32> {
        let style_value = self.style_of(cell);
        let font_size = self.font_size_of(cell, font);
        let value = self.length_key(cell, "width", cw, font_size)?;
        if self.keyword(cell, "boxSizing", "content-box") == "border-box" {
            Some(value.max(0.0))
        } else {
            let padding = self.padding_edges(cell, &style_value, cw, font_size);
            let border = self.border_edges(cell, &style_value, cw, font_size);
            Some((value + padding.horizontal() + effective_border_h(&border, collapse)).max(0.0))
        }
    }

    fn table_spacing(&self, index: usize, cw: f32, font: f32) -> (f32, f32) {
        let style_value = self.style_of(index);
        let raw = style::text_of(&style_value, "borderSpacing");
        let toks: Vec<&str> = raw.split_whitespace().collect();
        let one = |t: &str| style::resolved(t, cw, font).unwrap_or(0.0).max(0.0);
        match toks.len() {
            0 => (0.0, 0.0),
            1 => {
                let a = one(toks[0]);
                (a, a)
            }
            _ => (one(toks[0]), one(toks[1])),
        }
    }

    /// 收集表格结构并做网格放置（colspan/rowspan）：产出每个单元格的格子坐标与跨度、
    /// 源行节点、行组范围、caption（按 caption-side 分上下）。
    fn table_grid(&self, index: usize) -> TableGrid {
        let style_value = self.style_of(index);
        let collapse = style::keyword(&style_value, "borderCollapse", "separate") == "collapse";
        let fixed = style::keyword(&style_value, "tableLayout", "auto") == "fixed";
        let mut src_rows: Vec<(Option<usize>, Vec<usize>)> = Vec::new();
        let mut groups: Vec<(usize, usize, usize)> = Vec::new();
        let mut caps_top: Vec<usize> = Vec::new();
        let mut caps_bottom: Vec<usize> = Vec::new();
        self.table_collect(index, &mut src_rows, &mut groups, &mut caps_top, &mut caps_bottom);

        let mut occupied: Vec<Vec<bool>> = Vec::new();
        let mut cells: Vec<TCell> = Vec::new();
        // 源行序与格行序一一对应（rowspan 溢出的格行只出现在表尾，事后补 None）。
        let mut row_nodes: Vec<Option<usize>> = Vec::new();
        for (row_node, kid_cells) in src_rows {
            let r = row_nodes.len();
            while occupied.len() <= r {
                occupied.push(Vec::new());
            }
            row_nodes.push(row_node);
            let mut col = 0usize;
            for node in kid_cells {
                loop {
                    if col >= occupied[r].len() {
                        occupied[r].resize(col + 1, false);
                    }
                    if !occupied[r][col] {
                        break;
                    }
                    col += 1;
                }
                let colspan = self.nodes[node].col_span.max(1);
                let rowspan = self.nodes[node].row_span.max(1);
                for rr in r..r + rowspan {
                    while occupied.len() <= rr {
                        occupied.push(vec![false; col + colspan]);
                    }
                    if occupied[rr].len() < col + colspan {
                        occupied[rr].resize(col + colspan, false);
                    }
                    for cc in col..col + colspan {
                        occupied[rr][cc] = true;
                    }
                }
                let real = self.display_of(node) == "table-cell";
                cells.push(TCell { node, real, row: r, col, colspan, rowspan });
                col += colspan;
            }
        }
        row_nodes.resize(occupied.len(), None);
        let ncols = occupied.iter().map(|row| row.len()).max().unwrap_or(0);
        let nrows = occupied.len();
        TableGrid {
            cells,
            row_nodes,
            groups,
            caps_top,
            caps_bottom,
            ncols,
            nrows,
            collapse,
            fixed,
        }
    }

    fn table_collect(
        &self,
        parent: usize,
        src_rows: &mut Vec<(Option<usize>, Vec<usize>)>,
        groups: &mut Vec<(usize, usize, usize)>,
        caps_top: &mut Vec<usize>,
        caps_bottom: &mut Vec<usize>,
    ) {
        for kid in self.kids_of(parent) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            match self.display_of(kid) {
                "table-caption" => {
                    let side = style::keyword(&self.style_of(kid), "captionSide", "top");
                    if side == "bottom" {
                        caps_bottom.push(kid);
                    } else {
                        caps_top.push(kid);
                    }
                }
                "table-row-group" | "table-header-group" | "table-footer-group" => {
                    let start = src_rows.len();
                    self.table_collect(kid, src_rows, groups, caps_top, caps_bottom);
                    groups.push((kid, start, src_rows.len()));
                }
                "table-row" => {
                    let mut cells = Vec::new();
                    for cell in self.kids_of(kid) {
                        if self.is_display_none(cell) || self.is_out_of_flow(cell) {
                            continue;
                        }
                        let d = self.display_of(cell);
                        if d == "table-column" || d == "table-column-group" {
                            continue;
                        }
                        cells.push(cell);
                    }
                    src_rows.push((Some(kid), cells));
                }
                "table-column" | "table-column-group" => {}
                _ => {
                    // 匿名行：这个子盒自成一格（不额外加内边距）。
                    src_rows.push((None, vec![kid]));
                }
            }
        }
    }

    /// collapse 模型的外缘半边框（左/右/上/下）：取表格边框与边缘单元格边框的较大者一半。
    fn table_halves(&self, index: usize, grid: &TableGrid, cw: f32, font: f32) -> [f32; 4] {
        if !grid.collapse || grid.ncols == 0 || grid.nrows == 0 {
            return [0.0; 4];
        }
        let tstyle = self.style_of(index);
        let tfont = self.font_size_of(index, font);
        let tb = self.border_edges(index, &tstyle, cw, tfont);
        let mut halves = [tb.left / 2.0, tb.right / 2.0, tb.top / 2.0, tb.bottom / 2.0];
        for cell in &grid.cells {
            if cell.col == 0 {
                let b = self.border_edges(cell.node, &self.style_of(cell.node), cw, self.font_size_of(cell.node, font));
                halves[0] = halves[0].max(b.left / 2.0);
            }
            if cell.col + cell.colspan >= grid.ncols {
                let b = self.border_edges(cell.node, &self.style_of(cell.node), cw, self.font_size_of(cell.node, font));
                halves[1] = halves[1].max(b.right / 2.0);
            }
            if cell.row == 0 {
                let b = self.border_edges(cell.node, &self.style_of(cell.node), cw, self.font_size_of(cell.node, font));
                halves[2] = halves[2].max(b.top / 2.0);
            }
            if cell.row + cell.rowspan >= grid.nrows {
                let b = self.border_edges(cell.node, &self.style_of(cell.node), cw, self.font_size_of(cell.node, font));
                halves[3] = halves[3].max(b.bottom / 2.0);
            }
        }
        halves
    }

    /// 列宽：fixed 取首行指定宽（未指定均分剩余）；auto 先单跨格取 max-content，
    /// 再按跨度从小到大摊跨格缺口，最后按轨道预算比例拉伸/收缩。
    fn table_col_widths(&self, index: usize, grid: &TableGrid, avail: f32, cw: f32, font: f32) -> Vec<f32> {
        let n = grid.ncols;
        if n == 0 {
            return Vec::new();
        }
        let (spx, _) = if grid.collapse { (0.0, 0.0) } else { self.table_spacing(index, cw, font) };
        if grid.fixed {
            let mut specified: Vec<Option<f32>> = vec![None; n];
            for cell in &grid.cells {
                if cell.row != 0 {
                    continue;
                }
                if let Some(w) = self.cell_specified_width(cell.node, cw, font, grid.collapse) {
                    let per = w / (cell.colspan as f32);
                    for c in cell.col..(cell.col + cell.colspan).min(n) {
                        specified[c] = Some(specified[c].unwrap_or(0.0).max(per));
                    }
                }
            }
            let sum_spec: f32 = specified.iter().map(|v| v.unwrap_or(0.0)).sum();
            let unspecified = specified.iter().filter(|v| v.is_none()).count();
            let share = if unspecified > 0 {
                ((avail - sum_spec).max(0.0)) / (unspecified as f32)
            } else {
                0.0
            };
            return specified.iter().map(|v| v.unwrap_or(share)).collect();
        }
        let mut col_w = vec![0.0f32; n];
        let outer = |engine: &Self, cell: &TCell| -> f32 {
            if cell.real {
                engine.cell_outer_width(cell.node, cw, font, grid.collapse)
            } else {
                engine.intrinsic_width(cell.node, cw, font)
            }
        };
        for cell in &grid.cells {
            if cell.colspan == 1 {
                let w = outer(self, cell);
                if w > col_w[cell.col] {
                    col_w[cell.col] = w;
                }
            }
        }
        let mut spanning: Vec<&TCell> = grid.cells.iter().filter(|c| c.colspan > 1).collect();
        spanning.sort_by_key(|c| (c.colspan, c.row, c.col));
        for cell in spanning {
            let need = outer(self, cell);
            let end = (cell.col + cell.colspan).min(n);
            let have: f32 = col_w[cell.col..end].iter().sum::<f32>() + spx * ((end - cell.col).saturating_sub(1) as f32);
            if need > have && end > cell.col {
                let add = (need - have) / ((end - cell.col) as f32);
                for c in cell.col..end {
                    col_w[c] += add;
                }
            }
        }
        let total: f32 = col_w.iter().sum();
        if avail > 0.0 && total > 0.0 && (total - avail).abs() > 0.01 {
            if total < avail {
                for value in col_w.iter_mut() {
                    *value += (avail - total) * (*value / total);
                }
            } else {
                let scale = avail / total;
                for value in col_w.iter_mut() {
                    *value *= scale;
                }
            }
        }
        col_w
    }

    /// 表格内容盒的自然（shrink-to-fit）宽：列自然宽 + 间距（或 collapse 半边框）。
    fn table_natural_width(&self, index: usize, containing: f32, font: f32) -> f32 {
        let font_size = self.font_size_of(index, font);
        let grid = self.table_grid(index);
        if grid.ncols == 0 {
            return 0.0;
        }
        let (spx, _) = if grid.collapse { (0.0, 0.0) } else { self.table_spacing(index, containing, font_size) };
        let halves = self.table_halves(index, &grid, containing, font_size);
        let col_w = self.table_col_widths(index, &grid, 0.0, containing, font_size);
        let sum: f32 = col_w.iter().sum();
        if grid.collapse {
            sum + halves[0] + halves[1]
        } else {
            sum + spx * ((grid.ncols + 1) as f32)
        }
    }

    /// 表格布局：网格放置（spans）+ 列宽（auto/fixed）+ border-spacing/collapse +
    /// caption 上下。单元格内容按 vertical-align 在格内落位（与旧实现同口径）。
    fn table_layout(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
    ) -> f32 {
        let font_size = self.font_size_of(index, font);
        let grid = self.table_grid(index);
        let collapse = grid.collapse;
        let (spx, spy) = if collapse { (0.0, 0.0) } else { self.table_spacing(index, cw, font_size) };
        let halves = self.table_halves(index, &grid, cw, font_size);
        let ncols = grid.ncols;
        let track_avail = (cw - halves[0] - halves[1] - spx * ((ncols + 1) as f32)).max(0.0);
        let col_w = self.table_col_widths(index, &grid, track_avail, cw, font_size);
        let col_x = |col: usize| -> f32 {
            cx + if collapse { halves[0] } else { spx } + col_w[..col.min(ncols)].iter().sum::<f32>() + spx * (col as f32)
        };
        let span_w = |col: usize, span: usize, col_w: &[f32]| -> f32 {
            let end = (col + span).min(ncols);
            col_w[col.min(ncols)..end].iter().sum::<f32>() + spx * ((end.saturating_sub(col).saturating_sub(1)) as f32)
        };

        // 行高：先探单跨行格子，再按跨度摊 rowspan 缺口（与列宽同一形状）。
        let mut row_h = vec![0.0f32; grid.nrows];
        let probe_h = |engine: &mut Self, cell: &TCell, inner_w: f32| -> f32 {
            let style_value = engine.style_of(cell.node);
            let cell_font = engine.font_size_of(cell.node, font_size);
            let padding = engine.padding_edges(cell.node, &style_value, inner_w, cell_font);
            let border = engine.border_edges(cell.node, &style_value, inner_w, cell_font);
            if let Some(value) = engine.length_key(cell.node, "height", 0.0, cell_font) {
                if engine.keyword(cell.node, "boxSizing", "content-box") == "border-box" {
                    return value.max(0.0);
                }
                return value + padding.vertical() + effective_border_v(&border, collapse);
            }
            // 单元格自身文本走 inline_fill（block_fill 只堆元素子盒，纯文本格会量成 0）。
            let used = if engine.has_inline_content(cell.node) {
                engine.inline_fill(cell.node, 0.0, 0.0, inner_w, 0.0, cell_font, base, false, &[])
            } else {
                engine.block_fill(cell.node, 0.0, 0.0, inner_w, 0.0, cell_font, base, &[]).0
            };
            used + padding.vertical() + effective_border_v(&border, collapse)
        };
        let mut by_span: Vec<&TCell> = grid.cells.iter().collect();
        by_span.sort_by_key(|c| (c.rowspan, c.row, c.col));
        for cell in &by_span {
            if cell.rowspan != 1 {
                continue;
            }
            let w = span_w(cell.col, cell.colspan, &col_w);
            let style_value = self.style_of(cell.node);
            let cell_font = self.font_size_of(cell.node, font_size);
            let padding = self.padding_edges(cell.node, &style_value, w, cell_font);
            let border = self.border_edges(cell.node, &style_value, w, cell_font);
            let inner_w = (w - padding.horizontal() - effective_border_h(&border, collapse)).max(0.0);
            let h = probe_h(self, cell, inner_w);
            if h > row_h[cell.row] {
                row_h[cell.row] = h;
            }
        }
        for cell in &by_span {
            if cell.rowspan <= 1 {
                continue;
            }
            let w = span_w(cell.col, cell.colspan, &col_w);
            let style_value = self.style_of(cell.node);
            let cell_font = self.font_size_of(cell.node, font_size);
            let padding = self.padding_edges(cell.node, &style_value, w, cell_font);
            let border = self.border_edges(cell.node, &style_value, w, cell_font);
            let inner_w = (w - padding.horizontal() - effective_border_h(&border, collapse)).max(0.0);
            let need = probe_h(self, cell, inner_w);
            let end = (cell.row + cell.rowspan).min(grid.nrows);
            let have: f32 = row_h[cell.row..end].iter().sum::<f32>() + spy * ((end - cell.row).saturating_sub(1) as f32);
            if need > have && end > cell.row {
                let add = (need - have) / ((end - cell.row) as f32);
                for r in cell.row..end {
                    row_h[r] += add;
                }
            }
        }

        // caption（上）：整表宽的块，排在网格之前。
        let mut y = cy;
        let layout_caption = |engine: &mut Self, cap: usize, cap_y: f32| -> f32 {
            let cap_style = engine.style_of(cap);
            let cap_font = engine.font_size_of(cap, font_size);
            let cap_padding = engine.padding_edges(cap, &cap_style, cw, cap_font);
            let cap_border = engine.border_edges(cap, &cap_style, cw, cap_font);
            let inner_w = (cw - cap_padding.horizontal() - cap_border.horizontal()).max(0.0);
            let used = if engine.has_inline_content(cap) {
                engine.inline_fill(cap, cx, cap_y, inner_w, 0.0, cap_font, base, false, &[])
            } else {
                engine.block_fill(cap, cx, cap_y, inner_w, 0.0, cap_font, base, &[]).0
            };
            engine.layout_box(cap, cx, cap_y, cw, ch, cap_font, base, Some((inner_w, None)), &[]);
            used + cap_padding.vertical() + cap_border.vertical()
        };
        for cap in &grid.caps_top {
            let h = layout_caption(self, *cap, y);
            y += h;
        }
        let grid_top = if grid.nrows > 0 {
            y + if collapse {
                if grid.caps_top.is_empty() { halves[2] } else { 0.0 }
            } else {
                spy
            }
        } else {
            y
        };
        let grid_x0 = cx + if collapse { halves[0] } else { spx };
        let row_total_w: f32 = col_w.iter().sum::<f32>() + spx * ((ncols.saturating_sub(1)) as f32);

        let mut row_tops: Vec<f32> = Vec::with_capacity(grid.nrows);
        {
            let mut acc = grid_top;
            for r in 0..grid.nrows {
                row_tops.push(acc);
                acc += row_h[r] + spy;
            }
        }
        let grid_bottom = if grid.nrows > 0 {
            row_tops[grid.nrows - 1] + row_h[grid.nrows - 1]
        } else {
            grid_top
        };

        // 行节点与行组矩形。
        for (r, row_node) in grid.row_nodes.iter().enumerate() {
            if let Some(node) = row_node {
                self.record(*node, [grid_x0, row_tops[r], row_total_w, row_h[r]], [grid_x0, row_tops[r], row_total_w, row_h[r]]);
            }
        }
        for (gnode, first, last) in &grid.groups {
            if *last > *first && *last <= grid.nrows {
                let top = row_tops[*first];
                let bottom = row_tops[*last - 1] + row_h[*last - 1];
                self.record(*gnode, [grid_x0, top, row_total_w, bottom - top], [grid_x0, top, row_total_w, bottom - top]);
            }
        }

        // 单元格落位。
        for cell in &grid.cells {
            let x = col_x(cell.col);
            let w = span_w(cell.col, cell.colspan, &col_w);
            let y_cell = row_tops[cell.row];
            let h: f32 = row_h[cell.row..(cell.row + cell.rowspan).min(grid.nrows)].iter().sum::<f32>()
                + spy * ((cell.rowspan.min(grid.nrows - cell.row).saturating_sub(1)) as f32);
            let style_value = self.style_of(cell.node);
            let cell_font = self.font_size_of(cell.node, font_size);
            let margin = self.margin_edges(cell.node, &style_value, w, cell_font);
            let padding = self.padding_edges(cell.node, &style_value, w, cell_font);
            let border = self.border_edges(cell.node, &style_value, w, cell_font);
            let inner_w = (w - padding.horizontal() - effective_border_h(&border, collapse)).max(0.0);
            let inner_h = (h - padding.vertical() - effective_border_v(&border, collapse)).max(0.0);
            let (inset_l, inset_t) = if collapse {
                (border.left / 2.0, border.top / 2.0)
            } else {
                (border.left, border.top)
            };
            let content_x = x + inset_l + padding.left;
            let content_y = y_cell + inset_t + padding.top;
            if cell.real {
                let used = if self.has_inline_content(cell.node) {
                    self.inline_fill(cell.node, content_x, content_y, inner_w, inner_h, cell_font, base, false, &[])
                } else {
                    self.block_fill(cell.node, content_x, content_y, inner_w, inner_h, cell_font, base, &[]).0
                };
                let align = style::keyword(&style_value, "verticalAlign", "baseline");
                let has_text = !self.nodes[cell.node].text.trim().is_empty();
                let offset = match align {
                    "middle" => (inner_h - used) / 2.0,
                    "bottom" => inner_h - used,
                    "baseline" => if has_text { 0.0 } else { inner_h - used },
                    _ => 0.0,
                };
                self.layout_box(cell.node, x + margin.left, y_cell + margin.top + offset, cw, ch, cell_font, base, Some((inner_w, Some(inner_h))), &[]);
                self.record_keep_lines(cell.node, [x, y_cell, w, h], [content_x, content_y + offset, inner_w, inner_h]);
                if collapse && (inset_l != border.left || inset_t != border.top) {
                    // 塌陷边框居中于格线：内容按半边框内缩，layout_box 按全边框排了，
                    // 把单元格子树左/上回半边框（格子矩形本身不变）。
                    let dx = inset_l - border.left;
                    let dy = inset_t - border.top;
                    self.shift_subtree(cell.node, dx, dy);
                    if let Some(entry) = self.out[cell.node].as_mut() {
                        entry.content[0] += dx;
                        entry.content[1] += dy;
                    }
                }
            } else {
                let kid_width = self.intrinsic_width(cell.node, cw, font_size);
                self.layout_box(cell.node, x + margin.left, y_cell + margin.top, cw, ch, font_size, base, Some((kid_width, None)), &[]);
            }
        }

        // caption（下）与总高。
        let mut end_y = if grid.caps_bottom.is_empty() {
            grid_bottom
        } else {
            grid_bottom + if collapse { 0.0 } else if grid.nrows > 0 { spy } else { 0.0 }
        };
        for cap in &grid.caps_bottom {
            let h = layout_caption(self, *cap, end_y);
            end_y += h;
        }
        if grid.nrows > 0 && grid.caps_bottom.is_empty() {
            end_y += if collapse { halves[3] } else { spy };
        }
        (end_y - cy).max(0.0)
    }

    fn shift_subtree(&mut self, root: usize, dx: f32, dy: f32) {
        let mut stack = vec![root];
        let mut members: Vec<usize> = Vec::new();
        while let Some(node) = stack.pop() {
            members.push(node);
            for kid in self.kids_of(node) {
                stack.push(kid);
            }
        }
        for node in members {
            if node == root {
                continue;
            }
            if let Some(entry) = self.out[node].as_mut() {
                entry.rect[0] += dx;
                entry.rect[1] += dy;
                entry.content[0] += dx;
                entry.content[1] += dy;
                for line in entry.lines.iter_mut() {
                    line.x += dx;
                    line.baseline += dy;
                }
            }
            if let Some(lines) = self.lines_of.get_mut(&node) {
                for line in lines.iter_mut() {
                    line.x += dx;
                    line.baseline += dy;
                }
            }
        }
    }


    /// 多列参数：列数/列宽由 column-count 与 column-width（或 columns 简写）按 CSS 公式合成；
    /// 任一未定则取另一者；都未定返回 None（不是多列容器）。
    fn multicol_params(&self, index: usize, cw: f32, font_size: f32) -> Option<(usize, f32, f32)> {
        let style_value = self.style_of(index);
        let mut count: Option<usize> = None;
        let mut width: Option<f32> = None;
        if let Ok(n) = self.raw(index, "columnCount").trim().parse::<usize>() {
            if n > 0 { count = Some(n); }
        }
        if let Some(w) = self.length_key(index, "columnWidth", cw, font_size) {
            if w > 0.0 { width = Some(w); }
        }
        if count.is_none() && width.is_none() {
            for token in split_top(&self.raw(index, "columns")) {
                if let Ok(n) = token.parse::<usize>() {
                    if n > 0 && count.is_none() { count = Some(n); }
                } else if width.is_none() {
                    width = style::resolved(&token, cw, font_size).filter(|w| *w > 0.0);
                }
            }
        }
        if count.is_none() && width.is_none() {
            return None;
        }
        let gap_raw = self.raw(index, "columnGap");
        let gap = if gap_raw.is_empty() || gap_raw == "normal" {
            font_size
        } else {
            self.length_key(index, "columnGap", cw, font_size).unwrap_or(font_size)
        };
        let by_width = width.map(|w| (((cw + gap) / (w + gap)).floor() as usize).max(1));
        let n = match (count, by_width) {
            (Some(c), Some(b)) => c.min(b),
            (Some(c), None) => c,
            (None, Some(b)) => b,
            (None, None) => 1,
        };
        if n <= 1 {
            return None;
        }
        let col_w = ((cw - gap * ((n - 1) as f32)) / (n as f32)).max(0.0);
        Some((n, col_w, gap))
    }

    /// 多列布局（v1）：先按列宽排一遍探针，再按「行（行内）/ 直接子盒（块）」为单位
    /// 平衡装箱到各列并整棵平移子树。块跨盒（column-span）与浮动不做特殊处理（按普通单位落位）。
    fn multicol_layout(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font_size: f32,
        base: Option<[f32; 4]>,
    ) -> (f32, f32) {
        let (count, col_w, gap) = match self.multicol_params(index, cw, font_size) {
            Some(params) => params,
            None => return (0.0, 0.0),
        };
        let inline_content = self.has_inline_content(index);
        let (probe_h, escaped) = if inline_content {
            (self.inline_fill(index, cx, cy, col_w, ch, font_size, base, false, &[]), 0.0)
        } else {
            self.block_fill(index, cx, cy, col_w, ch, font_size, base, &[])
        };
        if probe_h <= 0.0 {
            return (probe_h, escaped);
        }
        struct Unit {
            top: f32,
            height: f32,
            // 不含 margin-bottom 的盒高：列断点处底 margin 被截断（Chrome 多列碎片化语义），
            // 「装得下吗」看盒高，列内位移仍按含 margin 的外高累计。
            box_h: f32,
            kid: Option<usize>,
        }
        let mut units: Vec<Unit> = Vec::new();
        if inline_content {
            if let Some(lines) = self.lines_of.get(&index).cloned() {
                // 行顶按基线间距累计（首行高 = 行距，而非到首个中点的距离——首行基线偏移
                // 不等于半行距时中点法会高估首行、污染平衡目标）。
                let base0 = lines.first().map(|l| l.baseline).unwrap_or(cy);
                let mut top = 0.0f32;
                for (i, _line) in lines.iter().enumerate() {
                    let bottom = if i + 1 < lines.len() {
                        (lines[i + 1].baseline - base0).max(top)
                    } else {
                        probe_h
                    };
                    let h = (bottom - top).max(0.0);
                    units.push(Unit { top, height: h, box_h: h, kid: None });
                    top = bottom;
                }
            }
        } else {
            for kid in self.kids_of(index) {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                let kid_style = self.style_of(kid);
                let kid_font = self.font_size_of(kid, font_size);
                let margin = self.margin_edges(kid, &kid_style, col_w, kid_font);
                if let Some(entry) = self.out.get(kid).and_then(|slot| slot.as_ref()) {
                    units.push(Unit {
                        top: entry.rect[1] - margin.top - cy,
                        height: entry.rect[3] + margin.vertical(),
                        box_h: entry.rect[3] + margin.top,
                        kid: Some(kid),
                    });
                }
            }
        }
        if units.len() < 2 {
            return (probe_h, escaped);
        }
        let total: f32 = units.iter().map(|u| u.height).sum();
        let max_box: f32 = units.iter().map(|u| u.box_h).fold(0.0f32, f32::max);
        let fits = |limit: f32, units: &[Unit]| -> usize {
            let mut cols = 1usize;
            let mut used = 0.0f32;
            for u in units {
                if used > 0.0 && used + u.box_h > limit {
                    cols += 1;
                    used = 0.0;
                }
                used += u.height;
            }
            cols
        };
        let style_value = self.style_of(index);
        let fill_mode = style::keyword(&style_value, "columnFill", "balance");
        let fixed_h = fill_mode == "height" && ch > 0.0;
        let target = if fixed_h {
            ch
        } else {
            let mut lo = max_box;
            let mut hi = total.max(lo);
            for _ in 0..40 {
                let mid = (lo + hi) / 2.0;
                if fits(mid, &units) <= count { hi = mid; } else { lo = mid; }
            }
            // Chrome 平衡量不是最小可行高：以 总高/列数 为起点，不足再长大（容器高即此值，
            // 哪怕最后一列底部提前结束）。与最小可行取大者，两边情形都覆盖。
            hi.max(total / (count as f32)).max(max_box)
        };
        let mut shifts: Vec<(f32, f32)> = Vec::with_capacity(units.len());
        let mut col = 0usize;
        let mut used_in_col = 0.0f32;
        let mut last_bottom = 0.0f32;
        for u in &units {
            if used_in_col > 0.0 && used_in_col + u.box_h > target && col + 1 < count {
                col += 1;
                used_in_col = 0.0;
            }
            shifts.push((col as f32 * (col_w + gap), used_in_col - u.top));
            last_bottom = last_bottom.max(used_in_col + u.box_h);
            used_in_col += u.height;
        }
        // 平移：先收集各子树节点表（块路径整棵、行内路径按行带归属），再统一改 out[]（借用分开）。
        let shift_subtree = |engine: &mut Engine, root: usize, dx: f32, dy: f32| {
            let mut stack = vec![root];
            let mut members: Vec<usize> = Vec::new();
            while let Some(node) = stack.pop() {
                members.push(node);
                for kid in engine.kids_of(node) {
                    stack.push(kid);
                }
            }
            for node in members {
                if let Some(entry) = engine.out[node].as_mut() {
                    entry.rect[0] += dx;
                    entry.rect[1] += dy;
                    entry.content[0] += dx;
                    entry.content[1] += dy;
                    for line in entry.lines.iter_mut() {
                        line.x += dx;
                        line.baseline += dy;
                    }
                }
                if let Some(lines) = engine.lines_of.get_mut(&node) {
                    for line in lines.iter_mut() {
                        line.x += dx;
                        line.baseline += dy;
                    }
                }
            }
        };
        if inline_content {
            if let Some(lines) = self.lines_of.get_mut(&index) {
                for (i, line) in lines.iter_mut().enumerate() {
                    if let Some(&(dx, dy)) = shifts.get(i) {
                        line.x += dx;
                        line.baseline += dy;
                    }
                }
            }
            for kid in self.kids_of(index) {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                let rect_y = match self.out.get(kid).and_then(|slot| slot.as_ref()) {
                    Some(entry) => entry.rect[1] - cy,
                    None => continue,
                };
                let mut found: Option<(f32, f32)> = None;
                for (ui, unit) in units.iter().enumerate() {
                    if rect_y >= unit.top && rect_y < unit.top + unit.height {
                        found = Some(shifts[ui]);
                        break;
                    }
                }
                if let Some((dx, dy)) = found.or_else(|| shifts.last().copied()) {
                    shift_subtree(self, kid, dx, dy);
                }
            }
        } else {
            for (unit, &(dx, dy)) in units.iter().zip(shifts.iter()) {
                if let Some(kid) = unit.kid {
                    shift_subtree(self, kid, dx, dy);
                }
            }
        }
        // 平衡模式容器高 = 列高（可大于最后一列的实际底部）；fill:height 用实际底部。
        let used_h = if fixed_h { last_bottom } else { target.max(last_bottom) };
        (used_h, escaped)
    }

    /// 普通流堆叠。返回用掉的内容高度。
    fn block_fill(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[std::primitive::f32; 4]>,
        inherited_floats: &[FloatBox],
    ) -> (std::primitive::f32, std::primitive::f32) {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let padding = self.padding_edges(index, &style_value, cw, font_size);
        let border = self.border_edges(index, &style_value, cw, font_size);
        let absorbs_top = border.top == 0.0 && padding.top == 0.0 && self.nodes[index].text.trim().is_empty() && !self.is_bfc_root(index);

        // 浮动：贴在当前流位置，按左/右并排；浮动不推进 cursor、也不撑高父盒。
        // 继承同一 BFC 祖先块已登记的浮动盒；后续普通块子盒的行盒也要按它们避让。
        let mut floats: Vec<FloatBox> = inherited_floats.to_vec();
        let float_bottom = |floats: &Vec<FloatBox>, clear_left: bool, clear_right: bool, from: f32| -> f32 {
            let mut bottom = from;
            for item in floats {
                if (item.left && clear_left) || (!item.left && clear_right) {
                    bottom = bottom.max(item.bottom);
                }
            }
            bottom
        };

        let mut cursor = cy;
        let mut pending = 0.0f32;
        let mut first = true;
        for kid in self.kids_of(index) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            let kid_style = self.style_of(kid);
            let kid_font = self.font_size_of(kid, font_size);
            let kid_margin = self.margin_edges(kid, &kid_style, cw, kid_font);
            let float_value = self.keyword(kid, "float", "none");

            if float_value == "left" || float_value == "right" {
                let is_left = float_value == "left";
                let width = self.intrinsic_width(kid, cw, kid_font) + kid_margin.horizontal();
                // 从当前流位置往下找第一个放得下的位置（同带内左右并排）。
                let mut y = cursor.max(cy);
                for _ in 0..64 {
                    let mut used_left = 0.0f32;
                    let mut used_right = 0.0f32;
                    let mut lowest = y + 0.01;
                    for item in &floats {
                        if item.bottom <= y + 0.01 || item.top >= y + 0.01 {
                            continue;
                        }
                        if item.left { used_left += item.w; } else { used_right += item.w; }
                        lowest = lowest.max(item.bottom);
                    }
                    let room = cw - used_left - used_right;
                    if width <= room + 0.01 || (used_left + used_right) <= 0.01 {
                        break;
                    }
                    y = lowest;
                }
                let mut used_left = 0.0f32;
                let mut used_right = 0.0f32;
                for item in &floats {
                    if item.bottom <= y + 0.01 || item.top >= y + 0.01 {
                        continue;
                    }
                    if item.left { used_left += item.w; } else { used_right += item.w; }
                }
                let x = if is_left { cx + used_left } else { cx + cw - used_right - width };
                let laid = self.layout_box(kid, x + kid_margin.left, y + kid_margin.top, cw, ch, kid_font, base, None, &[]);
                floats.push(FloatBox {
                    left: is_left,
                    top: y,
                    bottom: laid.rect[1] + laid.rect[3] + kid_margin.bottom,
                    x,
                    w: width,
                });
                continue;
            }

            // clear：换到相关浮动之下。
            let clear = style::keyword(&kid_style, "clear", "none");
            if clear != "none" {
                let clear_left = clear == "left" || clear == "both";
                let clear_right = clear == "right" || clear == "both";
                let below = float_bottom(&floats, clear_left, clear_right, cursor);
                if below > cursor {
                    cursor = below;
                    pending = 0.0;
                }
            }

            // 块容器里的**行内级**子盒（inline-flex / inline-grid / inline-block）：要包成匿名块
            // 并建行内格式化上下文（CSS 2.1 §9.2.1.1）：宽度收缩到内容宽，按合成基线（第一个
            // 在流子盒的底边；flex 容器的基线取自第一个弹性项）对齐到容器 strut。少了这条
            // .brand 会矮 6.5px——打砖块/水果忍者首页因此整页下移 3.28px。
            let kid_display = self.display_of(kid);
            if kid_display.starts_with("inline") && kid_display != "inline" {
                let fit = self.intrinsic_width(kid, cw, kid_font).min((cw - kid_margin.horizontal()).max(0.0));
                let top0 = cursor + (if first && absorbs_top { 0.0 } else { collapse(pending, 0.0) });
                let probe = self.layout_box(kid, 0.0, 0.0, cw, ch, kid_font, base, Some((fit, None)), &[]);
                let kid_style = self.style_of(kid);
                let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
                let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
                let first_child = self.kids_of(kid).into_iter().find(|k| !self.is_display_none(*k) && !self.is_out_of_flow(*k));
                // 有元素子盒（inline-flex/inline-grid/含元素 inline-block）沿用首子盒底边的合成基线；
                // 纯文本 inline-block 的基线是最后行盒的文本基线，不是底边框（PAT-22）。
                let mut text_baseline = false;
                let base_off = match first_child {
                    Some(first_kid) => self.out.get(first_kid).and_then(|slot| slot.as_ref())
                        .map(|entry| entry.rect[1] + entry.rect[3] - probe.rect[1])
                        .unwrap_or(probe.rect[3]),
                    None => match &self.nodes[kid].text_metrics {
                        Some(metrics) => {
                            text_baseline = true;
                            let measured_line_ascent = self.nodes[kid].font_metrics.as_ref()
                                .map(|font| font.line_ascent).unwrap_or(0.0)
                                .max(metrics.line_ascent);
                            let base_ascent = if measured_line_ascent > 0.0 {
                                measured_line_ascent
                            } else {
                                let font_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                                let natural = metrics.normal_line_height.unwrap_or(font_ascent + metrics.descent);
                                let line_box = self.line_height_of(kid, kid_font);
                                (line_box - natural) / 2.0 + font_ascent
                            };
                            kid_border.top + kid_padding.top + base_ascent
                        }
                        None => probe.rect[3],
                    },
                };
                let (strut_ascent, strut_descent) = self.strut_of(index, font_size);
                let lead = (strut_ascent - base_off).max(0.0);
                let outer = probe.rect[3] + kid_margin.top + kid_margin.bottom;
                // 行内块原子行盒：上沿取 max(strut 上沿, 项上沿+上外边距)，下沿取
                // max(strut 下沿, 项下沿+下外边距)；纯文本基线的行高由两侧共同撑起。
                let line_box = if text_baseline {
                    let item_ascent = base_off + kid_margin.top;
                    let item_descent = (probe.rect[3] - base_off).max(0.0) + kid_margin.bottom;
                    strut_ascent.max(item_ascent) + strut_descent.max(item_descent)
                } else {
                    self.line_height_of(index, font_size).max(lead + outer)
                };
                let top_offset = if text_baseline {
                    let item_ascent = base_off + kid_margin.top;
                    strut_ascent.max(item_ascent) - base_off
                } else {
                    lead + kid_margin.top
                };
                // 块容器里的行内级子盒同受 text-align/direction 影响（原实现一律贴左）。
                let rtl = self.keyword(index, "direction", "ltr") == "rtl";
                let align = match self.keyword(index, "textAlign", "start") {
                    "start" => if rtl { "right" } else { "left" },
                    "end" => if rtl { "left" } else { "right" },
                    "-webkit-center" => "center",
                    other => other,
                };
                let line_width = fit + kid_padding.horizontal() + kid_border.horizontal() + kid_margin.horizontal();
                let aligned = match align {
                    "center" => ((cw - line_width) / 2.0).max(0.0),
                    "right" | "end" => (cw - line_width).max(0.0),
                    _ => 0.0,
                };
                let x = cx + aligned + kid_margin.left;
                let laid = self.layout_box(kid, x, top0 + top_offset, cw, ch, kid_font, base, Some((fit, None)), &[]);
                let used = if text_baseline {
                    top_offset + laid.rect[3]
                } else {
                    lead + laid.rect[3] + kid_margin.top + kid_margin.bottom
                };
                cursor = top0 + line_box.max(used);
                pending = 0.0;
                first = false;
                continue;
            }

            // 块容器里的裸行内元素：对外报**文字盒**，但内容仍要真排一遍——
            // 只 record 一个字体盒的话，它既没有行盒（绘制端画不出来），也没有 text-align。
            if self.display_of(kid) == "inline" && self.intrinsic_chrome(kid, cw, font_size) <= 0.01 {
                let top = cursor + (if first && absorbs_top { 0.0 } else { collapse(pending, 0.0) });
                let fit = self.intrinsic_width(kid, cw, kid_font);
                // 块容器里混有块级兄弟时，行内元素会被包进匿名块盒；这一行同样受
                // text-align 影响。旧实现一律贴 cx，居中容器里的裸 <span> 会跑到左边。
                let rtl = self.keyword(index, "direction", "ltr") == "rtl";
                let align = match self.keyword(index, "textAlign", "start") {
                    "start" => if rtl { "right" } else { "left" },
                    "end" => if rtl { "left" } else { "right" },
                    "-webkit-center" => "center",
                    other => other,
                };
                let line_width = fit + kid_margin.horizontal();
                let aligned = match align {
                    "center" => ((cw - line_width) / 2.0).max(0.0),
                    "right" | "end" => (cw - line_width).max(0.0),
                    _ => 0.0,
                };
                let x = cx + aligned + kid_margin.left;
                let laid = self.layout_box(kid, x, top, cw, ch, kid_font, base, Some((fit, None)), &[]);
                match self.nodes[kid].text_metrics.clone() {
                    Some(metrics) => {
                        let box_h = metrics.ascent + metrics.descent;
                        // 报盒顶要带半行距偏移：行盒顶在 top，字体盒顶 = top + (lineAscent − ascent)；
                        // lh 小于自然高时偏移为负（whitespace-line-box 的 -8）。与 inline_fill 的
                        // 行内元素报盒口径一致（此前这条分支漏了它，has-selector 的两个尾随 span 差 3px）。
                        let leading = if metrics.line_ascent > 0.0 { metrics.line_ascent - metrics.ascent } else { 0.0 };
                        if let Some(entry) = self.out[kid].as_mut() {
                            entry.rect = [x, top + leading, metrics.width, box_h];
                            entry.content = [x, top + leading, metrics.width, box_h];
                        }
                        // 裸行内元素撑起来的是**行盒**（它自己的 line-height 与父级 strut 取大），
                        // 对外报的才是字体盒。dom-runtime 尾部 13px/20px 的 span：
                        // 字体盒 19、行盒 20，块高差的 1px 全在这里。
                        let line_box = self
                            .line_height_of(kid, kid_font)
                            .max(self.line_height_of(index, font_size));
                        cursor = top + box_h.max(line_box);
                    }
                    None => {
                        cursor = laid.rect[1] + laid.rect[3];
                    }
                }
                pending = 0.0;
                first = false;
                continue;
            }
            let escape = self.escaping_top(kid, cw, font_size);
            let gap = if first && absorbs_top { 0.0 } else { collapse(pending, escape) };
            // 普通块子盒不建立新 BFC 时，同一 BFC 的 float 会侵入它的行盒；把当前浮动列表传下去。
            let child_floats: &[FloatBox] = if self.is_bfc_root(kid) { &[] } else { &floats };
            let laid = self.layout_box(kid, cx + kid_margin.left, cursor + gap, cw, ch, font_size, base, None, child_floats);
            cursor = laid.rect[1] + laid.rect[3];
            pending = laid.bottom_margin;
            first = false;
        }
        let escapes_bottom = border.bottom == 0.0 && padding.bottom == 0.0 && !self.is_bfc_root(index);
        if first {
            return (0.0, 0.0);
        }
        let bottom = if escapes_bottom { cursor } else { cursor + pending };
        // 末尾子盒的下边距也要能穿出去，和自身的下边距一起参与父级的邻居折叠。
        let escaped = if escapes_bottom { pending } else { 0.0 };
        ((bottom - cy).max(0.0), escaped)
    }

    /// flex：主轴分配（basis → grow/shrink）、交叉轴对齐（含 stretch）、wrap、gap、order。
    /// 返回用掉的内容高度。
    fn flex_layout(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
        height_definite: bool,
    ) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let direction = self.keyword(index, "flexDirection", "row");
        let row_axis = direction.starts_with("row");
        // 注意 "nowrap" 里也含 "wrap"，不能用 contains 判。
        let wrap_value = self.keyword(index, "flexWrap", "nowrap");
        let wrap = wrap_value == "wrap" || wrap_value == "wrap-reverse";
        // Chrome 会把 flex-end 序列化成 flow-end（对齐关键字走的是 box-alignment 词表），统一归一化。
        let mut justify = self.keyword(index, "justifyContent", "normal");
        if justify == "normal" || justify == "flow-start" { justify = "flex-start"; }
        if justify == "flow-end" { justify = "flex-end"; }
        // align-items: normal 才算 stretch；flex-start 的计算值是 flow-start，
        // 它**不是** stretch（写成 stretch 会让 column 容器的子项全部填满宽度）。
        let mut align_items = self.keyword(index, "alignItems", "normal");
        if align_items.is_empty() || align_items == "normal" { align_items = "stretch"; }
        if align_items == "flow-start" { align_items = "flex-start"; }
        if align_items == "flow-end" { align_items = "flex-end"; }
        let column_gap = self.resolved_px_key(index, "columnGap", 0.0, font_size);
        let row_gap = self.resolved_px_key(index, "rowGap", 0.0, font_size);
        let gap_main = if row_axis { column_gap } else { row_gap };
        let gap_cross = if row_axis { row_gap } else { column_gap };
        let main_extent = if row_axis { cw } else { ch };
        let cross_extent = if row_axis { ch } else { cw };

        struct Item {
            node: Option<usize>,
            grow: f32,
            shrink: f32,
            main: f32,
            /// CSS Flexbox §4.5 自动最小主轴尺寸（内容盒；overflow 非 visible 时为 0）。
            auto_min: f32,
            main_lead: f32,
            main_trail: f32,
            cross_lead: f32,
            cross_trail: f32,
            cross_css: Option<f32>,
            align: String,
            chrome_main: f32,
            /// 交叉轴上的内边距 + 边框：行高与对齐按**边框盒**算，强制尺寸按内容盒传。
            chrome_cross: f32,
            /// 主轴 margin:auto：CSS Flexbox §9.5，先于 justify-content 吸收剩余空间。
            margin_auto_lead: bool,
            margin_auto_trail: bool,
            /// 交叉轴 margin:auto：CSS Flexbox §9.5，优先于 align-self（居中/靠端由 auto 外边距吸收）。
            margin_auto_cross_lead: bool,
            margin_auto_cross_trail: bool,
            /// 匿名文字 item：字符区间与行盒上沿（要回填行盒给绘制端）。
            span: Option<(usize, usize, usize, f32)>,
        }

        // 条目顺序：inline 序列（文本段 + 元素）优先，没有就退回子元素。
        // 文本段是 flex 的「匿名 item」：不可伸缩，宽度用裁掉首尾空白的那个。
        struct Raw {
            order: f32,
            node: Option<usize>,
            width: f32,
            cross: Option<f32>,
            span: Option<(usize, usize, usize, f32)>,
        }
        let mut run_index = 0usize;
        let mut raw: Vec<Raw> = Vec::new();
        let entries = self.inline_of(index);
        if !entries.is_empty() {
            for entry in entries {
                match entry {
                    InlineEntry::Text { width, ascent, descent, trim_width, normal_line_height, strut_ascent, text, text_offset, advances, natural_line_height, line_ascent, line_box_height, .. } => {
                        let text_w = trim_width.unwrap_or(*width);
                        // 匿名 item 的行盒高按**容器**的 line-height（文本就是容器的内容）：
                        // 拿字身自然高会让 line-height:1 的 26px 字算出 31 的行盒、基线整体下沉。
                        let line_box = self.line_height_of(index, font_size);
                        let _ = normal_line_height;
                        let offset = (*text_offset).unwrap_or(0);
                        let count = text.as_deref().map(|value| value.chars().count())
                            .or_else(|| advances.as_ref().map(|list| list.len()))
                            .unwrap_or(0);
                        // 基线在匿名 item 的行盒里要算上半行距：
                        // 行盒高 = line-box，字身自然高 = natural，半行距 = (line-box − natural) / 2。
                        let natural = natural_line_height.unwrap_or(*ascent + *descent);
                        let half = (line_box - natural) / 2.0;
                        // 实测基线偏移优先（平台按实际 line-height 量的上沿）。
                        let base = if *line_ascent > 0.0 { *line_ascent } else { half + if *strut_ascent > 0.0 { *strut_ascent } else { *ascent } };
                        // 匿名 flex item 的首尾空白被裁掉（width 用的是 trimWidth），行盒的字符
                        // 区间也要一起裁，否则回填出来的行文本带着前后换行与空格。
                        let mut trimmed_start = 0usize;
                        let mut trimmed_end = count;
                        if let Some(value) = text.as_deref() {
                            let chars: Vec<char> = value.chars().collect();
                            while trimmed_start < chars.len() && chars[trimmed_start].is_whitespace() { trimmed_start += 1; }
                            while trimmed_end > trimmed_start && chars[trimmed_end - 1].is_whitespace() { trimmed_end -= 1; }
                        }
                        raw.push(Raw { order: 0.0, node: None, width: text_w, cross: Some(line_box), span: Some((run_index, offset + trimmed_start, offset + trimmed_end, base)) });
                        run_index += 1;
                    }
                    InlineEntry::Element { path } => {
                        let kid = match self.path_index.get(path.as_str()) {
                            Some(value) => *value,
                            None => continue,
                        };
                        if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                            continue;
                        }
                        let order = self.resolved_px_key(kid, "order", 0.0, font_size);
                        raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None, span: None });
                    }
                }
            }
        } else {
            for kid in self.kids_of(index) {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                let order = self.resolved_px_key(kid, "order", 0.0, font_size);
                raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None, span: None });
            }
        }
        raw.sort_by(|left, right| left.order.partial_cmp(&right.order).unwrap_or(std::cmp::Ordering::Equal));

        let mut items: Vec<Item> = Vec::new();
        for entry in raw {
            let kid = match entry.node {
                None => {
                    // 被裁成零宽的匿名文本（纯空白）在 flex 里不占位，否则会白吃一个 gap。
                    if entry.width <= 0.01 {
                        continue;
                    }
                    // 匿名文本 item：不参与 grow/shrink，交叉尺寸就是它的行高。
                    items.push(Item {
                        node: None,
                        grow: 0.0,
                        shrink: 0.0,
                        main: entry.width,
                        auto_min: 0.0,
                        main_lead: 0.0,
                        main_trail: 0.0,
                        margin_auto_lead: false,
                        margin_auto_trail: false,
                        margin_auto_cross_lead: false,
                        margin_auto_cross_trail: false,
                        cross_lead: 0.0,
                        cross_trail: 0.0,
                        cross_css: entry.cross,
                        align: align_items.to_string(),
                        chrome_main: 0.0,
                        chrome_cross: 0.0,
                        span: entry.span,
                    });
                    continue;
                }
                Some(value) => value,
            };
            let kid_style = self.style_of(kid);
            let kid_font = self.font_size_of(kid, font_size);
            let kid_margin = self.margin_edges(kid, &kid_style, cw, kid_font);
            // margin:auto 在主轴上要先于 justify-content 吸收剩余空间（CSS Flexbox §9.5），
            // 不能靠 layout_box 里那条**块级**居中规则——那是按整行宽减自身宽算的，
            // 会把 .progress-note 推到行外 122px。
            let auto_left = self.raw(kid, "marginLeft") == "auto";
            let auto_right = self.raw(kid, "marginRight") == "auto";
            let auto_top = self.raw(kid, "marginTop") == "auto";
            let auto_bottom = self.raw(kid, "marginBottom") == "auto";
            let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
            let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
            let grow = self.resolved_px_key(kid, "flexGrow", 0.0, kid_font);
            // 缺省 flex-shrink 是 CSS 初值 1（resolved_px_key 的 1.0 只是百分比 basis，
            // 属性缺省时会落到 unwrap_or(0.0)，定宽 flex 子项因此不收缩）。
            let shrink = self.length_key(kid, "flexShrink", 1.0, kid_font).unwrap_or(1.0);
            let basis_raw = self.raw(kid, "flexBasis");
            let basis = if main_extent > 0.0 { style::resolved(&basis_raw, main_extent, kid_font) } else { style::length(&basis_raw) };
            let size_css = if row_axis {
                self.length_key(kid, "width", cw, kid_font)
            } else {
                self.length_key(kid, "height", if ch > 0.0 { ch } else { 0.0 }, kid_font)
            };
            let cross_raw = if row_axis { self.raw(kid, "height") } else { self.raw(kid, "width") };
            let mut cross_css = if cross_raw.trim() == "auto" { None } else { style::resolved(&cross_raw, if cross_extent > 0.0 { cross_extent } else { cw }, kid_font) };
            if let Some(value) = cross_css {
                if self.keyword(kid, "boxSizing", "content-box") == "border-box" {
                    let chrome_cross = if row_axis {
                        kid_padding.vertical() + kid_border.vertical()
                    } else {
                        kid_padding.horizontal() + kid_border.horizontal()
                    };
                    cross_css = Some((value - chrome_cross).max(0.0));
                }
            }
            let mut align = self.keyword(kid, "alignSelf", "auto");
            if align == "flow-end" { align = "flex-end"; }
            if align == "flow-start" { align = "flex-start"; }
            if align == "auto" || align == "normal" { align = align_items.clone(); }
            let box_sizing = self.keyword(kid, "boxSizing", "content-box");
            let chrome_main = if row_axis {
                kid_padding.horizontal() + kid_border.horizontal()
            } else {
                kid_padding.vertical() + kid_border.vertical()
            };
            let chrome_cross = if row_axis {
                kid_padding.vertical() + kid_border.vertical()
            } else {
                kid_padding.horizontal() + kid_border.horizontal()
            };
            let mut main = basis.or(size_css).unwrap_or(-1.0);
            if main >= 0.0 && box_sizing == "border-box" {
                main = (main - chrome_main).max(0.0);
            }
            // CSS Flexbox §4.5 自动最小主轴尺寸：
            // - 主轴 overflow 非 visible（hidden/clip/auto/scroll）→ 0，可被压到 min-content 以下（PAT-156 ①②③）；
            // - overflow visible 且有确定主轴尺寸 → min(specified size, content min-content)，
            //   360 溢出的子块把 min-content 顶到 360、再被 width:320 夹回 320，于是拒收缩。
            let mut auto_min = 0.0f32;
            if row_axis {
                let overflow_x = style::text_of(&kid_style, "overflowX");
                let overflow_main = if overflow_x.trim().is_empty() { style::text_of(&kid_style, "overflow") } else { overflow_x };
                let overflow_token = overflow_main.split_whitespace().next().unwrap_or("visible");
                let overflow_visible = overflow_token.is_empty() || overflow_token == "visible";
                if overflow_visible {
                    if let Some(spec_css) = size_css {
                        let spec_content = if box_sizing == "border-box" { (spec_css - chrome_main).max(0.0) } else { spec_css.max(0.0) };
                        let content_min = flex_content_min_width(self, kid, cw, kid_font);
                        auto_min = spec_content.min(content_min).max(0.0);
                    }
                }
            }
            items.push(Item {
                node: Some(kid),
                grow,
                shrink,
                main,
                auto_min,
                main_lead: if row_axis { kid_margin.left } else { kid_margin.top },
                main_trail: if row_axis { kid_margin.right } else { kid_margin.bottom },
                cross_lead: if row_axis { kid_margin.top } else { kid_margin.left },
                cross_trail: if row_axis { kid_margin.bottom } else { kid_margin.right },
                cross_css,
                align: align.to_string(),
                chrome_main,
                chrome_cross,
                margin_auto_lead: if row_axis { auto_left } else { auto_top },
                margin_auto_trail: if row_axis { auto_right } else { auto_bottom },
                margin_auto_cross_lead: if row_axis { auto_top } else { auto_left },
                margin_auto_cross_trail: if row_axis { auto_bottom } else { auto_right },
                span: None,
            });
        }

        // 主轴 auto：量一次内容尺寸（row 用宽度，column 用高度）。
        for slot in 0..items.len() {
            if items[slot].main >= 0.0 {
                continue;
            }
            let kid = match items[slot].node { Some(value) => value, None => continue };
            if row_axis {
                // 主轴 auto 的 flex item 是 fit-content：max-content 夹到可用主轴宽。
                // 拿容器宽去排一遍会得到「填满容器」的宽度，一排按钮就全被撑开。
                let max_content = self.intrinsic_width(kid, main_extent.max(0.0), font_size);
                items[slot].main = if main_extent > 0.0 { max_content.min(main_extent) } else { max_content };
            } else {
                // 主轴是高度：按内容量一遍（含子盒堆叠与换行）。
                let laid = self.layout_box(kid, 0.0, 0.0, cw, ch, font_size, base, None, &[]);
                items[slot].main = (laid.content[3]).max(0.0);
            }
        }

        // min/max 主轴尺寸：分配剩余空间之前先夹一遍，否则 free space 与 justify-content
        // 的起点都按「未夹」的尺寸算，落位时盒子被 min-width 撑开就会挤掉后面的兄弟
        // （button-center 的第二个按钮因此左移 13px）。
        for slot in 0..items.len() {
            let kid = match items[slot].node { Some(value) => value, None => continue };
            let kid_style = self.style_of(kid);
            let kid_font = self.font_size_of(kid, font_size);
            let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
            let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
            let chrome_main = if row_axis {
                kid_padding.horizontal() + kid_border.horizontal()
            } else {
                kid_padding.vertical() + kid_border.vertical()
            };
            let basis = if row_axis { cw } else { ch };
            items[slot].main = clamp_main_size(self, kid, row_axis, chrome_main, basis, kid_font, items[slot].main, items[slot].auto_min);
        }

        // 分行。
        let limit = if main_extent > 0.0 { main_extent } else { f32::INFINITY };
        let mut lines: Vec<Vec<usize>> = Vec::new();
        let mut current: Vec<usize> = Vec::new();
        let mut used = 0.0f32;
        for slot in 0..items.len() {
            let outer = items[slot].main + items[slot].main_lead + items[slot].main_trail + items[slot].chrome_main;
            let extra = if current.is_empty() { outer } else { outer + gap_main };
            if wrap && !current.is_empty() && used + extra > limit + 0.01 {
                lines.push(std::mem::take(&mut current));
                used = outer;
            } else {
                used += extra;
            }
            current.push(slot);
        }
        if !current.is_empty() {
            lines.push(current);
        }

        // 每行分配剩余主轴向空间。
        for line in &lines {
            let mut total = 0.0f32;
            for slot in line {
                total += items[*slot].main + items[*slot].main_lead + items[*slot].main_trail + items[*slot].chrome_main;
            }
            if line.len() > 1 { total += gap_main * (line.len() as f32 - 1.0); }
            // 主轴尺寸未定（容器 auto 高/宽、main_extent=0）时没有剩余空间可分：
            // 拿无穷大当 limit 会把 flex:1 子项撑成 Inf 并污染出 NaN（弹窗 sheet 塌陷实测）。
            let free = if main_extent > 0.0 { limit - total } else { 0.0 };
            let grow_sum: f32 = line.iter().map(|slot| items[*slot].grow).sum();
            if free > 0.01 && grow_sum > 0.0 {
                for slot in line {
                    let share = items[*slot].grow / grow_sum;
                    items[*slot].main += free * share;
                }
            } else if free < -0.01 {
                // CSS Flexbox §9.7：先按 flex-shrink×主轴尺寸分摊负空间；撞到 min（含自动
                // 最小尺寸）的项冻结在该 min，剩余负空间在其它可收缩项间重新分配（PAT-156）。
                let mut frozen = vec![false; items.len()];
                for slot in line {
                    if items[*slot].shrink <= 0.0 { frozen[*slot] = true; }
                }
                loop {
                    let mut total_now = 0.0f32;
                    for slot in line {
                        total_now += items[*slot].main + items[*slot].main_lead + items[*slot].main_trail + items[*slot].chrome_main;
                    }
                    if line.len() > 1 { total_now += gap_main * (line.len() as f32 - 1.0); }
                    let free_now = if main_extent > 0.0 { limit - total_now } else { 0.0 };
                    if free_now >= -0.01 { break; }
                    let mut shrink_sum = 0.0f32;
                    for slot in line {
                        if !frozen[*slot] { shrink_sum += items[*slot].shrink * items[*slot].main; }
                    }
                    if shrink_sum <= 0.0 { break; }
                    let mut violations: Vec<(usize, f32)> = Vec::new();
                    for slot in line {
                        if frozen[*slot] { continue; }
                        let weight = items[*slot].shrink * items[*slot].main;
                        let tentative = items[*slot].main - (-free_now) * weight / shrink_sum;
                        let kid = match items[*slot].node { Some(value) => value, None => continue };
                        let kid_font = self.font_size_of(kid, font_size);
                        let basis = if row_axis { cw } else { ch };
                        let min_main = flex_min_main(self, kid, row_axis, items[*slot].chrome_main, basis, kid_font, items[*slot].auto_min);
                        if tentative < min_main - 0.001 {
                            violations.push((*slot, min_main));
                        }
                    }
                    if !violations.is_empty() {
                        for (slot, min_main) in violations {
                            items[slot].main = min_main.max(0.0);
                            frozen[slot] = true;
                        }
                        continue;
                    }
                    for slot in line {
                        if frozen[*slot] { continue; }
                        let weight = items[*slot].shrink * items[*slot].main;
                        items[*slot].main = (items[*slot].main - (-free_now) * weight / shrink_sum).max(0.0);
                    }
                    break;
                }
            }
        }

        // 分配完再夹一次：min/max 是硬约束，grow 出来的尺寸也不能越过 max-width。
        for slot in 0..items.len() {
            let kid = match items[slot].node { Some(value) => value, None => continue };
            let kid_style = self.style_of(kid);
            let kid_font = self.font_size_of(kid, font_size);
            let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
            let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
            let chrome_main = if row_axis {
                kid_padding.horizontal() + kid_border.horizontal()
            } else {
                kid_padding.vertical() + kid_border.vertical()
            };
            let basis = if row_axis { cw } else { ch };
            items[slot].main = clamp_main_size(self, kid, row_axis, chrome_main, basis, kid_font, items[slot].main, items[slot].auto_min);
        }

        // 交叉轴游标：row 从 cy 往下排，column 从 cx 往右排（多行时换的是这一轴）。
        let mut flex_lines: Vec<LineBox> = Vec::new();
        let mut cursor_cross = if row_axis { cy } else { cx };
        let cross_start = cursor_cross;
        for (line_index, line) in lines.iter().enumerate() {
            // 交叉轴自然尺寸：有显式值用它，否则按已定主轴尺寸量一次内容。
            // natural 按 item 下标存（line 里存的是全局 slot，不能拿局部序当索引）。
            let mut natural: Vec<f32> = vec![0.0; items.len()];
            for slot in line {
                let item = &items[*slot];
                let value = match item.cross_css {
                    Some(size) => size,
                    None => {
                        let kid = match item.node { Some(value) => value, None => continue };
                        if row_axis {
                            // 交叉轴是高度：主轴宽度定下来后量内容高。
                            let laid = self.layout_box(kid, 0.0, 0.0, cw, ch, font_size, base, Some((item.main, None)), &[]);
                            laid.content[3]
                        } else {
                            // 交叉轴是宽度：非 stretch 时取 fit-content，不是填满容器。
                            let max_content = self.intrinsic_width(kid, cw, font_size);
                            let laid = self.layout_box(kid, 0.0, 0.0, cw, ch, font_size, base, Some((max_content, Some(item.main))), &[]);
                            laid.content[2]
                        }
                    }
                };
                // 行高与对齐按边框盒：content 尺寸 + 交叉轴 chrome。
                natural[*slot] = value + item.cross_lead + item.cross_trail + item.chrome_cross;
            }
            // 单行容器（nowrap）且交叉轴尺寸确定：flex line 交叉尺寸就是容器的内交叉尺寸
            // （CSS Flexbox §9.4）；不能再被子项 max-content 自然宽顶大，否则 stretch 子项会
            // 撑出容器并横向溢出（PAT-09：列 flex 卡片里的 p/btn 宽 364 > 卡片内容宽 259）。
            // row flex 的高度可能是 min-height 预置的下限而非确定 height：此时取
            // max(下限, 子项自然高)，否则按钮内容行盒 22.5 会被夹成 22、少 0.5px（PAT-09-B）。
            let natural_max = line.iter().fold(0.0f32, |acc, slot| acc.max(natural[*slot]));
            let cross_definite = if row_axis { height_definite } else { true };
            let line_cross = if !wrap && cross_extent > 0.0 {
                if cross_definite { cross_extent } else { cross_extent.max(natural_max) }
            } else {
                natural_max
            };

            let count = line.len();
            let mut main_used = 0.0f32;
            for slot in line {
                main_used += items[*slot].main + items[*slot].main_lead + items[*slot].main_trail + items[*slot].chrome_main;
            }
            let gaps = if count > 1 { gap_main * (count as f32 - 1.0) } else { 0.0 };
            // 同上：主轴未定时没有剩余空间，justify 按 0 剩余排布（防 Inf/NaN 污染起点）。
            let rest = if main_extent > 0.0 { (limit - main_used - gaps).max(0.0) } else { 0.0 };
            // CSS Flexbox §9.5：这一行的 auto 外边距先平分剩余空间，剩下的才交给 justify-content。
            // 打砖块/水果忍者的 .progress-note（margin-left:auto）就是这条。
            let mut auto_units = 0usize;
            for slot in line {
                if items[*slot].margin_auto_lead { auto_units += 1; }
                if items[*slot].margin_auto_trail { auto_units += 1; }
            }
            let rest = if auto_units > 0 && rest > 0.01 {
                let each = rest / auto_units as f32;
                for slot in line {
                    if items[*slot].margin_auto_lead { items[*slot].main_lead = each; }
                    if items[*slot].margin_auto_trail { items[*slot].main_trail = each; }
                }
                0.0
            } else {
                rest
            };
            let (mut start, mut between) = (0.0f32, 0.0f32);
            match justify {
                "flex-end" | "end" | "right" => start = rest,
                "center" => start = rest / 2.0,
                "space-between" => {
                    if count > 1 { between = rest / (count as f32 - 1.0); }
                }
                "space-around" => {
                    if count > 0 {
                        let unit = rest / count as f32;
                        start = unit / 2.0;
                        between = unit;
                    }
                }
                "space-evenly" => {
                    if count > 0 {
                        let unit = rest / (count as f32 + 1.0);
                        start = unit;
                        between = unit;
                    }
                }
                _ => {}
            }

            let mut main_cursor = start;
            for (slot_index, slot) in line.iter().enumerate() {
                let item = &items[*slot];
                // cross_used 是**内容**尺寸（forced 传的是内容盒）。
                // 交叉轴 auto margin 优先于 align-self（CSS Flexbox §9.5）：有 auto 时
                // align 不再拉伸/居中/靠端，剩余交叉空间全归 auto 外边距（双 auto 居中，
                // 单 auto 把项推向对端）。.modal-card::before 的 margin:0 auto 2px 靠这条居中。
                let cross_auto_lead = item.margin_auto_cross_lead;
                let cross_auto_trail = item.margin_auto_cross_trail;
                let cross_auto = cross_auto_lead || cross_auto_trail;
                let outer_cross = line_cross - item.cross_lead - item.cross_trail - item.chrome_cross;
                let cross_used = if item.align == "stretch" && item.cross_css.is_none() && !cross_auto {
                    outer_cross.max(0.0)
                } else {
                    (natural[*slot] - item.cross_lead - item.cross_trail - item.chrome_cross).max(0.0)
                };
                // 偏移也按边框盒算：cross_used 是内容尺寸，要补回 leads/trails 与 chrome。
                let outer = cross_used + item.cross_lead + item.cross_trail + item.chrome_cross;
                let cross_offset = if cross_auto {
                    let free = (line_cross - outer).max(0.0);
                    if cross_auto_lead && cross_auto_trail { free / 2.0 }
                    else if cross_auto_lead { free }
                    else { 0.0 }
                } else {
                    match item.align.as_str() {
                        "center" => (line_cross - outer) / 2.0,
                        "flex-end" | "end" => line_cross - outer,
                        _ => 0.0,
                    }
                };
                let main_pos = main_cursor + item.main_lead;
                let cross_pos = cursor_cross + item.cross_lead + cross_offset;
                let (bx, by) = if row_axis { (cx + main_pos, cross_pos) } else { (cross_pos, cy + main_pos) };
                let forced = if row_axis {
                    Some((item.main, Some(cross_used)))
                } else {
                    Some((cross_used, Some(item.main)))
                };
                if item.node.is_none() {
                    // 匿名文字 item：它就是一个行盒，基线 = 行盒上沿 + 上沿高度。
                    if let Some((_, start_char, end_char, base_ascent)) = item.span {
                        if end_char > start_char {
                            flex_lines.push(LineBox {
                                start: start_char,
                                end: end_char,
                                x: bx,
                                width: item.main,
                                baseline: by + base_ascent,
                            });
                        }
                    }
                }
                if let Some(kid) = item.node {
                    self.layout_box(kid, bx, by, cw, ch, font_size, base, forced, &[]);
                }
                // 游标按**落位后的实际外框**走：layout_box 里的 min/max、控件 shrink-to-fit、
                // 固有尺寸都可能让实际尺寸与度量时的 item.main 不同。
                let used_main = match item.node {
                    Some(kid) => self
                        .out
                        .get(kid)
                        .and_then(|slot| slot.as_ref())
                        .map(|entry| if row_axis { entry.rect[2] } else { entry.rect[3] })
                        .unwrap_or(item.main + item.chrome_main),
                    None => item.main + item.chrome_main,
                };
                main_cursor += used_main + item.main_lead + item.main_trail + gap_main + between;
                let _ = slot_index;
            }
            cursor_cross += line_cross;
            if line_index + 1 < lines.len() { cursor_cross += gap_cross; }
        }

        self.lines_of.insert(index, flex_lines);
        if row_axis {
            (cursor_cross - cy).max(0.0)
        } else {
            // column：高度是主轴总长（auto 高度时就是各行内容之和）。
            let mut main_total = 0.0f32;
            for (line_index, line) in lines.iter().enumerate() {
                let mut total = 0.0f32;
                for slot in line {
                    total += items[*slot].main + items[*slot].main_lead + items[*slot].main_trail + items[*slot].chrome_main;
                }
                if line.len() > 1 { total += gap_main * (line.len() as f32 - 1.0); }
                main_total = main_total.max(total);
                if line_index + 1 < lines.len() { main_total += gap_cross; }
            }
            let _ = cross_start;
            main_total.max(0.0)
        }
    }

    /// 绝对定位：containing block 是最近定位祖先的 padding box。
    fn layout_absolute(&mut self, index: usize, base: [f32; 4], font: f32) -> Laid {
        if self.is_display_none(index) {
            return Laid { rect: [0.0, 0.0, 0.0, 0.0], content: [0.0, 0.0, 0.0, 0.0], bottom_margin: 0.0 };
        }
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let margin = self.margin_edges(index, &style_value, base[2], font_size);
        let padding = self.padding_edges(index, &style_value, base[2], font_size);
        let border = self.border_edges(index, &style_value, base[2], font_size);
        let box_sizing = self.keyword(index, "boxSizing", "content-box");
        let chrome = padding.horizontal() + border.horizontal();
        let chrome_v = padding.vertical() + border.vertical();
        let left = self.length_key(index, "left", base[2], font_size);
        let right = self.length_key(index, "right", base[2], font_size);
        let top = self.length_key(index, "top", base[3], font_size);
        let bottom = self.length_key(index, "bottom", base[3], font_size);
        let width_css = self.length_key(index, "width", base[2], font_size);
        let height_css = self.length_key(index, "height", base[3], font_size);

        let content_w = match width_css {
            Some(value) => {
                let mut inner = value;
                if box_sizing == "border-box" { inner -= chrome; }
                inner.max(0.0)
            }
            None => match (left, right) {
                (Some(l), Some(r)) => (base[2] - l - r - margin.horizontal() - chrome).max(0.0),
                // 只给一侧 inset：宽度是 **shrink-to-fit** = min(max-content, 可用宽)，
                // 不是包含块整宽。按整宽算的话关卡卡徽标会变成横贯卡片的长条，
                // `right:6px` 也就落到外面去了。
                (l, r) => {
                    let offset = l.or(r).unwrap_or(0.0);
                    let available = (base[2] - margin.horizontal() - chrome - offset).max(0.0);
                    self.intrinsic_width(index, base[2], font_size).min(available).max(0.0)
                }
            },
        };
        let content_h = match height_css {
            Some(value) => {
                let mut inner = value;
                if box_sizing == "border-box" { inner -= chrome_v; }
                inner.max(0.0)
            }
            None => match (top, bottom) {
                (Some(t), Some(b)) => (base[3] - t - b - margin.vertical() - chrome_v).max(0.0),
                _ => 0.0,
            },
        };
        let border_x = match (left, right) {
            (Some(value), _) => base[0] + value + margin.left,
            (None, Some(value)) => base[0] + base[2] - value - margin.right - (content_w + chrome),
            _ => base[0] + margin.left,
        };
        let mut border_y = match (top, bottom) {
            (Some(value), _) => base[1] + value + margin.top,
            (None, Some(value)) => base[1] + base[3] - value - margin.bottom - (content_h + chrome_v),
            _ => base[1] + margin.top,
        };
        let forced_h = if height_css.is_some() || (top.is_some() && bottom.is_some()) { Some(content_h) } else { None };
        // 只给 bottom 且高度由内容决定：上面的 border_y 是按 auto=0 算的，直接画会把
        // 元素顶到 bottom 位置，实际盒高再往下长出去（羊了个羊工具栏/卡槽下移、被截断）。
        // 先在临时 y 上跑一遍拿到真实高度，再按底边对齐重排一次。
        if top.is_none() && bottom.is_some() && forced_h.is_none() {
            let probe = self.layout_box(index, border_x, 0.0, base[2], base[3], font, Some(base), Some((content_w, forced_h)), &[]);
            border_y = base[1] + base[3] - bottom.unwrap() - margin.bottom - probe.rect[3];
        }
        self.layout_box(index, border_x, border_y, base[2], base[3], font, Some(base), Some((content_w, forced_h)), &[])
    }
}

pub fn run(request: &Request) -> Response {
    run_nodes(&request.viewport, &request.nodes)
}

/// Layout a preorder node slice directly (session-backed callers avoid cloning nodes).
pub fn run_nodes(viewport: &crate::input::Viewport, nodes: &[Node]) -> Response {
    let mut children: HashMap<Option<&str>, Vec<usize>> = HashMap::new();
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
            // px/百分比/无 em 的数学函数与 fallback 无关；含 em 的相对字号仍按老路径用 fallback 解。
            if raw.is_empty() || raw.contains("em") {
                return None;
            }
            style::resolved(raw, 16.0, 16.0).filter(|size| *size > 0.0)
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
        margin_px,
        padding_px,
        border_px,
        out: (0..nodes.len()).map(|_| None).collect(),
        lines_of: HashMap::new(),
        grid_parents: Vec::new(),
        subgrid_origins: HashMap::new(),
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
    Response { version: 0, engine: "typora-layout-rust".to_string(), nodes: nodes_out }
}

#[cfg(test)]
mod float_inline_tests {
    use super::{float_line_insets, FloatBox};

    #[test]
    fn float_line_insets_respects_side_margins_and_vertical_overlap() {
        let left = FloatBox { left: true, top: 16.0, bottom: 172.0, x: 16.0, w: 156.0 };
        let right = FloatBox { left: false, top: 16.0, bottom: 100.0, x: 356.0, w: 140.0 };
        // 行盒 16..48 与两个浮动都纵向相交：左内缩 156（外盒 16..172），右内缩 140（496-356）。
        assert_eq!(float_line_insets(&[left, right], 16.0, 480.0, 16.0, 48.0), (156.0, 140.0));
        // 行盒 144..176 仍与左浮动底边 172 相交（第 5 行），右浮动已结束。
        assert_eq!(float_line_insets(&[left, right], 16.0, 480.0, 144.0, 176.0), (156.0, 0.0));
        // 行盒 176..208 完全不与左浮动相交（底边 172），恢复整宽。
        assert_eq!(float_line_insets(&[left, right], 16.0, 480.0, 176.0, 208.0), (0.0, 0.0));
        // 无 float 快速返回 0；行盒恰好贴着浮动上沿不算相交。
        assert_eq!(float_line_insets(&[], 16.0, 480.0, 0.0, 32.0), (0.0, 0.0));
        assert_eq!(float_line_insets(&[left], 16.0, 480.0, 0.0, 16.0), (0.0, 0.0));
    }
}
