use super::*;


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
    for kid in engine.kids_of(index) {
        if engine.is_display_none(kid) || engine.is_out_of_flow(kid) { continue; }
        let kid_style = engine.style_of(kid);
        let kid_font = engine.font_size_of(kid, font_size);
        let kid_margin = engine.margin_edges(kid, &kid_style, containing_width, kid_font);
        let kid_padding = engine.padding_edges(kid, &kid_style, containing_width, kid_font);
        let kid_border = engine.border_edges(kid, &kid_style, containing_width, kid_font);
        let chrome = kid_padding.horizontal() + kid_border.horizontal();
        let border_box = engine.keyword(kid, "boxSizing", "content-box") == "border-box";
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

/// flex item 主轴的有效最小值：显式 min-width/min-height 优先，缺省（auto）回落到自动最小值。
pub(super) fn flex_min_main<'a, S: LayoutSource<'a>>(engine: &Engine<'a, S>, index: usize, row_axis: bool, chrome_main: f32, basis: f32, font: f32, auto_min: f32) -> f32 {
    let border_box = engine.keyword(index, "boxSizing", "content-box") == "border-box";
    let (min_key, _) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
    let shrink = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_main).max(0.0) } else { px });
    shrink(engine.length_key(index, min_key, basis, font)).unwrap_or(auto_min)
}

