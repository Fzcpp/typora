use super::*;

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    pub(super) fn shift_subtree(&mut self, root: usize, dx: f32, dy: f32) {
        let mut stack = vec![root];
        let mut members: Vec<usize> = Vec::new();
        while let Some(node) = stack.pop() {
            members.push(node);
            for kid in self.kids_of(node).iter().copied() {
                stack.push(kid);
            }
        }
        for node in members {
            if node == root {
                continue;
            }
            self.mark_touched(node);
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
            if let Some(lines) = self.lines_of.get_mut(node) {
                for line in lines.iter_mut() {
                    line.x += dx;
                    line.baseline += dy;
                }
            }
        }
    }


    /// 绝对定位：containing block 是最近定位祖先的 padding box。
    pub(super) fn layout_absolute(&mut self, index: usize, base: [f32; 4], font: f32) -> Laid {
        let style_value = self.style_of(index);
        if if crate::layout::WASM_BODY6_FAST { style_value.is_display_none() } else { self.is_display_none(index) } {
            return Laid { rect: [0.0, 0.0, 0.0, 0.0], content: [0.0, 0.0, 0.0, 0.0], bottom_margin: 0.0 };
        }
        let font_size = if crate::layout::WASM_BODY6_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        let margin = self.margin_edges(index, &style_value, base[2], font_size);
        let padding = self.padding_edges(index, &style_value, base[2], font_size);
        let border = self.border_edges(index, &style_value, base[2], font_size);
        let box_sizing = if crate::layout::WASM_BODY6_FAST { "" } else { self.keyword(index, "boxSizing", "content-box") };
        let border_box = if crate::layout::WASM_BODY6_FAST { style_value.is_border_box() } else { box_sizing == "border-box" };
        let chrome = padding.horizontal() + border.horizontal();
        let chrome_v = padding.vertical() + border.vertical();
        let left = if crate::layout::WASM_BODY6_FAST { style_value.left_len(base[2], font_size) } else { self.length_key(index, "left", base[2], font_size) };
        let right = if crate::layout::WASM_BODY6_FAST { style_value.right_len(base[2], font_size) } else { self.length_key(index, "right", base[2], font_size) };
        let top = if crate::layout::WASM_BODY6_FAST { style_value.top_len(base[3], font_size) } else { self.length_key(index, "top", base[3], font_size) };
        let bottom = if crate::layout::WASM_BODY6_FAST { style_value.bottom_len(base[3], font_size) } else { self.length_key(index, "bottom", base[3], font_size) };
        let width_css = if crate::layout::WASM_BODY6_FAST { style_value.width_len(base[2], font_size) } else { self.length_key(index, "width", base[2], font_size) };
        let height_css = if crate::layout::WASM_BODY6_FAST { style_value.height_len(base[3], font_size) } else { self.length_key(index, "height", base[3], font_size) };

        let content_w = match width_css {
            Some(value) => {
                let mut inner = value;
                if border_box { inner -= chrome; }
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
                    // CSS 2.1 §10.3.7 / CSS Sizing §5.1：shrink-to-fit = min(max(min-content, available), max-content)。
                    // 补上 min-content 下限：left/right inset 较大使 available 低于内容最小宽时（如 left:50% 的
                    // 4 个 min-width:44px 按钮 flex 栏 available 183 < min-content 191），不能被压破最小内容宽。
                    let max_content = self.intrinsic_width(index, base[2], font_size);
                    let min_content = self.min_content_width(index, base[2], font_size);
                    min_content.max(available).min(max_content).max(0.0)
                }
            },
        };
        let content_h = match height_css {
            Some(value) => {
                let mut inner = value;
                if border_box { inner -= chrome_v; }
                inner.max(0.0)
            }
            None => match (top, bottom) {
                (Some(t), Some(b)) => (base[3] - t - b - margin.vertical() - chrome_v).max(0.0),
                _ => 0.0,
            },
        };
        // min/max-width/height must clamp the size BEFORE it feeds a right/bottom
        // anchor: layout_box would otherwise widen the box after border_x/y were
        // derived from the unclamped shrink-to-fit size and overflow the inset
        // (boxhead .hud-tr right:1.2rem + min-width:7rem). Same box-sizing
        // semantics as layout_box; percentage min/max resolve against base as usual.
        let shrink_w = |value: Option<f32>| value.map(|px| if border_box { (px - chrome).max(0.0) } else { px.max(0.0) });
        let min_w = shrink_w(if crate::layout::WASM_BODY6_FAST { style_value.min_width_len(base[2], font_size) } else { self.length_key(index, "minWidth", base[2], font_size) });
        let max_w = shrink_w(if crate::layout::WASM_BODY6_FAST { style_value.max_width_len(base[2], font_size) } else { self.length_key(index, "maxWidth", base[2], font_size) });
        let shrink_h = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_v).max(0.0) } else { px.max(0.0) });
        let min_h = shrink_h(if crate::layout::WASM_BODY6_FAST { style_value.min_height_len(base[3], font_size) } else { self.length_key(index, "minHeight", base[3], font_size) });
        let max_h = shrink_h(if crate::layout::WASM_BODY6_FAST { style_value.max_height_len(base[3], font_size) } else { self.length_key(index, "maxHeight", base[3], font_size) });
        let content_w = clamp_to(content_w, min_w, max_w);
        let content_h = clamp_to(content_h, min_h, max_h);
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
            let probe = self.layout_box_measure(index, border_x, 0.0, base[2], base[3], font, Some(base), Some((content_w, forced_h)), &[]);
            border_y = base[1] + base[3] - bottom.unwrap() - margin.bottom - probe.rect[3];
        }
        self.layout_box(index, border_x, border_y, base[2], base[3], font, Some(base), Some((content_w, forced_h)), &[])
    }
}
