use super::*;
use super::intrinsic::text_min_content_width;
use super::inline::{can_break_between_fast, char_is_whitespace_fast};
use super::text::can_break_between;

/// flex 对齐关键字分类（fast 路径避免每 item 分配 String）。
const FLEX_ALIGN_OTHER: u8 = 0;
const FLEX_ALIGN_STRETCH: u8 = 1;
const FLEX_ALIGN_BASELINE: u8 = 2;
const FLEX_ALIGN_CENTER: u8 = 3;
const FLEX_ALIGN_FLEX_END: u8 = 4;
const FLEX_ALIGN_END: u8 = 5;

#[inline]
fn flex_align_kind_of(align: &str) -> u8 {
    match align {
        "stretch" => FLEX_ALIGN_STRETCH,
        "baseline" => FLEX_ALIGN_BASELINE,
        "center" => FLEX_ALIGN_CENTER,
        "flex-end" => FLEX_ALIGN_FLEX_END,
        "end" => FLEX_ALIGN_END,
        _ => FLEX_ALIGN_OTHER,
    }
}

#[inline]
fn flex_align_is_stretch(align: &str, align_kind: u8) -> bool {
    if crate::layout::INLINE_BOX_FLEX_FAST { align_kind == FLEX_ALIGN_STRETCH } else { align == "stretch" }
}

#[inline]
fn flex_align_is_baseline(align: &str, align_kind: u8) -> bool {
    if crate::layout::INLINE_BOX_FLEX_FAST { align_kind == FLEX_ALIGN_BASELINE } else { align == "baseline" }
}

/// 把一段非换行匿名文本单元并入 units（空白折叠/可断点/词拼接语义与原实现一致）。
#[inline]
#[allow(clippy::too_many_arguments)]
fn push_anon_unit(
    units: &mut Vec<AnonUnit>,
    prev_kept: &mut Option<char>,
    text_offset: usize,
    start_local: usize,
    end_local: usize,
    ch: char,
    advance: f32,
    space: bool,
) {
    let breakable = match *prev_kept {
        Some(previous) => if crate::layout::WASM_BODY3_FAST { can_break_between_fast(previous, ch) } else { can_break_between(previous, ch) },
        None => false,
    };
    let abs_start = text_offset + start_local;
    let abs_end = text_offset + end_local;
    let last_is_word = units.last().map(|unit| !unit.space && !unit.force_break).unwrap_or(false);
    if space {
        if last_is_word {
            units.push(AnonUnit { start: abs_start, end: abs_end, width: advance, space: true, force_break: false });
        }
    } else if let Some(last) = units.last_mut() {
        if last.space || last.force_break || breakable {
            units.push(AnonUnit { start: abs_start, end: abs_end, width: advance, space: false, force_break: false });
        } else {
            last.end = abs_end;
            last.width += advance;
        }
    } else {
        units.push(AnonUnit { start: abs_start, end: abs_end, width: advance, space: false, force_break: false });
    }
    *prev_kept = Some(ch);
}


/// flex 匿名文本 item 的文本源：trim 后的字符区间、行高与首基线偏移。
#[derive(Clone, Copy)]
struct AnonText<'a> {
    text_offset: usize,
    trim_start: usize,
    trim_end: usize,
    /// 绝对字符偏移（相对 node.text），首尾空白已裁。
    start: usize,
    end: usize,
    /// trim 后的自然宽度（未收缩时的匿名 item 主轴宽）。
    max_content: f32,
    base_ascent: f32,
    line_height: f32,
    text: Option<&'a str>,
    advances: Option<&'a [f32]>,
}

#[derive(Clone, Copy)]
struct AnonLine {
    start: usize,
    end: usize,
    width: f32,
}

#[derive(Clone, Copy)]
struct AnonUnit {
    start: usize,
    end: usize,
    width: f32,
    space: bool,
    force_break: bool,
}

/// 把匿名 flex 文本 item 的字符区间按可用宽折成若干行（与行内断行同一套断点规则：
/// 拉丁整词不断、CJK 逐字可断、空白折叠；nowrap/pre 不折）。单行时宽度沿用 item.main。
fn wrap_anon_lines(anon: &AnonText, max_width: f32, nowrap: bool, preserve: bool) -> Vec<AnonLine> {
    let single = AnonLine { start: anon.start, end: anon.end, width: max_width.max(0.0) };
    if nowrap {
        return vec![single];
    }
    let (Some(text), Some(advances)) = (anon.text, anon.advances) else {
        return vec![single];
    };
    if anon.trim_end <= anon.trim_start || text.is_empty() || advances.is_empty() {
        return Vec::new();
    }
    let mut units: Vec<AnonUnit> = if crate::layout::WASM_BODY2_FAST {
        Vec::with_capacity((anon.trim_end.saturating_sub(anon.trim_start)).min(32).max(1))
    } else {
        Vec::new()
    };
    let mut prev_kept: Option<char> = None;
    if crate::layout::INLINE_BOX_FLEX_FAST {
        let mut iter = text
            .chars()
            .enumerate()
            .skip(anon.trim_start)
            .take_while(|&(idx, _)| idx < anon.trim_end)
            .peekable();
        while let Some((i, ch)) = iter.next() {
            if ch == '\r' {
                continue;
            }
            let advance = advances.get(i).copied().unwrap_or(0.0).max(0.0);
            let start_local = i;
            let space = if crate::layout::WASM_BODY3_FAST { char_is_whitespace_fast(ch) } else { ch.is_whitespace() };
            if preserve && ch == '\n' {
                units.push(AnonUnit {
                    start: anon.text_offset + start_local,
                    end: anon.text_offset + start_local,
                    width: 0.0,
                    space: false,
                    force_break: true,
                });
                prev_kept = None;
                continue;
            }
            let mut end_local = i + 1;
            if space && !preserve {
                while let Some(&(next_idx, next)) = iter.peek() {
                    let next_space = if crate::layout::WASM_BODY3_FAST { char_is_whitespace_fast(next) } else { next.is_whitespace() };
                    if !next_space || next == '\r' {
                        break;
                    }
                    iter.next();
                    end_local = next_idx + 1;
                }
            }
            push_anon_unit(&mut units, &mut prev_kept, anon.text_offset, start_local, end_local, ch, advance, space);
        }
    } else {
        let chars: Vec<char> = text.chars().collect();
        if chars.is_empty() {
            return Vec::new();
        }
        let mut i = anon.trim_start;
        while i < anon.trim_end {
            let ch = chars.get(i).copied().unwrap_or(' ');
            if ch == '\r' {
                i += 1;
                continue;
            }
            let advance = advances.get(i).copied().unwrap_or(0.0).max(0.0);
            let start_local = i;
            let space = ch.is_whitespace();
            if preserve && ch == '\n' {
                units.push(AnonUnit {
                    start: anon.text_offset + start_local,
                    end: anon.text_offset + start_local,
                    width: 0.0,
                    space: false,
                    force_break: true,
                });
                prev_kept = None;
                i += 1;
                continue;
            }
            let mut end_local = i + 1;
            if space && !preserve {
                while end_local < anon.trim_end {
                    let next = chars.get(end_local).copied().unwrap_or(' ');
                    if !next.is_whitespace() || next == '\r' {
                        break;
                    }
                    end_local += 1;
                }
            }
            i = end_local;
            push_anon_unit(&mut units, &mut prev_kept, anon.text_offset, start_local, end_local, ch, advance, space);
        }
    }
    let limit = max_width.max(0.0);
    let mut lines: Vec<AnonLine> = if crate::layout::WASM_BODY2_FAST { Vec::with_capacity(2) } else { Vec::new() };
    let mut current: Vec<AnonUnit> = if crate::layout::WASM_BODY2_FAST { Vec::with_capacity(8) } else { Vec::new() };
    let mut used = 0.0f32;
    fn flush(current: &mut Vec<AnonUnit>, used: &mut f32, lines: &mut Vec<AnonLine>) {
        while current.last().map(|unit| unit.space).unwrap_or(false) {
            if let Some(removed) = current.pop() {
                *used -= removed.width;
            }
        }
        if let (Some(first), Some(last)) = (current.first(), current.last()) {
            if last.end > first.start {
                lines.push(AnonLine { start: first.start, end: last.end, width: (*used).max(0.0) });
            }
        }
        current.clear();
        *used = 0.0;
    }
    for unit in units {
        if unit.force_break {
            flush(&mut current, &mut used, &mut lines);
            continue;
        }
        if unit.space {
            if current.is_empty() {
                continue;
            }
            current.push(unit);
            used += unit.width;
            continue;
        }
        if !current.is_empty() && used + unit.width > limit + 0.05 {
            flush(&mut current, &mut used, &mut lines);
        }
        current.push(unit);
        used += unit.width;
    }
    flush(&mut current, &mut used, &mut lines);
    if lines.is_empty() { vec![single] } else { lines }
}

