use super::*;
use std::collections::HashMap;


/// 浮动盒的 margin box（绝对坐标，已经含四边 margin）：行盒需要避让的区域。
#[derive(Clone, Copy)]
pub(super) struct FloatBox {
    left: bool,
    top: f32,
    bottom: f32,
    x: f32,
    w: f32,
}

impl FloatBox {
    /// 模板 constraintKey.float_env 原料：side(0=left,1=right) + 绝对 x/top/bottom/w（由 cache.rs 转相对根内容原点）。
    pub(super) fn template_parts(&self) -> (u8, f32, f32, f32, f32) {
        (if self.left { 0 } else { 1 }, self.x, self.top, self.bottom, self.w)
    }
    pub(super) fn cache_bits(&self) -> [u32; 5] {
        [
            if self.left { 1 } else { 0 },
            self.top.to_bits(),
            self.bottom.to_bits(),
            self.x.to_bits(),
            self.w.to_bits(),
        ]
    }
}

/// 给定行盒纵向区间 [top, bottom]，返回相对包含块内容宽度 cw 的左右内缩。
/// 与 float 外盒纵向相交才避让：左浮动累加最大右边界，右浮动取最小左边界。
pub(super) fn float_line_insets(floats: &[FloatBox], cx: f32, cw: f32, top: f32, bottom: f32) -> (f32, f32) {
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

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    /// 普通流堆叠。返回用掉的内容高度。
    pub(super) fn block_fill(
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
        let absorbs_top = border.top == 0.0 && padding.top == 0.0 && self.nodes.text(index).trim().is_empty() && !self.is_bfc_root(index);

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

        // 块容器自身文本/行内子盒与块级子盒混排（CSS 2.1 §9.2.1.1）：连续的行内级内容
        // 要包成匿名块盒，再与块级子盒按 DOM 顺序依次堆叠。按 inline 序列把文本段归属到
        // 其后的第一个在流子盒，没有后继的归到末尾；脱流元素不打断匿名块。
        let entries = self.inline_of(index);
        let own_text = !self.nodes.text(index).trim().is_empty();
        let mut runs_before: HashMap<usize, Vec<(usize, usize)>> = HashMap::new();
        let mut trailing_runs: Vec<(usize, usize)> = Vec::new();
        let mut pending_run: Option<(usize, usize)> = None;
        let mut pending_visible = false;
        let mut saw_text_entry = false;
        for (entry_index, entry) in entries.iter().enumerate() {
            match entry {
                InlineEntry::Text { text, trim_width, width, .. } => {
                    saw_text_entry = true;
                    let visible = match text.as_deref() {
                        Some(value) => !value.trim().is_empty(),
                        None => trim_width.unwrap_or(*width) > 0.01,
                    };
                    match pending_run.as_mut() {
                        Some((_, end)) => *end = entry_index + 1,
                        None => pending_run = Some((entry_index, entry_index + 1)),
                    }
                    pending_visible |= visible;
                }
                InlineEntry::Element { path } => {
                    let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                    if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                        continue;
                    }
                    if let Some(run) = pending_run.take() {
                        if pending_visible {
                            runs_before.entry(kid).or_default().push(run);
                        }
                        pending_visible = false;
                    }
                }
            }
        }
        if let Some(run) = pending_run.take() {
            if pending_visible {
                trailing_runs.push(run);
            }
        }
        let own_text_fallback = own_text && !saw_text_entry;
        let mut anon_lines_started = false;

        let mut cursor = cy;
        let mut pending = 0.0f32;
        let mut first = true;
        if own_text_fallback {
            // 合成请求缺 inline 文本条目时，用 textMetrics 退路把容器自身文本排成匿名块。
            let top = cursor + if first && absorbs_top { 0.0 } else { collapse(pending, 0.0) };
            let height = self.inline_fill_own_text(index, cx, top, cw, ch, font_size, base, &floats);
            cursor = top + height;
            pending = 0.0;
            first = false;
        }
        for kid in self.kids_of(index).iter().copied() {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            if let Some(runs) = runs_before.get(&kid) {
                self.lay_anonymous_runs(
                    index, runs, cx, cw, ch, font_size, base, &floats,
                    &mut cursor, &mut pending, &mut first, absorbs_top, &mut anon_lines_started,
                );
            }
            let kid_style = self.style_of(kid);
            let kid_font = self.font_size_of(kid, font_size);
            let kid_margin = self.margin_edges(kid, &kid_style, cw, kid_font);
            let float_value = self.keyword(kid, "float", "none");

            if float_value == "left" || float_value == "right" {
                let is_left = float_value == "left";
                let width = self.used_content_width(kid, cw, kid_font) + kid_margin.horizontal();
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
            let clear = kid_style.keyword("clear", "none");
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
                let fit = self.used_content_width(kid, cw, kid_font).min((cw - kid_margin.horizontal()).max(0.0));
                let top0 = cursor + (if first && absorbs_top { 0.0 } else { collapse(pending, 0.0) });
                let probe = self.layout_box_measure(kid, 0.0, 0.0, cw, ch, kid_font, base, Some((fit, None)), &[]);
                let kid_style = self.style_of(kid);
                let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
                let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
                let first_child = self.kids_of(kid).iter().copied().find(|k| !self.is_display_none(*k) && !self.is_out_of_flow(*k));
                // 有元素子盒（inline-flex/inline-grid/含元素 inline-block）沿用首子盒底边的合成基线；
                // 纯文本 inline-block 的基线是最后行盒的文本基线，不是底边框（PAT-22）。
                let mut text_baseline = false;
                let base_off = match first_child {
                    Some(first_kid) => self.out.get(first_kid).and_then(|slot| slot.as_ref())
                        .map(|entry| entry.rect[1] + entry.rect[3] - probe.rect[1])
                        .unwrap_or(probe.rect[3]),
                    None => match self.nodes.text_metrics(kid) {
                        Some(metrics) => {
                            text_baseline = true;
                            let measured_line_ascent = self.nodes.font_metrics(kid)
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
                let fit = self.used_content_width(kid, cw, kid_font);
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
                match self.nodes.text_metrics(kid).cloned() {
                    Some(metrics) => {
                        let child_line_height = self.line_height_of(kid, kid_font);
                        let child_ascent = if metrics.line_ascent > 0.0 {
                            metrics.line_ascent
                        } else {
                            let font_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                            let natural = metrics.normal_line_height.unwrap_or(font_ascent + metrics.descent);
                            (child_line_height - natural) / 2.0 + font_ascent
                        };
                        // 混有块级兄弟时裸行内元素进匿名块：按基线对齐到父块 strut（CSS 2.1 §10.8）。
                        // 行盒基线 = top + 父 strut 上沿；子行内盒顶 = 基线 − 子行内盒上沿。
                        let (parent_ascent, parent_descent) = self.strut_of(index, font_size);
                        let baseline = top + parent_ascent;
                        let child_top = baseline - child_ascent;
                        self.layout_box(kid, x, child_top, cw, ch, kid_font, base, Some((fit, None)), &[]);
                        // Chrome 对外报的 inline 盒是字体盒（ascent+descent），基线在行盒基线上。
                        let mut box_h = metrics.ascent + metrics.descent;
                        if box_h <= 0.0 {
                            box_h = metrics.normal_line_height.filter(|value| *value > 0.0).unwrap_or(0.0);
                        }
                        let box_top = child_top + (child_line_height - box_h) / 2.0;
                        if let Some(entry) = self.out[kid].as_mut() {
                            entry.rect = [x, box_top, metrics.width, box_h];
                            entry.content = [x, box_top, metrics.width, box_h];
                        }
                        // 行盒高：父 strut 与子行内盒按基线对齐后的上/下沿各自取大求和。
                        let line_box = parent_ascent.max(child_ascent)
                            + parent_descent.max(child_line_height - child_ascent);
                        cursor = top + line_box;
                    }
                    None => {
                        // display:inline 内含块级子盒（CSS 2.1 §9.2.1.1 block-in-inline）：块子盒在包含块内容宽里排版，
                        // 不能按 max-content 的 fit 强塞 forced 宽（否则 fit 比父内宽多出 border/padding 差时行内壳与块子盒
                        // 一起超宽、该折行的文本不折行，如 Flippy .mode-copy 得 154 而非父内容宽 152）。
                        let has_block_child = self.kids_of(kid).iter().copied()
                            .any(|c| !self.is_display_none(c) && !self.is_out_of_flow(c) && !self.is_inline_display(c));
                        let forced = if has_block_child { None } else { Some((fit, None)) };
                        let bx = if has_block_child { cx + kid_margin.left } else { x };
                        let laid = self.layout_box(kid, bx, top, cw, ch, kid_font, base, forced, &[]);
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
        if !trailing_runs.is_empty() {
            self.lay_anonymous_runs(
                index, &trailing_runs, cx, cw, ch, font_size, base, &floats,
                &mut cursor, &mut pending, &mut first, absorbs_top, &mut anon_lines_started,
            );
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

    #[allow(clippy::too_many_arguments)]
    fn lay_anonymous_runs(
        &mut self,
        index: usize,
        runs: &[(usize, usize)],
        cx: f32,
        cw: f32,
        ch: f32,
        font_size: f32,
        base: Option<[std::primitive::f32; 4]>,
        floats: &[FloatBox],
        cursor: &mut std::primitive::f32,
        pending: &mut std::primitive::f32,
        first: &mut bool,
        absorbs_top: bool,
        anon_lines_started: &mut bool,
    ) {
        for &(start, end) in runs {
            let top = *cursor + if *first && absorbs_top { 0.0 } else { collapse(*pending, 0.0) };
            let height = self.inline_fill_anon_run(
                index, cx, top, cw, ch, font_size, base, floats, start, end, *anon_lines_started,
            );
            *anon_lines_started = true;
            *cursor = top + height;
            *pending = 0.0;
            *first = false;
        }
    }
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
