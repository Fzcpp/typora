//! 块流 + flex 的布局内核（T3，第三段）。
//!
//! 结构：`layout_box` 是唯一入口，负责盒模型（边框/内边距/宽高/夹取），
//! 然后按 display 分派到 `block_fill`（普通流堆叠）或 `flex_layout`（主轴/交叉轴）。
//! `forced` 用来让父级（flex 的 grow/shrink/stretch）覆盖子盒的内容尺寸。
//!
//! 未落地：grid、行内格式化上下文、行盒高度与基线对齐、reverse 方向。

use serde_json::Value;
use std::collections::HashMap;

use crate::input::{Box0, InlineEntry, Node, Request, Response};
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

fn edges(style_value: &Value, prefix: &str, basis: f32, font: f32) -> Edges {
    Edges {
        top: style::resolved_px(style_value, &format!("{prefix}Top"), basis, font),
        right: style::resolved_px(style_value, &format!("{prefix}Right"), basis, font),
        bottom: style::resolved_px(style_value, &format!("{prefix}Bottom"), basis, font),
        left: style::resolved_px(style_value, &format!("{prefix}Left"), basis, font),
    }
}

/// 边框宽度在计算样式里是 borderTopWidth 这类带 Width 的键。
fn border_edges(style_value: &Value, basis: f32, font: f32) -> Edges {
    Edges {
        top: style::resolved_px(style_value, "borderTopWidth", basis, font),
        right: style::resolved_px(style_value, "borderRightWidth", basis, font),
        bottom: style::resolved_px(style_value, "borderBottomWidth", basis, font),
        left: style::resolved_px(style_value, "borderLeftWidth", basis, font),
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

struct Engine {
    nodes: Vec<Node>,
    children: HashMap<Option<String>, Vec<usize>>,
    /// path → 节点下标：inline 序列用 path 指回子盒。
    path_index: HashMap<String, usize>,
    out: Vec<Option<Box0>>,
}

#[derive(Clone, Copy)]
struct Laid {
    rect: [f32; 4],
    content: [f32; 4],
    bottom_margin: f32,
}

/// flex item 的主轴/交叉轴尺寸覆盖：.0 = 内容宽，.1 = 内容高（None 表示按样式/内容）。
type Forced = Option<(f32, Option<f32>)>;

enum TrackSpec {
    Fixed(f32),
    Fr(f32),
    Auto,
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

/// 轨道列表：支持 `Npx`、`Nfr`、`auto`、`minmax(a,b)`、`repeat(N, ...)`。
fn parse_tracks(text: &str, available: f32, font: f32) -> Vec<TrackSpec> {
    let mut out: Vec<TrackSpec> = Vec::new();
    for token in split_top(text.trim()) {
        if let Some(inner) = token.strip_prefix("repeat(") {
            let inner = inner.trim_end_matches(')');
            let mut parts = inner.splitn(2, ',');
            let count = parts.next().unwrap_or("1").trim().parse::<usize>().unwrap_or(1);
            let rest = parts.next().unwrap_or("");
            let single = parse_tracks(rest, available, font);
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

/// 解析一行/一列的起止：`1`、`span 2`、`auto`。返回 (起点, 跨度)。
fn parse_line(start: &str, end: &str) -> (Option<usize>, usize) {
    let span_of = |value: &str| -> usize {
        let text = value.trim();
        if let Some(rest) = text.strip_prefix("span") {
            rest.trim().parse::<usize>().unwrap_or(1).max(1)
        } else {
            1
        }
    };
    let start_value = start.trim();
    let end_value = end.trim();
    let start_index = start_value.parse::<usize>().ok();
    if let Some(index) = start_index {
        let span = span_of(end_value);
        return (Some(index), span);
    }
    // 只写 `grid-column: span 2` 时 end 是 span，起点仍然 auto。
    (None, span_of(end_value))
}

/// 行内项：文本段（index 为 None）或 inline 级子盒。
struct InlineItem {
    index: Option<usize>,
    /// 纯空白（折叠空格）：行首行尾要裁掉。
    is_space: bool,
    width: f32,
    ascent: f32,
    descent: f32,
    margin_left: f32,
    margin_right: f32,
    valign: String,
}
impl Engine {
    fn style_of(&self, index: usize) -> Value {
        self.nodes[index].style.clone()
    }

    fn kids_of(&self, index: usize) -> Vec<usize> {
        self.children.get(&Some(self.nodes[index].path.clone())).cloned().unwrap_or_default()
    }

    fn display_of(&self, index: usize) -> String {
        style::keyword(&self.nodes[index].style, "display", "block")
    }

    fn is_display_none(&self, index: usize) -> bool {
        self.display_of(index) == "none"
    }

    fn position_of(&self, index: usize) -> String {
        style::keyword(&self.nodes[index].style, "position", "static")
    }

    fn is_out_of_flow(&self, index: usize) -> bool {
        matches!(self.position_of(index).as_str(), "absolute" | "fixed")
    }

    fn is_flex_container(&self, index: usize) -> bool {
        self.display_of(index).contains("flex")
    }

    fn font_size_of(&self, index: usize, fallback: f32) -> f32 {
        let style_value = self.nodes[index].style.clone();
        let size = style::resolved_px(&style_value, "fontSize", 16.0, fallback);
        if size > 0.0 { size } else { fallback }
    }

    fn record(&mut self, index: usize, rect: [f32; 4], content: [f32; 4]) {
        self.out[index] = Some(Box0 { path: self.nodes[index].path.clone(), rect, content });
    }

    /// 建 BFC 的盒不会和自己的子盒合并外边距（CSS 2.1 §8.3.1）。
    /// 少了这一条：`overflow:hidden` 的面板会把子元素的 12px 边距顶到 body 外面。
    fn is_bfc_root(&self, index: usize) -> bool {
        let style_value = self.style_of(index);
        let display = self.display_of(index);
        let overflow = style::keyword(&style_value, "overflow", "visible");
        let float_value = style::keyword(&style_value, "float", "none");
        let position = self.position_of(index);
        !matches!(overflow.as_str(), "visible")
            || float_value != "none"
            || matches!(position.as_str(), "absolute" | "fixed")
            || display.contains("inline-block")
            || display.contains("inline-flex")
            || display.contains("inline-grid")
            || display.contains("inline-table")
            || display == "flow-root"
            || display == "table-cell"
            || display == "flex"
            || display == "grid"
    }

    /// 可穿透到父级外面的顶边距（自身没有上边框/内边距/文本、且不建 BFC 时）。
    fn escaping_top(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let margin = edges(&style_value, "margin", containing_width, font_size);
        let padding = edges(&style_value, "padding", containing_width, font_size);
        let border = border_edges(&style_value, containing_width, font_size);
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
        let raw = style::text_of(&style_value, "lineHeight");
        let (ascent, descent) = match &self.nodes[index].font_metrics {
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
        (ascent.max(0.0), descent.max(0.0))
    }

    fn line_height_of(&self, index: usize, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let raw = style::text_of(&style_value, "lineHeight");
        // line-height: normal 用平台量到的自然行高（DOM 探针版，CJK 回退字体才对）；
        // 退回 font*1.2 会让行内盒半行距多算 2px（line-height-normal 的 p[5]/span）。
        if raw == "normal" || raw.is_empty() {
            if let Some(metrics) = &self.nodes[index].font_metrics {
                if let Some(natural) = metrics.normal_line_height {
                    if natural > 0.0 { return natural; }
                }
            }
            return font_size * 1.2;
        }
        let value = style::resolved_px(&style_value, "lineHeight", font_size * 1.2, font_size);
        if value > 0.0 { value } else { font_size * 1.2 }
    }

    /// 唯一入口：盒模型 + 尺寸覆盖 + 分派到块流或 flex。
    fn layout_box(
        &mut self,
        index: usize,
        border_x: f32,
        border_y: f32,
        containing_width: f32,
        font: f32,
        base: Option<[f32; 4]>,
        forced: Forced,
    ) -> Laid {
        if self.is_display_none(index) {
            return Laid { rect: [0.0, 0.0, 0.0, 0.0], content: [0.0, 0.0, 0.0, 0.0], bottom_margin: 0.0 };
        }
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let margin = edges(&style_value, "margin", containing_width, font_size);
        let padding = edges(&style_value, "padding", containing_width, font_size);
        let border = border_edges(&style_value, containing_width, font_size);
        let box_sizing = style::keyword(&style_value, "boxSizing", "content-box");
        let chrome = padding.horizontal() + border.horizontal();
        let chrome_v = padding.vertical() + border.vertical();

        let width_css = style::resolved(&style::text_of(&style_value, "width"), containing_width, font_size);
        let mut content_w = match forced {
            Some((value, _)) => value,
            None => match width_css {
                Some(value) if box_sizing == "border-box" => value - chrome,
                Some(value) => value,
                None => containing_width - margin.horizontal() - chrome,
            },
        };
        if content_w < 0.0 { content_w = 0.0; }
        content_w = clamp_to(
            content_w,
            style::resolved(&style::text_of(&style_value, "minWidth"), containing_width, font_size),
            style::resolved(&style::text_of(&style_value, "maxWidth"), containing_width, font_size),
        );

        let content_x = border_x + border.left + padding.left;
        let content_y = border_y + border.top + padding.top;
        let height_css = style::resolved(&style::text_of(&style_value, "height"), 0.0, font_size);
        let forced_h = match forced { Some((_, value)) => value, None => None };
        let mut content_h = match forced_h {
            Some(value) => value.max(0.0),
            None => match height_css {
                Some(value) if box_sizing == "border-box" => (value - chrome_v).max(0.0),
                Some(value) => value.max(0.0),
                None => 0.0,
            },
        };

        let positioned = self.position_of(index) != "static";
        let abs_base = [
            border_x + border.left,
            border_y + border.top,
            content_w + padding.horizontal(),
            content_h + padding.vertical(),
        ];
        let child_base = if positioned { Some(abs_base) } else { base };

        let (used_h, escaped_bottom) = if self.is_flex_container(index) {
            (self.flex_layout(index, content_x, content_y, content_w, content_h, font_size, child_base), 0.0)
        } else if self.is_table_container(index) {
            (self.table_layout(index, content_x, content_y, content_w, content_h, font_size, child_base), 0.0)
        } else if self.is_grid_container(index) {
            (self.grid_layout(index, content_x, content_y, content_w, content_h, font_size, child_base), 0.0)
        } else if self.has_inline_content(index) {
            (self.inline_fill(index, content_x, content_y, content_w, content_h, font_size, child_base), 0.0)
        } else {
            self.block_fill(index, content_x, content_y, content_w, content_h, font_size, child_base)
        };

        if forced_h.is_none() {
            let has_text = !self.nodes[index].text.trim().is_empty();
            let text_h = if has_text { self.line_height_of(index, font_size) } else { 0.0 };
            content_h = match height_css {
                Some(value) if box_sizing == "border-box" => (value - chrome_v).max(0.0),
                Some(value) => value.max(0.0),
                None => used_h.max(text_h).max(0.0),
            };
            content_h = clamp_to(
                content_h,
                style::resolved(&style::text_of(&style_value, "minHeight"), 0.0, font_size),
                style::resolved(&style::text_of(&style_value, "maxHeight"), 0.0, font_size),
            );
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
                self.layout_absolute(kid, base_for_abs, font_size);
            }
        }

        let escapes_self = border.bottom == 0.0 && padding.bottom == 0.0 && !self.is_bfc_root(index);
        let bottom_margin = if escapes_self { collapse(margin.bottom, escaped_bottom) } else { margin.bottom };
        Laid { rect, content: [content_x, content_y, content_w, content_h], bottom_margin }
    }
    /// 首个子盒是 inline 级，或自己带文本 → 走行内格式化。
    fn has_inline_content(&self, index: usize) -> bool {
        if !self.nodes[index].text.trim().is_empty() {
            return true;
        }
        for kid in self.kids_of(index) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            return self.display_of(kid).contains("inline");
        }
        false
    }

    /// 内容宽度：显式宽度优先，否则取「文本宽度 / 子盒最大宽度」当最大内容宽。
    fn intrinsic_width(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let padding = edges(&style_value, "padding", containing_width, font_size);
        let border = border_edges(&style_value, containing_width, font_size);
        let chrome = padding.horizontal() + border.horizontal();
        let box_sizing = style::keyword(&style_value, "boxSizing", "content-box");
        if let Some(value) = style::resolved(&style::text_of(&style_value, "width"), containing_width, font_size) {
            return if box_sizing == "border-box" { (value - chrome).max(0.0) } else { value.max(0.0) };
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
            let kid_margin = edges(&kid_style, "margin", containing_width, kid_font);
            widest = widest.max(self.intrinsic_width(kid, containing_width, kid_font) + kid_margin.horizontal());
        }
        widest
    }

    /// 行内项：文本段或 inline 级子盒。
    /// 文本项的上下沿：优先用 DOM 探针量到的行盒上沿（CJK 回退字体才对），
    /// 没有就用 canvas 的 fontBoundingBox。
    fn inline_text_item(&self, width: f32, ascent: f32, descent: f32, strut: f32, normal: Option<f32>, strut_ascent: f32) -> InlineItem {
        let base_ascent = if strut_ascent > 0.0 { strut_ascent } else { ascent };
        let natural = normal.unwrap_or(ascent + descent).max(strut);
        InlineItem { index: None, is_space: false, width, ascent: base_ascent, descent: (natural - base_ascent).max(0.0), margin_left: 0.0, margin_right: 0.0, valign: "baseline".to_string() }
    }

    fn inline_element_item(&mut self, kid: usize, cw: f32, font_size: f32, base: Option<[f32; 4]>) -> InlineItem {
        let kid_style = self.style_of(kid);
        let kid_font = self.font_size_of(kid, font_size);
        let kid_margin = edges(&kid_style, "margin", cw, kid_font);
        let kid_padding = edges(&kid_style, "padding", cw, kid_font);
        let kid_border = border_edges(&kid_style, cw, kid_font);
        let content_w = self.intrinsic_width(kid, cw, kid_font);
        let laid = self.layout_box(kid, 0.0, 0.0, cw, kid_font, base, Some((content_w, None)));
        let outer_h = laid.rect[3] + kid_margin.top + kid_margin.bottom;
        // 基线：
        // - inline-flex / inline-grid：取**第一个 item** 的基线（flex 规范如此）；
        // - 有文本的 inline-block：取它第一行的基线（含半行距）；
        // - 都没文本：底外边距边。
        let ascent = if self.is_flex_container(kid) || self.is_grid_container(kid) {
            let mut item_base = outer_h;
            let entries = self.nodes[kid].inline.clone().unwrap_or_default();
            for entry in entries {
                match entry {
                    InlineEntry::Text { ascent: text_ascent, trim_width, width, strut_ascent, .. } => {
                        if trim_width.unwrap_or(width) <= 0.01 {
                            continue;
                        }
                        // 只用行盒上沿（CJK 回退字体）算基线；交叉尺寸仍走 normalLineHeight。
                        let base_ascent = if strut_ascent > 0.0 { strut_ascent } else { text_ascent };
                        item_base = kid_border.top + kid_padding.top + base_ascent;
                        break;
                    }
                    InlineEntry::Element { path } => {
                        let node = match self.path_index.get(&path).copied() {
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
                        let node_padding = edges(&node_style, "padding", cw, node_font);
                        let node_border = border_edges(&node_style, cw, node_font);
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
                    // 半行距用**元素自己的 line-height**，不是字体自然行高：
                    // .tall（30px 字、line-height 22）的行内盒 ascent = (22-40)/2 + 32 = 23。
                    // 字体上下沿用 DOM 探针的（CJK 回退字体才对）。
                    let base_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                    let natural = metrics.normal_line_height.unwrap_or(base_ascent + metrics.descent);
                    let line_box = self.line_height_of(kid, kid_font);
                    let half_leading = (line_box - natural) / 2.0;
                    kid_border.top + kid_padding.top + half_leading + base_ascent
                }
                None => outer_h,
            }
        };
        InlineItem {
            index: Some(kid),
            is_space: false,
            width: content_w + kid_padding.horizontal() + kid_border.horizontal(),
            ascent,
            descent: (outer_h - ascent).max(0.0),
            margin_left: kid_margin.left,
            margin_right: kid_margin.right,
            valign: style::keyword(&kid_style, "verticalAlign", "baseline"),
        }
    }

    /// 行内格式化上下文（IFC）。
    ///
    /// 文字度量由平台给（`textMetrics` / `inline` 段），这里只负责：按真实顺序装行、
    /// 按可用宽度断行、行高与基线取「行内各项与容器 strut 的最大值」，再逐项落位。
    /// 未做：`vertical-align` 的 middle/top/bottom、双向文字、行内块内部的再断行。
    fn inline_fill(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        _ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
    ) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let strut = self.line_height_of(index, font_size);
        let nowrap = style::keyword(&style_value, "whiteSpace", "normal").contains("nowrap");

        let mut items: Vec<InlineItem> = Vec::new();
        let entries = self.nodes[index].inline.clone().unwrap_or_default();
        if !entries.is_empty() {
            for entry in entries {
                match entry {
                    InlineEntry::Text { width, ascent, descent, normal_line_height, trim_width, .. } => {
                        let mut item = self.inline_text_item(width, ascent, descent, strut, normal_line_height, 0.0);
                        // trimWidth = 0 且本身有宽度 → 折叠空格。
                        item.is_space = trim_width == Some(0.0) && width > 0.0;
                        items.push(item);
                    }
                    InlineEntry::Element { path } => {
                        let kid = match self.path_index.get(&path) {
                            Some(value) => *value,
                            None => continue,
                        };
                        if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                            continue;
                        }
                        if !self.display_of(kid).contains("inline") {
                            continue;
                        }
                        let item = self.inline_element_item(kid, cw, font_size, base);
                        items.push(item);
                    }
                }
            }
        } else {
            // 退路：没有 inline 序列时用「自身文本 + inline 子盒」。
            if let Some(metrics) = self.nodes[index].text_metrics.clone() {
                items.push(self.inline_text_item(metrics.width, metrics.ascent, metrics.descent, strut, metrics.normal_line_height, metrics.strut_ascent));
            }
            for kid in self.kids_of(index) {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                if !self.display_of(kid).contains("inline") {
                    continue;
                }
                let item = self.inline_element_item(kid, cw, font_size, base);
                items.push(item);
            }
        }

        let mut lines: Vec<Vec<usize>> = Vec::new();
        let mut current: Vec<usize> = Vec::new();
        let mut used = 0.0f32;
        for (slot, item) in items.iter().enumerate() {
            // 行首的折叠空格要裁掉（CSS 的 white-space 处理）。
            if item.is_space && current.is_empty() {
                continue;
            }
            let extra = item.margin_left + item.width + item.margin_right;
            if !nowrap && !current.is_empty() && used + extra > cw + 0.01 {
                lines.push(std::mem::take(&mut current));
                used = extra;
            } else {
                used += extra;
            }
            current.push(slot);
        }
        if !current.is_empty() {
            lines.push(current);
        }

        // 行盒：先按基线组与 middle 求上下沿，再让 top/bottom 贴到行盒边缘。
        let x_height = match &self.nodes[index].text_metrics {
            Some(metrics) if metrics.x_height > 0.0 => metrics.x_height,
            _ => font_size * 0.5,
        };
        let (strut_ascent, strut_descent) = self.strut_of(index, font_size);
        let mut line_top = cy;
        for line in &lines {
            let mut ascent = strut_ascent;
            let mut descent = strut_descent;
            for slot in line {
                let item = &items[*slot];
                let height = item.ascent + item.descent;
                match item.valign.as_str() {
                    // middle：盒中线对齐「基线 + 父级 x-height/2」，
                    // 所以它相对基线的上沿是 高/2 + x/2（不是减）。
                    "middle" => {
                        let above = height / 2.0 + x_height / 2.0;
                        ascent = ascent.max(above);
                        descent = descent.max(height - above);
                    }
                    "top" | "text-top" | "bottom" | "text-bottom" => {}
                    _ => {
                        ascent = ascent.max(item.ascent);
                        descent = descent.max(item.descent);
                    }
                }
            }
            // top/bottom 只贴行盒边缘：行盒本来就够高就不动它，只有装不下才往上/往下长。
            for slot in line {
                let item = &items[*slot];
                let height = item.ascent + item.descent;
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
            if std::env::var("TYPORA_DEBUG_INLINE").is_ok() {
                eprintln!("[inline] {} line={:?} items={:?}", self.nodes[index].path, line, line.iter().map(|slot| (items[*slot].index, items[*slot].width)).collect::<Vec<_>>());
            }
            let mut cursor = cx;
            for slot in line {
                let item = &items[*slot];
                cursor += item.margin_left;
                if std::env::var("TYPORA_DEBUG_INLINE").is_ok() {
                    eprintln!("[ifc] {} item={:?} w={} x={}", self.nodes[index].path, item.index, item.width, cursor);
                }
                if let Some(kid) = item.index {
                    let height = item.ascent + item.descent;
                    let offset = match item.valign.as_str() {
                        "middle" => ascent - (height / 2.0 + x_height / 2.0),
                        "top" | "text-top" => 0.0,
                        "bottom" | "text-bottom" => line_height - height,
                        _ => ascent - item.ascent,
                    };
                    let y = line_top + offset;
                    // 只有**零内边距边框**的裸行内元素才报字体盒（.tall 那样溢出上下沿）；
                    // 带内边距/边框的（如 kbd）Chrome 报的是边框盒，走普通路径。
                    let is_bare_inline = self.display_of(kid) == "inline"
                        && self.intrinsic_chrome(kid, cw, font_size) <= 0.01;
                    // 裸行内元素对外报的是**文字盒**（字体盒），不是内容盒：
                    // Chrome 的 client rect 对 inline 元素就是各片段文字盒的并集。
                    if is_bare_inline {
                        if let Some(metrics) = self.nodes[kid].text_metrics.clone() {
                            let box_top = y + item.ascent - metrics.ascent;
                            let box_h = metrics.ascent + metrics.descent;
                            // 宽度用元素自己的文字宽度：item.width 含内边距边框，
                            // 而 Chrome 对裸行内元素报的是文字盒。
                            let box_w = metrics.width;
                            self.record(
                                kid,
                                [cursor, box_top, box_w, box_h],
                                [cursor, box_top, box_w, box_h],
                            );
                            cursor += item.width + item.margin_right;
                            continue;
                        }
                    }
                    let content_w = (item.width - self.intrinsic_chrome(kid, cw, font_size)).max(0.0);
                    self.layout_box(kid, cursor, y, cw, font_size, base, Some((content_w, None)));
                }
                cursor += item.width + item.margin_right;
            }
            line_top += ascent + descent;
        }
        (line_top - cy).max(0.0)
    }

    fn intrinsic_chrome(&self, index: usize, cw: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let padding = edges(&style_value, "padding", cw, font_size);
        let border = border_edges(&style_value, cw, font_size);
        padding.horizontal() + border.horizontal()
    }

    fn is_grid_container(&self, index: usize) -> bool {
        self.display_of(index).contains("grid")
    }

    /// grid：轨道（fixed / fr / auto）+ gap + 显式放置 + 行优先自动填充。
    /// 未做：`grid-auto-flow: column`、命名线、`subgrid`、自动行高按内容分配（按最大项近似）。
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
        let column_gap = style::resolved_px(&style_value, "columnGap", 0.0, font_size);
        let row_gap = style::resolved_px(&style_value, "rowGap", 0.0, font_size);
        let mut columns = parse_tracks(&style::text_of(&style_value, "gridTemplateColumns"), cw, font_size);
        let mut rows = parse_tracks(&style::text_of(&style_value, "gridTemplateRows"), ch, font_size);

        struct Cell {
            index: usize,
            col: usize,
            col_span: usize,
            row: usize,
            row_span: usize,
            explicit_col: bool,
            explicit_row: bool,
        }
        let mut cells: Vec<Cell> = Vec::new();
        for kid in self.kids_of(index) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            let kid_style = self.style_of(kid);
            let (col_start, col_span) = parse_line(
                &style::text_of(&kid_style, "gridColumnStart"),
                &style::text_of(&kid_style, "gridColumnEnd"),
            );
            let (row_start, row_span) = parse_line(
                &style::text_of(&kid_style, "gridRowStart"),
                &style::text_of(&kid_style, "gridRowEnd"),
            );
            cells.push(Cell {
                index: kid,
                col: col_start.map(|value| value.saturating_sub(1)).unwrap_or(0),
                col_span,
                row: row_start.map(|value| value.saturating_sub(1)).unwrap_or(0),
                row_span,
                explicit_col: col_start.is_some(),
                explicit_row: row_start.is_some(),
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
        // 先放显式项（行列都有号）；再看只定行或只定列；最后自动。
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
            let (col, col_span, row_span, explicit_col) = {
                let cell = &cells[slot];
                (cell.col, cell.col_span, cell.row_span, cell.explicit_col)
            };
            if !explicit_col { continue; }
            let mut row = 0usize;
            while !free(&occupied, row, col, row_span, col_span) { row += 1; }
            cells[slot].row = row;
            column_count = column_count.max(col + col_span);
            take(&mut occupied, row, col, row_span, col_span);
            placed.push(slot);
        }
        for slot in 0..cells.len() {
            if placed.contains(&slot) { continue; }
            let (row, row_span, col_span, explicit_row) = {
                let cell = &cells[slot];
                (cell.row, cell.row_span, cell.col_span, cell.explicit_row)
            };
            if !explicit_row { continue; }
            let mut col = 0usize;
            while !free(&occupied, row, col, row_span, col_span) { col += 1; }
            cells[slot].col = col;
            column_count = column_count.max(col + col_span);
            take(&mut occupied, row, col, row_span, col_span);
            placed.push(slot);
        }
        // 自动填充：行优先，从左到右找第一个放得下的位置。
        let mut cursor_row = 0usize;
        let mut cursor_col = 0usize;
        for slot in 0..cells.len() {
            if placed.contains(&slot) { continue; }
            let (col_span, row_span) = {
                let cell = &cells[slot];
                (cell.col_span, cell.row_span)
            };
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
            cells[slot].col = col;
            cells[slot].row = row;
            take(&mut occupied, row, col, row_span, col_span);
            cursor_row = row;
            cursor_col = col + col_span;
            placed.push(slot);
        }
        for cell in &cells {
            column_count = column_count.max(cell.col + cell.col_span);
            row_count = row_count.max(cell.row + cell.row_span);
        }

        while columns.len() < column_count { columns.push(TrackSpec::Auto); }
        while rows.len() < row_count { rows.push(TrackSpec::Auto); }

        // 列宽：auto 先按占用项的最大内容宽，fr 再分剩下的空间。
        let mut column_sizes: Vec<f32> = vec![0.0; column_count];
        for (col, spec) in columns.iter().enumerate() {
            if let TrackSpec::Fixed(value) = spec { column_sizes[col] = *value; }
        }
        for (slot, cell) in cells.iter().enumerate() {
            if columns.get(cell.col).map(|spec| matches!(spec, TrackSpec::Auto)).unwrap_or(false) {
                let width = self.intrinsic_width(cell.index, cw, font_size);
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

        // 行高：模板固定值 + 其余按内容（显式高度或量一次）。
        let mut row_sizes: Vec<f32> = vec![0.0; row_count];
        for (row, spec) in rows.iter().enumerate() {
            if let TrackSpec::Fixed(value) = spec { row_sizes[row] = *value; }
        }
        for cell in &cells {
            if row_sizes[cell.row] > 0.0 { continue; }
            let kid_style = self.style_of(cell.index);
            let kid_font = self.font_size_of(cell.index, font_size);
            let height = match style::resolved(&style::text_of(&kid_style, "height"), 0.0, kid_font) {
                Some(value) => value,
                None => {
                    let laid = self.layout_box(cell.index, 0.0, 0.0, column_sizes[cell.col].max(0.0), kid_font, base, None);
                    laid.rect[3]
                }
            };
            row_sizes[cell.row] = row_sizes[cell.row].max(height);
        }

        // 落位。
        for cell in &cells {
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
            let kid_font = self.font_size_of(cell.index, font_size);
            let kid_style = self.style_of(cell.index);
            let kid_margin = edges(&kid_style, "margin", width, kid_font);
            let kid_padding = edges(&kid_style, "padding", width, kid_font);
            let kid_border = border_edges(&kid_style, width, kid_font);
            let chrome = kid_padding.horizontal() + kid_border.horizontal();
            let chrome_v = kid_padding.vertical() + kid_border.vertical();
            let forced = Some(((width - kid_margin.horizontal() - chrome).max(0.0), Some((height - kid_margin.vertical() - chrome_v).max(0.0))));
            self.layout_box(cell.index, x + kid_margin.left, y + kid_margin.top, width, kid_font, base, forced);
        }

        let total_rows: f32 = row_sizes.iter().sum::<f32>() + row_gap * (row_count as f32 - 1.0).max(0.0);
        if ch > 0.0 { ch } else { total_rows.max(0.0) }
    }

    fn is_table_container(&self, index: usize) -> bool {
        matches!(self.display_of(index).as_str(), "table" | "inline-table")
    }

    /// 单元格的 max-content 宽：内容宽度 + 内边距 + 边框。
    fn cell_outer_width(&self, cell: usize, cw: f32, font: f32) -> f32 {
        let style_value = self.style_of(cell);
        let font_size = self.font_size_of(cell, font);
        let padding = edges(&style_value, "padding", cw, font_size);
        let border = border_edges(&style_value, cw, font_size);
        let inner = self.intrinsic_width(cell, cw, font_size);
        inner + padding.horizontal() + border.horizontal()
    }

    /// 表格：table-row / table-cell，缺省时按匿名行与匿名单元格处理；
    /// 列宽取各列 max-content 后再把剩余空间按比例摊给各列，行高取该行最高单元格。
    /// 未做：`border-collapse`、`table-layout: fixed` 的强制列宽、colspan/rowspan。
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
        struct CellRef {
            node: usize,
            real: bool,
        }
        let mut rows: Vec<(Option<usize>, Vec<CellRef>)> = Vec::new();
        for kid in self.kids_of(index) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            if self.display_of(kid) == "table-row" {
                let mut cells = Vec::new();
                for cell in self.kids_of(kid) {
                    if self.is_display_none(cell) || self.is_out_of_flow(cell) {
                        continue;
                    }
                    cells.push(CellRef { node: cell, real: self.display_of(cell) == "table-cell" });
                }
                rows.push((Some(kid), cells));
            } else {
                // 匿名行：这个子盒自成一格（不额外加内边距）。
                rows.push((None, vec![CellRef { node: kid, real: self.display_of(kid) == "table-cell" }]));
            }
        }
        let column_count = rows.iter().map(|(_, cells)| cells.len()).max().unwrap_or(0);
        if column_count == 0 {
            return 0.0;
        }

        let mut column_w: Vec<f32> = vec![0.0; column_count];
        for (_, cells) in &rows {
            for (col, cell) in cells.iter().enumerate() {
                let width = if cell.real {
                    self.cell_outer_width(cell.node, cw, font_size)
                } else {
                    self.intrinsic_width(cell.node, cw, font_size)
                };
                column_w[col] = column_w[col].max(width);
            }
        }
        let total: f32 = column_w.iter().sum();
        if total > 0.0 && total < cw {
            for value in column_w.iter_mut() {
                *value += (cw - total) * (*value / total);
            }
        }

        // 行高：先按内容量一遍，再让同格高度的单元格共享。
        let mut row_h: Vec<f32> = vec![0.0; rows.len()];
        for (row_index, (_, cells)) in rows.iter().enumerate() {
            for (col, cell) in cells.iter().enumerate() {
                let width = column_w[col];
                let style_value = self.style_of(cell.node);
                let cell_font = self.font_size_of(cell.node, font_size);
                let padding = edges(&style_value, "padding", width, cell_font);
                let border = border_edges(&style_value, width, cell_font);
                let inner_w = (width - padding.horizontal() - border.horizontal()).max(0.0);
                let explicit = style::resolved(&style::text_of(&style_value, "height"), 0.0, cell_font);
                let content_h = match explicit {
                    Some(value) => value,
                    None => {
                        let used = self.block_fill(cell.node, 0.0, 0.0, inner_w, 0.0, cell_font, base).0;
                        used
                    }
                };
                row_h[row_index] = row_h[row_index].max(content_h + padding.vertical() + border.vertical());
            }
        }

        let mut y = cy;
        for (row_index, (row_node, cells)) in rows.iter().enumerate() {
            let height = row_h[row_index];
            if let Some(node) = row_node {
                self.record(*node, [cx, y, cw, height], [cx, y, cw, height]);
            }
            let mut x = cx;
            for (col, cell) in cells.iter().enumerate() {
                let width = column_w[col];
                let style_value = self.style_of(cell.node);
                let cell_font = self.font_size_of(cell.node, font_size);
                let margin = edges(&style_value, "margin", width, cell_font);
                let padding = edges(&style_value, "padding", width, cell_font);
                let border = border_edges(&style_value, width, cell_font);
                let inner_w = (width - padding.horizontal() - border.horizontal()).max(0.0);
                let inner_h = (height - padding.vertical() - border.vertical()).max(0.0);
                let content_x = x + border.left + padding.left;
                let content_y = y + border.top + padding.top;
                if cell.real {
                    // 单元格内容按 vertical-align 在格子里偏移。
                    let used = self.block_fill(cell.node, content_x, content_y, inner_w, inner_h, cell_font, base).0;
                    // 单元格默认 `vertical-align: baseline`：有文本的格与同行基线对齐（等价于贴顶），
                    // 没有文本的格（内容是一个块）基线就是它的底边，于是贴底。
                    let align = style::keyword(&style_value, "verticalAlign", "baseline");
                    let has_text = !self.nodes[cell.node].text.trim().is_empty();
                    let offset = match align.as_str() {
                        "middle" => (inner_h - used) / 2.0,
                        "bottom" => inner_h - used,
                        "baseline" => if has_text { 0.0 } else { inner_h - used },
                        _ => 0.0,
                    };
                    if offset > 0.01 {
                        self.block_fill(cell.node, content_x, content_y + offset, inner_w, inner_h, cell_font, base);
                        let _ = offset;
                    }
                    self.record(cell.node, [x, y, width, height], [content_x, content_y, inner_w, inner_h]);
                } else {
                    // 匿名单元格：子盒自己就是格子里的内容。
                    let kid_width = self.intrinsic_width(cell.node, cw, font_size);
                    self.layout_box(cell.node, x + margin.left, y + margin.top, width, font_size, base, Some((kid_width, None)));
                }
                x += width;
            }
            y += height;
            let _ = ch;
        }
        (y - cy).max(0.0)
    }

    /// 普通流堆叠。返回用掉的内容高度。
    fn block_fill(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        _ch: f32,
        font: f32,
        base: Option<[std::primitive::f32; 4]>,
    ) -> (std::primitive::f32, std::primitive::f32) {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let padding = edges(&style_value, "padding", cw, font_size);
        let border = border_edges(&style_value, cw, font_size);
        let absorbs_top = border.top == 0.0 && padding.top == 0.0 && self.nodes[index].text.trim().is_empty() && !self.is_bfc_root(index);

        // 浮动：贴在当前流位置，按左/右并排；浮动不推进 cursor、也不撑高父盒。
        struct FloatBox {
            left: bool,
            top: f32,
            bottom: f32,
            x: f32,
            w: f32,
        }
        let mut floats: Vec<FloatBox> = Vec::new();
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
            let kid_margin = edges(&kid_style, "margin", cw, kid_font);
            let float_value = style::keyword(&kid_style, "float", "none");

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
                let laid = self.layout_box(kid, x + kid_margin.left, y + kid_margin.top, cw, kid_font, base, None);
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

            // 块容器里的裸行内元素：对外报文字盒，别按块盒铺满一行。
            if self.display_of(kid) == "inline" {
                if let Some(metrics) = self.nodes[kid].text_metrics.clone() {
                    let box_h = metrics.ascent + metrics.descent;
                    let top = cursor + (if first && absorbs_top { 0.0 } else { collapse(pending, 0.0) });
                    self.record(kid, [cx, top, metrics.width, box_h], [cx, top, metrics.width, box_h]);
                    cursor = top + box_h;
                    pending = 0.0;
                    first = false;
                    continue;
                }
            }
            let escape = self.escaping_top(kid, cw, font_size);
            let gap = if first && absorbs_top { 0.0 } else { collapse(pending, escape) };
            let laid = self.layout_box(kid, cx + kid_margin.left, cursor + gap, cw, font_size, base, None);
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
    ) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let direction = style::keyword(&style_value, "flexDirection", "row");
        let row_axis = direction.starts_with("row");
        // 注意 "nowrap" 里也含 "wrap"，不能用 contains 判。
        let wrap_value = style::keyword(&style_value, "flexWrap", "nowrap");
        let wrap = wrap_value == "wrap" || wrap_value == "wrap-reverse";
        // Chrome 会把 flex-end 序列化成 flow-end（对齐关键字走的是 box-alignment 词表），统一归一化。
        let mut justify = style::keyword(&style_value, "justifyContent", "normal");
        if justify == "normal" || justify == "flow-start" { justify = "flex-start".to_string(); }
        if justify == "flow-end" { justify = "flex-end".to_string(); }
        let mut align_items = style::keyword(&style_value, "alignItems", "normal");
        if align_items == "normal" || align_items == "flow-start" { align_items = "stretch".to_string(); }
        if align_items == "flow-end" { align_items = "flex-end".to_string(); }
        let column_gap = style::resolved_px(&style_value, "columnGap", 0.0, font_size);
        let row_gap = style::resolved_px(&style_value, "rowGap", 0.0, font_size);
        let gap_main = if row_axis { column_gap } else { row_gap };
        let gap_cross = if row_axis { row_gap } else { column_gap };
        let main_extent = if row_axis { cw } else { ch };
        let cross_extent = if row_axis { ch } else { cw };

        struct Item {
            node: Option<usize>,
            grow: f32,
            shrink: f32,
            main: f32,
            main_lead: f32,
            main_trail: f32,
            cross_lead: f32,
            cross_trail: f32,
            cross_css: Option<f32>,
            align: String,
            chrome_main: f32,
            /// 交叉轴上的内边距 + 边框：行高与对齐按**边框盒**算，强制尺寸按内容盒传。
            chrome_cross: f32,
        }

        // 条目顺序：inline 序列（文本段 + 元素）优先，没有就退回子元素。
        // 文本段是 flex 的「匿名 item」：不可伸缩，宽度用裁掉首尾空白的那个。
        struct Raw {
            order: f32,
            node: Option<usize>,
            width: f32,
            cross: Option<f32>,
        }
        let mut raw: Vec<Raw> = Vec::new();
        let entries = self.nodes[index].inline.clone().unwrap_or_default();
        if !entries.is_empty() {
            for entry in entries {
                match entry {
                    InlineEntry::Text { width, ascent, descent, trim_width, normal_line_height, .. } => {
                        let text_w = trim_width.unwrap_or(width);
                        let line_box = normal_line_height.unwrap_or(ascent + descent);
                        raw.push(Raw { order: 0.0, node: None, width: text_w, cross: Some(line_box) });
                    }
                    InlineEntry::Element { path } => {
                        let kid = match self.path_index.get(&path) {
                            Some(value) => *value,
                            None => continue,
                        };
                        if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                            continue;
                        }
                        let order = style::resolved_px(&self.style_of(kid), "order", 0.0, font_size);
                        raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None });
                    }
                }
            }
        } else {
            for kid in self.kids_of(index) {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                let order = style::resolved_px(&self.style_of(kid), "order", 0.0, font_size);
                raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None });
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
                        main_lead: 0.0,
                        main_trail: 0.0,
                        cross_lead: 0.0,
                        cross_trail: 0.0,
                        cross_css: entry.cross,
                        align: align_items.clone(),
                        chrome_main: 0.0,
                        chrome_cross: 0.0,
                    });
                    continue;
                }
                Some(value) => value,
            };
            let kid_style = self.style_of(kid);
            let kid_font = self.font_size_of(kid, font_size);
            let kid_margin = edges(&kid_style, "margin", cw, kid_font);
            let kid_padding = edges(&kid_style, "padding", cw, kid_font);
            let kid_border = border_edges(&kid_style, cw, kid_font);
            let grow = style::resolved_px(&kid_style, "flexGrow", 0.0, kid_font);
            let shrink = style::resolved_px(&kid_style, "flexShrink", 1.0, kid_font);
            let basis_raw = style::text_of(&kid_style, "flexBasis");
            let basis = if main_extent > 0.0 { style::resolved(&basis_raw, main_extent, kid_font) } else { style::length(&basis_raw) };
            let size_css = if row_axis {
                style::resolved(&style::text_of(&kid_style, "width"), cw, kid_font)
            } else {
                style::resolved(&style::text_of(&kid_style, "height"), if ch > 0.0 { ch } else { 0.0 }, kid_font)
            };
            let cross_raw = if row_axis { style::text_of(&kid_style, "height") } else { style::text_of(&kid_style, "width") };
            let mut cross_css = if cross_raw.trim() == "auto" { None } else { style::resolved(&cross_raw, if cross_extent > 0.0 { cross_extent } else { cw }, kid_font) };
            if let Some(value) = cross_css {
                if style::keyword(&kid_style, "boxSizing", "content-box") == "border-box" {
                    let chrome_cross = if row_axis {
                        kid_padding.vertical() + kid_border.vertical()
                    } else {
                        kid_padding.horizontal() + kid_border.horizontal()
                    };
                    cross_css = Some((value - chrome_cross).max(0.0));
                }
            }
            let mut align = style::keyword(&kid_style, "alignSelf", "auto");
            if align == "flow-end" { align = "flex-end".to_string(); }
            if align == "flow-start" { align = "flex-start".to_string(); }
            if align == "auto" || align == "normal" { align = align_items.clone(); }
            let box_sizing = style::keyword(&kid_style, "boxSizing", "content-box");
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
            items.push(Item {
                node: Some(kid),
                grow,
                shrink,
                main,
                main_lead: if row_axis { kid_margin.left } else { kid_margin.top },
                main_trail: if row_axis { kid_margin.right } else { kid_margin.bottom },
                cross_lead: if row_axis { kid_margin.top } else { kid_margin.left },
                cross_trail: if row_axis { kid_margin.bottom } else { kid_margin.right },
                cross_css,
                align,
                chrome_main,
                chrome_cross,
            });
        }

        // 主轴 auto：量一次内容尺寸（row 用宽度，column 用高度）。
        for slot in 0..items.len() {
            if items[slot].main >= 0.0 {
                continue;
            }
            let kid = match items[slot].node { Some(value) => value, None => continue };
            let forced = if row_axis { None } else { None };
            let laid = self.layout_box(kid, 0.0, 0.0, cw, font_size, base, forced);
            items[slot].main = if row_axis {
                (laid.content[2]).max(0.0)
            } else {
                (laid.content[3]).max(0.0)
            };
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
            let free = limit - total;
            let grow_sum: f32 = line.iter().map(|slot| items[*slot].grow).sum();
            let shrink_sum: f32 = line.iter().map(|slot| items[*slot].shrink * items[*slot].main).sum();
            if free > 0.01 && grow_sum > 0.0 {
                for slot in line {
                    let share = items[*slot].grow / grow_sum;
                    items[*slot].main += free * share;
                }
            } else if free < -0.01 && shrink_sum > 0.0 {
                for slot in line {
                    let weight = items[*slot].shrink * items[*slot].main;
                    items[*slot].main = (items[*slot].main - (-free) * weight / shrink_sum).max(0.0);
                }
            }
        }

        // 交叉轴游标：row 从 cy 往下排，column 从 cx 往右排（多行时换的是这一轴）。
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
                        let forced = if row_axis {
                            Some((item.main, None))
                        } else {
                            Some(((cw - item.cross_lead - item.cross_trail).max(0.0), None))
                        };
                        let kid = match item.node { Some(value) => value, None => continue };
                        let laid = self.layout_box(kid, 0.0, 0.0, cw, font_size, base, forced);
                        if row_axis { laid.content[3] } else { laid.content[3] }
                    }
                };
                // 行高与对齐按边框盒：content 尺寸 + 交叉轴 chrome。
                natural[*slot] = value + item.cross_lead + item.cross_trail + item.chrome_cross;
            }
            // nowrap 只有一行：这一行的交叉尺寸就是容器的交叉尺寸（stretch/center 才有着力点）。
            let mut line_cross = if !wrap && cross_extent > 0.0 { cross_extent } else { 0.0 };
            for slot in line { line_cross = line_cross.max(natural[*slot]); }

            let count = line.len();
            let mut main_used = 0.0f32;
            for slot in line {
                main_used += items[*slot].main + items[*slot].main_lead + items[*slot].main_trail + items[*slot].chrome_main;
            }
            let gaps = if count > 1 { gap_main * (count as f32 - 1.0) } else { 0.0 };
            let rest = (limit - main_used - gaps).max(0.0);
            let (mut start, mut between) = (0.0f32, 0.0f32);
            match justify.as_str() {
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
                let outer_cross = line_cross - item.cross_lead - item.cross_trail - item.chrome_cross;
                let cross_used = if item.align == "stretch" && item.cross_css.is_none() {
                    outer_cross.max(0.0)
                } else {
                    (natural[*slot] - item.cross_lead - item.cross_trail - item.chrome_cross).max(0.0)
                };
                // 偏移也按边框盒算：cross_used 是内容尺寸，要补回 leads/trails 与 chrome。
                let outer = cross_used + item.cross_lead + item.cross_trail + item.chrome_cross;
                let cross_offset = match item.align.as_str() {
                    "center" => (line_cross - outer) / 2.0,
                    "flex-end" | "end" => line_cross - outer,
                    _ => 0.0,
                };
                let main_pos = main_cursor + item.main_lead;
                let cross_pos = cursor_cross + item.cross_lead + cross_offset;
                let (bx, by) = if row_axis { (cx + main_pos, cross_pos) } else { (cross_pos, cy + main_pos) };
                let forced = if row_axis {
                    Some((item.main, Some(cross_used)))
                } else {
                    Some((cross_used, Some(item.main)))
                };
                if std::env::var("TYPORA_DEBUG_FLEX").is_ok() {
                    eprintln!("[flex] row={row_axis} item={:?} line_cross={line_cross} natural={} cross_used={cross_used} main={} align={}", item.node, natural[*slot], item.main, item.align);
                }
                if let Some(kid) = item.node {
                    self.layout_box(kid, bx, by, cw, font_size, base, forced);
                }
                main_cursor += item.main + item.main_lead + item.main_trail + item.chrome_main + gap_main + between;
                let _ = slot_index;
            }
            cursor_cross += line_cross;
            if line_index + 1 < lines.len() { cursor_cross += gap_cross; }
        }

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
        let margin = edges(&style_value, "margin", base[2], font_size);
        let padding = edges(&style_value, "padding", base[2], font_size);
        let border = border_edges(&style_value, base[2], font_size);
        let box_sizing = style::keyword(&style_value, "boxSizing", "content-box");
        let chrome = padding.horizontal() + border.horizontal();
        let chrome_v = padding.vertical() + border.vertical();
        let left = style::resolved(&style::text_of(&style_value, "left"), base[2], font_size);
        let right = style::resolved(&style::text_of(&style_value, "right"), base[2], font_size);
        let top = style::resolved(&style::text_of(&style_value, "top"), base[3], font_size);
        let bottom = style::resolved(&style::text_of(&style_value, "bottom"), base[3], font_size);
        let width_css = style::resolved(&style::text_of(&style_value, "width"), base[2], font_size);
        let height_css = style::resolved(&style::text_of(&style_value, "height"), base[3], font_size);

        let content_w = match width_css {
            Some(value) => {
                let mut inner = value;
                if box_sizing == "border-box" { inner -= chrome; }
                inner.max(0.0)
            }
            None => match (left, right) {
                (Some(l), Some(r)) => (base[2] - l - r - margin.horizontal() - chrome).max(0.0),
                _ => (base[2] - margin.horizontal() - chrome).max(0.0),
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
        let border_y = match (top, bottom) {
            (Some(value), _) => base[1] + value + margin.top,
            (None, Some(value)) => base[1] + base[3] - value - margin.bottom - (content_h + chrome_v),
            _ => base[1] + margin.top,
        };
        let forced_h = if height_css.is_some() || (top.is_some() && bottom.is_some()) { Some(content_h) } else { None };
        self.layout_box(index, border_x, border_y, base[2], font, Some(base), Some((content_w, forced_h)))
    }
}

