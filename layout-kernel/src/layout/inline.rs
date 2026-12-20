use super::*;

use super::block::{float_line_insets, FloatBox};
use super::text::{can_break_between, push_unit};

/// 与 text.rs 同语义的 ASCII 快路径：避免逐字符 Unicode 空白表与跨模块断点查询。
#[inline]
pub(super) fn char_is_whitespace_fast(ch: char) -> bool {
    if ch.is_ascii() {
        matches!(ch, ' ' | '\t' | '\n' | '\r' | '\x0b' | '\x0c')
    } else if (ch as u32) > 0x3000 {
        false
    } else {
        ch.is_whitespace()
    }
}

#[inline]
fn is_cjk_fast(ch: char) -> bool {
    matches!(ch as u32,
        0x2E80..=0x9FFF | 0xAC00..=0xD7AF
        | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFFEF)
}

#[inline]
fn no_break_before_fast(ch: char) -> bool {
    if ch.is_ascii() {
        matches!(ch, ',' | '.' | ':' | ';' | '!' | '?' | ')' | ']' | '}' | '%')
    } else {
        matches!(ch,
            '。' | '、' | '，' | '．' | '：' | '；' | '！' | '？' | '）' | '］' | '｝'
            | '〉' | '》' | '」' | '』' | '】' | '〕' | '…' | '‥' | '％' | '‰' | '℃')
    }
}

#[inline]
fn no_break_after_fast(ch: char) -> bool {
    if ch.is_ascii() {
        matches!(ch, '(' | '[' | '{')
    } else {
        matches!(ch, '（' | '［' | '｛' | '〈' | '《' | '「' | '『' | '【' | '〔')
    }
}

#[inline]
pub(super) fn ascii_can_break_between_fast(prev: u8, cur: u8) -> bool {
    if matches!(prev, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c)
        || matches!(cur, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c)
    {
        return true;
    }
    if matches!(cur, b',' | b'.' | b':' | b';' | b'!' | b'?' | b')' | b']' | b'}' | b'%')
        || matches!(prev, b'(' | b'[' | b'{')
    {
        return false;
    }
    prev == b'-' || prev == b'/'
}

#[inline]
pub(super) fn can_break_between_fast(prev: char, cur: char) -> bool {
    if prev.is_ascii() && cur.is_ascii() {
        if matches!(prev, ' ' | '\t' | '\n' | '\r' | '\x0b' | '\x0c')
            || matches!(cur, ' ' | '\t' | '\n' | '\r' | '\x0b' | '\x0c')
        {
            return true;
        }
        if matches!(cur, ',' | '.' | ':' | ';' | '!' | '?' | ')' | ']' | '}' | '%')
            || matches!(prev, '(' | '[' | '{')
        {
            return false;
        }
        return prev == '-' || prev == '/';
    }
    if char_is_whitespace_fast(prev) || char_is_whitespace_fast(cur) { return true; }
    if no_break_before_fast(cur) || no_break_after_fast(prev) { return false; }
    if prev == '-' || prev == '/' { return true; }
    is_cjk_fast(prev) || is_cjk_fast(cur)
}

#[inline]
fn canonical_valign(raw: &str, fast: bool) -> String {
    if fast && raw == "baseline" { String::new() } else { raw.to_string() }
}

#[inline]
fn valign_text(value: &str, fast: bool) -> &str {
    if fast && value.is_empty() { "baseline" } else { value }
}

const VALIGN_BASELINE: u8 = 0;
const VALIGN_MIDDLE: u8 = 1;
const VALIGN_TOP: u8 = 2;
const VALIGN_BOTTOM: u8 = 3;

#[inline]
fn valign_kind_of(raw: &str) -> u8 {
    match raw {
        "middle" => VALIGN_MIDDLE,
        "top" | "text-top" => VALIGN_TOP,
        "bottom" | "text-bottom" => VALIGN_BOTTOM,
        _ => VALIGN_BASELINE,
    }
}

#[inline]
fn item_valign_kind(item: &InlineItem) -> u8 {
    if crate::layout::INLINE_BOX_FLEX_FAST {
        item.valign_kind
    } else {
        let _ = VALIGN_BASELINE;
        valign_kind_of(valign_text(&item.valign, crate::layout::LAYOUT_TRIM_FAST))
    }
}


/// ::first-line 下的同一单元的宽度与垂直度量。
#[derive(Clone)]
pub(super) struct FirstLineMetrics {
    pub(super) width: f32,
    pub(super) ascent: f32,
    pub(super) descent: f32,
    pub(super) line_metrics: Option<(f32, f32)>,
}