/// 主轴内容 min-content 宽：flex 自动最小尺寸的 content size suggestion。
/// 固定宽子盒按 border-box 外宽计入；块容器取各在流子盒最大贡献；文字取整段宽（保守上界）。
/// 保留 PAT-156 overflow 口径；新 auto_min 用 intrinsic::min_content_width 的精确口径。
#[allow(dead_code)]
pub(super) fn flex_content_min_width<'a, S: LayoutSource<'a>>(engine: &Engine<'a, S>, index: usize, containing_width: f32, font: f32) -> f32 {
    let font_size = engine.font_size_of(index, font);
    let mut widest = 0.0f32;
    if !engine.nodes.text(index).trim().is_empty() {
        if let Some(metrics) = engine.nodes.text_metrics(index) {
            widest = widest.max(metrics.width);
        }
        if let Some(entries) = engine.nodes.inline(index) {
            let mut inline_w = 0.0f32;
            for entry in entries {
                if let InlineEntry::Text { width, trim_width, .. } = entry {
                    inline_w += trim_width.unwrap_or(*width).max(0.0);
                }
            }
            widest = widest.max(inline_w);
        }
    }
    for kid in engine.kids_of(index).iter().copied() {
        if engine.is_display_none(kid) || engine.is_out_of_flow(kid) { continue; }
        let kid_style = engine.style_of(kid);
        let kid_font = engine.font_size_of(kid, font_size);
        let kid_margin = engine.margin_edges(kid, &kid_style, containing_width, kid_font);
        let kid_padding = engine.padding_edges(kid, &kid_style, containing_width, kid_font);
        let kid_border = engine.border_edges(kid, &kid_style, containing_width, kid_font);
        let chrome = kid_padding.horizontal() + kid_border.horizontal();
        let border_box = kid_style.is_border_box();
        let outer = match engine.length_key(kid, "width", containing_width, kid_font) {
            Some(value) => if border_box { value.max(0.0) } else { value.max(0.0) + chrome },
            None => {
                let inner = if engine.is_flex_container(kid) || engine.is_grid_container(kid) {
                    engine.intrinsic_width(kid, containing_width, kid_font)
                } else {
                    flex_content_min_width(engine, kid, containing_width, kid_font)
                };
                inner + chrome
            }
        };
        widest = widest.max(outer + kid_margin.horizontal());
    }
    widest
}

#[inline]
fn flex_min_main_with_style(style_value: &CompiledStyle, row_axis: bool, chrome_main: f32, basis: f32, font: f32, auto_min: f32) -> f32 {
    let border_box = style_value.is_border_box();
    let (min_key, _) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
    let shrink = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_main).max(0.0) } else { px });
    shrink(style_value.length_key(min_key, basis, font)).unwrap_or(auto_min)
}

/// flex item 主轴的有效最小值：显式 min-width/min-height 优先，缺省（auto）回落到自动最小值。
pub(super) fn flex_min_main<'a, S: LayoutSource<'a>>(engine: &Engine<'a, S>, index: usize, row_axis: bool, chrome_main: f32, basis: f32, font: f32, auto_min: f32) -> f32 {
    if crate::layout::WASM_BODY3_FAST {
        flex_min_main_with_style(engine.style_of(index), row_axis, chrome_main, basis, font, auto_min)
    } else {
        let border_box = engine.style_of(index).is_border_box();
        let (min_key, _) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
        let shrink = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_main).max(0.0) } else { px });
        shrink(engine.length_key(index, min_key, basis, font)).unwrap_or(auto_min)
    }
}