pub fn run(request: &Request) -> Response {
    let mut children: HashMap<Option<String>, Vec<usize>> = HashMap::new();
    for (index, node) in request.nodes.iter().enumerate() {
        children.entry(node.parent.clone()).or_default().push(index);
    }
    let path_index = request
        .nodes
        .iter()
        .enumerate()
        .map(|(index, node)| (node.path.clone(), index))
        .collect();
    let mut engine = Engine {
        nodes: request.nodes.clone(),
        children,
        path_index,
        out: (0..request.nodes.len()).map(|_| None).collect(),
    };
    for index in 0..engine.nodes.len() {
        if engine.is_display_none(index) {
            engine.record(index, [0.0, 0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 0.0]);
        }
    }
    let viewport_base = [0.0, 0.0, request.viewport.width, request.viewport.height];
    let roots: Vec<usize> = engine.children.get(&None).cloned().unwrap_or_default();
    for root in roots {
        if engine.is_out_of_flow(root) {
            engine.layout_absolute(root, viewport_base, 16.0);
            continue;
        }
        let root_style = engine.style_of(root);
        let root_margin = edges(&root_style, "margin", request.viewport.width, 16.0);
        let root_y = engine.escaping_top(root, request.viewport.width, 16.0);
        engine.layout_box(root, root_margin.left, root_y, request.viewport.width, 16.0, None, None);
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
            },
        })
        .collect();
    Response { version: 0, engine: "typora-layout-rust".to_string(), nodes: nodes_out }
}