/// 行内项：文本单元（index 为 None）或 inline 级子盒。
#[derive(Clone)]
pub(super) struct InlineItem {
    /// ::first-line 样式下的宽度与行盒度量（没有首行样式时为 None）。
    pub(super) first: Option<FirstLineMetrics>,
    pub(super) index: Option<usize>,
    /// 纯空白（折叠空格）：行首行尾要裁掉。
    pub(super) is_space: bool,
    pub(super) width: f32,
    /// 定位用：盒顶到基线的距离（含边框/内边距，行内元素的外溢也算）。
    pub(super) ascent: f32,
    pub(super) descent: f32,
    /// 行盒增长用：非原子行内盒只按 line-height 算，垂直边框/内边距不撑行盒
    /// （CSS 2.1 §10.8；inline-boxes 的 kbd 上下各 1px 内边距 + 2px 底边框，撑出来就多 1px）。
    /// 为 None 时就用 ascent/descent。
    pub(super) line_metrics: Option<(f32, f32)>,
    pub(super) margin_left: f32,
    pub(super) margin_right: f32,
    /// 行内级盒的垂直外边距参与行盒基线对齐（display:inline 的上下外边距不适用，恒 0）。
    pub(super) margin_top: f32,
    pub(super) valign: String,
    pub(super) valign_kind: u8,
    /// 文本单元：属于哪一段（inline 序列里的序号）。
    pub(super) run: Option<usize>,
    /// 单元在 node.text 里的字符区间（结束不含）。
    pub(super) start: usize,
    pub(super) end: usize,
    /// 折叠空白：行尾不计宽，行首裁掉。
    pub(super) space: bool,
    /// 强制换行（white-space: pre 里的 \n）。
    pub(super) force_break: bool,
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {
    /// 自己带文本，或**所有**在流子盒都是 inline 级 → 走行内格式化。
    ///
    /// 只看第一个子盒不够：.brand 的首个子盒是 p.eyebrow（inline-flex），整块被降级成
    /// 行内流，后面的块级 h1 / p.lead 被行内流直接跳过——打砖块的标题区整块消失就是这个
    /// 原因（h1 连 layout_box 都没进过）。CSS 的语义是：有块级子盒时容器是块格式化上下文。
    pub(super) fn has_inline_content(&self, index: usize) -> bool {
        if crate::layout::WASM_BODY3_FAST && self.nodes.children(index).is_empty() {
            return !self.nodes.text(index).trim().is_empty();
        }
        let mut saw_inline = false;
        for kid in self.kids_of(index).iter().copied() {
            if crate::layout::WASM_BODY2_FAST {
                let kid_style = self.style_of(kid);
                if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                    continue;
                }
                if !kid_style.is_inline_display() {
                    return false;
                }
            } else {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                if !self.is_inline_display(kid) {
                    return false;
                }
            }
            saw_inline = true;
        }
        if saw_inline {
            return true;
        }
        !self.nodes.text(index).trim().is_empty()
    }

