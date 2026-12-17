use super::*;


/// 表格网格放置结果：单元格格子坐标/跨度、源行、行组范围、caption 分组。
pub(super) struct TCell {
    node: usize,
    real: bool,
    row: usize,
    col: usize,
    colspan: usize,
    rowspan: usize,
}

pub(super) struct TableGrid {
    cells: Vec<TCell>,
    row_nodes: Vec<Option<usize>>,
    groups: Vec<(usize, usize, usize)>,
    caps_top: Vec<usize>,
    caps_bottom: Vec<usize>,
    ncols: usize,
    nrows: usize,
    collapse: bool,
    fixed: bool,
}

impl<'a> Engine<'a> {

    pub(super) fn is_table_container(&self, index: usize) -> bool {
        matches!(self.display_of(index), "table" | "inline-table")
    }


    /// 单元格的 max-content 宽：内容宽度 + 内边距 + 边框。
    /// 单元格的边框盒宽：指定 width 时按 box-sizing 折算（border-box 直接用，
    /// content-box 加 padding+border）；没指定取 max-content + chrome。
    /// collapse 模型下边框居中于格线，格内只含半边框（左右各半），按半边算外宽。
    pub(super) fn cell_outer_width(&self, cell: usize, cw: f32, font: f32, collapse: bool) -> f32 {
        let style_value = self.style_of(cell);
        let font_size = self.font_size_of(cell, font);
        let padding = self.padding_edges(cell, &style_value, cw, font_size);
        let border = self.border_edges(cell, &style_value, cw, font_size);
        if let Some(value) = self.cell_specified_width(cell, cw, font, collapse) {
            return value.max(0.0);
        }
        let inner = self.intrinsic_width(cell, cw, font_size);
        inner + padding.horizontal() + effective_border_h(&border, collapse)
    }


    pub(super) fn cell_specified_width(&self, cell: usize, cw: f32, font: f32, collapse: bool) -> Option<f32> {
        let style_value = self.style_of(cell);
        let font_size = self.font_size_of(cell, font);
        let value = self.length_key(cell, "width", cw, font_size)?;
        if self.keyword(cell, "boxSizing", "content-box") == "border-box" {
            Some(value.max(0.0))
        } else {
            let padding = self.padding_edges(cell, &style_value, cw, font_size);
            let border = self.border_edges(cell, &style_value, cw, font_size);
            Some((value + padding.horizontal() + effective_border_h(&border, collapse)).max(0.0))
        }
    }


    pub(super) fn table_spacing(&self, index: usize, cw: f32, font: f32) -> (f32, f32) {
        let style_value = self.style_of(index);
        let raw = style::text_of(&style_value, "borderSpacing");
        let toks: Vec<&str> = raw.split_whitespace().collect();
        let ch_width = self.ch_width(index);
        let one = |t: &str| style::resolved(t, cw, font, ch_width).unwrap_or(0.0).max(0.0);
        match toks.len() {
            0 => (0.0, 0.0),
            1 => {
                let a = one(toks[0]);
                (a, a)
            }
            _ => (one(toks[0]), one(toks[1])),
        }
    }


