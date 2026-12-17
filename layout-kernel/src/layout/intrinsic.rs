use super::*;

/// 纯百分比（`100%` / `50.5%`）：intrinsic sizing 里按 auto 处理。
/// `min(620px, 100%)` / `calc(100% - 20px)` 是混算，含确定项，不得当纯百分比跳过，
/// 否则 `width: min(620px, 100%)` 的网格项会退化成 max-content 把父容器撑出视口（PAT-12 390）。
fn pure_percentage(text: &str) -> bool {
    match text.trim().strip_suffix('%') {
        Some(number) => number.trim().parse::<f32>().is_ok(),
        None => false,
    }
}

impl<'a> Engine<'a> {

    /// 节点的内容宽按自身 min-width/max-width 夹一遍（box-sizing 语义同 layout_box）。
    /// flex 容器的 max-content 主轴贡献必须含子项 min/max 钳制，否则子项 min-width 被忽略：
    /// wrap 容器会按被低估的宽定宽，随后子项在窄宽内被迫换行（PAT-34 #169）。
    pub(super) fn clamp_intrinsic_width(&self, index: usize, containing_width: f32, font: f32, content_w: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let padding = self.padding_edges(index, &style_value, containing_width, font_size);
        let border = self.border_edges(index, &style_value, containing_width, font_size);
        let chrome = padding.horizontal() + border.horizontal();
        let border_box = self.keyword(index, "boxSizing", "content-box") == "border-box";
        let shrink = |value: Option<f32>| value.map(|px| if border_box { (px - chrome).max(0.0) } else { px.max(0.0) });
        // Percentage min/max-width is indefinite during intrinsic sizing (CSS
        // Sizing): treat it as auto/none instead of resolving against the
        // containing block width, which would make max-content depend on it.
        let min_w = if pure_percentage(self.raw(index, "minWidth")) { None } else { shrink(self.length_key(index, "minWidth", containing_width, font_size)) };
        let max_w = if pure_percentage(self.raw(index, "maxWidth")) { None } else { shrink(self.length_key(index, "maxWidth", containing_width, font_size)) };
        clamp_to(content_w, min_w, max_w)
    }

    /// 内容宽度：显式宽度优先，否则取「文本宽度 / 子盒最大宽度」当最大内容宽。
    pub(super) fn intrinsic_width(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let padding = self.padding_edges(index, &style_value, containing_width, font_size);
        let border = self.border_edges(index, &style_value, containing_width, font_size);
        let chrome = padding.horizontal() + border.horizontal();
        let box_sizing = self.keyword(index, "boxSizing", "content-box");
        // Percentage width is indefinite for max-content sizing: a child with
        // width:100% (e.g. boxhead .hpbar i) must contribute its own content
        // width, not 100% of the containing block — otherwise shrink-to-fit
        // ancestors (.hud-bl) get stretched to the available width.
        let width_raw = self.raw(index, "width");
        if !pure_percentage(width_raw) {
            if let Some(value) = self.length_key(index, "width", containing_width, font_size) {
                return if box_sizing == "border-box" { (value - chrome).max(0.0) } else { value.max(0.0) };
            }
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
                        let intrinsic = self.intrinsic_width(kid, containing_width, kid_font);
                        self.clamp_intrinsic_width(kid, containing_width, kid_font, intrinsic)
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

    /// Used content-box width when an element is laid out directly (inline
    /// formatting, floats, inline-level atoms). A percentage width resolves
    /// against the definite containing width here; only max-content contribution
    /// calculations treat it as indefinite/auto.
    pub(super) fn used_content_width(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        if self.raw(index, "width").contains('%') {
            let style_value = self.style_of(index);
            let font_size = self.font_size_of(index, font);
            if let Some(value) = self.length_key(index, "width", containing_width, font_size) {
                let padding = self.padding_edges(index, &style_value, containing_width, font_size);
                let border = self.border_edges(index, &style_value, containing_width, font_size);
                let chrome = padding.horizontal() + border.horizontal();
                let box_sizing = self.keyword(index, "boxSizing", "content-box");
                return if box_sizing == "border-box" { (value - chrome).max(0.0) } else { value.max(0.0) };
            }
        }
        self.intrinsic_width(index, containing_width, font)
    }

    pub(super) fn intrinsic_chrome(&self, index: usize, cw: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let padding = self.padding_edges(index, &style_value, cw, font_size);
        let border = self.border_edges(index, &style_value, cw, font_size);
        padding.horizontal() + border.horizontal()
    }


    /// 匿名网格项的最大内容宽：容器自己的文本段（裁掉首尾空白）之和。
    pub(super) fn anonymous_text_width(&self, index: usize) -> f32 {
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
}