/// flex item 的主轴尺寸按 min/max 夹一遍（box-sizing 语义与 layout_box 一致：
/// border-box 时 min/max 含 padding+border）。
pub(super) fn clamp_main_size<'a, S: LayoutSource<'a>>(engine: &Engine<'a, S>, index: usize, row_axis: bool, chrome_main: f32, basis: f32, font: f32, main: f32, auto_min: f32) -> f32 {
    let border_box = engine.style_of(index).is_border_box();
    let (_, max_key) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
    let shrink = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_main).max(0.0) } else { px });
    let min = Some(flex_min_main(engine, index, row_axis, chrome_main, basis, font, auto_min));
    let max = shrink(engine.length_key(index, max_key, basis, font));
    clamp_to(main, min, max)
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    /// 首行基线绝对 y：优先本盒行盒；无行盒时沿在流子盒找第一个可用基线
    /// （空的块级首子盒要跳过，继续找后续有文字/嵌套 flex 的子盒）。
    fn first_line_baseline_abs(&self, index: usize) -> Option<f32> {
        let record = self.out.get(index).and_then(|slot| slot.as_ref())?;
        if let Some(line) = record.lines.first() {
            return Some(line.baseline);
        }
        for kid in self.kids_of(index).iter().copied() {
            if crate::layout::WASM_BODY6_FAST {
                let kid_style = self.style_of(kid);
                if kid_style.is_display_none() || kid_style.is_out_of_flow() { continue; }
            } else if self.is_display_none(kid) || self.is_out_of_flow(kid) { continue; }
            if let Some(baseline) = self.first_line_baseline_abs(kid) {
                return Some(baseline);
            }
        }
        None
    }

    /// 子项首基线到边框盒顶的距离；无可用基线返回 None（调用方按外框底合成）。
    fn flex_item_baseline_from_border_top(&self, index: usize) -> Option<f32> {
        let record = self.out.get(index).and_then(|slot| slot.as_ref())?;
        Some((self.first_line_baseline_abs(index)? - record.rect[1]).max(0.0))
    }

    /// flex：主轴分配（basis → grow/shrink）、交叉轴对齐（含 stretch）、wrap、gap、order。
    /// 返回用掉的内容高度。
    pub(super) fn flex_layout(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
        height_definite: bool,
    ) -> f32 {
        let container_style = self.style_of(index);
        let font_size = if crate::layout::WASM_BODY2_FAST { self.font_size_for(container_style, font) } else { self.font_size_of(index, font) };
        let direction = container_style.keyword("flexDirection", "row");
        let row_axis = direction.starts_with("row");
        // CSS Flexbox main axis direction: -reverse flips main-start/main-end; row axis also flips with direction:rtl.
        // (column main axis is the block axis and is not flipped by direction.)
        let direction_reverse = matches!(direction, "row-reverse" | "column-reverse");
        // 注意 "nowrap" 里也含 "wrap"，不能用 contains 判。
        let wrap_value = container_style.keyword("flexWrap", "nowrap");
        let wrap = wrap_value == "wrap" || wrap_value == "wrap-reverse";
        // Chrome 会把 flex-end 序列化成 flow-end（对齐关键字走的是 box-alignment 词表），统一归一化。
        let mut justify = container_style.keyword("justifyContent", "normal");
        let mut safe_center = false;
        if justify == "normal" || justify == "flow-start" { justify = "flex-start"; }
        if justify == "flow-end" { justify = "flex-end"; }
        // Box Alignment: default center is unsafe (symmetric overflow); only safe center falls back to start.
        if justify == "safe center" { justify = "center"; safe_center = true; }
        if justify == "unsafe center" { justify = "center"; }
        // align-items: normal 才算 stretch；flex-start 的计算值是 flow-start，
        // 它**不是** stretch（写成 stretch 会让 column 容器的子项全部填满宽度）。
        let mut align_items = container_style.keyword("alignItems", "normal");
        if align_items.is_empty() || align_items == "normal" { align_items = "stretch"; }
        if align_items == "flow-start" { align_items = "flex-start"; }
        if align_items == "flow-end" { align_items = "flex-end"; }
        let column_gap = if crate::layout::WASM_BODY6_FAST { container_style.column_gap_len(0.0, font_size).unwrap_or(0.0) } else if crate::layout::WASM_BODY2_FAST { container_style.length_key("columnGap", 0.0, font_size).unwrap_or(0.0) } else { self.resolved_px_key(index, "columnGap", 0.0, font_size) };
        let row_gap = if crate::layout::WASM_BODY6_FAST { container_style.row_gap_len(0.0, font_size).unwrap_or(0.0) } else if crate::layout::WASM_BODY2_FAST { container_style.length_key("rowGap", 0.0, font_size).unwrap_or(0.0) } else { self.resolved_px_key(index, "rowGap", 0.0, font_size) };
        let gap_main = if row_axis { column_gap } else { row_gap };
        let gap_cross = if row_axis { row_gap } else { column_gap };
        let main_extent = if row_axis { cw } else { ch };
        let main_definite = if crate::layout::FLEX_END_OVERFLOW_COLLAPSE_FIX && row_axis {
            true
        } else {
            main_extent > 0.0
        };
        let cross_extent = if row_axis { ch } else { cw };
        let (anon_preserve, anon_nowrap) = if crate::layout::WASM_BODY2_FAST {
            container_style.white_space_flags()
        } else {
            let white_space = self.keyword(index, "whiteSpace", "normal");
            (white_space.contains("pre"), white_space.contains("nowrap") || white_space == "pre")
        };
        let rtl = if crate::layout::WASM_BODY2_FAST { container_style.is_rtl() } else { self.keyword(index, "direction", "ltr") == "rtl" };
        let main_axis_reverse = direction_reverse ^ (row_axis && rtl);
        let text_align_kind: u8 = if crate::layout::INLINE_BOX_FLEX_FAST {
            container_style.text_align_kind()
        } else {
            match self.keyword(index, "textAlign", "start") {
                "start" => if rtl { 1 } else { 0 },
                "end" => if rtl { 0 } else { 1 },
                "-webkit-center" => 2,
                other => match other {
                    "center" => 2,
                    "right" | "end" => 1,
                    _ => 0,
                },
            }
        };

        struct Item<'a> {
            node: Option<usize>,
            grow: f32,
            shrink: f32,
            main: f32,
            /// CSS Flexbox §4.5 自动最小主轴尺寸（内容盒；overflow 非 visible 时为 0）。
            auto_min: f32,
            /// 主轴来自 auto（进分配前未定，由量内容得到）。
            auto_main: bool,
            /// WasmBody4：构造时按主轴解析的 min/max/size，避免 clamps 循环重复查样式。
            min_css: Option<f32>,
            max_css: Option<f32>,
            max_grow: Option<f32>,
            size_css: Option<f32>,
            main_lead: f32,
            main_trail: f32,
            cross_lead: f32,
            cross_trail: f32,
            cross_css: Option<f32>,
            align: String,
            align_kind: u8,
            chrome_main: f32,
            /// 交叉轴上的内边距 + 边框：行高与对齐按**边框盒**算，强制尺寸按内容盒传。
            chrome_cross: f32,
            /// 主轴 margin:auto：CSS Flexbox §9.5，先于 justify-content 吸收剩余空间。
            margin_auto_lead: bool,
            margin_auto_trail: bool,
            /// 交叉轴 margin:auto：CSS Flexbox §9.5，优先于 align-self（居中/靠端由 auto 外边距吸收）。
            margin_auto_cross_lead: bool,
            margin_auto_cross_trail: bool,
            /// 匿名文字 item：文本来源与折行结果（要回填行盒给绘制端）。
            span: Option<AnonText<'a>>,
            anon_lines: Vec<AnonLine>,
            /// 列向匿名项 fit-content 宽（交叉轴自然宽）。
            anon_width: f32,
        }

        // 条目顺序：inline 序列（文本段 + 元素）优先，没有就退回子元素。
        // 文本段是 flex 的「匿名 item」：宽度用裁掉首尾空白的那个，可收缩并在主轴宽内折行。
        struct Raw<'a> {
            order: f32,
            node: Option<usize>,
            width: f32,
            cross: Option<f32>,
            auto_min: f32,
            span: Option<AnonText<'a>>,
        }
        let entries = self.inline_of(index);
        let raw_cap = if crate::layout::INLINE_BOX_FLEX_FAST {
            if !entries.is_empty() { entries.len() } else { self.nodes.children(index).len() }
        } else { 0 };
        let mut raw: Vec<Raw> = if raw_cap > 0 { Vec::with_capacity(raw_cap) } else { Vec::new() };
        let mut cached_line_box: Option<f32> = None;
        if !entries.is_empty() {
            for entry in entries {
                match entry {
                    InlineEntry::Text { width, ascent, descent, trim_width, normal_line_height, strut_ascent, text, text_offset, advances, natural_line_height, line_ascent, .. } => {
                        let text_w = trim_width.unwrap_or(*width);
                        // 匿名 item 的行盒高按**容器**的 line-height（文本就是容器的内容）：
                        // 拿字身自然高会让 line-height:1 的 26px 字算出 31 的行盒、基线整体下沉。
                        let line_box = if crate::layout::WASM_BODY3_FAST {
                            match cached_line_box {
                                Some(value) => value,
                                None => {
                                    let value = self.line_height_of(index, font_size);
                                    cached_line_box = Some(value);
                                    value
                                }
                            }
                        } else {
                            self.line_height_of(index, font_size)
                        };
                        let _ = normal_line_height;
                        let offset = (*text_offset).unwrap_or(0);
                        let count = text.as_deref().map(|value| value.chars().count())
                            .or_else(|| advances.as_ref().map(|list| list.len()))
                            .unwrap_or(0);
                        // 基线在匿名 item 的行盒里要算上半行距：
                        // 行盒高 = line-box，字身自然高 = natural，半行距 = (line-box − natural) / 2。
                        let natural = natural_line_height.unwrap_or(*ascent + *descent);
                        let half = (line_box - natural) / 2.0;
                        // 实测基线偏移优先（平台按实际 line-height 量的上沿）。
                        let base = if *line_ascent > 0.0 { *line_ascent } else { half + if *strut_ascent > 0.0 { *strut_ascent } else { *ascent } };
                        // 匿名 flex item 的首尾空白被裁掉（width 用的是 trimWidth），行盒的字符
                        // 区间也要一起裁，否则回填出来的行文本带着前后换行与空格。
                        let text_ref = text.as_deref();
                        let advances_ref = advances.as_deref();
                        let mut trimmed_start = 0usize;
                        let mut trimmed_end = count;
                        if crate::layout::INLINE_BOX_FLEX_FAST {
                            if let Some(value) = text_ref {
                                if crate::layout::WASM_BODY6_FAST {
                                    let total = count;
                                    let leading = if value.chars().next().map(|ch| ch.is_whitespace()).unwrap_or(false) {
                                        value.chars().take_while(|ch| ch.is_whitespace()).count()
                                    } else { 0 };
                                    let trailing = if value.chars().next_back().map(|ch| ch.is_whitespace()).unwrap_or(false) {
                                        value.chars().rev().take_while(|ch| ch.is_whitespace()).count()
                                    } else { 0 };
                                    trimmed_start = leading.min(total);
                                    trimmed_end = (total - trailing).max(trimmed_start);
                                } else {
                                    let total = value.chars().count();
                                    let leading = value.chars().take_while(|ch| ch.is_whitespace()).count();
                                    let trailing = value.chars().rev().take_while(|ch| ch.is_whitespace()).count();
                                    trimmed_start = leading.min(total);
                                    trimmed_end = (total - trailing).max(trimmed_start);
                                }
                            }
                        } else if let Some(value) = text_ref {
                            let chars: Vec<char> = value.chars().collect();
                            while trimmed_start < chars.len() && chars[trimmed_start].is_whitespace() { trimmed_start += 1; }
                            while trimmed_end > trimmed_start && chars[trimmed_end - 1].is_whitespace() { trimmed_end -= 1; }
                        }
                        let text_auto_min = text_min_content_width(*width, *trim_width, text_ref, advances_ref, anon_nowrap, anon_preserve);
                        let anon = AnonText {
                            text_offset: offset,
                            trim_start: trimmed_start,
                            trim_end: trimmed_end,
                            start: offset + trimmed_start,
                            end: offset + trimmed_end,
                            max_content: text_w,
                            base_ascent: base,
                            line_height: line_box,
                            text: text_ref,
                            advances: advances_ref,
                        };
                        raw.push(Raw {
                            order: 0.0,
                            node: None,
                            width: text_w,
                            cross: Some(line_box),
                            auto_min: text_auto_min,
                            span: Some(anon),
                        });
                    }
                    InlineEntry::Element { path } => {
                        let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                        if crate::layout::WASM_BODY2_FAST {
                            let kid_style = self.style_of(kid);
                            if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                                continue;
                            }
                            let order = if crate::layout::WASM_BODY6_FAST { kid_style.order_len(0.0, font_size).unwrap_or(0.0) } else { kid_style.length_key("order", 0.0, font_size).unwrap_or(0.0) };
                            raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None, auto_min: 0.0, span: None });
                        } else {
                            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                                continue;
                            }
                            let order = self.resolved_px_key(kid, "order", 0.0, font_size);
                            raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None, auto_min: 0.0, span: None });
                        }
                    }
                }
            }
        } else {
            for kid in self.kids_of(index).iter().copied() {
                if crate::layout::WASM_BODY2_FAST {
                    let kid_style = self.style_of(kid);
                    if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                        continue;
                    }
                    let order = if crate::layout::WASM_BODY6_FAST { kid_style.order_len(0.0, font_size).unwrap_or(0.0) } else { kid_style.length_key("order", 0.0, font_size).unwrap_or(0.0) };
                    raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None, auto_min: 0.0, span: None });
                } else {
                    if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                        continue;
                    }
                    let order = self.resolved_px_key(kid, "order", 0.0, font_size);
                    raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None, auto_min: 0.0, span: None });
                }
            }
        }
        if crate::layout::WASM_BODY2_FAST {
            if raw.len() > 1 && !raw.iter().all(|entry| entry.order == raw[0].order) {
                raw.sort_by(|left, right| left.order.partial_cmp(&right.order).unwrap_or(std::cmp::Ordering::Equal));
            }
        } else {
            raw.sort_by(|left, right| left.order.partial_cmp(&right.order).unwrap_or(std::cmp::Ordering::Equal));
        }

        let raw_len = raw.len();
        let mut items: Vec<Item<'a>> = if crate::layout::INLINE_BOX_FLEX_FAST && raw_len > 0 { Vec::with_capacity(raw_len) } else { Vec::new() };
        for entry in raw {
            let kid = match entry.node {
                None => {
                    // 被裁成零宽的匿名文本（纯空白）在 flex 里不占位，否则会白吃一个 gap。
                    if entry.width <= 0.01 {
                        continue;
                    }
                    let span = entry.span;
                    let (main, cross_css, auto_min, anon_lines) = if row_axis {
                        // 行向匿名 item：主轴宽取 trim 宽，可收缩并在该宽内折行。
                        (entry.width, entry.cross, entry.auto_min, Vec::new())
                    } else if let Some(anon) = span {
                        // 列向匿名 item：主轴是文字折行后的内容高，交叉轴宽按 fit-content/stretch。
                        let stretch = align_items == "stretch";
                        let avail_w = if stretch { cw } else { anon.max_content.min(cw) };
                        let lines = wrap_anon_lines(&anon, avail_w, anon_nowrap, anon_preserve);
                        let height = lines.len().max(1) as f32 * anon.line_height;
                        let cross = if stretch { None } else { Some(anon.max_content.min(cw)) };
                        (height, cross, height, lines)
                    } else {
                        (entry.width, entry.cross, entry.auto_min, Vec::new())
                    };
                    let anon_width = span.map(|anon| anon.max_content.min(cw)).unwrap_or(0.0);
                    items.push(Item {
                        node: None,
                        grow: 0.0,
                        shrink: 1.0,
                        main,
                        auto_min,
                        auto_main: false,
                        min_css: None,
                        max_css: None,
                        max_grow: None,
                        size_css: None,
                        main_lead: 0.0,
                        main_trail: 0.0,
                        margin_auto_lead: false,
                        margin_auto_trail: false,
                        margin_auto_cross_lead: false,
                        margin_auto_cross_trail: false,
                        cross_lead: 0.0,
                        cross_trail: 0.0,
                        cross_css,
                        align: if crate::layout::INLINE_BOX_FLEX_FAST { String::new() } else { align_items.to_string() },
                        align_kind: flex_align_kind_of(align_items),
                        chrome_main: 0.0,
                        chrome_cross: 0.0,
                        span,
                        anon_lines,
                        anon_width,
                    });
                    continue;
                }
                Some(value) => value,
            };
            let kid_style = self.style_of(kid);
            let kid_font = if crate::layout::WASM_BODY2_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
            let kid_ch = if crate::layout::WASM_BODY2_FAST { kid_style.ch_width() } else { self.ch_width(kid) };
            let kid_margin = self.margin_edges(kid, &kid_style, cw, kid_font);
            // margin:auto 在主轴上要先于 justify-content 吸收剩余空间（CSS Flexbox §9.5），
            // 不能靠 layout_box 里那条**块级**居中规则——那是按整行宽减自身宽算的，
            // 会把 .progress-note 推到行外 122px。
            let auto_left = kid_style.margin_left_auto();
            let auto_right = kid_style.margin_right_auto();
            let auto_top = kid_style.margin_top_auto();
            let auto_bottom = kid_style.margin_bottom_auto();
            let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
            let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
            let grow = if crate::layout::WASM_BODY6_FAST { kid_style.flex_grow_len(0.0, kid_font).unwrap_or(0.0) } else if crate::layout::WASM_BODY2_FAST { kid_style.length_key("flexGrow", 0.0, kid_font).unwrap_or(0.0) } else { self.resolved_px_key(kid, "flexGrow", 0.0, kid_font) };
            // 缺省 flex-shrink 是 CSS 初值 1（resolved_px_key 的 1.0 只是百分比 basis，
            // 属性缺省时会落到 unwrap_or(0.0)，定宽 flex 子项因此不收缩）。
            let shrink = if crate::layout::WASM_BODY6_FAST { kid_style.flex_shrink_len(1.0, kid_font).unwrap_or(1.0) } else if crate::layout::WASM_BODY2_FAST { kid_style.length_key("flexShrink", 1.0, kid_font).unwrap_or(1.0) } else { self.length_key(kid, "flexShrink", 1.0, kid_font).unwrap_or(1.0) };
            let basis_raw = if crate::layout::WASM_BODY5_FAST && main_extent > 0.0 {
                ""
            } else if crate::layout::WASM_BODY2_FAST {
                kid_style.raw("flexBasis")
            } else {
                self.raw(kid, "flexBasis")
            };
            let basis = if main_extent > 0.0 {
                if crate::layout::WASM_BODY6_FAST {
                    kid_style.flex_basis_len(main_extent, kid_font)
                } else if crate::layout::WASM_BODY5_FAST {
                    kid_style.length_key("flexBasis", main_extent, kid_font)
                } else {
                    style::resolved(&basis_raw, main_extent, kid_font, kid_ch)
                }
            } else {
                style::length(&basis_raw)
            };
            let size_css = if row_axis {
                if crate::layout::WASM_BODY6_FAST { kid_style.width_len(cw, kid_font) } else if crate::layout::WASM_BODY2_FAST { kid_style.length_key("width", cw, kid_font) } else { self.length_key(kid, "width", cw, kid_font) }
            } else if crate::layout::WASM_BODY6_FAST {
                kid_style.height_len(if ch > 0.0 { ch } else { 0.0 }, kid_font)
            } else if crate::layout::WASM_BODY2_FAST {
                kid_style.length_key("height", if ch > 0.0 { ch } else { 0.0 }, kid_font)
            } else {
                self.length_key(kid, "height", if ch > 0.0 { ch } else { 0.0 }, kid_font)
            };
            let cross_key = if row_axis { "height" } else { "width" };
            let cross_basis = if cross_extent > 0.0 { cross_extent } else { cw };
            let cross_raw = if crate::layout::WASM_BODY5_FAST {
                ""
            } else if crate::layout::WASM_BODY2_FAST {
                kid_style.raw(cross_key)
            } else {
                self.raw(kid, cross_key)
            };
            let border_box_early = if crate::layout::WASM_BODY3_FAST { Some(kid_style.is_border_box()) } else { None };
            let mut cross_css = if crate::layout::WASM_BODY6_FAST {
                if row_axis { kid_style.height_len(cross_basis, kid_font) } else { kid_style.width_len(cross_basis, kid_font) }
            } else if crate::layout::WASM_BODY5_FAST {
                kid_style.length_key(cross_key, cross_basis, kid_font)
            } else if cross_raw.trim() == "auto" {
                None
            } else {
                style::resolved(&cross_raw, cross_basis, kid_font, kid_ch)
            };
            if let Some(value) = cross_css {
                if border_box_early.unwrap_or_else(|| kid_style.is_border_box()) {
                    let chrome_cross = if row_axis {
                        kid_padding.vertical() + kid_border.vertical()
                    } else {
                        kid_padding.horizontal() + kid_border.horizontal()
                    };
                    cross_css = Some((value - chrome_cross).max(0.0));
                }
            }
            let mut align = if crate::layout::WASM_BODY2_FAST { kid_style.keyword("alignSelf", "auto") } else { self.keyword(kid, "alignSelf", "auto") };
            if align == "flow-end" { align = "flex-end"; }
            if align == "flow-start" { align = "flex-start"; }
            if align == "auto" || align == "normal" { align = align_items; }
            let border_box = border_box_early.unwrap_or_else(|| kid_style.is_border_box());
            let chrome_main = if row_axis {
                kid_padding.horizontal() + kid_border.horizontal()
            } else {
                kid_padding.vertical() + kid_border.vertical()
            };
            let chrome_cross = if row_axis {
                kid_padding.vertical() + kid_border.vertical()
            } else {
                kid_padding.horizontal() + kid_border.horizontal()
            };
            let main_basis = if row_axis { cw } else { ch };
            let (min_axis_key, max_axis_key) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
            let (min_css_early, max_css_early, max_grow_early) = if crate::layout::WASM_BODY4_FAST {
                let shrink_main = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_main).max(0.0) } else { px });
                let min_val = shrink_main(if crate::layout::WASM_BODY6_FAST {
                    if row_axis { kid_style.min_width_len(main_basis, kid_font) } else { kid_style.min_height_len(main_basis, kid_font) }
                } else {
                    kid_style.length_key(min_axis_key, main_basis, kid_font)
                });
                let max_val = shrink_main(if crate::layout::WASM_BODY6_FAST {
                    if row_axis { kid_style.max_width_len(main_basis, kid_font) } else { kid_style.max_height_len(main_basis, kid_font) }
                } else {
                    kid_style.length_key(max_axis_key, main_basis, kid_font)
                });
                let max_grow = max_val.map(|px| if border_box { px } else { px.max(0.0) });
                (min_val, max_val, max_grow)
            } else {
                (None, None, None)
            };
            let mut main = basis.or(size_css).unwrap_or(-1.0);
            let auto_main = main < 0.0;
            if main >= 0.0 && border_box {
                main = (main - chrome_main).max(0.0);
            }
            // CSS Flexbox §4.5 自动最小主轴尺寸：
            // - 主轴 overflow 非 visible（hidden/clip/auto/scroll）→ 0，可被压到 min-content 以下（PAT-156 ①②③）；
            // - overflow visible 且有确定主轴尺寸 → min(specified size, content min-content)，
            //   360 溢出的子块把 min-content 顶到 360、再被 width:320 夹回 320，于是拒收缩。
            let mut auto_min = 0.0f32;
            if row_axis {
                let overflow_visible = kid_style.overflow_visible_axis(true);
                let explicit_min = if crate::layout::WASM_BODY4_FAST {
                    min_css_early.is_some()
                } else {
                    crate::layout::WASM_BODY3_FAST && kid_style.length_key("minWidth", cw, kid_font).is_some()
                };
                if overflow_visible && !explicit_min {
                    let mut content_min = self.min_content_width(kid, cw, kid_font);
                    if crate::layout::WASM_BODY4_FAST {
                        if let Some(max_content) = max_grow_early {
                            content_min = content_min.min(max_content);
                        }
                    } else {
                        let max_width = if crate::layout::WASM_BODY2_FAST { kid_style.length_key("maxWidth", cw, kid_font) } else { self.length_key(kid, "maxWidth", cw, kid_font) };
                        if let Some(max_css) = max_width {
                            let max_content = if border_box { (max_css - chrome_main).max(0.0) } else { max_css.max(0.0) };
                            content_min = content_min.min(max_content);
                        }
                    }
                    auto_min = match size_css {
                        Some(spec_css) => {
                            let spec_content = if border_box { (spec_css - chrome_main).max(0.0) } else { spec_css.max(0.0) };
                            spec_content.min(content_min).max(0.0)
                        }
                        None => content_min.max(0.0),
                    };
                }
            }
            items.push(Item {
                node: Some(kid),
                grow,
                shrink,
                main,
                auto_min,
                auto_main,
                min_css: min_css_early,
                max_css: max_css_early,
                max_grow: max_grow_early,
                size_css,
                main_lead: if row_axis { kid_margin.left } else { kid_margin.top },
                main_trail: if row_axis { kid_margin.right } else { kid_margin.bottom },
                cross_lead: if row_axis { kid_margin.top } else { kid_margin.left },
                cross_trail: if row_axis { kid_margin.bottom } else { kid_margin.right },
                cross_css,
                align: if crate::layout::INLINE_BOX_FLEX_FAST { String::new() } else { align.to_string() },
                align_kind: flex_align_kind_of(align),
                chrome_main,
                chrome_cross,
                margin_auto_lead: if row_axis { auto_left } else { auto_top },
                margin_auto_trail: if row_axis { auto_right } else { auto_bottom },
                margin_auto_cross_lead: if row_axis { auto_top } else { auto_left },
                margin_auto_cross_trail: if row_axis { auto_bottom } else { auto_right },
                span: None,
                anon_lines: Vec::new(),
                anon_width: 0.0,
            });
        }

        // 主轴 auto：量一次内容尺寸（row 用宽度，column 用高度）。
        for slot in 0..items.len() {
            if items[slot].main >= 0.0 {
                continue;
            }
            let kid = match items[slot].node { Some(value) => value, None => continue };
            if row_axis {
                // 主轴 auto 的 flex item 是 fit-content：max-content 夹到可用主轴宽。
                // 拿容器宽去排一遍会得到「填满容器」的宽度，一排按钮就全被撑开。
                let max_content = self.intrinsic_width(kid, main_extent.max(0.0), font_size);
                items[slot].main = if main_extent > 0.0 { max_content.min(main_extent) } else { max_content };
            } else {
                // 主轴是高度：按内容量一遍（含子盒堆叠与换行）。
                let laid = self.layout_box_measure(kid, 0.0, 0.0, cw, ch, font_size, base, None, &[]);
                items[slot].main = (laid.content[3]).max(0.0);
            }
        }

        // 列向 flex 自动最小主轴尺寸（CSS Flexbox §4.5 content size suggestion）：
        // 主轴是高度，内容建议 = 给定交叉宽下按 auto 高量出的内容高；主轴 overflow 非 visible → 0。
        // 显式 height 按 min(specified size suggestion, content size suggestion)，再按 max-height 夹取。
        if !row_axis {
            for slot in 0..items.len() {
                let kid = match items[slot].node { Some(value) => value, None => continue };
                if crate::layout::WASM_BODY4_FAST && items[slot].min_css.is_some() {
                    items[slot].auto_min = 0.0;
                    continue;
                }
                let kid_style = self.style_of(kid);
                let kid_font = if crate::layout::WASM_BODY2_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                if !crate::layout::WASM_BODY4_FAST && crate::layout::WASM_BODY3_FAST && kid_style.length_key("minHeight", ch, kid_font).is_some() {
                    items[slot].auto_min = 0.0;
                    continue;
                }
                let overflow_visible = kid_style.overflow_visible_axis(false);
                if !overflow_visible {
                    items[slot].auto_min = 0.0;
                    continue;
                }
                let chrome_main = if crate::layout::WASM_BODY3_FAST {
                    items[slot].chrome_main
                } else {
                    let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
                    let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
                    kid_padding.vertical() + kid_border.vertical()
                };
                let border_box = kid_style.is_border_box();
                let height_basis = if ch > 0.0 { ch } else { 0.0 };
                let height_css = if crate::layout::WASM_BODY4_FAST {
                    items[slot].size_css
                } else if crate::layout::WASM_BODY2_FAST {
                    kid_style.length_key("height", height_basis, kid_font)
                } else {
                    self.length_key(kid, "height", height_basis, kid_font)
                };
                let cross_css = items[slot].cross_css;
                let cross_auto = items[slot].margin_auto_cross_lead || items[slot].margin_auto_cross_trail;
                let stretch_width = flex_align_is_stretch(&items[slot].align, items[slot].align_kind) && cross_css.is_none() && !cross_auto;
                let mut forced_width = cross_css;
                if !stretch_width && forced_width.is_none() {
                    let fit = self.intrinsic_width(kid, cw, kid_font);
                    let avail = (cw - items[slot].cross_lead - items[slot].cross_trail - items[slot].chrome_cross).max(0.0);
                    forced_width = Some(fit.min(avail).max(0.0));
                }
                let mut content_min = if items[slot].auto_main && stretch_width && forced_width.is_none() {
                    // auto 高已在 fill 宽下量过，直接复用，避免重复探测。
                    items[slot].main.max(0.0)
                } else {
                    self.min_content_height(kid, cw, ch, kid_font, forced_width)
                };
                let max_height = if crate::layout::WASM_BODY2_FAST { kid_style.length_key("maxHeight", height_basis, kid_font) } else { self.length_key(kid, "maxHeight", height_basis, kid_font) };
                if let Some(max_css) = max_height {
                    let max_content = if border_box { (max_css - chrome_main).max(0.0) } else { max_css.max(0.0) };
                    content_min = content_min.min(max_content);
                }
                items[slot].auto_min = match height_css {
                    Some(spec_css) => {
                        let spec_content = if border_box { (spec_css - chrome_main).max(0.0) } else { spec_css.max(0.0) };
                        spec_content.min(content_min).max(0.0)
                    }
                    None => content_min.max(0.0),
                };
            }
        }

        // min/max 主轴尺寸：分配剩余空间之前先夹一遍，否则 free space 与 justify-content
        // 的起点都按「未夹」的尺寸算，落位时盒子被 min-width 撑开就会挤掉后面的兄弟
        // （button-center 的第二个按钮因此左移 13px）。
        // 例外：grow>0 的项按 CSS Flexbox §9.7 以 flex base size 计自由空间，min 违例在
        // 分配后处理（post-clamp）；否则 flex-basis:0% 的按钮会先用 auto_min 当基宽，free
        // space 被低估（boxhead 390 的 #start-btn 宽 221 vs 原版 190）。
        for slot in 0..items.len() {
            let kid = match items[slot].node { Some(value) => value, None => continue };
            if crate::layout::WASM_BODY4_FAST {
                if items[slot].grow > 0.0 {
                    items[slot].main = clamp_to(items[slot].main, None, items[slot].max_grow);
                } else {
                    let min = Some(items[slot].min_css.unwrap_or(items[slot].auto_min));
                    items[slot].main = clamp_to(items[slot].main, min, items[slot].max_css);
                }
                continue;
            }
            let kid_style = self.style_of(kid);
            let kid_font = if crate::layout::WASM_BODY2_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
            let chrome_main = if crate::layout::WASM_BODY3_FAST {
                items[slot].chrome_main
            } else {
                let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
                let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
                if row_axis {
                    kid_padding.horizontal() + kid_border.horizontal()
                } else {
                    kid_padding.vertical() + kid_border.vertical()
                }
            };
            let basis = if row_axis { cw } else { ch };
            if items[slot].grow > 0.0 {
                let border_box = kid_style.is_border_box();
                let (_, max_key) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
                let max_raw = if crate::layout::WASM_BODY2_FAST { kid_style.length_key(max_key, basis, kid_font) } else { self.length_key(kid, max_key, basis, kid_font) };
                let max = max_raw
                    .map(|px| if border_box { (px - chrome_main).max(0.0) } else { px.max(0.0) });
                items[slot].main = clamp_to(items[slot].main, None, max);
            } else if crate::layout::WASM_BODY3_FAST {
                let border_box = kid_style.is_border_box();
                let (min_key, max_key) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
                let shrink = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_main).max(0.0) } else { px });
                let min = Some(shrink(kid_style.length_key(min_key, basis, kid_font)).unwrap_or(items[slot].auto_min));
                let max = shrink(kid_style.length_key(max_key, basis, kid_font));
                items[slot].main = clamp_to(items[slot].main, min, max);
            } else {
                items[slot].main = clamp_main_size(self, kid, row_axis, chrome_main, basis, kid_font, items[slot].main, items[slot].auto_min);
            }
        }

        // 分行。
        let limit = if main_definite { main_extent } else { f32::INFINITY };
        let mut lines: Vec<Vec<usize>> = if crate::layout::INLINE_BOX_FLEX_FAST {
            Vec::with_capacity(if wrap { 2 } else { 1 })
        } else {
            Vec::new()
        };
        let mut current: Vec<usize> = if crate::layout::INLINE_BOX_FLEX_FAST && items.len() > 0 {
            Vec::with_capacity(items.len())
        } else {
            Vec::new()
        };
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
        let mut shrink_frozen: Vec<bool> = Vec::new();
        let mut shrink_violations: Vec<(usize, f32)> = Vec::new();
        for line in &lines {
            let mut total = 0.0f32;
            for slot in line {
                total += items[*slot].main + items[*slot].main_lead + items[*slot].main_trail + items[*slot].chrome_main;
            }
            if line.len() > 1 { total += gap_main * (line.len() as f32 - 1.0); }
            // 主轴尺寸未定（容器 auto 高/宽、main_extent=0）时没有剩余空间可分：
            // 拿无穷大当 limit 会把 flex:1 子项撑成 Inf 并污染出 NaN（弹窗 sheet 塌陷实测）。
            let free = if main_definite { limit - total } else { 0.0 };
            let grow_sum: f32 = line.iter().map(|slot| items[*slot].grow).sum();
            if free > 0.01 && grow_sum > 0.0 {
                for slot in line {
                    let share = items[*slot].grow / grow_sum;
                    items[*slot].main += free * share;
                }
            } else if free < -0.01 {
                // CSS Flexbox §9.7：先按 flex-shrink×主轴尺寸分摊负空间；撞到 min（含自动
                // 最小尺寸）的项冻结在该 min，剩余负空间在其它可收缩项间重新分配（PAT-156）。
                let mut frozen = if crate::layout::WASM_BODY2_FAST {
                    shrink_frozen.clear();
                    shrink_frozen.resize(items.len(), false);
                    std::mem::take(&mut shrink_frozen)
                } else {
                    vec![false; items.len()]
                };
                for slot in line {
                    if items[*slot].shrink <= 0.0 { frozen[*slot] = true; }
                }
                loop {
                    let mut total_now = 0.0f32;
                    for slot in line {
                        total_now += items[*slot].main + items[*slot].main_lead + items[*slot].main_trail + items[*slot].chrome_main;
                    }
                    if line.len() > 1 { total_now += gap_main * (line.len() as f32 - 1.0); }
                    let free_now = if main_definite { limit - total_now } else { 0.0 };
                    if free_now >= -0.01 { break; }
                    let mut shrink_sum = 0.0f32;
                    for slot in line {
                        if !frozen[*slot] { shrink_sum += items[*slot].shrink * items[*slot].main; }
                    }
                    if shrink_sum <= 0.0 { break; }
                    let mut violations: Vec<(usize, f32)> = if crate::layout::WASM_BODY2_FAST {
                        shrink_violations.clear();
                        std::mem::take(&mut shrink_violations)
                    } else {
                        Vec::new()
                    };
                    for slot in line {
                        if frozen[*slot] { continue; }
                        let weight = items[*slot].shrink * items[*slot].main;
                        let tentative = items[*slot].main - (-free_now) * weight / shrink_sum;
                        let min_main = match items[*slot].node {
                            Some(kid) => {
                                if crate::layout::WASM_BODY4_FAST {
                                    items[*slot].min_css.unwrap_or(items[*slot].auto_min)
                                } else {
                                    let basis = if row_axis { cw } else { ch };
                                    if crate::layout::WASM_BODY3_FAST {
                                        let kid_style = self.style_of(kid);
                                        let kid_font = self.font_size_for(kid_style, font_size);
                                        flex_min_main_with_style(kid_style, row_axis, items[*slot].chrome_main, basis, kid_font, items[*slot].auto_min)
                                    } else {
                                        let kid_font = self.font_size_of(kid, font_size);
                                        flex_min_main(self, kid, row_axis, items[*slot].chrome_main, basis, kid_font, items[*slot].auto_min)
                                    }
                                }
                            }
                            // 匿名文本 item 没有 CSS min-*：自动最小值就是文本 min-content 宽/内容高。
                            None => items[*slot].auto_min,
                        };
                        if tentative < min_main - 0.001 {
                            violations.push((*slot, min_main));
                        }
                    }
                    if !violations.is_empty() {
                        for index in 0..violations.len() {
                            let (slot, min_main) = violations[index];
                            items[slot].main = min_main.max(0.0);
                            frozen[slot] = true;
                        }
                        if crate::layout::WASM_BODY2_FAST { shrink_violations = violations; }
                        continue;
                    }
                    if crate::layout::WASM_BODY2_FAST { shrink_violations = violations; }
                    for slot in line {
                        if frozen[*slot] { continue; }
                        let weight = items[*slot].shrink * items[*slot].main;
                        items[*slot].main = (items[*slot].main - (-free_now) * weight / shrink_sum).max(0.0);
                    }
                    break;
                }
                if crate::layout::WASM_BODY2_FAST { shrink_frozen = frozen; }
            }
        }

        // 分配完再夹一次：min/max 是硬约束，grow 出来的尺寸也不能越过 max-width。
        for slot in 0..items.len() {
            let kid = match items[slot].node { Some(value) => value, None => continue };
            if crate::layout::WASM_BODY4_FAST {
                let min = Some(items[slot].min_css.unwrap_or(items[slot].auto_min));
                items[slot].main = clamp_to(items[slot].main, min, items[slot].max_css);
                continue;
            }
            let kid_style = self.style_of(kid);
            let kid_font = if crate::layout::WASM_BODY2_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
            let chrome_main = if crate::layout::WASM_BODY3_FAST {
                items[slot].chrome_main
            } else {
                let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
                let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
                if row_axis {
                    kid_padding.horizontal() + kid_border.horizontal()
                } else {
                    kid_padding.vertical() + kid_border.vertical()
                }
            };
            let basis = if row_axis { cw } else { ch };
            if crate::layout::WASM_BODY3_FAST {
                let border_box = kid_style.is_border_box();
                let (min_key, max_key) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
                let shrink = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_main).max(0.0) } else { px });
                let min = Some(shrink(kid_style.length_key(min_key, basis, kid_font)).unwrap_or(items[slot].auto_min));
                let max = shrink(kid_style.length_key(max_key, basis, kid_font));
                items[slot].main = clamp_to(items[slot].main, min, max);
            } else {
                items[slot].main = clamp_main_size(self, kid, row_axis, chrome_main, basis, kid_font, items[slot].main, items[slot].auto_min);
            }
        }

        // 行向匿名文本 item 在主轴上最终定宽后折行：多行时交叉轴自然高 = 行数 × line-height。
        if row_axis {
            for slot in 0..items.len() {
                if items[slot].node.is_some() { continue; }
                let Some(anon) = items[slot].span else { continue };
                let lines = wrap_anon_lines(&anon, items[slot].main.max(0.0), anon_nowrap, anon_preserve);
                let height = lines.len().max(1) as f32 * anon.line_height;
                items[slot].anon_lines = lines;
                items[slot].cross_css = Some(height);
            }
        }

        // 交叉轴游标：row 从 cy 往下排，column 从 cx 往右排（多行时换的是这一轴）。
        let mut flex_lines: Vec<LineBox> = if crate::layout::WASM_BODY2_FAST { Vec::with_capacity(2) } else { Vec::new() };
        let mut cursor_cross = if row_axis { cy } else { cx };
        let cross_start = cursor_cross;
        let mut natural_scratch: Vec<f32> = if crate::layout::WASM_BODY2_FAST { vec![0.0; items.len()] } else { Vec::new() };
        let mut baselines_scratch: Vec<f32> = if crate::layout::WASM_BODY2_FAST { vec![0.0; items.len()] } else { Vec::new() };
        for (line_index, line) in lines.iter().enumerate() {
            // 交叉轴自然尺寸：有显式值用它，否则按已定主轴尺寸量一次内容。
            // natural 按 item 下标存（line 里存的是全局 slot，不能拿局部序当索引）。
            let mut natural: Vec<f32> = if crate::layout::WASM_BODY2_FAST {
                std::mem::take(&mut natural_scratch)
            } else {
                vec![0.0; items.len()]
            };
            // 行向 baseline item 的 ascent_outer（从交叉轴起点外边距边到首基线）。
            let mut baselines: Vec<f32> = if crate::layout::WASM_BODY2_FAST {
                std::mem::take(&mut baselines_scratch)
            } else {
                vec![0.0; items.len()]
            };
            for slot in line {
                let item = &items[*slot];
                let value = match item.cross_css {
                    Some(size) => size,
                    None => match item.node {
                        Some(kid) => {
                            if row_axis {
                                // 交叉轴是高度：主轴宽度定下来后量内容高。
                                let laid = self.layout_box_measure(kid, 0.0, 0.0, cw, ch, font_size, base, Some((item.main, None)), &[]);
                                laid.content[3]
                            } else {
                                // 交叉轴是宽度：非 stretch 时取 fit-content，不是填满容器。
                                let max_content = self.intrinsic_width(kid, cw, font_size);
                                let laid = self.layout_box_measure(kid, 0.0, 0.0, cw, ch, font_size, base, Some((max_content, Some(item.main))), &[]);
                                laid.content[2]
                            }
                        }
                        None => if row_axis { 0.0 } else { item.anon_width },
                    },
                };
                // 行高与对齐按边框盒：content 尺寸 + 交叉轴 chrome。
                let outer_cross = value + item.cross_lead + item.cross_trail + item.chrome_cross;
                natural[*slot] = outer_cross;
                if row_axis && flex_align_is_baseline(&item.align, item.align_kind) {
                    // 无可用基线时按**边框盒底**合成：ascent 到外边距盒顶 = margin-top + 边框盒高，
                    // 剩余 cross_trail（margin-bottom）落到 descent（Chrome 实测空项/clip 包底）。
                    let synth_ascent = outer_cross - item.cross_trail;
                    let ascent = if let Some(kid) = item.node {
                        if item.cross_css.is_some() {
                            // 交叉尺寸显式给出时自然测量分支没有 layout_box，补量一次取首基线。
                            let content_h = item.cross_css.unwrap_or(value);
                            self.layout_box_measure(kid, 0.0, 0.0, cw, ch, font_size, base, Some((item.main, Some(content_h))), &[]);
                        }
                        self.flex_item_baseline_from_border_top(kid)
                            .map(|base_ascent| item.cross_lead + base_ascent)
                            .unwrap_or(synth_ascent)
                    } else if let Some(anon) = item.span {
                        item.cross_lead + anon.base_ascent
                    } else {
                        synth_ascent
                    };
                    baselines[*slot] = ascent.clamp(0.0, outer_cross.max(0.0));
                }
            }
            // 单行容器（nowrap）且交叉轴尺寸确定：flex line 交叉尺寸就是容器的内交叉尺寸
            // （CSS Flexbox §9.4）；不能再被子项 max-content 自然宽顶大，否则 stretch 子项会
            // 撑出容器并横向溢出（PAT-09：列 flex 卡片里的 p/btn 宽 364 > 卡片内容宽 259）。
            // row flex 的高度可能是 min-height 预置的下限而非确定 height：此时取
            // max(下限, 子项自然高)，否则按钮内容行盒 22.5 会被夹成 22、少 0.5px（PAT-09-B）。
            let natural_max = line.iter().fold(0.0f32, |acc, slot| acc.max(natural[*slot]));
            let mut has_baseline = false;
            let (mut baseline_ascent, mut baseline_descent) = (0.0f32, 0.0f32);
            if row_axis {
                for slot in line {
                    let item = &items[*slot];
                    if !flex_align_is_baseline(&item.align, item.align_kind) { continue; }
                    has_baseline = true;
                    let ascent = baselines[*slot];
                    let descent = (natural[*slot] - ascent).max(0.0);
                    baseline_ascent = baseline_ascent.max(ascent);
                    baseline_descent = baseline_descent.max(descent);
                }
            }
            let baseline_cross = baseline_ascent + baseline_descent;
            let cross_definite = if row_axis { height_definite } else { true };
            let line_cross = if !wrap && cross_extent > 0.0 {
                if cross_definite { cross_extent } else { cross_extent.max(natural_max).max(baseline_cross) }
            } else {
                natural_max.max(baseline_cross)
            };

            let count = line.len();
            let mut main_used = 0.0f32;
            for slot in line {
                main_used += items[*slot].main + items[*slot].main_lead + items[*slot].main_trail + items[*slot].chrome_main;
            }
            let gaps = if count > 1 { gap_main * (count as f32 - 1.0) } else { 0.0 };
            // 同上：主轴未定时没有剩余空间，justify 按 0 剩余排布（防 Inf/NaN 污染起点）。
            let rest_raw = limit - main_used - gaps;
            let rest = if main_definite {
                if crate::layout::FLEX_END_OVERFLOW_COLLAPSE_FIX && matches!(justify, "flex-end" | "end" | "right") {
                    rest_raw
                } else if justify == "center" && !safe_center {
                    rest_raw
                } else {
                    rest_raw.max(0.0)
                }
            } else {
                0.0
            };
            // CSS Flexbox §9.5：这一行的 auto 外边距先平分剩余空间，剩下的才交给 justify-content。
            // 打砖块/水果忍者的 .progress-note（margin-left:auto）就是这条。
            let mut auto_units = 0usize;
            for slot in line {
                if items[*slot].margin_auto_lead { auto_units += 1; }
                if items[*slot].margin_auto_trail { auto_units += 1; }
            }
            let rest = if auto_units > 0 && rest > 0.01 {
                let each = rest / auto_units as f32;
                for slot in line {
                    if items[*slot].margin_auto_lead { items[*slot].main_lead = each; }
                    if items[*slot].margin_auto_trail { items[*slot].main_trail = each; }
                }
                0.0
            } else {
                rest
            };
            let (mut start, mut between) = (0.0f32, 0.0f32);
            match justify {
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
                // cross_used 是**内容**尺寸（forced 传的是内容盒）。
                // 交叉轴 auto margin 优先于 align-self（CSS Flexbox §9.5）：有 auto 时
                // align 不再拉伸/居中/靠端，剩余交叉空间全归 auto 外边距（双 auto 居中，
                // 单 auto 把项推向对端）。.modal-card::before 的 margin:0 auto 2px 靠这条居中。
                let cross_auto_lead = item.margin_auto_cross_lead;
                let cross_auto_trail = item.margin_auto_cross_trail;
                let cross_auto = cross_auto_lead || cross_auto_trail;
                let outer_cross = line_cross - item.cross_lead - item.cross_trail - item.chrome_cross;
                let mut cross_used = if flex_align_is_stretch(&item.align, item.align_kind) && item.cross_css.is_none() && !cross_auto {
                    outer_cross.max(0.0)
                } else if !row_axis && !wrap && item.cross_css.is_none() && !cross_auto && cross_extent > 0.0 {
                    // PM-HUD-1（#211）：列向 nowrap width:auto 非 stretch 交叉宽取 fit-content 而非纯 max-content。
                    // fit-content = min(max-content, max(min-content, avail))，再夹显式 min-width/max-width（内容盒口径）。
                    let natural_c = (natural[*slot] - item.cross_lead - item.cross_trail - item.chrome_cross).max(0.0);
                    let avail_c = outer_cross.max(0.0);
                    match item.node {
                        Some(kid) => {
                            let kid_style = self.style_of(kid);
                            let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                            let border_box = kid_style.is_border_box();
                            let to_cw = |px: f32| if border_box { (px - item.chrome_cross).max(0.0) } else { px.max(0.0) };
                            let mc_c = self.min_content_width(kid, cw, kid_font);
                            let min_w_c = (if crate::layout::WASM_BODY6_FAST { kid_style.min_width_len(cw, kid_font) } else { self.length_key(kid, "minWidth", cw, kid_font) }).map(to_cw).unwrap_or(0.0);
                            let max_w_c = (if crate::layout::WASM_BODY6_FAST { kid_style.max_width_len(cw, kid_font) } else { self.length_key(kid, "maxWidth", cw, kid_font) }).map(to_cw);
                            let fit_c = natural_c.min(avail_c.max(mc_c)).max(min_w_c).max(0.0);
                            let clamped = match max_w_c { Some(mw) => fit_c.min(mw.max(0.0)), None => fit_c };
                            // 交叉 auto margin 已排除；cross_offset 非 auto 分支用 line_cross - outer 支持 flex-end 负偏移。
                            clamped
                        }
                        None => natural_c.min(avail_c),
                    }
                } else {
                    (natural[*slot] - item.cross_lead - item.cross_trail - item.chrome_cross).max(0.0)
                };
                // 交叉轴 min/max 尺寸约束（CSS Flexbox §4.5/§9.4）：stretch 目标或自然/显式交叉尺寸
                // 在传入 layout_box 前按内容盒口径钳制（border-box 先扣自身 padding+border）。
                // 无 min/max 时三个分支完全不变；stretch 无 auto margin 被 max 截断后 cross_offset 对 stretch 仍为 0（贴 cross-start），
                // 非 stretch 偏移按钳后 outer 重算，cross auto margin 继续按钳后尺寸吸收剩余空间。
                if let Some(kid) = item.node {
                    let kid_style = self.style_of(kid);
                    let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                    let border_box = kid_style.is_border_box();
                    let to_cw = |px: f32| if border_box { (px - item.chrome_cross).max(0.0) } else { px.max(0.0) };
                    let basis = if row_axis { ch } else { cw };
                    let min_key = if row_axis { "minHeight" } else { "minWidth" };
                    let max_key = if row_axis { "maxHeight" } else { "maxWidth" };
                    let min_c = (if crate::layout::WASM_BODY6_FAST {
                        if row_axis { kid_style.min_height_len(basis, kid_font) } else { kid_style.min_width_len(basis, kid_font) }
                    } else {
                        self.length_key(kid, min_key, basis, kid_font)
                    }).map(to_cw);
                    let max_c = (if crate::layout::WASM_BODY6_FAST {
                        if row_axis { kid_style.max_height_len(basis, kid_font) } else { kid_style.max_width_len(basis, kid_font) }
                    } else {
                        self.length_key(kid, max_key, basis, kid_font)
                    }).map(to_cw);
                    if let Some(mx) = max_c { cross_used = cross_used.min(mx.max(0.0)); }
                    if let Some(mn) = min_c { cross_used = cross_used.max(mn.max(0.0)); }
                }
                // 偏移也按边框盒算：cross_used 是内容尺寸，要补回 leads/trails 与 chrome。
                let outer = cross_used + item.cross_lead + item.cross_trail + item.chrome_cross;
                let cross_offset = if cross_auto {
                    let free = (line_cross - outer).max(0.0);
                    if cross_auto_lead && cross_auto_trail { free / 2.0 }
                    else if cross_auto_lead { free }
                    else { 0.0 }
                } else {
                    if crate::layout::INLINE_BOX_FLEX_FAST {
                        match item.align_kind {
                            FLEX_ALIGN_CENTER => (line_cross - outer) / 2.0,
                            FLEX_ALIGN_FLEX_END | FLEX_ALIGN_END => line_cross - outer,
                            FLEX_ALIGN_BASELINE if row_axis && has_baseline => baseline_ascent - baselines[*slot],
                            _ => 0.0,
                        }
                    } else {
                        match item.align.as_str() {
                            "center" => (line_cross - outer) / 2.0,
                            "flex-end" | "end" => line_cross - outer,
                            "baseline" if row_axis && has_baseline => baseline_ascent - baselines[*slot],
                            _ => 0.0,
                        }
                    }
                };
                // Reverse main axis: mirror outer interval across content-box main center; physical margins keep their sides.
                let border_main_est = item.main + item.chrome_main;
                let main_pos = if main_axis_reverse && main_definite && limit.is_finite() {
                    limit - main_cursor - border_main_est - item.main_trail
                } else {
                    main_cursor + item.main_lead
                };
                let cross_pos = cursor_cross + item.cross_lead + cross_offset;
                let (bx, by) = if row_axis { (cx + main_pos, cross_pos) } else { (cross_pos, cy + main_pos) };
                let forced = if row_axis {
                    Some((item.main, Some(cross_used)))
                } else {
                    Some((cross_used, Some(item.main)))
                };
                if item.node.is_none() {
                    // 匿名文字 item：按最终主轴宽折出的各行回填行盒；基线 = 行盒上沿 + 上沿高度。
                    if let Some(anon) = item.span {
                        let item_width = if row_axis { item.main } else { cross_used };
                        let align_offset = |line_width: f32| -> f32 {
                            match text_align_kind {
                                2 => ((item_width - line_width) / 2.0).max(0.0),
                                1 => (item_width - line_width).max(0.0),
                                _ => 0.0,
                            }
                        };
                        if item.anon_lines.is_empty() {
                            if anon.end > anon.start {
                                let width = if row_axis { item.main } else { anon.max_content.min(item_width.max(0.0)) };
                                flex_lines.push(LineBox {
                                    start: anon.start,
                                    end: anon.end,
                                    x: bx + align_offset(width),
                                    width,
                                    baseline: by + anon.base_ascent,
                                });
                            }
                        } else {
                            let line_count = item.anon_lines.len();
                            for (line_index, line) in item.anon_lines.iter().enumerate() {
                                if line.end <= line.start { continue; }
                                // 单行行向保持旧口径 width = item.main；折行后按行内容宽。
                                let width = if line_count == 1 && row_axis { item.main } else { line.width };
                                flex_lines.push(LineBox {
                                    start: line.start,
                                    end: line.end,
                                    x: bx + align_offset(width),
                                    width,
                                    baseline: by + line_index as f32 * anon.line_height + anon.base_ascent,
                                });
                            }
                        }
                    }
                }
                if let Some(kid) = item.node {
                    self.layout_box(kid, bx, by, cw, ch, font_size, base, forced, &[]);
                }
                // 游标按**落位后的实际外框**走：layout_box 里的 min/max、控件 shrink-to-fit、
                // 固有尺寸都可能让实际尺寸与度量时的 item.main 不同。
                let used_main = match item.node {
                    Some(kid) => self
                        .out
                        .get(kid)
                        .and_then(|slot| slot.as_ref())
                        .map(|entry| if row_axis { entry.rect[2] } else { entry.rect[3] })
                        .unwrap_or(item.main + item.chrome_main),
                    None => item.main + item.chrome_main,
                };
                main_cursor += used_main + item.main_lead + item.main_trail + gap_main + between;
                let _ = slot_index;
            }
            cursor_cross += line_cross;
            if line_index + 1 < lines.len() { cursor_cross += gap_cross; }
            if crate::layout::WASM_BODY2_FAST {
                natural_scratch = natural;
                baselines_scratch = baselines;
            }
        }

        self.lines_of.insert(index, flex_lines);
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
}