    /// 收集表格结构并做网格放置（colspan/rowspan）：产出每个单元格的格子坐标与跨度、
    /// 源行节点、行组范围、caption（按 caption-side 分上下）。
    pub(super) fn table_grid(&self, index: usize) -> TableGrid {
        let style_value = self.style_of(index);
        let collapse = style::keyword(&style_value, "borderCollapse", "separate") == "collapse";
        let fixed = style::keyword(&style_value, "tableLayout", "auto") == "fixed";
        let mut src_rows: Vec<(Option<usize>, Vec<usize>)> = Vec::new();
        let mut groups: Vec<(usize, usize, usize)> = Vec::new();
        let mut caps_top: Vec<usize> = Vec::new();
        let mut caps_bottom: Vec<usize> = Vec::new();
        self.table_collect(index, &mut src_rows, &mut groups, &mut caps_top, &mut caps_bottom);

        let mut occupied: Vec<Vec<bool>> = Vec::new();
        let mut cells: Vec<TCell> = Vec::new();
        // 源行序与格行序一一对应（rowspan 溢出的格行只出现在表尾，事后补 None）。
        let mut row_nodes: Vec<Option<usize>> = Vec::new();
        for (row_node, kid_cells) in src_rows {
            let r = row_nodes.len();
            while occupied.len() <= r {
                occupied.push(Vec::new());
            }
            row_nodes.push(row_node);
            let mut col = 0usize;
            for node in kid_cells {
                loop {
                    if col >= occupied[r].len() {
                        occupied[r].resize(col + 1, false);
                    }
                    if !occupied[r][col] {
                        break;
                    }
                    col += 1;
                }
                let colspan = self.nodes[node].col_span.max(1);
                let rowspan = self.nodes[node].row_span.max(1);
                for rr in r..r + rowspan {
                    while occupied.len() <= rr {
                        occupied.push(vec![false; col + colspan]);
                    }
                    if occupied[rr].len() < col + colspan {
                        occupied[rr].resize(col + colspan, false);
                    }
                    for cc in col..col + colspan {
                        occupied[rr][cc] = true;
                    }
                }
                let real = self.display_of(node) == "table-cell";
                cells.push(TCell { node, real, row: r, col, colspan, rowspan });
                col += colspan;
            }
        }
        row_nodes.resize(occupied.len(), None);
        let ncols = occupied.iter().map(|row| row.len()).max().unwrap_or(0);
        let nrows = occupied.len();
        TableGrid {
            cells,
            row_nodes,
            groups,
            caps_top,
            caps_bottom,
            ncols,
            nrows,
            collapse,
            fixed,
        }
    }


