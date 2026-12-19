use super::*;

use super::grid::split_top;

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {


    /// 多列参数：列数/列宽由 column-count 与 column-width（或 columns 简写）按 CSS 公式合成；
    /// 任一未定则取另一者；都未定返回 None（不是多列容器）。
    pub(super) fn multicol_params(&self, index: usize, cw: f32, font_size: f32) -> Option<(usize, f32, f32)> {
        let mut count: Option<usize> = None;
        let mut width: Option<f32> = None;
        if let Ok(n) = self.raw(index, "columnCount").trim().parse::<usize>() {
            if n > 0 { count = Some(n); }
        }
        if let Some(w) = self.length_key(index, "columnWidth", cw, font_size) {
            if w > 0.0 { width = Some(w); }
        }
        if count.is_none() && width.is_none() {
            for token in split_top(&self.raw(index, "columns")) {
                if let Ok(n) = token.parse::<usize>() {
                    if n > 0 && count.is_none() { count = Some(n); }
                } else if width.is_none() {
                    width = style::resolved(&token, cw, font_size, self.ch_width(index)).filter(|w| *w > 0.0);
                }
            }
        }
        if count.is_none() && width.is_none() {
            return None;
        }
        let gap_raw = self.raw(index, "columnGap");
        let gap = if gap_raw.is_empty() || gap_raw == "normal" {
            font_size
        } else {
            self.length_key(index, "columnGap", cw, font_size).unwrap_or(font_size)
        };
        let by_width = width.map(|w| (((cw + gap) / (w + gap)).floor() as usize).max(1));
        let n = match (count, by_width) {
            (Some(c), Some(b)) => c.min(b),
            (Some(c), None) => c,
            (None, Some(b)) => b,
            (None, None) => 1,
        };
        if n <= 1 {
            return None;
        }
        let col_w = ((cw - gap * ((n - 1) as f32)) / (n as f32)).max(0.0);
        Some((n, col_w, gap))
    }


    /// 多列布局（v1）：先按列宽排一遍探针，再按「行（行内）/ 直接子盒（块）」为单位
    /// 平衡装箱到各列并整棵平移子树。块跨盒（column-span）与浮动不做特殊处理（按普通单位落位）。
    pub(super) fn multicol_layout(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font_size: f32,
        base: Option<[f32; 4]>,
    ) -> (f32, f32) {
        let (count, col_w, gap) = match self.multicol_params(index, cw, font_size) {
            Some(params) => params,
            None => return (0.0, 0.0),
        };
        let inline_content = self.has_inline_content(index);
        let (probe_h, escaped) = if inline_content {
            (self.inline_fill(index, cx, cy, col_w, ch, font_size, base, false, &[]), 0.0)
        } else {
            self.block_fill(index, cx, cy, col_w, ch, font_size, base, &[])
        };
        if probe_h <= 0.0 {
            return (probe_h, escaped);
        }
        struct Unit {
            top: f32,
            height: f32,
            // 不含 margin-bottom 的盒高：列断点处底 margin 被截断（Chrome 多列碎片化语义），
            // 「装得下吗」看盒高，列内位移仍按含 margin 的外高累计。
            box_h: f32,
            kid: Option<usize>,
        }
        let mut units: Vec<Unit> = Vec::new();
        if inline_content {
            if let Some(lines) = self.lines_of.get(&index).cloned() {
                // 行顶按基线间距累计（首行高 = 行距，而非到首个中点的距离——首行基线偏移
                // 不等于半行距时中点法会高估首行、污染平衡目标）。
                let base0 = lines.first().map(|l| l.baseline).unwrap_or(cy);
                let mut top = 0.0f32;
                for (i, _line) in lines.iter().enumerate() {
                    let bottom = if i + 1 < lines.len() {
                        (lines[i + 1].baseline - base0).max(top)
                    } else {
                        probe_h
                    };
                    let h = (bottom - top).max(0.0);
                    units.push(Unit { top, height: h, box_h: h, kid: None });
                    top = bottom;
                }
            }
        } else {
            for kid in self.kids_of(index).iter().copied() {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                let kid_style = self.style_of(kid);
                let kid_font = self.font_size_of(kid, font_size);
                let margin = self.margin_edges(kid, &kid_style, col_w, kid_font);
                if let Some(entry) = self.out.get(kid).and_then(|slot| slot.as_ref()) {
                    units.push(Unit {
                        top: entry.rect[1] - margin.top - cy,
                        height: entry.rect[3] + margin.vertical(),
                        box_h: entry.rect[3] + margin.top,
                        kid: Some(kid),
                    });
                }
            }
        }
        if units.len() < 2 {
            return (probe_h, escaped);
        }
        let total: f32 = units.iter().map(|u| u.height).sum();
        let max_box: f32 = units.iter().map(|u| u.box_h).fold(0.0f32, f32::max);
        let fits = |limit: f32, units: &[Unit]| -> usize {
            let mut cols = 1usize;
            let mut used = 0.0f32;
            for u in units {
                if used > 0.0 && used + u.box_h > limit {
                    cols += 1;
                    used = 0.0;
                }
                used += u.height;
            }
            cols
        };
        let style_value = self.style_of(index);
        let fill_mode = style_value.keyword("columnFill", "balance");
        let fixed_h = fill_mode == "height" && ch > 0.0;
        let target = if fixed_h {
            ch
        } else {
            let mut lo = max_box;
            let mut hi = total.max(lo);
            for _ in 0..40 {
                let mid = (lo + hi) / 2.0;
                if fits(mid, &units) <= count { hi = mid; } else { lo = mid; }
            }
            // Chrome 平衡量不是最小可行高：以 总高/列数 为起点，不足再长大（容器高即此值，
            // 哪怕最后一列底部提前结束）。与最小可行取大者，两边情形都覆盖。
            hi.max(total / (count as f32)).max(max_box)
        };
        let mut shifts: Vec<(f32, f32)> = Vec::with_capacity(units.len());
        let mut col = 0usize;
        let mut used_in_col = 0.0f32;
        let mut last_bottom = 0.0f32;
        for u in &units {
            if used_in_col > 0.0 && used_in_col + u.box_h > target && col + 1 < count {
                col += 1;
                used_in_col = 0.0;
            }
            shifts.push((col as f32 * (col_w + gap), used_in_col - u.top));
            last_bottom = last_bottom.max(used_in_col + u.box_h);
            used_in_col += u.height;
        }
        // 平移：先收集各子树节点表（块路径整棵、行内路径按行带归属），再统一改 out[]（借用分开）。
        let shift_subtree = |engine: &mut Self, root: usize, dx: f32, dy: f32| {
            let mut stack = vec![root];
            let mut members: Vec<usize> = Vec::new();
            while let Some(node) = stack.pop() {
                members.push(node);
                for kid in engine.kids_of(node).iter().copied() {
                    stack.push(kid);
                }
            }
            for node in members {
                engine.mark_touched(node);
                if let Some(entry) = engine.out[node].as_mut() {
                    entry.rect[0] += dx;
                    entry.rect[1] += dy;
                    entry.content[0] += dx;
                    entry.content[1] += dy;
                    for line in entry.lines.iter_mut() {
                        line.x += dx;
                        line.baseline += dy;
                    }
                }
                if let Some(lines) = engine.lines_of.get_mut(&node) {
                    for line in lines.iter_mut() {
                        line.x += dx;
                        line.baseline += dy;
                    }
                }
            }
        };
        if inline_content {
            if let Some(lines) = self.lines_of.get_mut(&index) {
                for (i, line) in lines.iter_mut().enumerate() {
                    if let Some(&(dx, dy)) = shifts.get(i) {
                        line.x += dx;
                        line.baseline += dy;
                    }
                }
            }
            for kid in self.kids_of(index).iter().copied() {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                let rect_y = match self.out.get(kid).and_then(|slot| slot.as_ref()) {
                    Some(entry) => entry.rect[1] - cy,
                    None => continue,
                };
                let mut found: Option<(f32, f32)> = None;
                for (ui, unit) in units.iter().enumerate() {
                    if rect_y >= unit.top && rect_y < unit.top + unit.height {
                        found = Some(shifts[ui]);
                        break;
                    }
                }
                if let Some((dx, dy)) = found.or_else(|| shifts.last().copied()) {
                    shift_subtree(self, kid, dx, dy);
                }
            }
        } else {
            for (unit, &(dx, dy)) in units.iter().zip(shifts.iter()) {
                if let Some(kid) = unit.kid {
                    shift_subtree(self, kid, dx, dy);
                }
            }
        }
        // 平衡模式容器高 = 列高（可大于最后一列的实际底部）；fill:height 用实际底部。
        let used_h = if fixed_h { last_bottom } else { target.max(last_bottom) };
        (used_h, escaped)
    }
}