/// flex item 的主轴尺寸按 min/max 夹一遍（box-sizing 语义与 layout_box 一致：
/// border-box 时 min/max 含 padding+border）。
pub(super) fn clamp_main_size<'a, S: LayoutSource<'a>>(engine: &Engine<'a, S>, index: usize, row_axis: bool, chrome_main: f32, basis: f32, font: f32, main: f32, auto_min: f32) -> f32 {
    let border_box = engine.keyword(index, "boxSizing", "content-box") == "border-box";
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
        for kid in self.kids_of(index) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) { continue; }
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
        let font_size = self.font_size_of(index, font);
        let direction = self.keyword(index, "flexDirection", "row");
        let row_axis = direction.starts_with("row");
        // 注意 "nowrap" 里也含 "wrap"，不能用 contains 判。
        let wrap_value = self.keyword(index, "flexWrap", "nowrap");
        let wrap = wrap_value == "wrap" || wrap_value == "wrap-reverse";
        // Chrome 会把 flex-end 序列化成 flow-end（对齐关键字走的是 box-alignment 词表），统一归一化。
        let mut justify = self.keyword(index, "justifyContent", "normal");
        if justify == "normal" || justify == "flow-start" { justify = "flex-start"; }
        if justify == "flow-end" { justify = "flex-end"; }
        // align-items: normal 才算 stretch；flex-start 的计算值是 flow-start，
        // 它**不是** stretch（写成 stretch 会让 column 容器的子项全部填满宽度）。
        let mut align_items = self.keyword(index, "alignItems", "normal");
        if align_items.is_empty() || align_items == "normal" { align_items = "stretch"; }
        if align_items == "flow-start" { align_items = "flex-start"; }
        if align_items == "flow-end" { align_items = "flex-end"; }
        let column_gap = self.resolved_px_key(index, "columnGap", 0.0, font_size);
        let row_gap = self.resolved_px_key(index, "rowGap", 0.0, font_size);
        let gap_main = if row_axis { column_gap } else { row_gap };
        let gap_cross = if row_axis { row_gap } else { column_gap };
        let main_extent = if row_axis { cw } else { ch };
        let cross_extent = if row_axis { ch } else { cw };

        struct Item {
            node: Option<usize>,
            grow: f32,
            shrink: f32,
            main: f32,
            /// CSS Flexbox §4.5 自动最小主轴尺寸（内容盒；overflow 非 visible 时为 0）。
            auto_min: f32,
            main_lead: f32,
            main_trail: f32,
            cross_lead: f32,
            cross_trail: f32,
            cross_css: Option<f32>,
            align: String,
            chrome_main: f32,
            /// 交叉轴上的内边距 + 边框：行高与对齐按**边框盒**算，强制尺寸按内容盒传。
            chrome_cross: f32,
            /// 主轴 margin:auto：CSS Flexbox §9.5，先于 justify-content 吸收剩余空间。
            margin_auto_lead: bool,
            margin_auto_trail: bool,
            /// 交叉轴 margin:auto：CSS Flexbox §9.5，优先于 align-self（居中/靠端由 auto 外边距吸收）。
            margin_auto_cross_lead: bool,
            margin_auto_cross_trail: bool,
            /// 匿名文字 item：字符区间与行盒上沿（要回填行盒给绘制端）。
            span: Option<(usize, usize, usize, f32)>,
        }

        // 条目顺序：inline 序列（文本段 + 元素）优先，没有就退回子元素。
        // 文本段是 flex 的「匿名 item」：不可伸缩，宽度用裁掉首尾空白的那个。
        struct Raw {
            order: f32,
            node: Option<usize>,
            width: f32,
            cross: Option<f32>,
            span: Option<(usize, usize, usize, f32)>,
        }
        let mut run_index = 0usize;
        let mut raw: Vec<Raw> = Vec::new();
        let entries = self.inline_of(index);
        if !entries.is_empty() {
            for entry in entries {
                match entry {
                    InlineEntry::Text { width, ascent, descent, trim_width, normal_line_height, strut_ascent, text, text_offset, advances, natural_line_height, line_ascent, .. } => {
                        let text_w = trim_width.unwrap_or(*width);
                        // 匿名 item 的行盒高按**容器**的 line-height（文本就是容器的内容）：
                        // 拿字身自然高会让 line-height:1 的 26px 字算出 31 的行盒、基线整体下沉。
                        let line_box = self.line_height_of(index, font_size);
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
                        let mut trimmed_start = 0usize;
                        let mut trimmed_end = count;
                        if let Some(value) = text.as_deref() {
                            let chars: Vec<char> = value.chars().collect();
                            while trimmed_start < chars.len() && chars[trimmed_start].is_whitespace() { trimmed_start += 1; }
                            while trimmed_end > trimmed_start && chars[trimmed_end - 1].is_whitespace() { trimmed_end -= 1; }
                        }
                        raw.push(Raw { order: 0.0, node: None, width: text_w, cross: Some(line_box), span: Some((run_index, offset + trimmed_start, offset + trimmed_end, base)) });
                        run_index += 1;
                    }
                    InlineEntry::Element { path } => {
                        let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                        if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                            continue;
                        }
                        let order = self.resolved_px_key(kid, "order", 0.0, font_size);
                        raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None, span: None });
                    }
                }
            }
        } else {
            for kid in self.kids_of(index) {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                let order = self.resolved_px_key(kid, "order", 0.0, font_size);
                raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None, span: None });
            }
        }
        raw.sort_by(|left, right| left.order.partial_cmp(&right.order).unwrap_or(std::cmp::Ordering::Equal));

        let mut items: Vec<Item> = Vec::new();
        for entry in raw {
            let kid = match entry.node {
                None => {
                    // 被裁成零宽的匿名文本（纯空白）在 flex 里不占位，否则会白吃一个 gap。
                    if entry.width <= 0.01 {
                        continue;
                    }
                    // 匿名文本 item：不参与 grow/shrink，交叉尺寸就是它的行高。
                    items.push(Item {
                        node: None,
                        grow: 0.0,
                        shrink: 0.0,
                        main: entry.width,
                        auto_min: 0.0,
                        main_lead: 0.0,
                        main_trail: 0.0,
                        margin_auto_lead: false,
                        margin_auto_trail: false,
                        margin_auto_cross_lead: false,
                        margin_auto_cross_trail: false,
                        cross_lead: 0.0,
                        cross_trail: 0.0,
                        cross_css: entry.cross,
                        align: align_items.to_string(),
                        chrome_main: 0.0,
                        chrome_cross: 0.0,
                        span: entry.span,
                    });
                    continue;
                }
                Some(value) => value,
            };
            let kid_style = self.style_of(kid);
            let kid_font = self.font_size_of(kid, font_size);
            let kid_ch = self.ch_width(kid);
            let kid_margin = self.margin_edges(kid, &kid_style, cw, kid_font);
            // margin:auto 在主轴上要先于 justify-content 吸收剩余空间（CSS Flexbox §9.5），
            // 不能靠 layout_box 里那条**块级**居中规则——那是按整行宽减自身宽算的，
            // 会把 .progress-note 推到行外 122px。
            let auto_left = self.raw(kid, "marginLeft") == "auto";
            let auto_right = self.raw(kid, "marginRight") == "auto";
            let auto_top = self.raw(kid, "marginTop") == "auto";
            let auto_bottom = self.raw(kid, "marginBottom") == "auto";
            let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
            let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
            let grow = self.resolved_px_key(kid, "flexGrow", 0.0, kid_font);
            // 缺省 flex-shrink 是 CSS 初值 1（resolved_px_key 的 1.0 只是百分比 basis，
            // 属性缺省时会落到 unwrap_or(0.0)，定宽 flex 子项因此不收缩）。
            let shrink = self.length_key(kid, "flexShrink", 1.0, kid_font).unwrap_or(1.0);
            let basis_raw = self.raw(kid, "flexBasis");
            let basis = if main_extent > 0.0 { style::resolved(&basis_raw, main_extent, kid_font, kid_ch) } else { style::length(&basis_raw) };
            let size_css = if row_axis {
                self.length_key(kid, "width", cw, kid_font)
            } else {
                self.length_key(kid, "height", if ch > 0.0 { ch } else { 0.0 }, kid_font)
            };
            let cross_raw = if row_axis { self.raw(kid, "height") } else { self.raw(kid, "width") };
            let mut cross_css = if cross_raw.trim() == "auto" { None } else { style::resolved(&cross_raw, if cross_extent > 0.0 { cross_extent } else { cw }, kid_font, kid_ch) };
            if let Some(value) = cross_css {
                if self.keyword(kid, "boxSizing", "content-box") == "border-box" {
                    let chrome_cross = if row_axis {
                        kid_padding.vertical() + kid_border.vertical()
                    } else {
                        kid_padding.horizontal() + kid_border.horizontal()
                    };
                    cross_css = Some((value - chrome_cross).max(0.0));
                }
            }
            let mut align = self.keyword(kid, "alignSelf", "auto");
            if align == "flow-end" { align = "flex-end"; }
            if align == "flow-start" { align = "flex-start"; }
            if align == "auto" || align == "normal" { align = align_items; }
            let box_sizing = self.keyword(kid, "boxSizing", "content-box");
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
            let mut main = basis.or(size_css).unwrap_or(-1.0);
            if main >= 0.0 && box_sizing == "border-box" {
                main = (main - chrome_main).max(0.0);
            }
            // CSS Flexbox §4.5 自动最小主轴尺寸：
            // - 主轴 overflow 非 visible（hidden/clip/auto/scroll）→ 0，可被压到 min-content 以下（PAT-156 ①②③）；
            // - overflow visible 且有确定主轴尺寸 → min(specified size, content min-content)，
            //   360 溢出的子块把 min-content 顶到 360、再被 width:320 夹回 320，于是拒收缩。
            let mut auto_min = 0.0f32;
            if row_axis {
                let overflow_x = kid_style.raw("overflowX");
                let overflow_main = if overflow_x.trim().is_empty() { kid_style.raw("overflow") } else { overflow_x };
                let overflow_token = overflow_main.split_whitespace().next().unwrap_or("visible");
                let overflow_visible = overflow_token.is_empty() || overflow_token == "visible";
                if overflow_visible {
                    let mut content_min = self.min_content_width(kid, cw, kid_font);
                    if let Some(max_css) = self.length_key(kid, "maxWidth", cw, kid_font) {
                        let max_content = if box_sizing == "border-box" { (max_css - chrome_main).max(0.0) } else { max_css.max(0.0) };
                        content_min = content_min.min(max_content);
                    }
                    auto_min = match size_css {
                        Some(spec_css) => {
                            let spec_content = if box_sizing == "border-box" { (spec_css - chrome_main).max(0.0) } else { spec_css.max(0.0) };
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
                main_lead: if row_axis { kid_margin.left } else { kid_margin.top },
                main_trail: if row_axis { kid_margin.right } else { kid_margin.bottom },
                cross_lead: if row_axis { kid_margin.top } else { kid_margin.left },
                cross_trail: if row_axis { kid_margin.bottom } else { kid_margin.right },
                cross_css,
                align: align.to_string(),
                chrome_main,
                chrome_cross,
                margin_auto_lead: if row_axis { auto_left } else { auto_top },
                margin_auto_trail: if row_axis { auto_right } else { auto_bottom },
                margin_auto_cross_lead: if row_axis { auto_top } else { auto_left },
                margin_auto_cross_trail: if row_axis { auto_bottom } else { auto_right },
                span: None,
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
                let laid = self.layout_box(kid, 0.0, 0.0, cw, ch, font_size, base, None, &[]);
                items[slot].main = (laid.content[3]).max(0.0);
            }
        }

        // min/max 主轴尺寸：分配剩余空间之前先夹一遍，否则 free space 与 justify-content
        // 的起点都按「未夹」的尺寸算，落位时盒子被 min-width 撑开就会挤掉后面的兄弟
        // （button-center 的第二个按钮因此左移 13px）。
        for slot in 0..items.len() {
            let kid = match items[slot].node { Some(value) => value, None => continue };
            let kid_style = self.style_of(kid);
            let kid_font = self.font_size_of(kid, font_size);
            let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
            let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
            let chrome_main = if row_axis {
                kid_padding.horizontal() + kid_border.horizontal()
            } else {
                kid_padding.vertical() + kid_border.vertical()
            };
            let basis = if row_axis { cw } else { ch };
            items[slot].main = clamp_main_size(self, kid, row_axis, chrome_main, basis, kid_font, items[slot].main, items[slot].auto_min);
        }

        // 分行。
        let limit = if main_extent > 0.0 { main_extent } else { f32::INFINITY };
        let mut lines: Vec<Vec<usize>> = Vec::new();
        let mut current: Vec<usize> = Vec::new();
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
        for line in &lines {
            let mut total = 0.0f32;
            for slot in line {
                total += items[*slot].main + items[*slot].main_lead + items[*slot].main_trail + items[*slot].chrome_main;
            }
            if line.len() > 1 { total += gap_main * (line.len() as f32 - 1.0); }
            // 主轴尺寸未定（容器 auto 高/宽、main_extent=0）时没有剩余空间可分：
            // 拿无穷大当 limit 会把 flex:1 子项撑成 Inf 并污染出 NaN（弹窗 sheet 塌陷实测）。
            let free = if main_extent > 0.0 { limit - total } else { 0.0 };
            let grow_sum: f32 = line.iter().map(|slot| items[*slot].grow).sum();
            if free > 0.01 && grow_sum > 0.0 {
                for slot in line {
                    let share = items[*slot].grow / grow_sum;
                    items[*slot].main += free * share;
                }
            } else if free < -0.01 {
                // CSS Flexbox §9.7：先按 flex-shrink×主轴尺寸分摊负空间；撞到 min（含自动
                // 最小尺寸）的项冻结在该 min，剩余负空间在其它可收缩项间重新分配（PAT-156）。
                let mut frozen = vec![false; items.len()];
                for slot in line {
                    if items[*slot].shrink <= 0.0 { frozen[*slot] = true; }
                }
                loop {
                    let mut total_now = 0.0f32;
                    for slot in line {
                        total_now += items[*slot].main + items[*slot].main_lead + items[*slot].main_trail + items[*slot].chrome_main;
                    }
                    if line.len() > 1 { total_now += gap_main * (line.len() as f32 - 1.0); }
                    let free_now = if main_extent > 0.0 { limit - total_now } else { 0.0 };
                    if free_now >= -0.01 { break; }
                    let mut shrink_sum = 0.0f32;
                    for slot in line {
                        if !frozen[*slot] { shrink_sum += items[*slot].shrink * items[*slot].main; }
                    }
                    if shrink_sum <= 0.0 { break; }
                    let mut violations: Vec<(usize, f32)> = Vec::new();
                    for slot in line {
                        if frozen[*slot] { continue; }
                        let weight = items[*slot].shrink * items[*slot].main;
                        let tentative = items[*slot].main - (-free_now) * weight / shrink_sum;
                        let kid = match items[*slot].node { Some(value) => value, None => continue };
                        let kid_font = self.font_size_of(kid, font_size);
                        let basis = if row_axis { cw } else { ch };
                        let min_main = flex_min_main(self, kid, row_axis, items[*slot].chrome_main, basis, kid_font, items[*slot].auto_min);
                        if tentative < min_main - 0.001 {
                            violations.push((*slot, min_main));
                        }
                    }
                    if !violations.is_empty() {
                        for (slot, min_main) in violations {
                            items[slot].main = min_main.max(0.0);
                            frozen[slot] = true;
                        }
                        continue;
                    }
                    for slot in line {
                        if frozen[*slot] { continue; }
                        let weight = items[*slot].shrink * items[*slot].main;
                        items[*slot].main = (items[*slot].main - (-free_now) * weight / shrink_sum).max(0.0);
                    }
                    break;
                }
            }
        }

        // 分配完再夹一次：min/max 是硬约束，grow 出来的尺寸也不能越过 max-width。
        for slot in 0..items.len() {
            let kid = match items[slot].node { Some(value) => value, None => continue };
            let kid_style = self.style_of(kid);
            let kid_font = self.font_size_of(kid, font_size);
            let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
            let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
            let chrome_main = if row_axis {
                kid_padding.horizontal() + kid_border.horizontal()
            } else {
                kid_padding.vertical() + kid_border.vertical()
            };
            let basis = if row_axis { cw } else { ch };
            items[slot].main = clamp_main_size(self, kid, row_axis, chrome_main, basis, kid_font, items[slot].main, items[slot].auto_min);
        }

        // 交叉轴游标：row 从 cy 往下排，column 从 cx 往右排（多行时换的是这一轴）。
        let mut flex_lines: Vec<LineBox> = Vec::new();
        let mut cursor_cross = if row_axis { cy } else { cx };
        let cross_start = cursor_cross;
        for (line_index, line) in lines.iter().enumerate() {
            // 交叉轴自然尺寸：有显式值用它，否则按已定主轴尺寸量一次内容。
            // natural 按 item 下标存（line 里存的是全局 slot，不能拿局部序当索引）。
            let mut natural: Vec<f32> = vec![0.0; items.len()];
            // 行向 baseline item 的 ascent_outer（从交叉轴起点外边距边到首基线）。
            let mut baselines: Vec<f32> = vec![0.0; items.len()];
            for slot in line {
                let item = &items[*slot];
                let value = match item.cross_css {
                    Some(size) => size,
                    None => {
                        let kid = match item.node { Some(value) => value, None => continue };
                        if row_axis {
                            // 交叉轴是高度：主轴宽度定下来后量内容高。
                            let laid = self.layout_box(kid, 0.0, 0.0, cw, ch, font_size, base, Some((item.main, None)), &[]);
                            laid.content[3]
                        } else {
                            // 交叉轴是宽度：非 stretch 时取 fit-content，不是填满容器。
                            let max_content = self.intrinsic_width(kid, cw, font_size);
                            let laid = self.layout_box(kid, 0.0, 0.0, cw, ch, font_size, base, Some((max_content, Some(item.main))), &[]);
                            laid.content[2]
                        }
                    }
                };
                // 行高与对齐按边框盒：content 尺寸 + 交叉轴 chrome。
                let outer_cross = value + item.cross_lead + item.cross_trail + item.chrome_cross;
                natural[*slot] = outer_cross;
                if row_axis && item.align == "baseline" {
                    // 无可用基线时按**边框盒底**合成：ascent 到外边距盒顶 = margin-top + 边框盒高，
                    // 剩余 cross_trail（margin-bottom）落到 descent（Chrome 实测空项/clip 包底）。
                    let synth_ascent = outer_cross - item.cross_trail;
                    let ascent = if let Some(kid) = item.node {
                        if item.cross_css.is_some() {
                            // 交叉尺寸显式给出时自然测量分支没有 layout_box，补量一次取首基线。
                            let content_h = item.cross_css.unwrap_or(value);
                            self.layout_box(kid, 0.0, 0.0, cw, ch, font_size, base, Some((item.main, Some(content_h))), &[]);
                        }
                        self.flex_item_baseline_from_border_top(kid)
                            .map(|base_ascent| item.cross_lead + base_ascent)
                            .unwrap_or(synth_ascent)
                    } else if let Some((_, _, _, base_ascent)) = item.span {
                        item.cross_lead + base_ascent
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
                    if item.align != "baseline" { continue; }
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
            let rest = if main_extent > 0.0 { (limit - main_used - gaps).max(0.0) } else { 0.0 };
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
                let cross_used = if item.align == "stretch" && item.cross_css.is_none() && !cross_auto {
                    outer_cross.max(0.0)
                } else {
                    (natural[*slot] - item.cross_lead - item.cross_trail - item.chrome_cross).max(0.0)
                };
                // 偏移也按边框盒算：cross_used 是内容尺寸，要补回 leads/trails 与 chrome。
                let outer = cross_used + item.cross_lead + item.cross_trail + item.chrome_cross;
                let cross_offset = if cross_auto {
                    let free = (line_cross - outer).max(0.0);
                    if cross_auto_lead && cross_auto_trail { free / 2.0 }
                    else if cross_auto_lead { free }
                    else { 0.0 }
                } else {
                    match item.align.as_str() {
                        "center" => (line_cross - outer) / 2.0,
                        "flex-end" | "end" => line_cross - outer,
                        "baseline" if row_axis && has_baseline => baseline_ascent - baselines[*slot],
                        _ => 0.0,
                    }
                };
                let main_pos = main_cursor + item.main_lead;
                let cross_pos = cursor_cross + item.cross_lead + cross_offset;
                let (bx, by) = if row_axis { (cx + main_pos, cross_pos) } else { (cross_pos, cy + main_pos) };
                let forced = if row_axis {
                    Some((item.main, Some(cross_used)))
                } else {
                    Some((cross_used, Some(item.main)))
                };
                if item.node.is_none() {
                    // 匿名文字 item：它就是一个行盒，基线 = 行盒上沿 + 上沿高度。
                    if let Some((_, start_char, end_char, base_ascent)) = item.span {
                        if end_char > start_char {
                            flex_lines.push(LineBox {
                                start: start_char,
                                end: end_char,
                                x: bx,
                                width: item.main,
                                baseline: by + base_ascent,
                            });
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