    pub(super) fn table_collect(
        &self,
        parent: usize,
        src_rows: &mut Vec<(Option<usize>, Vec<usize>)>,
        groups: &mut Vec<(usize, usize, usize)>,
        caps_top: &mut Vec<usize>,
        caps_bottom: &mut Vec<usize>,
    ) {
        for kid in self.kids_of(parent) {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                continue;
            }
            match self.display_of(kid) {
                "table-caption" => {
                    let side = style::keyword(&self.style_of(kid), "captionSide", "top");
                    if side == "bottom" {
                        caps_bottom.push(kid);
                    } else {
                        caps_top.push(kid);
                    }
                }
                "table-row-group" | "table-header-group" | "table-footer-group" => {
                    let start = src_rows.len();
                    self.table_collect(kid, src_rows, groups, caps_top, caps_bottom);
                    groups.push((kid, start, src_rows.len()));
                }
                "table-row" => {
                    let mut cells = Vec::new();
                    for cell in self.kids_of(kid) {
                        if self.is_display_none(cell) || self.is_out_of_flow(cell) {
                            continue;
                        }
                        let d = self.display_of(cell);
                        if d == "table-column" || d == "table-column-group" {
                            continue;
                        }
                        cells.push(cell);
                    }
                    src_rows.push((Some(kid), cells));
                }
                "table-column" | "table-column-group" => {}
                _ => {
                    // 匿名行：这个子盒自成一格（不额外加内边距）。
                    src_rows.push((None, vec![kid]));
                }
            }
        }
    }


    /// collapse 模型的外缘半边框（左/右/上/下）：取表格边框与边缘单元格边框的较大者一半。
    pub(super) fn table_halves(&self, index: usize, grid: &TableGrid, cw: f32, font: f32) -> [f32; 4] {
        if !grid.collapse || grid.ncols == 0 || grid.nrows == 0 {
            return [0.0; 4];
        }
        let tstyle = self.style_of(index);
        let tfont = self.font_size_of(index, font);
        let tb = self.border_edges(index, &tstyle, cw, tfont);
        let mut halves = [tb.left / 2.0, tb.right / 2.0, tb.top / 2.0, tb.bottom / 2.0];
        for cell in &grid.cells {
            if cell.col == 0 {
                let b = self.border_edges(cell.node, &self.style_of(cell.node), cw, self.font_size_of(cell.node, font));
                halves[0] = halves[0].max(b.left / 2.0);
            }
            if cell.col + cell.colspan >= grid.ncols {
                let b = self.border_edges(cell.node, &self.style_of(cell.node), cw, self.font_size_of(cell.node, font));
                halves[1] = halves[1].max(b.right / 2.0);
            }
            if cell.row == 0 {
                let b = self.border_edges(cell.node, &self.style_of(cell.node), cw, self.font_size_of(cell.node, font));
                halves[2] = halves[2].max(b.top / 2.0);
            }
            if cell.row + cell.rowspan >= grid.nrows {
                let b = self.border_edges(cell.node, &self.style_of(cell.node), cw, self.font_size_of(cell.node, font));
                halves[3] = halves[3].max(b.bottom / 2.0);
            }
        }
        halves
    }


    /// 列宽：fixed 取首行指定宽（未指定均分剩余）；auto 先单跨格取 max-content，
    /// 再按跨度从小到大摊跨格缺口，最后按轨道预算比例拉伸/收缩。
    pub(super) fn table_col_widths(&self, index: usize, grid: &TableGrid, avail: f32, cw: f32, font: f32) -> Vec<f32> {
        let n = grid.ncols;
        if n == 0 {
            return Vec::new();
        }
        let (spx, _) = if grid.collapse { (0.0, 0.0) } else { self.table_spacing(index, cw, font) };
        if grid.fixed {
            let mut specified: Vec<Option<f32>> = vec![None; n];
            for cell in &grid.cells {
                if cell.row != 0 {
                    continue;
                }
                if let Some(w) = self.cell_specified_width(cell.node, cw, font, grid.collapse) {
                    let per = w / (cell.colspan as f32);
                    for c in cell.col..(cell.col + cell.colspan).min(n) {
                        specified[c] = Some(specified[c].unwrap_or(0.0).max(per));
                    }
                }
            }
            let sum_spec: f32 = specified.iter().map(|v| v.unwrap_or(0.0)).sum();
            let unspecified = specified.iter().filter(|v| v.is_none()).count();
            let share = if unspecified > 0 {
                ((avail - sum_spec).max(0.0)) / (unspecified as f32)
            } else {
                0.0
            };
            return specified.iter().map(|v| v.unwrap_or(share)).collect();
        }
        let mut col_w = vec![0.0f32; n];
        let outer = |engine: &Self, cell: &TCell| -> f32 {
            if cell.real {
                engine.cell_outer_width(cell.node, cw, font, grid.collapse)
            } else {
                engine.intrinsic_width(cell.node, cw, font)
            }
        };
        for cell in &grid.cells {
            if cell.colspan == 1 {
                let w = outer(self, cell);
                if w > col_w[cell.col] {
                    col_w[cell.col] = w;
                }
            }
        }
        let mut spanning: Vec<&TCell> = grid.cells.iter().filter(|c| c.colspan > 1).collect();
        spanning.sort_by_key(|c| (c.colspan, c.row, c.col));
        for cell in spanning {
            let need = outer(self, cell);
            let end = (cell.col + cell.colspan).min(n);
            let have: f32 = col_w[cell.col..end].iter().sum::<f32>() + spx * ((end - cell.col).saturating_sub(1) as f32);
            if need > have && end > cell.col {
                let add = (need - have) / ((end - cell.col) as f32);
                for c in cell.col..end {
                    col_w[c] += add;
                }
            }
        }
        let total: f32 = col_w.iter().sum();
        if avail > 0.0 && total > 0.0 && (total - avail).abs() > 0.01 {
            if total < avail {
                for value in col_w.iter_mut() {
                    *value += (avail - total) * (*value / total);
                }
            } else {
                let scale = avail / total;
                for value in col_w.iter_mut() {
                    *value *= scale;
                }
            }
        }
        col_w
    }


    /// 表格内容盒的自然（shrink-to-fit）宽：列自然宽 + 间距（或 collapse 半边框）。
    pub(super) fn table_natural_width(&self, index: usize, containing: f32, font: f32) -> f32 {
        let font_size = self.font_size_of(index, font);
        let grid = self.table_grid(index);
        if grid.ncols == 0 {
            return 0.0;
        }
        let (spx, _) = if grid.collapse { (0.0, 0.0) } else { self.table_spacing(index, containing, font_size) };
        let halves = self.table_halves(index, &grid, containing, font_size);
        let col_w = self.table_col_widths(index, &grid, 0.0, containing, font_size);
        let sum: f32 = col_w.iter().sum();
        if grid.collapse {
            sum + halves[0] + halves[1]
        } else {
            sum + spx * ((grid.ncols + 1) as f32)
        }
    }


    /// 表格布局：网格放置（spans）+ 列宽（auto/fixed）+ border-spacing/collapse +
    /// caption 上下。单元格内容按 vertical-align 在格内落位（与旧实现同口径）。
    pub(super) fn table_layout(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
    ) -> f32 {
        let font_size = self.font_size_of(index, font);
        let grid = self.table_grid(index);
        let collapse = grid.collapse;
        let (spx, spy) = if collapse { (0.0, 0.0) } else { self.table_spacing(index, cw, font_size) };
        let halves = self.table_halves(index, &grid, cw, font_size);
        let ncols = grid.ncols;
        let track_avail = (cw - halves[0] - halves[1] - spx * ((ncols + 1) as f32)).max(0.0);
        let col_w = self.table_col_widths(index, &grid, track_avail, cw, font_size);
        let col_x = |col: usize| -> f32 {
            cx + if collapse { halves[0] } else { spx } + col_w[..col.min(ncols)].iter().sum::<f32>() + spx * (col as f32)
        };
        let span_w = |col: usize, span: usize, col_w: &[f32]| -> f32 {
            let end = (col + span).min(ncols);
            col_w[col.min(ncols)..end].iter().sum::<f32>() + spx * ((end.saturating_sub(col).saturating_sub(1)) as f32)
        };

        // 行高：先探单跨行格子，再按跨度摊 rowspan 缺口（与列宽同一形状）。
        let mut row_h = vec![0.0f32; grid.nrows];
        let probe_h = |engine: &mut Self, cell: &TCell, inner_w: f32| -> f32 {
            let style_value = engine.style_of(cell.node);
            let cell_font = engine.font_size_of(cell.node, font_size);
            let padding = engine.padding_edges(cell.node, &style_value, inner_w, cell_font);
            let border = engine.border_edges(cell.node, &style_value, inner_w, cell_font);
            if let Some(value) = engine.length_key(cell.node, "height", 0.0, cell_font) {
                if engine.keyword(cell.node, "boxSizing", "content-box") == "border-box" {
                    return value.max(0.0);
                }
                return value + padding.vertical() + effective_border_v(&border, collapse);
            }
            // 单元格自身文本走 inline_fill（block_fill 只堆元素子盒，纯文本格会量成 0）。
            let used = if engine.has_inline_content(cell.node) {
                engine.inline_fill(cell.node, 0.0, 0.0, inner_w, 0.0, cell_font, base, false, &[])
            } else {
                engine.block_fill(cell.node, 0.0, 0.0, inner_w, 0.0, cell_font, base, &[]).0
            };
            used + padding.vertical() + effective_border_v(&border, collapse)
        };
        let mut by_span: Vec<&TCell> = grid.cells.iter().collect();
        by_span.sort_by_key(|c| (c.rowspan, c.row, c.col));
        for cell in &by_span {
            if cell.rowspan != 1 {
                continue;
            }
            let w = span_w(cell.col, cell.colspan, &col_w);
            let style_value = self.style_of(cell.node);
            let cell_font = self.font_size_of(cell.node, font_size);
            let padding = self.padding_edges(cell.node, &style_value, w, cell_font);
            let border = self.border_edges(cell.node, &style_value, w, cell_font);
            let inner_w = (w - padding.horizontal() - effective_border_h(&border, collapse)).max(0.0);
            let h = probe_h(self, cell, inner_w);
            if h > row_h[cell.row] {
                row_h[cell.row] = h;
            }
        }
        for cell in &by_span {
            if cell.rowspan <= 1 {
                continue;
            }
            let w = span_w(cell.col, cell.colspan, &col_w);
            let style_value = self.style_of(cell.node);
            let cell_font = self.font_size_of(cell.node, font_size);
            let padding = self.padding_edges(cell.node, &style_value, w, cell_font);
            let border = self.border_edges(cell.node, &style_value, w, cell_font);
            let inner_w = (w - padding.horizontal() - effective_border_h(&border, collapse)).max(0.0);
            let need = probe_h(self, cell, inner_w);
            let end = (cell.row + cell.rowspan).min(grid.nrows);
            let have: f32 = row_h[cell.row..end].iter().sum::<f32>() + spy * ((end - cell.row).saturating_sub(1) as f32);
            if need > have && end > cell.row {
                let add = (need - have) / ((end - cell.row) as f32);
                for r in cell.row..end {
                    row_h[r] += add;
                }
            }
        }

        // caption（上）：整表宽的块，排在网格之前。
        let mut y = cy;
        let layout_caption = |engine: &mut Self, cap: usize, cap_y: f32| -> f32 {
            let cap_style = engine.style_of(cap);
            let cap_font = engine.font_size_of(cap, font_size);
            let cap_padding = engine.padding_edges(cap, &cap_style, cw, cap_font);
            let cap_border = engine.border_edges(cap, &cap_style, cw, cap_font);
            let inner_w = (cw - cap_padding.horizontal() - cap_border.horizontal()).max(0.0);
            let used = if engine.has_inline_content(cap) {
                engine.inline_fill(cap, cx, cap_y, inner_w, 0.0, cap_font, base, false, &[])
            } else {
                engine.block_fill(cap, cx, cap_y, inner_w, 0.0, cap_font, base, &[]).0
            };
            engine.layout_box(cap, cx, cap_y, cw, ch, cap_font, base, Some((inner_w, None)), &[]);
            used + cap_padding.vertical() + cap_border.vertical()
        };
        for cap in &grid.caps_top {
            let h = layout_caption(self, *cap, y);
            y += h;
        }
        let grid_top = if grid.nrows > 0 {
            y + if collapse {
                if grid.caps_top.is_empty() { halves[2] } else { 0.0 }
            } else {
                spy
            }
        } else {
            y
        };
        let grid_x0 = cx + if collapse { halves[0] } else { spx };
        let row_total_w: f32 = col_w.iter().sum::<f32>() + spx * ((ncols.saturating_sub(1)) as f32);

        let mut row_tops: Vec<f32> = Vec::with_capacity(grid.nrows);
        {
            let mut acc = grid_top;
            for r in 0..grid.nrows {
                row_tops.push(acc);
                acc += row_h[r] + spy;
            }
        }
        let grid_bottom = if grid.nrows > 0 {
            row_tops[grid.nrows - 1] + row_h[grid.nrows - 1]
        } else {
            grid_top
        };

        // 行节点与行组矩形。
        for (r, row_node) in grid.row_nodes.iter().enumerate() {
            if let Some(node) = row_node {
                self.record(*node, [grid_x0, row_tops[r], row_total_w, row_h[r]], [grid_x0, row_tops[r], row_total_w, row_h[r]]);
            }
        }
        for (gnode, first, last) in &grid.groups {
            if *last > *first && *last <= grid.nrows {
                let top = row_tops[*first];
                let bottom = row_tops[*last - 1] + row_h[*last - 1];
                self.record(*gnode, [grid_x0, top, row_total_w, bottom - top], [grid_x0, top, row_total_w, bottom - top]);
            }
        }

        // 单元格落位。
        for cell in &grid.cells {
            let x = col_x(cell.col);
            let w = span_w(cell.col, cell.colspan, &col_w);
            let y_cell = row_tops[cell.row];
            let h: f32 = row_h[cell.row..(cell.row + cell.rowspan).min(grid.nrows)].iter().sum::<f32>()
                + spy * ((cell.rowspan.min(grid.nrows - cell.row).saturating_sub(1)) as f32);
            let style_value = self.style_of(cell.node);
            let cell_font = self.font_size_of(cell.node, font_size);
            let margin = self.margin_edges(cell.node, &style_value, w, cell_font);
            let padding = self.padding_edges(cell.node, &style_value, w, cell_font);
            let border = self.border_edges(cell.node, &style_value, w, cell_font);
            let inner_w = (w - padding.horizontal() - effective_border_h(&border, collapse)).max(0.0);
            let inner_h = (h - padding.vertical() - effective_border_v(&border, collapse)).max(0.0);
            let (inset_l, inset_t) = if collapse {
                (border.left / 2.0, border.top / 2.0)
            } else {
                (border.left, border.top)
            };
            let content_x = x + inset_l + padding.left;
            let content_y = y_cell + inset_t + padding.top;
            if cell.real {
                let used = if self.has_inline_content(cell.node) {
                    self.inline_fill(cell.node, content_x, content_y, inner_w, inner_h, cell_font, base, false, &[])
                } else {
                    self.block_fill(cell.node, content_x, content_y, inner_w, inner_h, cell_font, base, &[]).0
                };
                let align = style::keyword(&style_value, "verticalAlign", "baseline");
                let has_text = !self.nodes[cell.node].text.trim().is_empty();
                let offset = match align {
                    "middle" => (inner_h - used) / 2.0,
                    "bottom" => inner_h - used,
                    "baseline" => if has_text { 0.0 } else { inner_h - used },
                    _ => 0.0,
                };
                self.layout_box(cell.node, x + margin.left, y_cell + margin.top + offset, cw, ch, cell_font, base, Some((inner_w, Some(inner_h))), &[]);
                self.record_keep_lines(cell.node, [x, y_cell, w, h], [content_x, content_y + offset, inner_w, inner_h]);
                if collapse && (inset_l != border.left || inset_t != border.top) {
                    // 塌陷边框居中于格线：内容按半边框内缩，layout_box 按全边框排了，
                    // 把单元格子树左/上回半边框（格子矩形本身不变）。
                    let dx = inset_l - border.left;
                    let dy = inset_t - border.top;
                    self.shift_subtree(cell.node, dx, dy);
                    if let Some(entry) = self.out[cell.node].as_mut() {
                        entry.content[0] += dx;
                        entry.content[1] += dy;
                    }
                }
            } else {
                let kid_width = self.intrinsic_width(cell.node, cw, font_size);
                self.layout_box(cell.node, x + margin.left, y_cell + margin.top, cw, ch, font_size, base, Some((kid_width, None)), &[]);
            }
        }

        // caption（下）与总高。
        let mut end_y = if grid.caps_bottom.is_empty() {
            grid_bottom
        } else {
            grid_bottom + if collapse { 0.0 } else if grid.nrows > 0 { spy } else { 0.0 }
        };
        for cap in &grid.caps_bottom {
            let h = layout_caption(self, *cap, end_y);
            end_y += h;
        }
        if grid.nrows > 0 && grid.caps_bottom.is_empty() {
            end_y += if collapse { halves[3] } else { spy };
        }
        (end_y - cy).max(0.0)
    }
}
