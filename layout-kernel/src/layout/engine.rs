use super::*;
use std::borrow::Cow;

fn resolve_edges(cached: &[Option<f32>; 4], style_value: &CompiledStyle, keys: [&str; 4], basis: f32, font: f32) -> Edges {
    if crate::layout::WASM_BODY2_FAST {
        let [top, right, bottom, left] = *cached;
        Edges {
            top: top.unwrap_or_else(|| style_value.resolved_px(keys[0], basis, font)),
            right: right.unwrap_or_else(|| style_value.resolved_px(keys[1], basis, font)),
            bottom: bottom.unwrap_or_else(|| style_value.resolved_px(keys[2], basis, font)),
            left: left.unwrap_or_else(|| style_value.resolved_px(keys[3], basis, font)),
        }
    } else {
        let side = |index: usize| {
            cached[index].unwrap_or_else(|| style_value.resolved_px(keys[index], basis, font))
        };
        Edges { top: side(0), right: side(1), bottom: side(2), left: side(3) }
    }
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {
    /// 借出编译样式：布局一遍要读几十次，样式在编译期已预解析。
    pub(super) fn style_of(&self, index: usize) -> &'a CompiledStyle {
        &self.styles[self.nodes.style_index(index)]
    }

    /// 借出行内序列：advances 是逐字符的 f32 向量，克隆它比布局本身还贵。
    pub(super) fn inline_of(&self, index: usize) -> &'a [InlineEntry] {
        self.nodes.inline(index).map(|entries| entries.as_slice()).unwrap_or(&[])
    }

    #[inline]
    pub(super) fn kids_of(&self, index: usize) -> Cow<'a, [usize]> {
        if crate::layout::LAYOUT_TRIM_FAST {
            Cow::Borrowed(self.nodes.children(index))
        } else {
            Cow::Owned(self.nodes.children(index).to_vec())
        }
    }

    pub(super) fn display_of(&self, index: usize) -> &str {
        self.style_of(index).display()
    }

    pub(super) fn is_display_none(&self, index: usize) -> bool {
        self.style_of(index).is_display_none()
    }


    pub(super) fn is_out_of_flow(&self, index: usize) -> bool {
        self.style_of(index).is_out_of_flow()
    }

    pub(super) fn is_fixed(&self, index: usize) -> bool {
        self.style_of(index).is_fixed()
    }

    /// 固定定位元素向上找最近的 transform 祖先（元素自身不算）。
    pub(super) fn nearest_transform_ancestor(&self, index: usize) -> Option<usize> {
        let mut parent = self.nodes.parent(index);
        while let Some(ancestor) = parent {
            if self.nodes.transform_containing_block(ancestor) {
                return Some(ancestor);
            }
            parent = self.nodes.parent(ancestor);
        }
        None
    }

    pub(super) fn has_display_none_ancestor(&self, index: usize) -> bool {
        let mut parent = self.nodes.parent(index);
        while let Some(ancestor) = parent {
            if self.is_display_none(ancestor) {
                return true;
            }
            parent = self.nodes.parent(ancestor);
        }
        false
    }

    /// 祖先链深度：fixed 延后布局时按深度升序，保证 fixed 父级的 padding box 先落定。
    pub(super) fn depth_of(&self, index: usize) -> usize {
        let mut depth = 0usize;
        let mut parent = self.nodes.parent(index);
        while let Some(ancestor) = parent {
            depth += 1;
            parent = self.nodes.parent(ancestor);
        }
        depth
    }

    pub(super) fn is_flex_container(&self, index: usize) -> bool {
        self.style_of(index).is_flex_container()
    }

    #[inline]
    pub(super) fn is_inline_display(&self, index: usize) -> bool {
        self.style_of(index).is_inline_display()
    }

    #[inline]
    pub(super) fn is_inline_start(&self, index: usize) -> bool {
        self.style_of(index).is_inline_start()
    }

    #[inline]
    pub(super) fn is_positioned(&self, index: usize) -> bool {
        self.style_of(index).is_positioned()
    }

    /// 该盒是不是 flex/grid 容器里**在流**的项。这类项的 width:auto 由父级对齐决定
    /// （默认 stretch 到整条轨道），不吃表单控件的 fit-content。
    /// 反过来，普通块流里的 <button> width:auto 就是收缩到内容宽（dom-runtime 的 .btn）。
    pub(super) fn is_stretched_item(&self, index: usize) -> bool {
        if crate::layout::WASM_BODY3_FAST {
            let style = self.style_of(index);
            if style.is_out_of_flow() {
                return false;
            }
            let Some(parent) = self.nodes.parent(index) else {
                return false;
            };
            let parent_style = self.style_of(parent);
            parent_style.is_flex_container() || parent_style.is_grid_container()
        } else {
            if self.is_out_of_flow(index) {
                return false;
            }
            let Some(parent) = self.nodes.parent(index) else {
                return false;
            };
            self.is_flex_container(parent) || self.is_grid_container(parent)
        }
    }

    pub(super) fn ch_width(&self, index: usize) -> f32 {
        self.style_of(index).ch_width()
    }

    pub(super) fn font_size_for(&self, style_value: &CompiledStyle, fallback: f32) -> f32 {
        if let Some(size) = style_value.font_size_pre() {
            return size;
        }
        let size = style_value.resolved_px("fontSize", 16.0, fallback);
        if size > 0.0 { size } else { fallback }
    }

    pub(super) fn font_size_of(&self, index: usize, fallback: f32) -> f32 {
        self.font_size_for(self.style_of(index), fallback)
    }

    #[inline]
    pub(super) fn raw(&self, index: usize, key: &str) -> &'a str {
        let style: &'a CompiledStyle = self.style_of(index);
        style.raw(key)
    }

    #[inline]
    pub(super) fn keyword(&self, index: usize, key: &str, fallback: &'a str) -> &'a str {
        let value = self.raw(index, key);
        if value.is_empty() { fallback } else { value }
    }

    #[inline]
    pub(super) fn length_key(&self, index: usize, key: &str, basis: f32, font: f32) -> Option<f32> {
        self.style_of(index).length_key(key, basis, font)
    }

    #[inline]
    pub(super) fn resolved_px_key(&self, index: usize, key: &str, basis: f32, font: f32) -> f32 {
        self.length_key(index, key, basis, font).unwrap_or(0.0)
    }

    /// 只覆盖盒子、保留已排出来的行盒：表格格内由 layout_box 排好文字后，
    /// table_layout 还要按列宽/行高再调一次盒子，直接 record 会把行盒清掉。
    pub(super) fn mark_touched(&mut self, index: usize) {
        if let Some(cache) = self.cache.as_mut() {
            cache.mark_touched(index);
        }
    }

    /// WasmBody11 C6：取本帧该节点生效的宽度缓存 dirty epoch（回退档为空表恒 0）。
    #[inline]
    pub(super) fn width_epoch_for(&self, index: usize) -> u32 {
        self.width_dirty_epochs.get(index).copied().unwrap_or(0)
    }

    /// WasmBody11 C5：写 out 槽位并登记 touched（B11 关闭时退化为直接赋值）。
    #[inline]
    pub(super) fn set_out(&mut self, index: usize, value: Option<BoxRecord>) {
        if crate::layout::WASM_BODY11_FAST {
            self.out_touched.push(index);
        }
        self.out[index] = value;
    }

    /// WasmBody11 C5：同步写 padding/effective_font 槽位并登记 touched。
    #[inline]
    pub(super) fn write_padding_font(&mut self, index: usize, padding: Option<[f32; 4]>, font: Option<f32>) {
        if crate::layout::WASM_BODY11_FAST {
            self.padding_touched.push(index);
        }
        self.padding_boxes[index] = padding;
        self.effective_fonts[index] = font;
    }

    /// WasmBody11 C5：写 out-of-flow 判定缓存并登记 touched（仅 0→非 0 首次记一次）。
    #[inline]
    pub(super) fn set_out_of_flow_cache(&mut self, index: usize, value: u8) {
        if crate::layout::WASM_BODY11_FAST
            && value != 0
            && self.out_of_flow_cache_fast.get(index).copied() == Some(0)
        {
            self.oof_touched.push(index);
        }
        if let Some(slot) = self.out_of_flow_cache_fast.get_mut(index) {
            *slot = value;
        }
    }

    pub(super) fn record_keep_lines(&mut self, index: usize, rect: [f32; 4], content: [f32; 4]) {
        let lines = self.out[index]
            .as_ref()
            .map(|entry| entry.lines.clone())
            .unwrap_or_default();
        self.set_out(index, Some(BoxRecord { rect, content, lines }));
        self.mark_touched(index);
    }

    pub(super) fn record(&mut self, index: usize, rect: [f32; 4], content: [f32; 4]) {
        let lines = self.lines_of.remove(index).unwrap_or_default();
        self.set_out(index, Some(BoxRecord { rect, content, lines }));
        self.mark_touched(index);
    }

    pub(super) fn margin_edges(&self, index: usize, style_value: &CompiledStyle, basis: f32, font: f32) -> Edges {
        let cached = if crate::layout::WASM_BODY2_FAST { style_value.margin_px() } else { self.style_of(index).margin_px() };
        resolve_edges(
            cached,
            style_value,
            ["marginTop", "marginRight", "marginBottom", "marginLeft"],
            basis,
            font,
        )
    }

    pub(super) fn padding_edges(&self, index: usize, style_value: &CompiledStyle, basis: f32, font: f32) -> Edges {
        let cached = if crate::layout::WASM_BODY2_FAST { style_value.padding_px() } else { self.style_of(index).padding_px() };
        resolve_edges(
            cached,
            style_value,
            ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"],
            basis,
            font,
        )
    }

    pub(super) fn border_edges(&self, index: usize, style_value: &CompiledStyle, basis: f32, font: f32) -> Edges {
        let cached = if crate::layout::WASM_BODY2_FAST { style_value.border_px() } else { self.style_of(index).border_px() };
        resolve_edges(
            cached,
            style_value,
            ["borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth"],
            basis,
            font,
        )
    }
}