    pub(super) fn has_inline_content_with_text(&self, index: usize, self_has_text: bool) -> bool {
        if crate::layout::WASM_BODY6_FAST && self.nodes.children(index).is_empty() {
            return self_has_text;
        }
        let mut saw_inline = false;
        for kid in self.kids_of(index).iter().copied() {
            if crate::layout::WASM_BODY2_FAST {
                let kid_style = self.style_of(kid);
                if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                    continue;
                }
                if !kid_style.is_inline_display() {
                    return false;
                }
            } else {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                if !self.is_inline_display(kid) {
                    return false;
                }
            }
            saw_inline = true;
        }
        saw_inline || self_has_text
    }


    /// 行内项：文本段或 inline 级子盒。
    /// 文本项的上下沿：优先用 DOM 探针量到的行盒上沿（CJK 回退字体才对），
    /// 没有就用 canvas 的 fontBoundingBox。
    pub(super) fn inline_text_item(&self, width: f32, ascent: f32, descent: f32, strut: f32, normal: Option<f32>, strut_ascent: f32) -> InlineItem {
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
            margin_top: 0.0,
            valign: if crate::layout::INLINE_BOX_FLEX_FAST || crate::layout::LAYOUT_TRIM_FAST { String::new() } else { "baseline".to_string() },
            valign_kind: VALIGN_BASELINE,
            line_metrics: None,
            run: None,
            start: 0,
            end: 0,
            space: false,
            force_break: false,
        }
    }


    pub(super) fn inline_element_item(&mut self, kid: usize, cw: f32, ch: f32, font_size: f32, base: Option<[f32; 4]>) -> InlineItem {
        let kid_style = self.style_of(kid);
        let kid_font = if crate::layout::WASM_BODY3_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
        let kid_margin = self.margin_edges(kid, &kid_style, cw, kid_font);
        let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
        let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
        let content_w = self.used_content_width(kid, cw, kid_font);
        let laid = self.layout_box_measure(kid, 0.0, 0.0, cw, ch, kid_font, base, Some((content_w, None)), &[]);
        let border_box_h = laid.rect[3];
        // display:inline 的垂直外边距不适用；inline-block/inline-flex/inline-grid 的上下外边距属于行盒对齐尺寸。
        let is_inline_display = if crate::layout::WASM_BODY2_FAST {
            kid_style.is_display_inline_exact()
        } else {
            self.display_of(kid) == "inline"
        };
        let margin_top = if is_inline_display { 0.0 } else { kid_margin.top };
        let margin_bottom = if is_inline_display { 0.0 } else { kid_margin.bottom };
        // 平台实测的「行盒顶到基线」距离：有它就直用（已含半行距，且用的是这段文本
        // 真正解析到的字体）。它挂在 fontMetrics 上（每个节点都有），textMetrics 只兜底。
        let measured_line_ascent = self.nodes.font_metrics(kid)
            .map(|font| font.line_ascent)
            .unwrap_or(0.0)
            .max(self.nodes.text_metrics(kid).map(|metrics| metrics.line_ascent).unwrap_or(0.0));
        let kid_line_box = self.line_height_of(kid, kid_font);
        // 非原子行内盒（display: inline）的垂直内边距与边框只外溢，不撑行盒。
        let line_metrics = if is_inline_display && measured_line_ascent > 0.0 && kid_line_box > 0.0 {
            Some((measured_line_ascent, kid_line_box - measured_line_ascent))
        } else {
            None
        };
        // 基线：
        // - inline-flex / inline-grid：取**第一个 item** 的基线（flex 规范如此）；
        // - 有文本的 inline-block：取它第一行的基线（含半行距）；
        // - 都没文本：底外边距边。
        let flex_or_grid = if crate::layout::WASM_BODY3_FAST {
            kid_style.is_flex_container() || kid_style.is_grid_container()
        } else {
            self.is_flex_container(kid) || self.is_grid_container(kid)
        };
        let mut border_ascent = if flex_or_grid {
            let mut item_base = border_box_h + margin_bottom;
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
                        let Some(node) = self.nodes.lookup_path(path.as_str()) else { continue; };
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
                        let inner_baseline = match self.nodes.text_metrics(node) {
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
            match self.nodes.text_metrics(kid) {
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
                None => border_box_h + margin_bottom,
            }
        };
        let mut line_metrics = line_metrics;
        let __valign_raw = kid_style.keyword("verticalAlign", "baseline");
        let mut valign_kind = valign_kind_of(__valign_raw);
        let mut valign = if crate::layout::INLINE_BOX_FLEX_FAST { String::new() } else { canonical_valign(__valign_raw, crate::layout::LAYOUT_TRIM_FAST) };
        // 嵌套行内扁平化（单子情形）：display:inline 包装本身不建行盒（CSS 行内盒扁平化），
        // 它唯一的行内级原子子项的对齐与基线应直接作用于外层行：
        // `<span><svg style="vertical-align:middle">` 里 svg 按外层行盒 middle 对齐，
        // 在这里按 span 自己的小行盒排会整体偏低一截。
        if is_inline_display && self.nodes.text(kid).trim().is_empty() {
            let mut only_kid: Option<usize> = None;
            let mut inline_kid_count = 0usize;
            for candidate in self.kids_of(kid).iter().copied() {
                if crate::layout::WASM_BODY2_FAST {
                    let candidate_style = self.style_of(candidate);
                    if candidate_style.is_display_none() || candidate_style.is_out_of_flow() { continue; }
                } else if self.is_display_none(candidate) || self.is_out_of_flow(candidate) { continue; }
                inline_kid_count += 1;
                if inline_kid_count > 1 { break; }
                only_kid = Some(candidate);
            }
            if inline_kid_count == 1 {
                if let Some(inner_kid) = only_kid {
                    if self.is_inline_display(inner_kid) {
                        let inner = self.inline_element_item(inner_kid, cw, ch, font_size, base);
                        border_ascent = kid_border.top + kid_padding.top + inner.ascent;
                        valign = inner.valign;
                        valign_kind = inner.valign_kind;
                        line_metrics = None;
                    }
                }
            }
        }
        InlineItem {
            first: None,
            index: Some(kid),
            is_space: false,
            width: content_w + kid_padding.horizontal() + kid_border.horizontal(),
            ascent: margin_top + border_ascent,
            descent: (border_box_h - border_ascent).max(0.0) + margin_bottom,
            margin_left: kid_margin.left,
            margin_right: kid_margin.right,
            margin_top,
            valign,
            valign_kind,
            line_metrics,
            run: None,
            start: 0,
            end: 0,
            space: false,
            force_break: false,
        }
    }


    /// ::first-line 文本项的模板：按首行样式量出的上沿/下沿与自然行高。
    pub(super) fn first_text_item(&self, first: &FirstLineText, strut: f32) -> InlineItem {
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
    pub(super) fn push_text_units(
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
        if crate::layout::INLINE_BOX_FLEX_FAST {
            if crate::layout::WASM_BODY4_FAST && text.is_ascii() {
                let bytes = text.as_bytes();
                let has_first = template.first.is_some();
                let first_advances = if has_first { first_line.and_then(|first| first.advances.as_deref()) } else { None };
                let mut start_original = 0usize;
                let mut unit_space = false;
                let mut width = 0.0f32;
                let mut first_width = 0.0f32;
                let mut open = false;
                let mut prev: Option<u8> = None;
                let mut total = 0usize;
                let mut prev_emitted_space = false;
                for (index, &byte) in bytes.iter().enumerate() {
                    total = index + 1;
                    if byte == b'\r' { continue; }
                    let raw_space = matches!(byte, b' ' | b'\t' | b'\n' | 0x0b | 0x0c);
                    let mut ch = byte;
                    if raw_space && !preserve {
                        if prev_emitted_space { continue; }
                        prev_emitted_space = true;
                        ch = b' ';
                    } else {
                        prev_emitted_space = false;
                    }
                    let advance = advances.get(index).copied().unwrap_or(0.0);
                    let first_advance = if has_first {
                        match first_advances {
                            Some(list) => list.get(index).copied().unwrap_or(advance),
                            None => advance,
                        }
                    } else {
                        0.0
                    };
                    if ch == b'\n' && preserve {
                        if open && index > start_original {
                            push_unit(items, &template, run, offset, start_original, index, width, first_width, unit_space, strut);
                        }
                        let mut forced = template.clone();
                        forced.run = Some(run);
                        forced.start = offset + index;
                        forced.end = offset + index;
                        forced.width = 0.0;
                        if let Some(first) = forced.first.as_mut() { first.width = 0.0; }
                        forced.force_break = true;
                        items.push(forced);
                        open = false;
                        width = 0.0;
                        first_width = 0.0;
                        prev = None;
                        start_original = index + 1;
                        unit_space = false;
                        continue;
                    }
                    let space = raw_space;
                    let breakable = match prev {
                        Some(previous) => ascii_can_break_between_fast(previous, ch),
                        None => false,
                    };
                    if open && breakable {
                        push_unit(items, &template, run, offset, start_original, index, width, first_width, unit_space, strut);
                        start_original = index;
                        unit_space = space;
                        width = 0.0;
                        first_width = 0.0;
                    } else if !open {
                        start_original = index;
                        unit_space = space;
                        width = 0.0;
                        first_width = 0.0;
                    }
                    open = true;
                    width += advance;
                    if has_first { first_width += first_advance; }
                    prev = Some(ch);
                }
                if open {
                    push_unit(items, &template, run, offset, start_original, total, width, first_width, unit_space, strut);
                }
                return;
            }
            let has_first = template.first.is_some();
            let first_advances = if has_first { first_line.and_then(|first| first.advances.as_deref()) } else { None };
            let mut start_original = 0usize;
            let mut unit_space = false;
            let mut width = 0.0f32;
            let mut first_width = 0.0f32;
            let mut open = false;
            let mut prev: Option<char> = None;
            let mut total = 0usize;
            let mut prev_emitted_space = false;
            for (index, raw_ch) in text.chars().enumerate() {
                total = index + 1;
                if raw_ch == '\r' { continue; }
                let raw_space = if crate::layout::WASM_BODY3_FAST { char_is_whitespace_fast(raw_ch) } else { raw_ch.is_whitespace() };
                let mut ch = raw_ch;
                if raw_space && !preserve {
                    if prev_emitted_space { continue; }
                    prev_emitted_space = true;
                    ch = ' ';
                } else {
                    prev_emitted_space = false;
                }
                let advance = advances.get(index).copied().unwrap_or(0.0);
                let first_advance = if has_first {
                    match first_advances {
                        Some(list) => list.get(index).copied().unwrap_or(advance),
                        None => advance,
                    }
                } else {
                    0.0
                };
                if ch == '\n' && preserve {
                    if open && index > start_original {
                        push_unit(items, &template, run, offset, start_original, index, width, first_width, unit_space, strut);
                    }
                    let mut forced = template.clone();
                    forced.run = Some(run);
                    forced.start = offset + index;
                    forced.end = offset + index;
                    forced.width = 0.0;
                    if let Some(first) = forced.first.as_mut() { first.width = 0.0; }
                    forced.force_break = true;
                    items.push(forced);
                    open = false;
                    width = 0.0;
                    first_width = 0.0;
                    prev = None;
                    start_original = index + 1;
                    unit_space = false;
                    continue;
                }
                let space = raw_space;
                let breakable = match prev {
                    Some(previous) => if crate::layout::WASM_BODY3_FAST { can_break_between_fast(previous, ch) } else { can_break_between(previous, ch) },
                    None => false,
                };
                if open && breakable {
                    push_unit(items, &template, run, offset, start_original, index, width, first_width, unit_space, strut);
                    start_original = index;
                    unit_space = space;
                    width = 0.0;
                    first_width = 0.0;
                } else if !open {
                    start_original = index;
                    unit_space = space;
                    width = 0.0;
                    first_width = 0.0;
                }
                open = true;
                width += advance;
                if has_first { first_width += first_advance; }
                prev = Some(ch);
            }
            if open {
                push_unit(items, &template, run, offset, start_original, total, width, first_width, unit_space, strut);
            }
            return;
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
    #[allow(clippy::too_many_arguments)]
    pub(super) fn inline_fill(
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
        self.inline_fill_entries(index, cx, cy, cw, ch, font, base, text_only, floats, None, true, false)
    }

    /// 块容器里的匿名行内块：只排 inline 序列 [entry_start, entry_end) 这一段（文本/行内项），
    /// 行盒按需追加到宿主节点（同一块容器的多个匿名块共用该节点的 lines）。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn inline_fill_anon_run(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
        floats: &[FloatBox],
        entry_start: usize,
        entry_end: usize,
        append_lines: bool,
    ) -> f32 {
        self.inline_fill_entries(index, cx, cy, cw, ch, font, base, false, floats, Some((entry_start, entry_end)), true, append_lines)
    }

    /// 仅排容器自己的文本（用 textMetrics 退路，不碰 inline 元素子盒）：合成请求缺 inline 文本条目时兜底。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn inline_fill_own_text(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
        floats: &[FloatBox],
    ) -> f32 {
        self.inline_fill_entries(index, cx, cy, cw, ch, font, base, true, floats, None, false, false)
    }

    #[allow(clippy::too_many_arguments)]
    fn inline_fill_entries(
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
        entry_range: Option<(usize, usize)>,
        use_entries: bool,
        append_lines: bool,
    ) -> f32 {
        let container_style = if crate::layout::WASM_BODY3_FAST { Some(self.style_of(index)) } else { None };
        let font_size = match container_style {
            Some(style) => self.font_size_for(style, font),
            None => self.font_size_of(index, font),
        };
        let line_height_value = if crate::layout::WASM_BODY5_FAST {
            match container_style {
                Some(style) => self.line_height_of_for_style(index, style, font_size),
                None => self.line_height_of(index, font_size),
            }
        } else {
            self.line_height_of(index, font_size)
        };
        let mut strut = line_height_value;
        let line_height_kind = match container_style {
            Some(style) => style.line_height_kind(),
            None => self.style_of(index).line_height_kind(),
        };
        if matches!(line_height_kind, LineHeightKind::Normal) {
            if let Some(metrics) = self.nodes.font_metrics(index) {
                if let Some(natural) = metrics.primary_normal_line_height.filter(|value| *value > 0.0) {
                    strut = natural;
                }
            }
        }
        let (preserve, nowrap) = if crate::layout::WASM_BODY2_FAST {
            match container_style {
                Some(style) => style.white_space_flags(),
                None => self.style_of(index).white_space_flags(),
            }
        } else {
            let white_space = self.keyword(index, "whiteSpace", "normal");
            (white_space.contains("pre"), white_space.contains("nowrap") || white_space == "pre")
        };
        // text-align 的 start/end 取决于书写方向：rtl 下 start 就是右对齐。
        let align_kind: u8 = if crate::layout::INLINE_BOX_FLEX_FAST {
            match container_style {
                Some(style) => style.text_align_kind(),
                None => self.style_of(index).text_align_kind(),
            }
        } else {
            let rtl = self.keyword(index, "direction", "ltr") == "rtl";
            let align_owned: String;
            let align: &str = if crate::layout::LAYOUT_TRIM_FAST {
                match self.keyword(index, "textAlign", "start") {
                    "start" => if rtl { "right" } else { "left" },
                    "end" => if rtl { "left" } else { "right" },
                    // Blink 给 <caption> 的 UA 值是内部关键字 -webkit-center，计算样式原样带出。
                    "-webkit-center" => "center",
                    other => other,
                }
            } else {
                align_owned = match self.keyword(index, "textAlign", "start") {
                    "start" => if rtl { "right".to_string() } else { "left".to_string() },
                    "end" => if rtl { "left".to_string() } else { "right".to_string() },
                    "-webkit-center" => "center".to_string(),
                    other => other.to_string(),
                };
                align_owned.as_str()
            };
            match align { "center" => 2, "right" | "end" => 1, _ => 0 }
        };
        let indent = match container_style {
            Some(style) => if crate::layout::WASM_BODY6_FAST {
                style.text_indent_len(cw, font_size).unwrap_or(0.0)
            } else {
                style.length_key("textIndent", cw, font_size).unwrap_or(0.0)
            },
            None => self.length_key(index, "textIndent", cw, font_size).unwrap_or(0.0),
        };
        let x_height = match self.nodes.text_metrics(index) {
            Some(metrics) if metrics.x_height > 0.0 => metrics.x_height,
            _ => font_size * 0.5,
        };
        let (strut_ascent, strut_descent) = if crate::layout::WASM_BODY5_FAST {
            match container_style {
                Some(style) => self.strut_of_for_style(index, style, line_height_value, line_height_kind),
                None => self.strut_of(index, font_size),
            }
        } else {
            self.strut_of(index, font_size)
        };
        // ::first-line 的行盒 strut（没有首行样式时为 None，沿用基础 strut）。
        let first_strut = self.first_line_strut(index, font_size);
        let first_strut_line = first_strut.map(|(height, _, _)| height).unwrap_or(strut);
        let (first_ascent, first_descent) = first_strut
            .map(|(_, ascent, descent)| (ascent, descent))
            .unwrap_or((strut_ascent, strut_descent));

        let entries = self.inline_of(index);
        let mut items: Vec<InlineItem> = if crate::layout::WASM_BODY2_FAST {
            let capacity = if use_entries { entries.len().max(2) + 2 } else { 4 };
            Vec::with_capacity(capacity)
        } else {
            Vec::new()
        };
        let mut run = 0usize;
        if use_entries && !entries.is_empty() {
            let (range_start, range_end) = entry_range.unwrap_or((0, entries.len()));
            let range_end = range_end.min(entries.len());
            let range_start = range_start.min(range_end);
            for entry in &entries[range_start..range_end] {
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
                        let blank_text = if crate::layout::WASM_BODY5_FAST {
                            false
                        } else {
                            text.as_deref().map(|value| value.trim().is_empty()).unwrap_or(false)
                        };
                        // 字身自然高：按这段真实文本量出来的那个（缺口就退回 normal 行高）。
                        let natural = natural_line_height.or(*normal_line_height);
                        match (text.as_deref(), units) {
                            (Some(value), Some(list)) if !value.is_empty() => {
                                self.push_text_units(&mut items, run, value, list, first_line_opt.as_ref(), first_strut_line, offset, *ascent, *descent, natural, strut, *strut_ascent, preserve, *line_ascent, *line_box_height);
                            }
                            _ => {
                                // 没有逐字符步进：整段当原子项（断点由外面保证）。
                                let blank_text = if crate::layout::WASM_BODY5_FAST {
                                    text.as_deref().map(|value| value.trim().is_empty()).unwrap_or(false)
                                } else {
                                    blank_text
                                };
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
                        let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                        if crate::layout::WASM_BODY6_FAST {
                            let kid_style = self.style_of(kid);
                            if kid_style.is_display_none() || kid_style.is_out_of_flow() { continue; }
                            if !kid_style.is_inline_display() { continue; }
                        } else {
                            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                                continue;
                            }
                            if !self.is_inline_display(kid) {
                                continue;
                            }
                        }
                        // <br> 是**强制换行**：它把当前行封掉，后面的内容另起一行。
                        // 不认它时两句话接成一长串（羊了个羊的提示行差 8142px）。
                        let mut item = self.inline_element_item(kid, cw, ch, font_size, base);
                        if self.nodes.tag(kid) == "br" {
                            item.force_break = true;
                        }
                        items.push(item);
                    }
                }
            }
        } else {
            // 退路：没有 inline 序列时用「自身文本 + inline 子盒」。
            if let Some(metrics) = self.nodes.text_metrics(index).cloned() {
                let mut item = self.inline_text_item(metrics.width, metrics.ascent, metrics.descent, strut, metrics.normal_line_height, metrics.strut_ascent);
                item.run = Some(0);
                items.push(item);
            }
            for kid in self.kids_of(index).iter().copied() {
                if text_only {
                    break;
                }
                if crate::layout::WASM_BODY2_FAST {
                    let kid_style = self.style_of(kid);
                    if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                        continue;
                    }
                    if !kid_style.is_inline_display() {
                        continue;
                    }
                } else {
                    if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                        continue;
                    }
                    if !self.is_inline_display(kid) {
                        continue;
                    }
                }
                let mut item = self.inline_element_item(kid, cw, ch, font_size, base);
                if self.nodes.tag(kid) == "br" {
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
        let mut lines: Vec<Vec<usize>> = if crate::layout::WASM_BODY2_FAST { Vec::with_capacity(2) } else { Vec::new() };
        let mut current: Vec<usize> = if crate::layout::WASM_BODY2_FAST && !items.is_empty() { Vec::with_capacity(items.len()) } else { Vec::new() };
        let mut used = 0.0f32;
        let mut pending_gap = 0.0f32;
        let mut first_line = true;
        let mut group_line_top = cy;
        let mut group_ascent = first_ascent;
        let mut group_descent = first_descent;
        let note_vertical = |item: &InlineItem, item_ascent: f32, item_descent: f32, ascent: &mut f32, descent: &mut f32| {
            let height = item_ascent + item_descent;
            match item_valign_kind(item) {
                VALIGN_MIDDLE => {
                    let above = height / 2.0 + x_height / 2.0;
                    *ascent = ascent.max(above);
                    *descent = descent.max(height - above);
                }
                VALIGN_TOP | VALIGN_BOTTOM => {}
                _ => {
                    *ascent = ascent.max(item_ascent);
                    *descent = descent.max(item_descent);
                }
            }
        };
        for (slot, item) in items.iter().enumerate() {
            let base_extra = item.margin_left + item.width + item.margin_right;
            let extra = if first_line {
                if crate::layout::WASM_BODY5_FAST {
                    match item.first.as_ref() {
                        Some(first) => item.margin_left + first.width + item.margin_right,
                        None => base_extra,
                    }
                } else {
                    item.margin_left + width_for(item, true) + item.margin_right
                }
            } else {
                base_extra
            };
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
            let (inset_left, inset_right) = if crate::layout::WASM_BODY5_FAST && floats.is_empty() {
                (0.0, 0.0)
            } else {
                float_line_insets(
                    floats, cx, cw, group_line_top, group_line_top + group_ascent + group_descent,
                )
            };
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
        let mut emitted: Vec<LineBox> = if crate::layout::WASM_BODY2_FAST { Vec::with_capacity(4) } else { Vec::new() };
        let mut is_first_line = true;
        for line in &lines {
            let mut ascent = if is_first_line { first_ascent } else { strut_ascent };
            let mut descent = if is_first_line { first_descent } else { strut_descent };
            let mut has_edge_valign = false;
            for slot in line {
                let item = &items[*slot];
                let (item_ascent, item_descent) = line_metrics_for(item, is_first_line);
                let height = item_ascent + item_descent;
                match item_valign_kind(item) {
                    VALIGN_MIDDLE => {
                        let above = height / 2.0 + x_height / 2.0;
                        ascent = ascent.max(above);
                        descent = descent.max(height - above);
                    }
                    VALIGN_TOP | VALIGN_BOTTOM => {
                        if crate::layout::WASM_BODY6_FAST { has_edge_valign = true; }
                    }
                    _ => {
                        ascent = ascent.max(item_ascent);
                        descent = descent.max(item_descent);
                    }
                }
            }
            // top/bottom 只贴行盒边缘：行盒本来就够高就不动它，只有装不下才往上/往下长。
            if !crate::layout::WASM_BODY6_FAST || has_edge_valign {
                for slot in line {
                    let item = &items[*slot];
                    let (item_ascent, item_descent) = ascent_descent_for(item, is_first_line);
                    let height = item_ascent + item_descent;
                    let line_height = ascent + descent;
                    if height <= line_height + 0.01 {
                        continue;
                    }
                    match item_valign_kind(item) {
                        VALIGN_TOP => descent = descent.max(height - ascent),
                        VALIGN_BOTTOM => ascent = ascent.max(height - descent),
                        _ => {}
                    }
                }
            }
            let line_height = ascent + descent;
            let (inset_left, inset_right) = if crate::layout::WASM_BODY6_FAST && floats.is_empty() {
                (0.0, 0.0)
            } else {
                float_line_insets(floats, cx, cw, line_top, line_top + line_height)
            };
            let line_avail = (cw - inset_left - inset_right).max(0.0);
            let line_limit = if nowrap { line_avail } else if is_first_line { (line_avail - indent).max(0.0) } else { line_avail };
            // 可见宽度：首尾空白之后的区间，对齐只用它。
            let mut visible = 0.0f32;
            if !(crate::layout::WASM_BODY6_FAST && align_kind == 0) {
                let first_vis = line.iter().position(|slot| !items[*slot].space).unwrap_or(line.len());
                let last_vis = line.iter().rposition(|slot| !items[*slot].space).map(|value| value + 1).unwrap_or(first_vis);
                if first_vis < last_vis {
                    for slot in &line[first_vis..last_vis] {
                        let item = &items[*slot];
                        visible += item.margin_left + width_for(item, is_first_line) + item.margin_right;
                    }
                }
            }
            let aligned = match align_kind {
                2 => ((line_limit - visible) / 2.0).max(0.0),
                1 => (line_limit - visible).max(0.0),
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
                    let offset = match item_valign_kind(item) {
                        VALIGN_MIDDLE => ascent - (height / 2.0 + x_height / 2.0),
                        VALIGN_TOP => 0.0,
                        VALIGN_BOTTOM => line_height - height,
                        _ => ascent - item.ascent,
                    };
                    // offset 对齐的是外边距盒顶；layout_box 的位置是边框盒顶，要加回 margin-top。
                    let y = line_top + offset + item.margin_top;
                    let content_w = (item.width - self.intrinsic_chrome(kid, cw, font_size)).max(0.0);
                    self.layout_box(kid, cursor, y, cw, ch, font_size, base, Some((content_w, None)), &[]);
                    // 行内盒对外报的是**字体盒**（ascent + descent）再套上内边距与边框，不是内容盒：
                    // Chrome 的 client rect 对 inline 元素就是各片段字体盒的并集；line-height 只决定
                    // 行盒，不决定这个盒自己的高度（gradient-text 的 .tag 因此差 4px）。
                    let is_inline_box = if crate::layout::WASM_BODY3_FAST {
                        self.style_of(kid).is_display_inline_exact()
                    } else {
                        self.display_of(kid) == "inline"
                    };
                    if is_inline_box {
                        if let Some(metrics) = self.nodes.text_metrics(kid).cloned() {
                            let kid_style = self.style_of(kid);
                            let kid_font = if crate::layout::WASM_BODY3_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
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
                    if self.nodes.tag(kid) == "br" {
                        let kid_font = self.font_size_of(kid, font_size);
                        let (font_ascent, font_descent) = match self.nodes.font_metrics(kid) {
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
        if append_lines {
            self.lines_of.entry(index).or_default().extend(emitted);
        } else {
            self.lines_of.insert(index, emitted);
        }
        (line_top - cy).max(0.0)
    }

    /// 块容器（自身文本/行内子盒与块级子盒混排）里各匿名行内块的最大内容宽：
    /// 连续的行内级条目（文本段或 inline 级元素）按块级元素切段，逐段求 max-content 宽后取最大。
    /// 没有内联条目（无文本段也无 inline 级元素）时返回 None（调用方退回 textMetrics）。
    pub(super) fn anonymous_inline_max_width(&self, index: usize, containing_width: f32, font_size: f32) -> Option<f32> {
        let entries = self.inline_of(index);
        if entries.is_empty() {
            return None;
        }
        let mut widest = 0.0f32;
        let mut saw_inline_entry = false;
        let mut run_full = 0.0f32;
        let mut run_entries = 0usize;
        let mut run_single_text: Option<f32> = None;
        let flush_run = |widest: &mut f32, run_full: &mut f32, run_entries: &mut usize, run_single_text: &mut Option<f32>| {
            if *run_entries > 0 {
                let width = run_single_text.take().unwrap_or(*run_full);
                *widest = widest.max(width.max(0.0));
            }
            *run_full = 0.0;
            *run_entries = 0;
            *run_single_text = None;
        };
        for entry in entries {
            match entry {
                InlineEntry::Text { width, trim_width, .. } => {
                    saw_inline_entry = true;
                    let trimmed = trim_width.unwrap_or(*width).max(0.0);
                    if run_entries == 0 {
                        run_single_text = Some(trimmed);
                    } else {
                        run_single_text = None;
                    }
                    run_full += width.max(0.0);
                    run_entries += 1;
                }
                InlineEntry::Element { path } => {
                    let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                    let kid_style = self.style_of(kid);
                    if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } {
                        continue;
                    }
                    if if crate::layout::WASM_BODY6_FAST { !kid_style.is_inline_display() } else { !self.is_inline_display(kid) } {
                        flush_run(&mut widest, &mut run_full, &mut run_entries, &mut run_single_text);
                        continue;
                    }
                    saw_inline_entry = true;
                    let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                    let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                    let kid_width = self.intrinsic_width(kid, containing_width, kid_font)
                        + self.intrinsic_chrome(kid, containing_width, kid_font)
                        + kid_margin.horizontal();
                    run_full += kid_width.max(0.0);
                    run_entries += 1;
                    run_single_text = None;
                }
            }
        }
        flush_run(&mut widest, &mut run_full, &mut run_entries, &mut run_single_text);
        if saw_inline_entry { Some(widest.max(0.0)) } else { None }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_valign_fast_matches_slow_semantics() {
        for raw in ["baseline", "middle", "top", "text-top", "bottom", "text-bottom", "sub", "super"] {
            let fast = canonical_valign(raw, true);
            let slow = canonical_valign(raw, false);
            assert_eq!(valign_text(&fast, true), valign_text(&slow, false), "{raw}");
            if raw == "baseline" { assert!(fast.is_empty(), "baseline sentinel must not allocate"); }
            else { assert_eq!(fast, raw); }
        }
    }

    #[test]
    fn valign_kind_dispatch_matches_text_semantics() {
        for raw in ["baseline", "middle", "top", "text-top", "bottom", "text-bottom", "sub", "super"] {
            let slow = valign_kind_of(valign_text(&canonical_valign(raw, false), false));
            let fast = valign_kind_of(raw);
            assert_eq!(fast, slow, "{raw}");
        }
        assert_eq!(valign_kind_of("baseline"), VALIGN_BASELINE);
        assert_eq!(valign_kind_of("middle"), VALIGN_MIDDLE);
        assert_eq!(valign_kind_of("top"), VALIGN_TOP);
        assert_eq!(valign_kind_of("text-bottom"), VALIGN_BOTTOM);
        assert_eq!(valign_kind_of("super"), VALIGN_BASELINE);
    }

    #[test]
    fn whitespace_and_break_fast_match_text_semantics() {
        let mut chars: Vec<char> = Vec::new();
        for code in 0u32..=0x7F {
            chars.push(char::from_u32(code).unwrap());
        }
        for ch in super::text::NO_BREAK_BEFORE.chars().chain(super::text::NO_BREAK_AFTER.chars()) {
            chars.push(ch);
        }
        for ch in [
            '\u{0085}', '\u{00A0}', '\u{1680}', '\u{2000}', '\u{2003}', '\u{200B}',
            '\u{2028}', '\u{2029}', '\u{202F}', '\u{205F}', '\u{3000}', '\u{2E80}',
            '\u{3008}', '\u{303F}', '\u{3040}', '\u{30FF}', '\u{9FFF}', '\u{AC00}',
            '\u{D7AF}', '\u{F900}', '\u{FAFF}', '\u{FE30}', '\u{FE4F}', '\u{FF00}',
            '\u{FFEF}', '\u{1F600}',
        ] {
            chars.push(ch);
        }
        chars.sort_unstable();
        chars.dedup();
        for &ch in &chars {
            assert_eq!(char_is_whitespace_fast(ch), ch.is_whitespace(), "ws {:#x}", ch as u32);
            assert_eq!(is_cjk_fast(ch), super::text::is_cjk(ch), "cjk {:#x}", ch as u32);
            assert_eq!(no_break_before_fast(ch), super::text::NO_BREAK_BEFORE.contains(ch), "nbb {:#x}", ch as u32);
            assert_eq!(no_break_after_fast(ch), super::text::NO_BREAK_AFTER.contains(ch), "nba {:#x}", ch as u32);
        }
        for &a in &chars {
            for &b in &chars {
                assert_eq!(can_break_between_fast(a, b), can_break_between(a, b), "pair {:#x} {:#x}", a as u32, b as u32);
            }
        }
        for a in 0u8..=0x7F {
            for b in 0u8..=0x7F {
                assert_eq!(ascii_can_break_between_fast(a, b), can_break_between_fast(a as char, b as char), "ascii {:#x} {:#x}", a, b);
            }
        }
        for code in 0u32..=0xFFFF {
            let Some(ch) = char::from_u32(code) else { continue; };
            assert_eq!(char_is_whitespace_fast(ch), ch.is_whitespace(), "bmp ws {:#x}", code);
            assert_eq!(is_cjk_fast(ch), super::text::is_cjk(ch), "bmp cjk {:#x}", code);
            assert_eq!(no_break_before_fast(ch), super::text::NO_BREAK_BEFORE.contains(ch), "bmp nbb {:#x}", code);
            assert_eq!(no_break_after_fast(ch), super::text::NO_BREAK_AFTER.contains(ch), "bmp nba {:#x}", code);
        }
    }
}
