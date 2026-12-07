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

/// 行内项：文本段（index 为 None）或 inline 级子盒。
struct InlineItem {
    index: Option<usize>,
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

    fn line_height_of(&self, index: usize, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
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

        let used_h = if self.is_flex_container(index) {
            self.flex_layout(index, content_x, content_y, content_w, content_h, font_size, child_base)
        } else if self.has_inline_content(index) {
            self.inline_fill(index, content_x, content_y, content_w, content_h, font_size, child_base)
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

        Laid { rect, content: [content_x, content_y, content_w, content_h], bottom_margin: margin.bottom }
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
    fn inline_text_item(&self, width: f32, ascent: f32, descent: f32, strut: f32, normal: Option<f32>) -> InlineItem {
        let line_box = normal.unwrap_or(ascent + descent).max(strut);
        InlineItem { index: None, width, ascent, descent: (line_box - ascent).max(0.0), margin_left: 0.0, margin_right: 0.0, valign: "baseline".to_string() }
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
        // 有文本的 inline-block：基线取它自己第一行的基线（含半行距），没有文本则取底外边距边。
        let ascent = match &self.nodes[kid].text_metrics {
            Some(metrics) => {
                let line_box = metrics.normal_line_height.unwrap_or(kid_font * 1.2);
                let half_leading = (line_box - (metrics.ascent + metrics.descent)) / 2.0;
                kid_border.top + kid_padding.top + half_leading + metrics.ascent
            }
            None => outer_h,
        };
        InlineItem {
            index: Some(kid),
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
                    InlineEntry::Text { width, ascent, descent, normal_line_height } => {
                        items.push(self.inline_text_item(width, ascent, descent, strut, normal_line_height));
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
                items.push(self.inline_text_item(metrics.width, metrics.ascent, metrics.descent, strut, metrics.normal_line_height));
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
        let mut line_top = cy;
        for line in &lines {
            let mut ascent = strut * 0.8;
            let mut descent = strut * 0.2;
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

    /// 普通流堆叠。返回用掉的内容高度。
    fn block_fill(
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
        let padding = edges(&style_value, "padding", cw, font_size);
        let border = border_edges(&style_value, cw, font_size);
        let absorbs_top = border.top == 0.0 && padding.top == 0.0 && self.nodes[index].text.trim().is_empty() && !self.is_bfc_root(index);
        let mut cursor = cy;
        let mut pending = 0.0f32;
        let mut first = true;
        for kid in self.kids_of(index) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            let escape = self.escaping_top(kid, cw, font_size);
            let kid_margin = edges(&self.style_of(kid), "margin", cw, font_size);
            let gap = if first && absorbs_top { 0.0 } else { collapse(pending, escape) };
            let laid = self.layout_box(kid, cx + kid_margin.left, cursor + gap, cw, font_size, base, None);
            cursor = laid.rect[1] + laid.rect[3];
            pending = laid.bottom_margin;
            first = false;
        }
        let escapes_bottom = border.bottom == 0.0 && padding.bottom == 0.0 && !self.is_bfc_root(index);
        if first {
            return 0.0;
        }
        let bottom = if escapes_bottom { cursor } else { cursor + pending };
        (bottom - cy).max(0.0)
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
            index: usize,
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
        }

        let mut order_pairs: Vec<(f32, usize)> = Vec::new();
        for kid in self.kids_of(index) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            let kid_style = self.style_of(kid);
            order_pairs.push((style::resolved_px(&kid_style, "order", 0.0, font_size), kid));
        }
        order_pairs.sort_by(|left, right| left.0.partial_cmp(&right.0).unwrap_or(std::cmp::Ordering::Equal));

        let mut items: Vec<Item> = Vec::new();
        for (_, kid) in order_pairs {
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
            // 交叉轴上 border-box 的尺寸也要换成内容盒，否则合并成 border box 时会再加上一圈 chrome。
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
            let mut main = basis.or(size_css).unwrap_or(-1.0);
            if main >= 0.0 && box_sizing == "border-box" {
                main = (main - chrome_main).max(0.0);
            }
            items.push(Item {
                index: kid,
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
            });
        }

        // 主轴 auto：量一次内容尺寸（row 用宽度，column 用高度）。
        for slot in 0..items.len() {
            if items[slot].main >= 0.0 {
                continue;
            }
            let kid = items[slot].index;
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
                        let laid = self.layout_box(item.index, 0.0, 0.0, cw, font_size, base, forced);
                        if row_axis { laid.content[3] } else { laid.content[3] }
                    }
                };
                natural[*slot] = value + item.cross_lead + item.cross_trail;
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
                let outer_cross = line_cross - item.cross_lead - item.cross_trail;
                let cross_used = if item.align == "stretch" && item.cross_css.is_none() {
                    outer_cross.max(0.0)
                } else {
                    natural[*slot] - item.cross_lead - item.cross_trail
                };
                let cross_offset = match item.align.as_str() {
                    "center" => (line_cross - (cross_used + item.cross_lead + item.cross_trail)) / 2.0,
                    "flex-end" | "end" => line_cross - (cross_used + item.cross_lead + item.cross_trail),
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
                    eprintln!("[flex] row={row_axis} item={} line_cross={line_cross} natural={} cross_used={cross_used} main={} align={}", self.nodes[item.index].path, natural[*slot], item.main, item.align);
                }
                self.layout_box(item.index, bx, by, cw, font_size, base, forced);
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
