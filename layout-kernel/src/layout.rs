//! 块级流布局（T3，第二段）。
//!
//! 已落地：静态块盒的宽度求解、内边距边框、相邻外边距合并、内容高度累加、
//! min/max 宽高夹取、绝对定位（相对最近定位祖先的 padding box）。
//! 未落地：flex / grid / 行内流与断行 / 行盒高度。

use serde_json::Value;
use std::collections::HashMap;

use crate::input::{Box0, Node, Request, Response};
use crate::style;

#[derive(Clone, Copy, Default)]
struct Edges {
    top: f32,
    right: f32,
    bottom: f32,
    left: f32,
}

impl Edges {
    fn horizontal(&self) -> f32 {
        self.left + self.right
    }
    fn vertical(&self) -> f32 {
        self.top + self.bottom
    }
}

fn edges(style_value: &Value, prefix: &str, basis: f32, font: f32) -> Edges {
    Edges {
        top: style::resolved_px(style_value, &format!("{prefix}Top"), basis, font),
        right: style::resolved_px(style_value, &format!("{prefix}Right"), basis, font),
        bottom: style::resolved_px(style_value, &format!("{prefix}Bottom"), basis, font),
        left: style::resolved_px(style_value, &format!("{prefix}Left"), basis, font),
    }
}

/// 边框宽度在计算样式里叫 borderTopWidth，不是 borderTop，单独取一次。
fn border_edges(style_value: &Value, basis: f32, font: f32) -> Edges {
    Edges {
        top: style::resolved_px(style_value, "borderTopWidth", basis, font),
        right: style::resolved_px(style_value, "borderRightWidth", basis, font),
        bottom: style::resolved_px(style_value, "borderBottomWidth", basis, font),
        left: style::resolved_px(style_value, "borderLeftWidth", basis, font),
    }
}

/// 相邻外边距合并：正值取最大，负值取最小，再相加。
fn collapse(first: f32, second: f32) -> f32 {
    let positive = first.max(0.0).max(second.max(0.0));
    let negative = first.min(0.0).min(second.min(0.0));
    positive + negative
}

fn clamp_to(value: f32, min: Option<f32>, max: Option<f32>) -> f32 {
    let mut out = value;
    if let Some(limit) = max {
        if out > limit {
            out = limit;
        }
    }
    if let Some(limit) = min {
        if out < limit {
            out = limit;
        }
    }
    out
}

struct Engine {
    nodes: Vec<Node>,
    children: HashMap<Option<String>, Vec<usize>>,
    out: Vec<Option<Box0>>,
}

struct Laid {
    rect: [f32; 4],
    content: [f32; 4],
    /// 子树底端可外溢的最后一段外边距
    bottom_margin: f32,
}

impl Engine {
    fn style_of(&self, index: usize) -> Value {
        self.nodes[index].style.clone()
    }

    fn kids_of(&self, index: usize) -> Vec<usize> {
        self.children
            .get(&Some(self.nodes[index].path.clone()))
            .cloned()
            .unwrap_or_default()
    }

    fn is_display_none(&self, index: usize) -> bool {
        style::keyword(&self.nodes[index].style, "display", "block") == "none"
    }

    fn position_of(&self, index: usize) -> String {
        style::keyword(&self.nodes[index].style, "position", "static")
    }

    fn is_out_of_flow(&self, index: usize) -> bool {
        matches!(self.position_of(index).as_str(), "absolute" | "fixed")
    }

