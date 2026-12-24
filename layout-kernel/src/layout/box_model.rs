use super::*;

use super::block::FloatBox;
use super::cache::CacheLookup;

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    /// flex/grid item 建立独立格式化上下文（Flexbox §3 / Grid §4）：其自身与子盒的
    /// margin 不能穿出到容器外。匿名文本项不在这里（它们没有节点）。
    pub(super) fn is_flex_or_grid_item(&self, index: usize) -> bool {
        if self.is_out_of_flow(index) {
            return false;
        }
        let Some(parent) = self.nodes.parent(index) else {
            return false;
        };
        self.is_flex_container(parent) || self.is_grid_container(parent)
    }


    #[inline]
    pub(super) fn is_bfc_root_with_style(&self, index: usize, style: &CompiledStyle) -> bool {
        if style.has_bfc_style() { return true; }
        if style.is_out_of_flow() { return false; }
        let Some(parent) = self.nodes.parent(index) else { return false; };
        let parent_style = self.style_of(parent);
        parent_style.is_flex_container() || parent_style.is_grid_container()
    }

    /// 建 BFC 的盒不会和自己的子盒合并外边距（CSS 2.1 §8.3.1）。
    /// 少了这一条：`overflow:hidden` 的面板会把子元素的 12px 边距顶到 body 外面。
    pub(super) fn is_bfc_root(&self, index: usize) -> bool {
        if crate::layout::WASM_BODY4_FAST {
            self.is_bfc_root_with_style(index, self.style_of(index))
        } else if crate::layout::WASM_BODY2_FAST {
            let style = self.style_of(index);
            if style.has_bfc_style() { return true; }
            if style.is_out_of_flow() { return false; }
            let Some(parent) = self.nodes.parent(index) else { return false; };
            let parent_style = self.style_of(parent);
            parent_style.is_flex_container() || parent_style.is_grid_container()
        } else {
            self.style_of(index).has_bfc_style() || self.is_flex_or_grid_item(index)
        }
    }


    /// 可穿透到父级外面的顶边距（自身没有上边框/内边距/文本、且不建 BFC 时）。
    pub(super) fn escaping_top(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = if crate::layout::WASM_BODY2_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        let margin = self.margin_edges(index, &style_value, containing_width, font_size);
        let padding = self.padding_edges(index, &style_value, containing_width, font_size);
        let border = self.border_edges(index, &style_value, containing_width, font_size);
        if border.top > 0.0 || padding.top > 0.0 || !self.nodes.text(index).trim().is_empty()
            || if crate::layout::WASM_BODY4_FAST { self.is_bfc_root_with_style(index, style_value) } else { self.is_bfc_root(index) }
        {
            return margin.top;
        }
        for kid in self.kids_of(index).iter().copied() {
            if crate::layout::WASM_BODY6_FAST {
                let kid_style = self.style_of(kid);
                if kid_style.is_display_none() || kid_style.is_out_of_flow() { continue; }
                if kid_style.is_inline_display() { return margin.top; }
            } else {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                if self.is_inline_display(kid) {
                    return margin.top;
                }
            }
            return collapse(margin.top, self.escaping_top(kid, containing_width, font_size));
        }
        margin.top
    }


    /// 唯一入口：盒模型 + 尺寸覆盖 + 分派到块流或 flex。
    pub(super) fn layout_box(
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
        self.layout_box_inner(index, border_x, border_y, containing_width, containing_height, font, base, forced, floats, false)
    }

    /// 测量/探测入口：深度计数传播到整棵子树，期间跳过 out-of-flow 子盒布局。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn layout_box_measure(
        &mut self,
        index: usize,
        border_x: f32,
        border_y: f32,
        containing_width: f32,
        containing_height: f32,
        font: f32,
        base: Option<[f32; 4]>,
        forced: Forced,
        floats: &[FloatBox],
    ) -> Laid {
        if self.measure_abs_skip { self.measure_depth += 1; }
        let laid = self.layout_box(index, border_x, border_y, containing_width, containing_height, font, base, forced, floats);
        if self.measure_abs_skip { self.measure_depth -= 1; }
        laid
    }

    /// 以 auto 高量内容高度（列向 flex 自动最小尺寸的 content size suggestion）：
    /// 忽略自身显式 height 与 forced height，其余盒模型/宽度/内容照常排一遍；
    /// 不走子树缓存，避免把测量结果写成正式布局键。
    pub(super) fn layout_box_auto_height(
        &mut self,
        index: usize,
        containing_width: f32,
        containing_height: f32,
        font: f32,
        forced_width: Option<f32>,
    ) -> Laid {
        if self.measure_abs_skip { self.measure_depth += 1; }
        let laid = self.layout_box_inner(
            index, 0.0, 0.0, containing_width, containing_height, font, None,
            forced_width.map(|width| (width, None)), &[], true,
        );
        if self.measure_abs_skip { self.measure_depth -= 1; }
        laid
    }

    #[allow(clippy::too_many_arguments)]
    fn layout_box_inner(
        &mut self,
        index: usize,
        border_x: f32,
        border_y: f32,
        containing_width: f32,
        containing_height: f32,
        font: f32,
        base: Option<[f32; 4]>,
        forced: Forced,
        floats: &[FloatBox],
        ignore_height: bool,
    ) -> Laid {
        let early_style = if crate::layout::WASM_BODY4_FAST { Some(self.style_of(index)) } else { None };
        let display_none = match early_style {
            Some(style) => style.is_display_none(),
            None => self.is_display_none(index),
        };
        if display_none {
            return Laid { rect: [0.0, 0.0, 0.0, 0.0], content: [0.0, 0.0, 0.0, 0.0], bottom_margin: 0.0 };
        }
        let call_border_x = border_x;
        let call_border_y = border_y;
        let style_value = match early_style {
            Some(style) => style,
            None => self.style_of(index),
        };
        let font_size = if crate::layout::WASM_BODY2_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        let margin = self.margin_edges(index, &style_value, containing_width, font_size);
        let padding = self.padding_edges(index, &style_value, containing_width, font_size);
        let border = self.border_edges(index, &style_value, containing_width, font_size);
        let border_box = style_value.is_border_box();
        let chrome = padding.horizontal() + border.horizontal();
        let chrome_v = padding.vertical() + border.vertical();

        let is_cell = style_value.is_table_cell();
        let is_flex_container = if crate::layout::WASM_BODY2_FAST { style_value.is_flex_container() } else { self.is_flex_container(index) };
        let is_table_container = if crate::layout::WASM_BODY2_FAST { style_value.is_table_container() } else { self.is_table_container(index) };
        let is_grid_container = if crate::layout::WASM_BODY2_FAST { style_value.is_grid_container() } else { self.is_grid_container(index) };
        let width_css = if crate::layout::WASM_BODY6_FAST { style_value.width_len(containing_width, font_size) } else { style_value.length_key("width", containing_width, font_size) };
        let mut content_w = match forced {
            Some((value, _)) => value,
            None => match width_css {
                // 表格格子的 width 也是边框盒（见 cell_outer_width）。
                Some(value) if border_box || is_cell => value - chrome,
                Some(value) => value,
                None => containing_width - margin.horizontal() - chrome,
            },
        };
        if content_w < 0.0 { content_w = 0.0; }
        // min/max-width 也受 box-sizing 影响：border-box 时它包含 padding+border，
        // 直接当内容宽 clamp 会让 `min-width:131px; padding:0 24px` 的按钮宽出 50px。
        let shrink = |value: Option<f32>| value.map(|px| if border_box { (px - chrome).max(0.0) } else { px });
        let min_w = if crate::layout::WASM_BODY6_FAST {
            shrink(style_value.min_width_len(containing_width, font_size))
        } else {
            shrink(style_value.length_key("minWidth", containing_width, font_size))
        };
        let max_w = if crate::layout::WASM_BODY6_FAST {
            shrink(style_value.max_width_len(containing_width, font_size))
        } else {
            shrink(style_value.length_key("maxWidth", containing_width, font_size))
        };
        content_w = clamp_to(content_w, min_w, max_w);
        // 表格 auto 宽是 shrink-to-fit（列自然宽 + 间距），不是填满包含块。
        if is_table_container && width_css.is_none() && forced.is_none() {
            let natural = self.table_natural_width(index, containing_width, font_size);
            let avail = (containing_width - margin.horizontal() - chrome).max(0.0);
            content_w = clamp_to(natural.min(avail).max(0.0), min_w, max_w);
        }
        // 容器尺寸 containment（container-type: size/inline-size）：auto 宽按 0 内容尺寸算
        // （spec §尺寸 containment 不看内容）。显式 width / forced 不受影响。
        let (container_size, container_strict_size) = if crate::layout::WASM_BODY2_FAST {
            (style_value.is_size_container(), style_value.is_strict_size_container())
        } else {
            let container_type = self.keyword(index, "containerType", "normal");
            (container_type == "size" || container_type == "inline-size", container_type == "size")
        };
        if container_size && width_css.is_none() && forced.is_none() {
            content_w = clamp_to(0.0, min_w, max_w);
        }
        // min/max-height 同样是边框盒语义（CSS 2.1 §10.7）：border-box 时先减掉 padding+border。
        // 直接当内容盒夹会让 `min-height:84px; padding:16px 18px; border:1px` 的卡片高 118
        // 而不是 84（打砖块/水果忍者的模式卡整体高 34px，并把整页往下推）。
        let shrink_v = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_v).max(0.0) } else { px });
        let (min_h_css, max_h_css) = if crate::layout::WASM_BODY2_FAST {
            let min_h_raw = if crate::layout::WASM_BODY6_FAST { style_value.min_height_len(containing_height, font_size) } else { style_value.length_key("minHeight", containing_height, font_size) };
            let min_h = match min_h_raw {
                // 百分比 min-height 按包含块内容高度解；包含块高度不确定时按 auto（不夹）。
                Some(_) if containing_height <= 0.0 && style_value.raw("minHeight").contains('%') => None,
                other => shrink_v(other),
            };
            let max_h_raw = if crate::layout::WASM_BODY6_FAST { style_value.max_height_len(containing_height, font_size) } else { style_value.length_key("maxHeight", containing_height, font_size) };
            let max_h = match max_h_raw {
                Some(_) if containing_height <= 0.0 && style_value.raw("maxHeight").contains('%') => None,
                other => shrink_v(other),
            };
            (min_h, max_h)
        } else {
            let min_h_raw = self.raw(index, "minHeight");
            let min_h_css = match self.length_key(index, "minHeight", containing_height, font_size) {
                Some(_) if min_h_raw.contains('%') && containing_height <= 0.0 => None,
                other => shrink_v(other),
            };
            let max_h_raw = self.raw(index, "maxHeight");
            let max_h_css = match self.length_key(index, "maxHeight", containing_height, font_size) {
                Some(_) if max_h_raw.contains('%') && containing_height <= 0.0 => None,
                other => shrink_v(other),
            };
            (min_h_css, max_h_css)
        };

        // `margin-left/right: auto`：定宽/受限宽块级盒的水平居中（CSS 2.1 §10.3.3）。
        // 少了它，`max-width:540px; margin:0 auto` 的文字整体贴左。
        let auto_left = style_value.margin_left_auto();
        let auto_right = style_value.margin_right_auto();
        let mut border_x = border_x;
        // 只在**普通块流**里做：flex/grid 项的主轴 auto 外边距由父级的 flex 算法吸收
        // （§9.5），这里再按整行宽居中会叠加两次。
        if (auto_left || auto_right) && !self.is_stretched_item(index) {
            let free = (containing_width - margin.horizontal() - chrome - content_w).max(0.0);
            border_x += if auto_left && auto_right { free / 2.0 } else if auto_left { free } else { 0.0 };
        }
        let content_x = border_x + border.left + padding.left;
        let content_y = border_y + border.top + padding.top;
        // Step2c：普通子树缓存与模板 probe 放在几何原点确定之后（模板 constraint 的 float_env 相对根内容原点）。
        let cache_ticket = if ignore_height {
            None
        } else {
            match self.cache_lookup(
                index, call_border_x, call_border_y,
                containing_width, containing_height, font, base, forced, floats,
                content_x, content_y,
            ) {
                CacheLookup::Hit(laid) => return laid,
                CacheLookup::Store(ticket) => Some(ticket),
                CacheLookup::None => None,
            }
        };
        if !ignore_height && self.cache.is_some() && cache_ticket.is_none() {
            if let Some(cache) = self.cache.as_mut() { cache.note_reflow(); }
        }
        // 百分比高度按包含块的内容高度解；包含块高度不确定（auto）时按 CSS 语义退回 auto。
        let height_css = if ignore_height {
            None
        } else if crate::layout::WASM_BODY2_FAST {
            match if crate::layout::WASM_BODY6_FAST { style_value.height_len(containing_height, font_size) } else { style_value.length_key("height", containing_height, font_size) } {
                Some(_) if containing_height <= 0.0 && style_value.raw("height").contains('%') => None,
                other => other,
            }
        } else {
            let height_raw = self.raw(index, "height");
            match self.length_key(index, "height", containing_height, font_size) {
                Some(_) if height_raw.contains('%') && containing_height <= 0.0 => None,
                other => other,
            }
        };
        let forced_h = if ignore_height { None } else { match forced { Some((_, value)) => value, None => None } };
        let mut content_h = match forced_h {
            Some(value) => value.max(0.0),
            None => match height_css {
                Some(value) if border_box => (value - chrome_v).max(0.0),
                Some(value) => value.max(0.0),
                None => 0.0,
            },
        };

        // 表单控件（button/input/select/textarea）的 width:auto 是 shrink-to-fit，不是填满容器：
        // Chrome 把控件当「按内容定宽」的盒子，一个按钮在块流里不会横跨父级。
        let form_control = matches!(self.nodes.tag(index), "button" | "input" | "select" | "textarea");
        // 表单控件「收缩到内容宽」只适用于**行内级**盒子（inline-block 的 button/input）。
        // 块级或网格/弹性项上的 width:auto 是填满/拉伸：Chrome 里 display:grid 的
        // <button> 作为网格项会被 stretch 到列宽。不加这个判断，模式卡会先被量成
        // 99.15 宽（46 + 12 + 9.15）并把行高算成 113.5，外层再按它定行高——
        // 打砖块与水果忍者的模式卡都因此高 45px。
        let inline_level = if crate::layout::WASM_BODY2_FAST { style_value.is_inline_start() } else { self.is_inline_start(index) };
        // 收缩到内容宽适用于「行内级」以及「不在 flex/grid 容器里的块级」控件；
        // 被父级 stretch 的项（网格/弹性项）由对齐算宽，不能在这里先量一遍内容宽。
        if crate::layout::WASM_BODY3_FAST {
            if form_control && width_css.is_none() && !matches!(forced, Some(_))
                && (inline_level || !self.is_stretched_item(index))
            {
                let fit = self.intrinsic_width(index, containing_width, font_size);
                if fit > 0.0 && fit < content_w {
                    content_w = fit;
                }
            }
        } else {
            let shrinkable_control = inline_level || !self.is_stretched_item(index);
            if form_control && shrinkable_control && width_css.is_none() && !matches!(forced, Some(_)) {
                let fit = self.intrinsic_width(index, containing_width, font_size);
                if fit > 0.0 && fit < content_w {
                    content_w = fit;
                }
            }
        }

        // replaced 元素：固有尺寸当默认内容尺寸，只给一个轴时按固有宽高比缩放另一个轴
        // （CSS 2.1 §10.3.2 / §10.6.2）。canvas 的 width/height 属性就是它的固有尺寸。
        let mut replaced_h: Option<f32> = None;
        if let Some([intrinsic_w, intrinsic_h]) = self.nodes.intrinsic(index) {
            let ratio = if intrinsic_w > 0.0 && intrinsic_h > 0.0 { intrinsic_h / intrinsic_w } else { 0.0 };
            match (width_css, height_css) {
                (Some(_), None) => {
                    if forced_h.is_none() {
                        replaced_h = Some(if ratio > 0.0 { content_w * ratio } else { intrinsic_h });
                    }
                }
                (None, Some(value)) => {
                    let inner_h = if border_box { (value - chrome_v).max(0.0) } else { value };
                    let width = if ratio > 0.0 { inner_h / ratio } else { intrinsic_w };
                    content_w = clamp_to(
                        width,
                        style_value.length_key("minWidth", containing_width, font_size),
                        style_value.length_key("maxWidth", containing_width, font_size),
                    );
                }
                (None, None) => {
                    content_w = clamp_to(
                        intrinsic_w,
                        style_value.length_key("minWidth", containing_width, font_size),
                        style_value.length_key("maxWidth", containing_width, font_size),
                    );
                    replaced_h = Some(intrinsic_h);
                }
                _ => {}
            }
        }
        // aspect-ratio：高定算宽、宽定算高、两轴都 auto 时按宽度算高度。
        // 比例作用在**内容盒**上（border-box 的宽高已经在上面折算过了）。
        if replaced_h.is_none() {
            let ratio_text = if crate::layout::WASM_BODY2_FAST {
            if style_value.has_aspect_ratio() { style_value.raw("aspectRatio") } else { "" }
        } else {
            self.raw(index, "aspectRatio")
        };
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
                            style_value.length_key("minWidth", containing_width, font_size),
                            style_value.length_key("maxWidth", containing_width, font_size),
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

        let positioned = if crate::layout::WASM_BODY2_FAST { style_value.is_positioned() } else { self.is_positioned(index) };
        let abs_base = [
            border_x + border.left,
            border_y + border.top,
            content_w + padding.horizontal(),
            content_h + padding.vertical(),
        ];
        self.write_padding_font(index, Some(abs_base), Some(font_size));
        let child_base = if positioned { Some(abs_base) } else { base };

        let self_text_early = if crate::layout::WASM_BODY5_FAST {
            if is_flex_container || is_table_container || is_grid_container {
                None
            } else {
                Some(!self.nodes.text(index).trim().is_empty())
            }
        } else {
            None
        };
        let inline_content = if crate::layout::WASM_BODY3_FAST {
            if is_flex_container || is_table_container || is_grid_container {
                false
            } else if crate::layout::WASM_BODY5_FAST {
                self.has_inline_content_with_text(index, self_text_early.unwrap_or(false))
            } else {
                self.has_inline_content(index)
            }
        } else {
            self.has_inline_content(index)
        };
        let (mut used_h, mut escaped_bottom) = if is_flex_container {
            // 只有显式 height / forced 才算“确定高度”；height:auto 时 content_h 可能被
            // min-height 预置成下限，但那不是确定交叉尺寸（row flex 的 line 仍可长大）。
            let height_definite = height_css.is_some() || forced_h.is_some();
            (self.flex_layout(index, content_x, content_y, content_w, content_h, font_size, child_base, height_definite), 0.0)
        } else if is_table_container {
            (self.table_layout(index, content_x, content_y, content_w, content_h, font_size, child_base), 0.0)
        } else if is_grid_container {
            // #220：height:auto 时 content_h 可能是 min-height 预置下限而非确定高，不能把预置值当定高传给 grid。
            // 回退开关经 extras 样式键 __typoraDisableFlexWrapCrossIntrinsicFix="1" 传入时恢复修前按 ch>0 判定的口径。
            let grid_ch_definite = if style_value.raw("__typoraDisableFlexWrapCrossIntrinsicFix") == "1" { true } else { height_css.is_some() || forced_h.is_some() };
            (self.grid_layout(index, content_x, content_y, content_w, content_h, font_size, child_base, grid_ch_definite), 0.0)
        } else if if crate::layout::WASM_BODY6_FAST {
            style_value.has_multicol_style() && self.multicol_params(index, content_w, font_size).is_some()
        } else {
            self.multicol_params(index, content_w, font_size).is_some()
        } {
            self.multicol_layout(index, content_x, content_y, content_w, content_h, font_size, child_base)
        } else if inline_content {
            (self.inline_fill(index, content_x, content_y, content_w, content_h, font_size, child_base, false, floats), 0.0)
        } else {
            self.block_fill(index, content_x, content_y, content_w, content_h, font_size, child_base, floats)
        };
        // 控件（button）的内容在内容盒里垂直居中：Chrome 的 UA 样式给按钮内部块
        // align-items: center。高度被外面定住（flex stretch 或固定高）时，内容上下各留一半。
        // ui-controls 的 .btn：内容盒 18、行盒 16，基线因此比内容盒顶低 1+12。
        if self.nodes.tag(index) == "button"
            // Flex/grid/table buttons already center their contents through their
            // own layout algorithm and the CSS align-items/justify-content. Running
            // the inline fallback here would overwrite that layout with an inline
            // flow (e.g. .btn { display:inline-flex; align-items:center } loses both
            // axes and its label lands at the content-box's left/top edge).
            && !is_flex_container
            && !is_grid_container
            && !is_table_container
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
            let has_text = if crate::layout::WASM_BODY5_FAST {
                match self_text_early {
                    Some(value) => value,
                    None => !self.nodes.text(index).trim().is_empty(),
                }
            } else {
                !self.nodes.text(index).trim().is_empty()
            };
            let text_h = if has_text {
                if crate::layout::WASM_BODY6_FAST { self.line_height_of_for_style(index, style_value, font_size) } else { self.line_height_of(index, font_size) }
            } else { 0.0 };
            content_h = match height_css {
                Some(value) if border_box => (value - chrome_v).max(0.0),
                Some(value) => value.max(0.0),
                // size containment：auto 高的内容尺寸为 0（子盒照常排、溢出可见），min/max 随后仍夹。
                None if container_strict_size => 0.0,
                None => used_h.max(text_h).max(0.0),
            };
            // -webkit-line-clamp：盒高被夹到 N 行（Chrome 只在 overflow 裁切时才钳）。
            let line_clamp_raw = if crate::layout::WASM_BODY2_FAST { style_value.raw("webkitLineClamp") } else { self.raw(index, "webkitLineClamp") };
            if !crate::layout::WASM_BODY6_FAST || !line_clamp_raw.is_empty() {
                if let Ok(limit) = line_clamp_raw.parse::<f32>() {
                    if limit > 0.0 {
                        let line_height = if crate::layout::WASM_BODY6_FAST {
                            self.line_height_of_for_style(index, style_value, font_size)
                        } else {
                            self.line_height_of(index, font_size)
                        };
                        content_h = content_h.min(limit * line_height);
                    }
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
        // 测量/探测 pass 只需要流内几何（out-of-flow 子盒不影响父级 Laid），跳过它们；
        // 最终 pass 仍会为每个 abs 槽位完整排一次。fixed 本就在主流程后统一布局。
        if self.measure_depth == 0 {
            for &kid in self.nodes.children(index) {
                if crate::layout::WASM_BODY6_FAST {
                    let kid_style = self.style_of(kid);
                    if kid_style.is_out_of_flow() && !kid_style.is_display_none() {
                        if kid_style.is_fixed() { continue; }
                        self.layout_absolute(kid, base_for_abs, font_size);
                    }
                } else if self.is_out_of_flow(kid) && !self.is_display_none(kid) {
                    // fixed 一律延后到主流程结束后按包含块规则统一布局（相对视口或最近 transform 祖先）。
                    if self.is_fixed(kid) { continue; }
                    self.layout_absolute(kid, base_for_abs, font_size);
                }
            }
        }

        let escapes_self = border.bottom == 0.0 && padding.bottom == 0.0
            && !if crate::layout::WASM_BODY4_FAST { self.is_bfc_root_with_style(index, style_value) } else { self.is_bfc_root(index) };
        let bottom_margin = if escapes_self { collapse(margin.bottom, escaped_bottom) } else { margin.bottom };
        let laid = Laid { rect, content: [content_x, content_y, content_w, content_h], bottom_margin };
        if let Some(ticket) = cache_ticket { self.cache_store(ticket, laid); }
        laid
    }
}
