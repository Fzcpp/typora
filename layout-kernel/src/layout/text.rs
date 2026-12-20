use super::*;
use super::inline::InlineItem;


/// CJK 与全角标点：这些字符之间可以逐字断行。
pub(super) fn is_cjk(ch: char) -> bool {
    matches!(ch as u32,
        0x2E80..=0x9FFF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
        | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFFEF | 0x3000..=0x303F)
}

/// 不能出现在行首的字符（避头点）。
pub(super) const NO_BREAK_BEFORE: &str = "。、，．：；！？）］｝〉》」』】〕…‥％‰℃,.:;!?)]}%";
/// 不能出现在行尾的字符（避尾点）。
pub(super) const NO_BREAK_AFTER: &str = "（［｛〈《「『【〔([{";

/// 两个字符之间能不能断开。拉丁整词不断、CJK 逐字可断、标点遵守避头尾。
pub(super) fn can_break_between(prev: char, cur: char) -> bool {
    if prev.is_whitespace() || cur.is_whitespace() { return true; }
    if NO_BREAK_BEFORE.contains(cur) || NO_BREAK_AFTER.contains(prev) { return false; }
    if prev == '-' || prev == '/' { return true; }
    is_cjk(prev) || is_cjk(cur)
}
/// 把一段字符区间做成一个行内单元。
pub(super) fn push_unit(
    items: &mut Vec<InlineItem>,
    template: &InlineItem,
    run: usize,
    offset: usize,
    start: usize,
    end: usize,
    width: f32,
    first_width: f32,
    space: bool,
    strut: f32,
) {
    let mut unit = template.clone();
    unit.run = Some(run);
    unit.start = offset + start;
    unit.end = offset + end;
    unit.width = width;
    if let Some(first) = unit.first.as_mut() {
        first.width = first_width;
    }
    unit.space = space;
    unit.is_space = space;
    // 纯空白段没有墨迹，但它的行内盒照样参与行盒增长：按 line-height（strut）算。
    // 按字身 content area 算的话，font-size:96px / line-height:.84 的标题行盒会从
    // 80.64 涨到 108.3——真实页面里 h1 与 span 之间的换行缩进就是一个纯空白段。
    if space {
        // A space inside a text run is still part of that run's inline box. Using
        // the container strut here made whitespace carry the parent's half-leading
        // instead of the run's (normal line-height mixed-size rows grew 3px).
        unit.line_metrics = Some((unit.ascent, unit.descent));
        if let Some(first) = unit.first.as_mut() {
            first.line_metrics = Some((first.ascent, first.descent));
        }
    }
    items.push(unit);
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    /// strut 行盒：优先用平台给的字体度量（ascent/descent 或 normal 行高），
    /// 没有再退回 font*1.2 的估计。
    pub(super) fn strut_of(&self, index: usize, font: f32) -> (f32, f32) {
        if crate::layout::WASM_BODY5_FAST {
            let style = self.style_of(index);
            let font_size = self.font_size_for(style, font);
            let line_height = self.line_height_with_style(index, style, font_size);
            return self.strut_of_for_style(index, style, line_height, style.line_height_kind());
        }
        let font_size = self.font_size_of(index, font);
        let line_height = self.line_height_of(index, font_size);
        let raw = self.raw(index, "lineHeight");
        // CSS line-height:normal resolves its strut from the element's primary
        // font. Content fallback metrics (CJK on a Latin stack) must grow only
        // the lines that use them, not every line of the block.
        if matches!(self.style_of(index).line_height_kind(), LineHeightKind::Normal) {
            if let Some(metrics) = self.nodes.font_metrics(index) {
                if let Some(natural) = metrics.primary_normal_line_height.filter(|value| *value > 0.0) {
                    let ascent = metrics.primary_line_ascent.unwrap_or(metrics.ascent);
                    if ascent > 0.0 {
                        return (ascent, natural - ascent);
                    }
                }
            }
        }
        let (ascent, descent) = match self.nodes.font_metrics(index) {
            // 平台量过基线偏移：上沿用实测值，盒高仍是容器的 line-height。
            // 试过改回半行距公式：行盒判定 55 → 50、盒 61 → 59，所以实测整体更准。
            // 它在少数样本上偏低（transform-units 96px 字号差 6.8px、13px 差 1px），另记。
            Some(metrics) if metrics.line_ascent > 0.0 => {
                (metrics.line_ascent, line_height - metrics.line_ascent)
            }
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
        // 下沿不夹到 0：line-height 小于字身时它是负的，夹了行盒就会高出来。
        (ascent.max(0.0), descent)
    }

    fn line_height_with_style(&self, index: usize, style_value: &CompiledStyle, font_size: f32) -> f32 {
        match style_value.line_height_kind() {
            LineHeightKind::Normal => {
                if let Some(metrics) = self.nodes.font_metrics(index) {
                    if let Some(natural) = metrics.normal_line_height {
                        if natural > 0.0 { return natural; }
                    }
                }
                font_size * 1.2
            }
            LineHeightKind::Factor(factor) => factor * font_size,
            LineHeightKind::Absolute(value) => value,
            LineHeightKind::Dynamic => {
                let value = style_value.resolved_px("lineHeight", font_size * 1.2, font_size);
                if value > 0.0 { value } else { font_size * 1.2 }
            }
        }
    }

    pub(super) fn line_height_of_for_style(&self, index: usize, style_value: &CompiledStyle, font_size: f32) -> f32 {
        if crate::layout::WASM_BODY5_FAST {
            self.line_height_with_style(index, style_value, font_size)
        } else {
            self.line_height_of(index, font_size)
        }
    }

    pub(super) fn strut_of_for_style(&self, index: usize, style_value: &CompiledStyle, line_height: f32, kind: LineHeightKind) -> (f32, f32) {
        let raw = if crate::layout::WASM_BODY6_FAST { "" } else { style_value.raw("lineHeight") };
        if matches!(kind, LineHeightKind::Normal) {
            if let Some(metrics) = self.nodes.font_metrics(index) {
                if let Some(natural) = metrics.primary_normal_line_height.filter(|value| *value > 0.0) {
                    let ascent = metrics.primary_line_ascent.unwrap_or(metrics.ascent);
                    if ascent > 0.0 {
                        return (ascent, natural - ascent);
                    }
                }
            }
        }
        let (ascent, descent) = match self.nodes.font_metrics(index) {
            Some(metrics) if metrics.line_ascent > 0.0 => {
                (metrics.line_ascent, line_height - metrics.line_ascent)
            }
            Some(metrics) if metrics.strut_ascent > 0.0 || metrics.ascent > 0.0 || metrics.descent > 0.0 => {
                let base_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                let natural = metrics.normal_line_height.unwrap_or(base_ascent + metrics.descent);
                let line_box = if crate::layout::WASM_BODY6_FAST {
                    let raw = style_value.raw("lineHeight");
                    if raw == "normal" || raw.is_empty() { natural } else { line_height }
                } else if raw == "normal" || raw.is_empty() { natural } else { line_height };
                let half = (line_box - natural) / 2.0;
                (half + base_ascent, half + (natural - base_ascent).max(0.0))
            }
            _ => (line_height * 0.8, line_height * 0.2),
        };
        (ascent.max(0.0), descent)
    }


    /// 首行行盒：按节点的 ::first-line 样式与字体度量算 (line-height, 上沿, 下沿)。
    /// 无首行样式时返回 None，首行沿用基础 strut。
    pub(super) fn first_line_strut(&self, index: usize, fallback_font: f32) -> Option<(f32, f32, f32)> {
        let first_style_index = self.nodes.first_line_style_index(index)?;
        let first_style = &self.styles[first_style_index];
        let font_size = first_style.resolved_px("fontSize", 16.0, fallback_font);
        let raw = first_style.raw("lineHeight");
        let kind = line_height_kind(raw);
        let normal = matches!(kind, LineHeightKind::Normal);
        let metrics = self.nodes.first_line_font_metrics(index);
        let mut line_height = match kind {
            LineHeightKind::Normal => metrics
                .and_then(|m| m.normal_line_height)
                .filter(|value| *value > 0.0)
                .unwrap_or(font_size * 1.2),
            LineHeightKind::Factor(factor) => factor * font_size,
            LineHeightKind::Absolute(value) => value,
            LineHeightKind::Dynamic => {
                let value = first_style.resolved_px("lineHeight", font_size * 1.2, font_size);
                if value > 0.0 { value } else { font_size * 1.2 }
            }
        };
        let mut measured_ascent: Option<f32> = None;
        if normal {
            if let Some(metrics) = metrics {
                if let Some(natural) = metrics.primary_normal_line_height.filter(|value| *value > 0.0) {
                    line_height = natural;
                    let ascent = metrics.primary_line_ascent.unwrap_or(metrics.ascent);
                    if ascent > 0.0 { measured_ascent = Some(ascent); }
                }
            }
        }
        let ascent = if let Some(ascent) = measured_ascent {
            ascent
        } else if let Some(metrics) = metrics {
            if metrics.line_ascent > 0.0 {
                metrics.line_ascent
            } else if metrics.strut_ascent > 0.0 || metrics.ascent > 0.0 || metrics.descent > 0.0 {
                let base_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                let natural = metrics.normal_line_height.unwrap_or(base_ascent + metrics.descent);
                let line_box = if raw == "normal" || raw.is_empty() { natural } else { line_height };
                let half = (line_box - natural) / 2.0;
                half + base_ascent
            } else {
                line_height * 0.8
            }
        } else {
            line_height * 0.8
        };
        let ascent = ascent.max(0.0);
        Some((line_height, ascent, line_height - ascent))
    }


    pub(super) fn line_height_of(&self, index: usize, font: f32) -> f32 {
        if crate::layout::WASM_BODY5_FAST {
            let style = self.style_of(index);
            let font_size = self.font_size_for(style, font);
            return self.line_height_with_style(index, style, font_size);
        }
        let font_size = self.font_size_of(index, font);
        // line-height: normal 用平台量到的自然行高（DOM 探针版，CJK 回退字体才对）；
        // 退回 font*1.2 会让行内盒半行距多算 2px（line-height-normal 的 p[5]/span）。
        match self.style_of(index).line_height_kind() {
            LineHeightKind::Normal => {
                if let Some(metrics) = self.nodes.font_metrics(index) {
                    if let Some(natural) = metrics.normal_line_height {
                        if natural > 0.0 { return natural; }
                    }
                }
                font_size * 1.2
            }
            // 无单位 line-height 是**倍数**（`font: 14px/1.5` → 21px）。
            LineHeightKind::Factor(factor) => factor * font_size,
            LineHeightKind::Absolute(value) => value,
            LineHeightKind::Dynamic => {
                let value = self.resolved_px_key(index, "lineHeight", font_size * 1.2, font_size);
                if value > 0.0 { value } else { font_size * 1.2 }
            }
        }
    }
}