    /// 可以「穿透」到父级外面的顶边距：自身没有上边框/内边距/文本时，
    /// 首个子盒的顶边距会和自己的一起塌到外面（body 的 y=16 就是这么来的）。
    fn escaping_top(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = {
            let size = style::resolved_px(&style_value, "fontSize", 16.0, font);
            if size > 0.0 { size } else { font }
        };
        let margin = edges(&style_value, "margin", containing_width, font_size);
        let padding = edges(&style_value, "padding", containing_width, font_size);
        let border = border_edges(&style_value, containing_width, font_size);
        if border.top > 0.0 || padding.top > 0.0 || !self.nodes[index].text.trim().is_empty() {
            return margin.top;
        }
        for kid in self.kids_of(index) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            let kid_style = self.style_of(kid);
            let kid_display = style::keyword(&kid_style, "display", "block");
            if kid_display.contains("inline") {
                return margin.top;
            }
            return collapse(margin.top, self.escaping_top(kid, containing_width, font_size));
        }
        margin.top
    }

    fn escaping_bottom(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = {
            let size = style::resolved_px(&style_value, "fontSize", 16.0, font);
            if size > 0.0 { size } else { font }
        };
        let margin = edges(&style_value, "margin", containing_width, font_size);
        margin.bottom
    }

    fn record(&mut self, index: usize, rect: [f32; 4], content: [f32; 4]) {
        self.out[index] = Some(Box0 {
            path: self.nodes[index].path.clone(),
            rect,
            content,
        });
    }

    /// 绝对定位：containing block 是最近定位祖先的 padding box（fixed 用视口）。
    fn layout_absolute(&mut self, index: usize, base: [f32; 4], font: f32) {
        if self.is_display_none(index) {
            return;
        }
        let style_value = self.style_of(index);
        let position = self.position_of(index);
        let font_size = {
            let size = style::resolved_px(&style_value, "fontSize", 16.0, font);
            if size > 0.0 { size } else { font }
        };
        let margin = edges(&style_value, "margin", base[2], font_size);
        let padding = edges(&style_value, "padding", base[2], font_size);
        let border = border_edges(&style_value, base[2], font_size);
        let box_sizing = style::keyword(&style_value, "boxSizing", "content-box");
        let [base_x, base_y, base_w, base_h] = base;

        let left = style::resolved(&style::text_of(&style_value, "left"), base_w, font_size);
        let right = style::resolved(&style::text_of(&style_value, "right"), base_w, font_size);
        let top = style::resolved(&style::text_of(&style_value, "top"), base_h, font_size);
        let bottom = style::resolved(&style::text_of(&style_value, "bottom"), base_h, font_size);
        let width_css = style::resolved(&style::text_of(&style_value, "width"), base_w, font_size);
        let height_css = style::resolved(&style::text_of(&style_value, "height"), base_h, font_size);

        let chrome = padding.horizontal() + border.horizontal();
        let chrome_v = padding.vertical() + border.vertical();
        let mut content_w = match (width_css, left, right) {
            (Some(value), _, _) if box_sizing == "border-box" => value - chrome,
            (Some(value), _, _) => value,
            (None, Some(l), Some(r)) => base_w - l - r - margin.horizontal() - chrome,
            _ => base_w - margin.horizontal() - chrome,
        };
        if content_w < 0.0 {
            content_w = 0.0;
        }
        content_w = clamp_to(
            content_w,
            style::resolved(&style::text_of(&style_value, "minWidth"), base_w, font_size),
            style::resolved(&style::text_of(&style_value, "maxWidth"), base_w, font_size),
        );

        let border_x = match (left, right) {
            (Some(value), _) => base_x + value + margin.left,
            (None, Some(value)) => base_x + base_w - value - margin.right - (content_w + chrome),
            _ => base_x + margin.left,
        };
        let border_y = match (top, bottom) {
            (Some(value), _) => base_y + value + margin.top,
            (None, Some(value)) => base_y + base_h - value - margin.bottom,
            _ => base_y + margin.top,
        };

        let content_x = border_x + border.left + padding.left;
        let content_y = border_y + border.top + padding.top;
        let mut content_h = match height_css {
            Some(value) if box_sizing == "border-box" => value - chrome_v,
            Some(value) => value,
            None => 0.0,
        };
        if content_h < 0.0 {
            content_h = 0.0;
        }

        // 子节点先排，便于 auto 高度回填；用自身 padding box 作为下一层定位基。
        let inner_base = [
            border_x + border.left,
            border_y + border.top,
            content_w + padding.horizontal(),
            content_h + padding.vertical(),
        ];
        let kids = self.kids_of(index);
        let mut flow_y = content_y;
        let mut pending: Option<f32> = None;
        for kid in kids {
            if self.is_display_none(kid) {
                continue;
            }
            if self.is_out_of_flow(kid) {
                let kid_base = if self.position_of(index) != "static" { inner_base } else { base };
                self.layout_absolute(kid, kid_base, font_size);
                continue;
            }
            let kid_margin = edges(&self.style_of(kid), "margin", content_w, font_size);
            let collapsed = match pending {
                Some(previous) => collapse(previous, kid_margin.top),
                None => kid_margin.top,
            };
            let laid = self.layout_block(kid, border_x, flow_y + collapsed, content_w, font_size, Some(inner_base));
            flow_y = laid.rect[1] + laid.rect[3] + laid.bottom_margin;
            pending = Some(laid.bottom_margin);
        }
        if height_css.is_none() && content_h <= 0.0 {
            content_h = (flow_y - content_y).max(0.0);
        }
        let rect = [
            border_x,
            border_y,
            content_w + chrome,
            content_h + chrome_v,
        ];
        self.record(index, rect, [content_x, content_y, content_w, content_h]);
    }

    /// 普通流里的块盒。border_x / border_y 已经是 border box 的起点：
    /// 外边距（含穿透）由调用方算好，这个函数只管盒内。
    fn layout_block(
        &mut self,
        index: usize,
        border_x: f32,
        border_y: f32,
        containing_width: f32,
        font: f32,
        base: Option<[f32; 4]>,
    ) -> Laid {
        if self.is_display_none(index) {
            return Laid { rect: [border_x, border_y, 0.0, 0.0], content: [border_x, border_y, 0.0, 0.0], bottom_margin: 0.0 };
        }
        let style_value = self.style_of(index);
        let font_size = {
            let size = style::resolved_px(&style_value, "fontSize", 16.0, font);
            if size > 0.0 { size } else { font }
        };
        let margin = edges(&style_value, "margin", containing_width, font_size);
        let padding = edges(&style_value, "padding", containing_width, font_size);
        let border = border_edges(&style_value, containing_width, font_size);
        let box_sizing = style::keyword(&style_value, "boxSizing", "content-box");
        let chrome = padding.horizontal() + border.horizontal();
        let chrome_v = padding.vertical() + border.vertical();

        let width_css = style::resolved(&style::text_of(&style_value, "width"), containing_width, font_size);
        let mut content_w = match width_css {
            Some(value) if box_sizing == "border-box" => value - chrome,
            Some(value) => value,
            None => containing_width - margin.horizontal() - chrome,
        };
        if content_w < 0.0 {
            content_w = 0.0;
        }
        content_w = clamp_to(
            content_w,
            style::resolved(&style::text_of(&style_value, "minWidth"), containing_width, font_size),
            style::resolved(&style::text_of(&style_value, "maxWidth"), containing_width, font_size),
        );

        let content_x = border_x + border.left + padding.left;
        let content_y = border_y + border.top + padding.top;
        let positioned = self.position_of(index) != "static";
        let inner_base = [
            border_x + border.left,
            border_y + border.top,
            content_w + padding.horizontal(),
            0.0,
        ];
        let child_base = if positioned { Some(inner_base) } else { base };

        let kids = self.kids_of(index);
        let mut cursor = content_y;
        let mut pending_bottom = 0.0f32;
        let mut first = true;
        let mut absolute: Vec<usize> = Vec::new();
        // 自身没有上边框/内边距/文本时，第一个子盒的顶边距已经塌到自己的 border box 外，
        // 这里不能再加一次。
        let absorbs_top = border.top == 0.0 && padding.top == 0.0 && self.nodes[index].text.trim().is_empty();
        for kid in kids {
            if self.is_display_none(kid) {
                continue;
            }
            if self.is_out_of_flow(kid) {
                absolute.push(kid);
                continue;
            }
            let escape = self.escaping_top(kid, content_w, font_size);
            let kid_margin = edges(&self.style_of(kid), "margin", content_w, font_size);
            let gap = if first && absorbs_top { 0.0 } else { collapse(pending_bottom, escape) };
            let laid = self.layout_block(kid, content_x + kid_margin.left, cursor + gap, content_w, font_size, child_base);
            cursor = laid.rect[1] + laid.rect[3];
            pending_bottom = laid.bottom_margin;
            first = false;
        }
        let escapes_bottom = border.bottom == 0.0 && padding.bottom == 0.0;
        let content_bottom = if first {
            content_y
        } else if escapes_bottom {
            cursor
        } else {
            cursor + pending_bottom
        };

        let height_css = style::resolved(&style::text_of(&style_value, "height"), 0.0, font_size);
        let line_height = {
            let value = style::resolved_px(&style_value, "lineHeight", font_size * 1.2, font_size);
            if value > 0.0 { value } else { font_size * 1.2 }
        };
        let has_text = !self.nodes[index].text.trim().is_empty();
        let text_h = if has_text { line_height } else { 0.0 };
        let mut content_h = match height_css {
            Some(value) if box_sizing == "border-box" => value - chrome_v,
            Some(value) => value,
            None => (content_bottom - content_y).max(text_h),
        };
        if content_h < 0.0 {
            content_h = 0.0;
        }
        content_h = clamp_to(
            content_h,
            style::resolved(&style::text_of(&style_value, "minHeight"), 0.0, font_size),
            style::resolved(&style::text_of(&style_value, "maxHeight"), 0.0, font_size),
        );

        let rect = [border_x, border_y, content_w + chrome, content_h + chrome_v];
        self.record(index, rect, [content_x, content_y, content_w, content_h]);

        if !absolute.is_empty() {
            let abs_base = [
                border_x + border.left,
                border_y + border.top,
                content_w + padding.horizontal(),
                content_h + padding.vertical(),
            ];
            let base_for_abs = if positioned { abs_base } else { base.unwrap_or(abs_base) };
            for kid in absolute {
                self.layout_absolute(kid, base_for_abs, font_size);
            }
        }

        let bottom_margin = if escapes_bottom {
            collapse(pending_bottom, margin.bottom)
        } else {
            margin.bottom
        };
        Laid { rect, content: [content_x, content_y, content_w, content_h], bottom_margin }
    }
}
pub fn run(request: &Request) -> Response {
    let mut children: HashMap<Option<String>, Vec<usize>> = HashMap::new();
    for (index, node) in request.nodes.iter().enumerate() {
        children.entry(node.parent.clone()).or_default().push(index);
    }
    let mut engine = Engine {
        nodes: request.nodes.clone(),
        children,
        out: (0..request.nodes.len()).map(|_| None).collect(),
    };
    // display:none 的元素不参与布局，但 Chrome 也会给它一个 0 盒；
    // 这里照样产出，免得判定把「没产出」算成「缺节点」。
    for index in 0..engine.nodes.len() {
        if engine.is_display_none(index) {
            engine.record(index, [0.0, 0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 0.0]);
        }
    }
    let roots: Vec<usize> = engine.children.get(&None).cloned().unwrap_or_default();
    let viewport_base = [0.0, 0.0, request.viewport.width, request.viewport.height];
    for root in roots {
        if engine.is_out_of_flow(root) {
            engine.layout_absolute(root, viewport_base, 16.0);
            continue;
        }
        let root_style = engine.style_of(root);
        let root_margin = edges(&root_style, "margin", request.viewport.width, 16.0);
        let root_y = engine.escaping_top(root, request.viewport.width, 16.0);
        engine.layout_block(root, root_margin.left, root_y, request.viewport.width, 16.0, None);
    }
    let nodes_out: Vec<Box0> = engine.out.into_iter().flatten().collect();
    Response { version: 0, engine: "typora-layout-rust".to_string(), nodes: nodes_out }
}
