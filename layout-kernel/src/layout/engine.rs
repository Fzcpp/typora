use super::*;

impl<'a> Engine<'a> {
    /// 借出计算样式：布局一遍要读几十次，克隆 serde_json 的 BTreeMap 会成为热点。
    pub(super) fn style_of(&self, index: usize) -> &'a Value {
        &self.nodes[index].style
    }


    /// 借出行内序列：advances 是逐字符的 f32 向量，克隆它比布局本身还贵。
    pub(super) fn inline_of(&self, index: usize) -> &'a [InlineEntry] {
        self.nodes[index].inline.as_deref().unwrap_or(&[])
    }


    pub(super) fn kids_of(&self, index: usize) -> Vec<usize> {
        self.children.get(&Some(self.nodes[index].path.as_str())).cloned().unwrap_or_default()
    }


    pub(super) fn display_of(&self, index: usize) -> &str {
        self.displays[index]
    }


    pub(super) fn is_display_none(&self, index: usize) -> bool {
        self.display_none[index]
    }


    pub(super) fn position_of(&self, index: usize) -> &str {
        self.positions[index]
    }


    pub(super) fn is_out_of_flow(&self, index: usize) -> bool {
        self.out_of_flow[index]
    }


    pub(super) fn is_fixed(&self, index: usize) -> bool {
        self.positions[index] == "fixed"
    }


    /// 固定定位元素向上找最近的 transform 祖先（元素自身不算）。
    pub(super) fn nearest_transform_ancestor(&self, index: usize) -> Option<usize> {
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


    pub(super) fn has_display_none_ancestor(&self, index: usize) -> bool {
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
    pub(super) fn depth_of(&self, index: usize) -> usize {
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


    pub(super) fn is_flex_container(&self, index: usize) -> bool {
        self.flex_containers[index]
    }


    /// 该盒是不是 flex/grid 容器里**在流**的项。这类项的 width:auto 由父级对齐决定
    /// （默认 stretch 到整条轨道），不吃表单控件的 fit-content。
    /// 反过来，普通块流里的 <button> width:auto 就是收缩到内容宽（dom-runtime 的 .btn）。
    pub(super) fn is_stretched_item(&self, index: usize) -> bool {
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


    pub(super) fn ch_width(&self, index: usize) -> f32 {
        self.ch_widths.get(index).copied().unwrap_or(0.0)
    }

    pub(super) fn font_size_of(&self, index: usize, fallback: f32) -> f32 {
        if let Some(size) = self.font_sizes[index] {
            return size;
        }
        let style_value = self.style_of(index);
        let size = style::resolved_px(style_value, "fontSize", 16.0, fallback);
        if size > 0.0 { size } else { fallback }
    }


    #[inline]
    pub(super) fn raw(&self, index: usize, key: &str) -> &'a str {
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
    pub(super) fn keyword(&self, index: usize, key: &str, fallback: &'a str) -> &'a str {
        let value = self.raw(index, key);
        if value.is_empty() { fallback } else { value }
    }


    #[inline]
    pub(super) fn length_key(&self, index: usize, key: &str, basis: f32, font: f32) -> Option<f32> {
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
        let ch = self.ch_width(index);
        match slot {
            Some(CachedLength::Known(value)) => value,
            Some(CachedLength::Percent(value)) => Some(basis * value / 100.0),
            Some(CachedLength::Em(value)) => Some(value * font),
            Some(CachedLength::Rem(value)) => Some(value * 16.0),
            Some(CachedLength::Ch(value)) => if ch > 0.0 { Some(value * ch) } else { None },
            _ => style::resolved(self.raw(index, key), basis, font, ch),
        }
    }


    #[inline]
    pub(super) fn resolved_px_key(&self, index: usize, key: &str, basis: f32, font: f32) -> f32 {
        self.length_key(index, key, basis, font).unwrap_or(0.0)
    }


    /// 只覆盖盒子、保留已排出来的行盒：表格格内由 layout_box 排好文字后，
    /// table_layout 还要按列宽/行高再调一次盒子，直接 record 会把行盒清掉。
    pub(super) fn record_keep_lines(&mut self, index: usize, rect: [f32; 4], content: [f32; 4]) {
        let lines = self.out[index]
            .as_ref()
            .map(|entry| entry.lines.clone())
            .unwrap_or_default();
        self.out[index] = Some(Box0 { path: self.nodes[index].path.clone(), rect, content, lines });
    }


    pub(super) fn record(&mut self, index: usize, rect: [f32; 4], content: [f32; 4]) {
        let lines = self.lines_of.remove(&index).unwrap_or_default();
        self.out[index] = Some(Box0 { path: self.nodes[index].path.clone(), rect, content, lines });
    }


    pub(super) fn margin_edges(&self, index: usize, style_value: &Value, basis: f32, font: f32) -> Edges {
        resolve_edges(
            &self.margin_px[index],
            style_value,
            ["marginTop", "marginRight", "marginBottom", "marginLeft"],
            basis,
            font,
        )
    }


    pub(super) fn padding_edges(&self, index: usize, style_value: &Value, basis: f32, font: f32) -> Edges {
        resolve_edges(
            &self.padding_px[index],
            style_value,
            ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"],
            basis,
            font,
        )
    }


    pub(super) fn border_edges(&self, index: usize, style_value: &Value, basis: f32, font: f32) -> Edges {
        resolve_edges(
            &self.border_px[index],
            style_value,
            ["borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth"],
            basis,
            font,
        )
    }
}
