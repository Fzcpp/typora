use super::*;


/// grid 的 justify-items / align-items 归一化：normal 就是 stretch。
pub(super) fn grid_align_keyword(value: &str) -> &'static str {
    match value {
        "" | "normal" | "stretch" => "stretch",
        "start" | "flex-start" | "flow-start" | "self-start" | "left" | "baseline" => "start",
        "end" | "flex-end" | "flow-end" | "self-end" | "right" => "end",
        "center" | "safe center" | "unsafe center" => "center",
        _ => "stretch",
    }
}

/// align-content / justify-content 归一化：normal 在 grid 里等价 stretch。
pub(super) fn grid_content_keyword(value: &str) -> &'static str {
    match value {
        "" | "normal" | "stretch" => "stretch",
        "start" | "flex-start" | "left" | "top" => "start",
        "end" | "flex-end" | "right" | "bottom" => "end",
        "center" | "safe center" | "unsafe center" => "center",
        _ => "stretch",
    }
}


pub(super) enum TrackSpec {
    Fixed(f32),
    Fr(f32),
    /// minmax(min, fr)：保留 minmax 下限（已解析 px）与 fr 系数；不是 Auto，不参与 auto 行后趟抬升。
    MinMaxFr(f32, f32),
    Auto,
}

pub(super) fn clone_track(spec: &TrackSpec) -> TrackSpec {
    match spec {
        TrackSpec::Fixed(value) => TrackSpec::Fixed(*value),
        TrackSpec::Fr(value) => TrackSpec::Fr(*value),
        TrackSpec::MinMaxFr(min, fr) => TrackSpec::MinMaxFr(*min, *fr),
        TrackSpec::Auto => TrackSpec::Auto,
    }
}

/// grid 里的一格：哪个节点（ANON = 容器自己的匿名文本）、占第几行列、跨几格、是否显式指定。
pub(super) struct Cell {
    index: usize,
    col: usize,
    col_span: usize,
    row: usize,
    row_span: usize,
    explicit_col: bool,
    explicit_row: bool,
}

/// 顶层括号外的空白切分：`repeat(3, 1fr)` 里的空格不算分隔。
pub(super) fn split_top(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut buffer = String::new();
    for ch in text.chars() {
        match ch {
            '(' => { depth += 1; buffer.push(ch); }
            ')' => { depth -= 1; buffer.push(ch); }
            c if c.is_whitespace() && depth == 0 => {
                if !buffer.is_empty() { out.push(std::mem::take(&mut buffer)); }
            }
            _ => buffer.push(ch),
        }
    }
    if !buffer.is_empty() { out.push(buffer); }
    out
}

/// 轨道的最小尺寸：`minmax(a,b)` 取 a，固定长度/百分比按可用宽，`auto`/`fr` 记 0。
pub(super) fn track_min(token: &str, available: f32) -> f32 {
    let text = token.trim();
    if let Some(inner) = text.strip_prefix("minmax(") {
        let first = inner.trim_end_matches(')').splitn(2, ',').next().unwrap_or("0px");
        return track_min(first, available);
    }
    if text == "auto" || text == "none" {
        return 0.0;
    }
    if let Some(value) = text.strip_suffix('%') {
        return available * value.trim().parse::<f32>().unwrap_or(0.0) / 100.0;
    }
    if let Some(value) = text.strip_suffix("px") {
        return value.trim().parse::<f32>().unwrap_or(0.0);
    }
    if let Some(value) = text.strip_suffix("fr") {
        let _ = value;
        return 0.0;
    }
    style::resolved(text, available, 16.0, 0.0).unwrap_or(0.0)
}

/// 轨道列表：支持 `Npx`、`Nfr`、`auto`、`minmax(a,b)`、`repeat(N, ...)`，
/// 以及 `repeat(auto-fill/auto-fit, minmax(...))` 的轨道数计算（需要 gap）。
/// 方括号命名线词条在这里直接跳过（命名轨道走 parse_named_tracks）。
pub(super) fn parse_tracks(text: &str, available: f32, font: f32, gap: f32) -> Vec<TrackSpec> {
    if crate::layout::WASM_BODY6_FAST {
        return parse_tracks_b6(text, available, font, gap);
    }
    let mut out: Vec<TrackSpec> = Vec::new();
    for token in split_track_tokens(text.trim()) {
        if token.starts_with('[') {
            continue;
        }
        if let Some(inner) = token.strip_prefix("repeat(") {
            let inner = inner.strip_suffix(')').unwrap_or(inner);
            let mut parts = inner.splitn(2, ',');
            let head = parts.next().unwrap_or("1").trim();
            let rest = parts.next().unwrap_or("");
            let single = parse_tracks(rest, available, font, gap);
            if head == "auto-fill" || head == "auto-fit" {
                // auto-fill 的轨道数：满足“所有轨道 + 轨道间 gap”不超过可用宽度。
                // 例如 752 宽、gap 8、minmax(90px,1fr)：floor((752+8)/(90+8)) = 7。
                let inner_tokens = split_top(rest.trim());
                let inner_count = inner_tokens.len().max(1);
                let min_total: f32 = inner_tokens.iter().map(|item| track_min(item, available)).sum();
                let per_repeat = min_total + gap * inner_count as f32;
                let count = if per_repeat > 0.01 {
                    (((available + gap) / per_repeat).floor() as usize).max(inner_count)
                } else {
                    inner_count
                };
                let repeats = (count / inner_count).max(1);
                for _ in 0..repeats {
                    out.extend(single.iter().map(|spec| clone_track(spec)));
                }
                continue;
            }
            let count = head.parse::<usize>().unwrap_or(1);
            for _ in 0..count.max(1) {
                out.extend(single.iter().map(|spec| clone_track(spec)));
            }
            continue;
        }
        out.push(parse_track_token_with_font(&token, available, font));
    }
    let _ = font;
    out
}

/// 轨道分词：空白分隔，但 `(...)` 与 `[...]` 内部不切（`[main-start other]` 是一个词条）。
pub(super) fn split_track_tokens(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut buffer = String::new();
    for ch in text.chars() {
        match ch {
            '(' | '[' => { depth += 1; buffer.push(ch); }
            ')' | ']' => { depth -= 1; buffer.push(ch); }
            c if c.is_whitespace() && depth == 0 => {
                if !buffer.is_empty() { out.push(std::mem::take(&mut buffer)); }
            }
            _ => buffer.push(ch),
        }
    }
    if !buffer.is_empty() { out.push(buffer); }
    out
}

/// WasmBody6：借用切片版轨道分词（零逐 token 分配），语义与 split_top/split_track_tokens 一致。
pub(super) fn split_top_b6(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut start: Option<usize> = None;
    for (index, ch) in text.char_indices() {
        match ch {
            '(' => { depth += 1; if start.is_none() { start = Some(index); } }
            ')' => { depth -= 1; if start.is_none() { start = Some(index); } }
            c if c.is_whitespace() && depth == 0 => {
                if let Some(s) = start.take() { out.push(&text[s..index]); }
            }
            _ => { if start.is_none() { start = Some(index); } }
        }
    }
    if let Some(s) = start { out.push(&text[s..]); }
    out
}

pub(super) fn split_track_tokens_b6(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut start: Option<usize> = None;
    for (index, ch) in text.char_indices() {
        match ch {
            '(' | '[' => { depth += 1; if start.is_none() { start = Some(index); } }
            ')' | ']' => { depth -= 1; if start.is_none() { start = Some(index); } }
            c if c.is_whitespace() && depth == 0 => {
                if let Some(s) = start.take() { out.push(&text[s..index]); }
            }
            _ => { if start.is_none() { start = Some(index); } }
        }
    }
    if let Some(s) = start { out.push(&text[s..]); }
    out
}

pub(super) fn parse_tracks_b6(text: &str, available: f32, font: f32, gap: f32) -> Vec<TrackSpec> {
    let mut out: Vec<TrackSpec> = Vec::new();
    let trimmed = text.trim();
    if trimmed.is_empty() { return out; }
    for token in split_track_tokens_b6(trimmed) {
        if token.starts_with('[') { continue; }
        if let Some(inner) = token.strip_prefix("repeat(") {
            let inner = inner.strip_suffix(')').unwrap_or(inner);
            let mut parts = inner.splitn(2, ',');
            let head = parts.next().unwrap_or("1").trim();
            let rest = parts.next().unwrap_or("");
            let single = parse_tracks_b6(rest, available, font, gap);
            if head == "auto-fill" || head == "auto-fit" {
                let inner_tokens = split_top_b6(rest.trim());
                let inner_count = inner_tokens.len().max(1);
                let min_total: f32 = inner_tokens.iter().map(|item| track_min(item, available)).sum();
                let per_repeat = min_total + gap * inner_count as f32;
                let count = if per_repeat > 0.01 {
                    (((available + gap) / per_repeat).floor() as usize).max(inner_count)
                } else {
                    inner_count
                };
                let repeats = (count / inner_count).max(1);
                for _ in 0..repeats {
                    out.extend(single.iter().map(|spec| clone_track(spec)));
                }
                continue;
            }
            let count = head.parse::<usize>().unwrap_or(1);
            for _ in 0..count.max(1) {
                out.extend(single.iter().map(|spec| clone_track(spec)));
            }
            continue;
        }
        out.push(parse_track_token_with_font(token, available, font));
    }
    let _ = font;
    out
}

pub(super) fn parse_named_tracks_b6(text: &str, available: f32, font: f32, gap: f32) -> (Vec<TrackSpec>, Vec<Vec<String>>) {
    let mut tracks: Vec<TrackSpec> = Vec::new();
    let mut lines: Vec<Vec<String>> = vec![Vec::new()];
    let trimmed = text.trim();
    if trimmed.is_empty() {
        if crate::layout::WASM_BODY7_FAST { return (tracks, Vec::new()); }
        return (tracks, lines);
    }
    for token in split_track_tokens_b6(trimmed) {
        if token.starts_with('[') && token.ends_with(']') {
            let names = token[1..token.len() - 1].split_whitespace().map(|s| s.to_string());
            lines.last_mut().unwrap().extend(names);
            continue;
        }
        if let Some(inner) = token.strip_prefix("repeat(") {
            let inner = inner.strip_suffix(')').unwrap_or(inner);
            let mut parts = inner.splitn(2, ',');
            let head = parts.next().unwrap_or("1").trim();
            let rest = parts.next().unwrap_or("");
            let (inner_tracks, inner_lines) = parse_named_tracks_b6(rest, available, font, gap);
            let repeats = if head == "auto-fill" || head == "auto-fit" {
                let inner_tokens = split_track_tokens_b6(rest.trim());
                let inner_count = inner_tokens.iter().filter(|t| !t.starts_with('[')).count().max(1);
                let min_total: f32 = inner_tokens.iter().filter(|t| !t.starts_with('[')).map(|item| track_min(item, available)).sum();
                let per_repeat = min_total + gap * inner_count as f32;
                let count = if per_repeat > 0.01 {
                    (((available + gap) / per_repeat).floor() as usize).max(inner_count)
                } else {
                    inner_count
                };
                (count / inner_count).max(1)
            } else {
                head.parse::<usize>().unwrap_or(1).max(1)
            };
            for _ in 0..repeats {
                for (i, spec) in inner_tracks.iter().enumerate() {
                    lines.last_mut().unwrap().extend(inner_lines[i].iter().cloned());
                    tracks.push(copy_track(spec));
                    lines.push(Vec::new());
                }
                lines.last_mut().unwrap().extend(inner_lines[inner_tracks.len()].iter().cloned());
            }
            continue;
        }
        tracks.push(parse_track_token_with_font(token, available, font));
        lines.push(Vec::new());
    }
    let _ = font;
    (tracks, lines)
}

/// minmax 括号内按顶层逗号切分（min 内含 min()/calc() 逗号时不错切）。
fn split_minmax_args(inner: &str) -> (&str, &str) {
    let mut depth = 0i32;
    for (index, ch) in inner.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth -= 1,
            ',' if depth == 0 => return (inner[..index].trim(), inner[index + 1..].trim()),
            _ => {}
        }
    }
    (inner.trim(), "auto")
}

/// minmax 下限长度解析：走 style::resolved 统一处理 rem（*16，与 CachedLength::Rem 一致）/em/%/px/calc。
fn track_min_px(text: &str, available: f32, font: f32) -> f32 {
    let t = text.trim();
    if t.is_empty() || matches!(t, "auto" | "none" | "min-content" | "max-content" | "fit-content") {
        return 0.0;
    }
    style::resolved(t, available, font, 0.0).unwrap_or(0.0).max(0.0)
}

fn parse_bare_track_token(token: &str, available: f32) -> TrackSpec {
    match token {
        "auto" | "none" => TrackSpec::Auto,
        _ => {
            if let Some(value) = token.strip_suffix("fr") {
                TrackSpec::Fr(value.trim().parse::<f32>().unwrap_or(0.0))
            } else if let Some(value) = token.strip_suffix('%') {
                TrackSpec::Fixed(available * value.trim().parse::<f32>().unwrap_or(0.0) / 100.0)
            } else if let Some(value) = token.strip_suffix("px") {
                TrackSpec::Fixed(value.trim().parse::<f32>().unwrap_or(0.0))
            } else {
                TrackSpec::Fixed(style::length(token).unwrap_or(0.0))
            }
        }
    }
}

/// 单条轨道尺寸：minmax(min, Nfr) 保留 min 下限与 fr 系数；其余 minmax 与非 minmax 按原上限/后缀规则解析。
pub(super) fn parse_track_token_with_font(token: &str, available: f32, font: f32) -> TrackSpec {
    if let Some(inner) = token.strip_prefix("minmax(").and_then(|rest| rest.strip_suffix(')')) {
        let (min_part, max_part) = split_minmax_args(inner);
        if let Some(value) = max_part.strip_suffix("fr") {
            if let Ok(fr) = value.trim().parse::<f32>() {
                return TrackSpec::MinMaxFr(track_min_px(min_part, available, font), fr);
            }
        }
        return parse_bare_track_token(max_part, available);
    }
    parse_bare_track_token(token, available)
}

pub(super) fn copy_track(spec: &TrackSpec) -> TrackSpec {
    match spec {
        TrackSpec::Fixed(value) => TrackSpec::Fixed(*value),
        TrackSpec::Fr(value) => TrackSpec::Fr(*value),
        TrackSpec::MinMaxFr(min, fr) => TrackSpec::MinMaxFr(*min, *fr),
        TrackSpec::Auto => TrackSpec::Auto,
    }
}

/// 带命名线的轨道列表解析：返回轨道与每条线（0 基，共轨道数+1 条）的名字表。
/// `[a b] 100px [c]`：a、b 挂在 0 号线，c 挂在 1 号线。repeat 内部的命名线随复制展开。
pub(super) fn parse_named_tracks(text: &str, available: f32, font: f32, gap: f32) -> (Vec<TrackSpec>, Vec<Vec<String>>) {
    if crate::layout::WASM_BODY6_FAST {
        return parse_named_tracks_b6(text, available, font, gap);
    }
    let mut tracks: Vec<TrackSpec> = Vec::new();
    let mut lines: Vec<Vec<String>> = vec![Vec::new()];
    for token in split_track_tokens(text.trim()) {
        if token.starts_with('[') && token.ends_with(']') {
            let names = token[1..token.len() - 1].split_whitespace().map(|s| s.to_string());
            lines.last_mut().unwrap().extend(names);
            continue;
        }
        if let Some(inner) = token.strip_prefix("repeat(") {
            let inner = inner.strip_suffix(')').unwrap_or(inner);
            let mut parts = inner.splitn(2, ',');
            let head = parts.next().unwrap_or("1").trim();
            let rest = parts.next().unwrap_or("");
            let (inner_tracks, inner_lines) = parse_named_tracks(rest, available, font, gap);
            let repeats = if head == "auto-fill" || head == "auto-fit" {
                let inner_tokens = split_track_tokens(rest.trim());
                let inner_count = inner_tokens.iter().filter(|t| !t.starts_with('[')).count().max(1);
                let min_total: f32 = inner_tokens.iter().filter(|t| !t.starts_with('[')).map(|item| track_min(item, available)).sum();
                let per_repeat = min_total + gap * inner_count as f32;
                let count = if per_repeat > 0.01 {
                    (((available + gap) / per_repeat).floor() as usize).max(inner_count)
                } else {
                    inner_count
                };
                (count / inner_count).max(1)
            } else {
                head.parse::<usize>().unwrap_or(1).max(1)
            };
            for _ in 0..repeats {
                for (i, spec) in inner_tracks.iter().enumerate() {
                    lines.last_mut().unwrap().extend(inner_lines[i].iter().cloned());
                    tracks.push(copy_track(spec));
                    lines.push(Vec::new());
                }
                lines.last_mut().unwrap().extend(inner_lines[inner_tracks.len()].iter().cloned());
            }
            continue;
        }
        tracks.push(parse_track_token_with_font(&token, available, font));
        lines.push(Vec::new());
    }
    let _ = font;
    (tracks, lines)
}

/// 解析 `grid-template-areas`：返回 名称 → (行起点, 列起点, 行跨, 列跨)，0 基。
/// 形如 `"head head side" "body body side"`；`.` 是空位。
pub(super) fn parse_areas(text: &str) -> HashMap<String, (usize, usize, usize, usize)> {
    let mut out: HashMap<String, (usize, usize, usize, usize)> = HashMap::new();
    let mut row = 0usize;
    let mut quote: Option<char> = None;
    let mut buffer = String::new();
    for ch in text.chars() {
        if let Some(active) = quote {
            if ch == active {
                quote = None;
                let mut col = 0usize;
                for name in buffer.split_whitespace() {
                    if name != "." {
                        let entry = out.entry(name.to_string()).or_insert((row, col, 1, 1));
                        entry.0 = entry.0.min(row);
                        entry.1 = entry.1.min(col);
                        entry.2 = entry.2.max(row + 1 - entry.0);
                        entry.3 = entry.3.max(col + 1 - entry.1);
                    }
                    col += 1;
                }
                row += 1;
                buffer.clear();
            } else {
                buffer.push(ch);
            }
        } else if ch == '"' || ch == '\'' {
            quote = Some(ch);
        }
    }
    out
}

/// 放置词条的一侧：整数线号（可负）、span 计数、名字（第 n 条）、span 名字、auto。
#[derive(Clone)]
pub(super) enum LineTok {
    Auto,
    Index(i64),
    SpanCount(usize),
    Name(String, i64),
    SpanName(String, i64),
}

pub(super) fn parse_line_token(token: &str) -> LineTok {
    let parts: Vec<&str> = token.split_whitespace().filter(|p| !p.is_empty()).collect();
    match parts.as_slice() {
        [] | ["auto"] => LineTok::Auto,
        ["span"] => LineTok::SpanCount(1),
        ["span", value] => match value.parse::<i64>() {
            Ok(n) => LineTok::SpanCount(n.max(1) as usize),
            Err(_) => LineTok::SpanName(value.to_string(), 1),
        },
        ["span", name, nth] => LineTok::SpanName(name.to_string(), nth.parse::<i64>().unwrap_or(1)),
        [value] => match value.parse::<i64>() {
            Ok(n) => LineTok::Index(n),
            Err(_) => LineTok::Name(value.to_string(), 1),
        },
        [name, nth] => LineTok::Name(name.to_string(), nth.parse::<i64>().unwrap_or(1)),
        _ => LineTok::Auto,
    }
}

/// 第 nth 条（nth>0 从头数、nth<0 从末尾倒数）带该名字的线，0 基。
pub(super) fn find_named(lines: &[Vec<String>], name: &str, nth: i64) -> Option<usize> {
    if nth == 0 {
        return None;
    }
    let hits: Vec<usize> = lines.iter().enumerate()
        .filter(|(_, ns)| ns.iter().any(|n| n == name))
        .map(|(i, _)| i)
        .collect();
    if nth > 0 {
        hits.get((nth - 1) as usize).copied()
    } else {
        let at = hits.len() as i64 + nth;
        if at >= 0 { hits.get(at as usize).copied() } else { None }
    }
}

/// `span <name>` 的搜索：从指定线之后（nth>0）或之前（nth<0）找第 nth 条同名线。
pub(super) fn find_named_span(lines: &[Vec<String>], name: &str, nth: i64, from: usize) -> Option<usize> {
    if nth == 0 {
        return None;
    }
    if nth > 0 {
        let mut seen = 0i64;
        for (i, ns) in lines.iter().enumerate().skip(from + 1) {
            if ns.iter().any(|n| n == name) {
                seen += 1;
                if seen == nth { return Some(i); }
            }
        }
        None
    } else {
        let mut seen = 0i64;
        for i in (0..from.min(lines.len())).rev() {
            if lines[i].iter().any(|n| n == name) {
                seen += 1;
                if seen == -nth { return Some(i); }
            }
        }
        None
    }
}

/// 解析一根轴的起止词条：返回 (0 基起点, 跨度)。整数（含负数）、span 计数、
/// 命名线（`name`、`name 2`、`span name`）都认；解析不出的名字按 auto 处理。
pub(super) fn resolve_grid_axis(start: &str, end: &str, lines: &[Vec<String>], explicit: usize) -> (Option<usize>, usize) {
    let resolve_index = |n: i64| -> Option<usize> {
        if n > 0 {
            Some((n - 1) as usize)
        } else if n < 0 {
            // -1 是最后一条显式线（线数 = 轨道数 + 1）。
            Some((explicit as i64 + 1 + n).max(0) as usize)
        } else {
            None
        }
    };
    let start_tok = parse_line_token(start);
    let end_tok = parse_line_token(end);
    let absolute = |tok: &LineTok| -> Option<usize> {
        match tok {
            LineTok::Index(n) => resolve_index(*n),
            LineTok::Name(name, nth) => find_named(lines, name, *nth),
            _ => None,
        }
    };
    let start_abs = absolute(&start_tok);
    match (&start_tok, &end_tok) {
        // `grid-column: span 2`：跨度写在起点一侧，起点自动（沿用旧行为）。
        (LineTok::SpanCount(n), _) => (None, *n),
        (LineTok::SpanName(..), _) => (None, 1),
        (_, LineTok::SpanCount(n)) => (start_abs, *n),
        (LineTok::Index(_) | LineTok::Name(..), LineTok::SpanName(name, nth)) => {
            match start_abs {
                Some(i) => match find_named_span(lines, name, *nth, i) {
                    Some(j) if j > i => (Some(i), j - i),
                    _ => (Some(i), 1),
                },
                None => (None, 1),
            }
        }
        (_, LineTok::Index(_) | LineTok::Name(..)) => match (start_abs, absolute(&end_tok)) {
            (Some(i), Some(j)) => (Some(i), if j > i { j - i } else { 1 }),
            (Some(i), None) => (Some(i), 1),
            // 起点 auto、终点定线：旧行为是自动放置跨 1（不回推起点），保持一致。
            _ => (None, 1),
        },
        _ => (start_abs, 1),
    }
}

/// 模板值是否是 subgrid（`subgrid` 后可跟命名线组，走宽松匹配：词边界）。
pub(super) fn template_is_subgrid(raw: &str) -> bool {
    let text = raw.trim();
    text == "subgrid"
        || text.starts_with("subgrid ")
        || text.starts_with("subgrid\t")
        || text.starts_with("subgrid[")
}

/// `subgrid [a b] ...` 里关键字之后的名字：并入子网格第一条线。
pub(super) fn subgrid_extra_names(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = raw.trim();
    if let Some(stripped) = rest.strip_prefix("subgrid") {
        rest = stripped;
    }
    if crate::layout::WASM_BODY6_FAST {
        for token in split_track_tokens_b6(rest) {
            if token.starts_with('[') && token.ends_with(']') {
                out.extend(token[1..token.len() - 1].split_whitespace().map(|s| s.to_string()));
            }
        }
        return out;
    }
    for token in split_track_tokens(rest) {
        if token.starts_with('[') && token.ends_with(']') {
            out.extend(token[1..token.len() - 1].split_whitespace().map(|s| s.to_string()));
        }
    }
    out
}

/// 区域名生成隐式命名线：`<name>-start` / `<name>` 落在起点线，`<name>-end` 落在终点线。
pub(super) fn add_area_names(lines: &mut Vec<Vec<String>>, areas: &HashMap<String, (usize, usize, usize, usize)>, is_row: bool) {
    for (name, (row, col, row_span, col_span)) in areas {
        let (start, span) = if is_row { (*row, *row_span) } else { (*col, *col_span) };
        while lines.len() <= start + span {
            lines.push(Vec::new());
        }
        lines[start].push(format!("{}-start", name));
        lines[start].push(name.clone());
        lines[start + span].push(format!("{}-end", name));
    }
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    pub(super) fn is_grid_container(&self, index: usize) -> bool {
        self.style_of(index).is_grid_container()
    }


    /// grid：轨道（fixed / fr / auto）+ gap + 显式放置 + 行优先自动填充。
    /// 未做：`grid-auto-flow: column`、命名线、`subgrid`、自动行高按内容分配（按最大项近似）。
    /// subgrid 切片：取父网格在子容器所跨线段上的已定轨道尺寸与命名线（改写成 Fixed 轨道）。
    pub(super) fn subgrid_slice(&self, index: usize, is_col: bool) -> Option<(Vec<TrackSpec>, Vec<Vec<String>>)> {
        let parent = self.grid_parents.last()?;
        let &(origin_col, origin_row, span_col, span_row) = self.subgrid_origins.get(&index)?;
        let (sizes, all_lines, origin, span) = if is_col {
            (&parent.col_sizes, &parent.col_lines, origin_col, span_col)
        } else {
            (&parent.row_sizes, &parent.row_lines, origin_row, span_row)
        };
        let end = (origin + span).min(sizes.len());
        let start = origin.min(end);
        let tracks: Vec<TrackSpec> = sizes[start..end].iter().map(|v| TrackSpec::Fixed(*v)).collect();
        let line_end = (end + 1).min(all_lines.len());
        let line_start = (start + 1).min(all_lines.len());
        let mut lines: Vec<Vec<String>> = if line_start <= line_end && line_end > 0 {
            all_lines[start.min(line_end.saturating_sub(1))..line_end].to_vec()
        } else {
            Vec::new()
        };
        while lines.len() < tracks.len() + 1 {
            lines.push(Vec::new());
        }
        lines.truncate(tracks.len() + 1);
        Some((tracks, lines))
    }


    pub(super) fn grid_layout(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
        ch_definite: bool,
    ) -> f32 {
        let style_value = self.style_of(index);
        let font_size = if crate::layout::WASM_BODY6_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        let column_gap = if crate::layout::WASM_BODY6_FAST { style_value.column_gap_len(0.0, font_size).unwrap_or(0.0) } else { self.resolved_px_key(index, "columnGap", 0.0, font_size) };
        let row_gap = if crate::layout::WASM_BODY6_FAST { style_value.row_gap_len(0.0, font_size).unwrap_or(0.0) } else { self.resolved_px_key(index, "rowGap", 0.0, font_size) };
        let cols_raw = if crate::layout::WASM_BODY6_FAST { style_value.raw("gridTemplateColumns") } else { self.raw(index, "gridTemplateColumns") };
        let rows_raw = if crate::layout::WASM_BODY6_FAST { style_value.raw("gridTemplateRows") } else { self.raw(index, "gridTemplateRows") };
        // subgrid：沿父网格的轨道与命名线切片（起源在父格定型时已登记在 subgrid_origins）；
        // 没有父网格信息时退回普通模板解析（auto 轨道）。
        let (mut columns, mut col_lines) = if template_is_subgrid(&cols_raw) {
            match self.subgrid_slice(index, true) {
                Some((tracks, mut lines)) => {
                    lines.first_mut().map(|first| first.extend(subgrid_extra_names(&cols_raw)));
                    (tracks, lines)
                }
                None => parse_named_tracks(&cols_raw, cw, font_size, column_gap),
            }
        } else {
            parse_named_tracks(&cols_raw, cw, font_size, column_gap)
        };
        let (mut rows, mut row_lines) = if template_is_subgrid(&rows_raw) {
            match self.subgrid_slice(index, false) {
                Some((tracks, mut lines)) => {
                    lines.first_mut().map(|first| first.extend(subgrid_extra_names(&rows_raw)));
                    (tracks, lines)
                }
                None => parse_named_tracks(&rows_raw, ch, font_size, row_gap),
            }
        } else {
            parse_named_tracks(&rows_raw, ch, font_size, row_gap)
        };
        let explicit_cols = columns.len();
        let explicit_rows = rows.len();

        let areas_raw = if crate::layout::WASM_BODY6_FAST { style_value.raw("gridTemplateAreas") } else { self.raw(index, "gridTemplateAreas") };
        let areas = parse_areas(areas_raw);
        add_area_names(&mut col_lines, &areas, false);
        add_area_names(&mut row_lines, &areas, true);
        let mut cells: Vec<Cell> = if crate::layout::WASM_BODY7_FAST { Vec::with_capacity(self.nodes.children(index).len() + 1) } else { Vec::new() };
        for kid in self.kids_of(index).iter().copied() {
            let kid_style = self.style_of(kid);
            if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } {
                continue;
            }
            let area_name = kid_style.raw("gridArea");
            let row_start_raw = kid_style.raw("gridRowStart");
            let row_end_raw = kid_style.raw("gridRowEnd");
            let col_start_raw = kid_style.raw("gridColumnStart");
            let col_end_raw = kid_style.raw("gridColumnEnd");
            let named = if !area_name.is_empty() && area_name != "auto" && !area_name.contains('/')
                && area_name.parse::<usize>().is_err() && !area_name.starts_with("span")
            {
                areas.get(area_name)
            } else if !row_start_raw.is_empty() && row_start_raw != "auto"
                && row_start_raw.parse::<usize>().is_err() && !row_start_raw.starts_with("span")
            {
                areas.get(row_start_raw)
            } else {
                None
            };
            if let Some((row, col, row_span, col_span)) = named {
                cells.push(Cell {
                    index: kid,
                    col: *col,
                    col_span: *col_span,
                    row: *row,
                    row_span: *row_span,
                    explicit_col: true,
                    explicit_row: true,
                });
                continue;
            }
            let (col_start, col_span) = resolve_grid_axis(&col_start_raw, &col_end_raw, &col_lines, explicit_cols);
            let (row_start, row_span) = resolve_grid_axis(&row_start_raw, &row_end_raw, &row_lines, explicit_rows);
            cells.push(Cell {
                index: kid,
                col: col_start.unwrap_or(0),
                col_span,
                row: row_start.unwrap_or(0),
                row_span,
                explicit_col: col_start.is_some(),
                explicit_row: row_start.is_some(),
            });
        }

        // 匿名网格项：容器自己的非空白文本会变成一个匿名 item 参与排格
        // （CSS Grid §4；纯空白文本序列不渲染，不生成 item）。
        let has_anon_text = match self.nodes.inline(index) {
            Some(entries) => entries.iter().any(|entry| match entry {
                InlineEntry::Text { width, trim_width, .. } => trim_width.unwrap_or(*width) > 0.01,
                InlineEntry::Element { .. } => false,
            }),
            None => !self.nodes.text(index).trim().is_empty(),
        };
        if has_anon_text {
            cells.push(Cell {
                index: ANON,
                col: 0,
                col_span: 1,
                row: 0,
                row_span: 1,
                explicit_col: false,
                explicit_row: false,
            });
        }

        // 占用表：行优先自动填充时跳过已被显式项占掉的格。
        let mut occupied: Vec<Vec<bool>> = Vec::new();
        let ensure = |occupied: &mut Vec<Vec<bool>>, rows: usize, cols: usize| {
            while occupied.len() < rows { occupied.push(vec![false; cols.max(1)]); }
            for row in occupied.iter_mut() { while row.len() < cols.max(1) { row.push(false); } }
        };
        let take = |occupied: &mut Vec<Vec<bool>>, row: usize, col: usize, row_span: usize, col_span: usize| {
            ensure(occupied, row + row_span, col + col_span);
            for r in row..row + row_span { for c in col..col + col_span { occupied[r][c] = true; } }
        };
        let free = |occupied: &Vec<Vec<bool>>, row: usize, col: usize, row_span: usize, col_span: usize| -> bool {
            for r in row..row + row_span {
                for c in col..col + col_span {
                    if let Some(line) = occupied.get(r) {
                        if *line.get(c).unwrap_or(&false) { return false; }
                    }
                }
            }
            true
        };

        let mut column_count = columns.len();
        // 按 CSS Grid §8.5 的自动放置顺序：
        //   1) 行列都有号的先落位；
        //   2) 只定行的：行固定，列从 0 找第一个放得下的；
        //   3) 其余（自动 + 只定列）**按文档顺序**走同一个游标。
        //
        // 第 3 步不能拆成「先放只定列的、再放自动的」——那会让只定列的子项插到
        // 它前面的自动项之前。水果忍者的模式卡就是反例：glyph(grid-row:1/3)、
        // copy(自动)、best(grid-column:2)；提前放 best 会把它按在第 2 列第 1 行，
        // copy 掉到第 1 列第 2 行，整张卡多一行（高 101.5 而非 80.3，整块内容顶高 14px）。
        let mut placed: Vec<usize> = Vec::new();
        for (slot, cell) in cells.iter().enumerate() {
            if cell.explicit_col && cell.explicit_row {
                column_count = column_count.max(cell.col + cell.col_span);
                take(&mut occupied, cell.row, cell.col, cell.row_span, cell.col_span);
                placed.push(slot);
            }
        }
        let mut row_count = occupied.len();
        for slot in 0..cells.len() {
            if placed.contains(&slot) { continue; }
            let (row, row_span, col_span, explicit_row, explicit_col) = {
                let cell = &cells[slot];
                (cell.row, cell.row_span, cell.col_span, cell.explicit_row, cell.explicit_col)
            };
            if !explicit_row || explicit_col { continue; }
            let mut col = 0usize;
            while !free(&occupied, row, col, row_span, col_span) { col += 1; }
            cells[slot].col = col;
            column_count = column_count.max(col + col_span);
            take(&mut occupied, row, col, row_span, col_span);
            placed.push(slot);
        }
        // 自动填充：行优先，从左到右找第一个放得下的位置（只定列的项把游标移到那一列）。
        let flow = self.raw(index, "gridAutoFlow").to_lowercase();
        let column_flow = flow.split_whitespace().any(|part| part == "column");
        let dense = flow.split_whitespace().any(|part| part == "dense");
        if column_flow {
            // 列优先：沿一列向下填，行数由显式行模板决定（没有模板时按 1 行），
            // 一行满了再开下一列。Chrome 在无显式行时会把 5 项排成 5 列 1 行。
            let row_limit = rows.len().max(1);
            let mut cursor_col = 0usize;
            let mut cursor_row = 0usize;
            for slot in 0..cells.len() {
                if placed.contains(&slot) { continue; }
                let (col_span, row_span, explicit_col, cell_col) = {
                    let cell = &cells[slot];
                    (cell.col_span, cell.row_span, cell.explicit_col, cell.col)
                };
                let (mut row, mut col) = if explicit_col {
                    (0, cell_col)
                } else if dense {
                    let mut found = (0usize, 0usize);
                    'search: for candidate_col in 0.. {
                        for candidate_row in 0..row_limit {
                            if free(&occupied, candidate_row, candidate_col, row_span, col_span) {
                                found = (candidate_row, candidate_col);
                                break 'search;
                            }
                        }
                    }
                    found
                } else {
                    loop {
                        if cursor_row + row_span > row_limit {
                            cursor_col += 1;
                            cursor_row = 0;
                        }
                        if free(&occupied, cursor_row, cursor_col, row_span, col_span) {
                            break (cursor_row, cursor_col);
                        }
                        cursor_row += 1;
                    }
                };
                if col_span > 1 && explicit_col && !dense {
                    // 只定列的项仍从当前列向下找，游标按它的行推进。
                    row = cursor_row;
                    while !free(&occupied, row, col, row_span, col_span) { row += 1; }
                }
                cells[slot].row = row;
                cells[slot].col = col;
                column_count = column_count.max(col + col_span);
                take(&mut occupied, row, col, row_span, col_span);
                cursor_col = col;
                cursor_row = row + row_span;
                if cursor_row >= row_limit { cursor_col += 1; cursor_row = 0; }
                placed.push(slot);
            }
        } else {
        let mut cursor_row = 0usize;
        let mut cursor_col = 0usize;
        for slot in 0..cells.len() {
            if placed.contains(&slot) { continue; }
            let (col_span, row_span, explicit_col, cell_col) = {
                let cell = &cells[slot];
                (cell.col_span, cell.row_span, cell.explicit_col, cell.col)
            };
            if explicit_col {
                // 游标列往回退就换行，然后在这一列向下找空位（sparse 语义）。
                if cell_col < cursor_col { cursor_row += 1; }
                cursor_col = cell_col;
                let mut explicit_row_at = cursor_row;
                while !free(&occupied, explicit_row_at, cursor_col, row_span, col_span) { explicit_row_at += 1; }
                cells[slot].row = explicit_row_at;
                cells[slot].col = cursor_col;
                column_count = column_count.max(cursor_col + col_span);
                take(&mut occupied, explicit_row_at, cursor_col, row_span, col_span);
                cursor_row = explicit_row_at;
                placed.push(slot);
                continue;
            }
            let (row, col) = if dense {
                let mut found = (0usize, 0usize);
                'search: for candidate_row in 0.. {
                    for candidate_col in 0..column_count.max(1) {
                        if candidate_col + col_span > column_count.max(1) { continue; }
                        if free(&occupied, candidate_row, candidate_col, row_span, col_span) {
                            found = (candidate_row, candidate_col);
                            break 'search;
                        }
                    }
                }
                found
            } else {
                let mut row = cursor_row;
                let mut col = cursor_col;
                loop {
                    if col + col_span > column_count.max(1) {
                        col = 0;
                        row += 1;
                        continue;
                    }
                    if free(&occupied, row, col, row_span, col_span) { break; }
                    col += 1;
                    if col > column_count.max(1) { col = 0; row += 1; }
                }
                (row, col)
            };
            cells[slot].col = col;
            cells[slot].row = row;
            take(&mut occupied, row, col, row_span, col_span);
            cursor_row = row;
            cursor_col = col + col_span;
            placed.push(slot);
        }
        }
        for cell in &cells {
            column_count = column_count.max(cell.col + cell.col_span);
            row_count = row_count.max(cell.row + cell.row_span);
        }

        // subgrid 子容器的格子起源：它切片时按 (列线, 行线, 列跨, 行跨) 取父轨道。
        // 必须在定尺寸探针之前登记——探针会调 layout_box 进子容器。
        for cell in &cells {
            if cell.index == ANON { continue; }
            if template_is_subgrid(&self.raw(cell.index, "gridTemplateColumns"))
                || template_is_subgrid(&self.raw(cell.index, "gridTemplateRows")) {
                self.subgrid_origins.insert(cell.index, (cell.col, cell.row, cell.col_span, cell.row_span));
            }
        }

        // auto-fit：没有用到的尾部轨道会塌缩，剩余空间分给有内容的轨道。
        // auto-fill 保留空轨道（本函数上面已按可用宽算好数量）。
        if cols_raw.contains("auto-fit") {
            let used_columns = cells.iter().map(|cell| cell.col + cell.col_span).max().unwrap_or(0);
            if used_columns > 0 && used_columns < columns.len() {
                columns.truncate(used_columns);
                column_count = used_columns;
            }
        }

        // 隐式轨道：模板不够长时优先用 grid-auto-rows / grid-auto-columns，
        // 否则退回 auto。`repeat(auto-fill)` 已经展开成显式轨道，这里只补放置产生的额外行列。
        let explicit_columns = columns.len();
        let explicit_rows = rows.len();
        let auto_cols_raw = if crate::layout::WASM_BODY6_FAST { style_value.raw("gridAutoColumns") } else { self.raw(index, "gridAutoColumns") };
        let auto_rows_raw = if crate::layout::WASM_BODY6_FAST { style_value.raw("gridAutoRows") } else { self.raw(index, "gridAutoRows") };
        let auto_columns = parse_tracks(auto_cols_raw, cw, font_size, column_gap);
        let auto_rows = parse_tracks(auto_rows_raw, ch, font_size, row_gap);
        while columns.len() < column_count {
            let index = columns.len() - explicit_columns;
            columns.push(if auto_columns.is_empty() {
                TrackSpec::Auto
            } else {
                clone_track(&auto_columns[index % auto_columns.len()])
            });
        }
        while rows.len() < row_count {
            let index = rows.len() - explicit_rows;
            rows.push(if auto_rows.is_empty() {
                TrackSpec::Auto
            } else {
                clone_track(&auto_rows[index % auto_rows.len()])
            });
        }

        // 列宽：auto 先按占用项的最大内容宽，fr 再分剩下的空间。
        // 模板可能比格子占用到的行列更长（例如只有文本子项、或显式模板行多于自动放置），
        // 尺寸表按「占用数」与「模板长度」的较大者分配，否则下面按模板写回时会越界 panic。
        let mut column_sizes: Vec<f32> = vec![0.0; column_count.max(columns.len())];
        for (col, spec) in columns.iter().enumerate() {
            if let TrackSpec::Fixed(value) = spec { column_sizes[col] = *value; }
        }
        for (slot, cell) in cells.iter().enumerate() {
            if columns.get(cell.col).map(|spec| matches!(spec, TrackSpec::Auto)).unwrap_or(false) {
                let width = if cell.index == ANON {
                    self.anonymous_text_width(index)
                } else {
                    self.intrinsic_width(cell.index, cw, font_size)
                };
                column_sizes[cell.col] = column_sizes[cell.col].max(width);
                let _ = slot;
            }
        }
        let gaps_w = column_gap * (column_count as f32 - 1.0).max(0.0);
        let fixed_w: f32 = column_sizes.iter().sum();
        let fr_sum: f32 = columns.iter().map(|spec| match spec {
            TrackSpec::Fr(value) => *value,
            TrackSpec::MinMaxFr(_, fr) => *fr,
            _ => 0.0,
        }).sum();
        if fr_sum > 0.0 {
            let leftover = (cw - fixed_w - gaps_w).max(0.0);
            for (col, spec) in columns.iter().enumerate() {
                match spec {
                    TrackSpec::Fr(value) => { column_sizes[col] = leftover * *value / fr_sum; }
                    TrackSpec::MinMaxFr(min, value) => { column_sizes[col] = (leftover * *value / fr_sum).max(*min); }
                    _ => {}
                }
            }
        }
        // N2（#209）：定宽网格容器（cw > 0）内 Auto 列总宽超出可用宽时，向各列 min-content 外框下限做负向收缩
        // （按各列「当前宽 − 下限」超额比例分摊收缩量，收缩量不超过总可收缩余量，故永不跌破下限；Fixed 列不收缩）。
        let used_w_before_auto_shrink: f32 = column_sizes.iter().sum::<f32>() + gaps_w;
        if cw > 0.0 && used_w_before_auto_shrink > cw + 0.01 {
            let auto_cols: Vec<usize> = columns.iter().enumerate().filter(|(_, spec)| matches!(spec, TrackSpec::Auto)).map(|(i, _)| i).collect();
            if !auto_cols.is_empty() {
                let mut auto_floors: Vec<f32> = vec![0.0; auto_cols.len()];
                for (slot_i, col) in auto_cols.iter().enumerate() {
                    let mut floor = 0.0f32;
                    for cell in &cells {
                        if cell.col != *col || cell.index == ANON { continue; }
                        if columns.get(cell.col).map(|spec| matches!(spec, TrackSpec::Auto)) != Some(true) { continue; }
                        let kid_style = self.style_of(cell.index);
                        let kid_font = self.font_size_of(cell.index, font_size);
                        let mc = self.min_content_width(cell.index, cw, kid_font);
                        let pad = self.padding_edges(cell.index, &kid_style, cw, kid_font).horizontal();
                        let bor = self.border_edges(cell.index, &kid_style, cw, kid_font).horizontal();
                        let mar = self.margin_edges(cell.index, &kid_style, cw, kid_font).horizontal();
                        floor = floor.max(mc + pad + bor + mar);
                    }
                    auto_floors[slot_i] = floor.min(column_sizes[*col]);
                }
                let shrinkable: f32 = auto_cols.iter().enumerate().map(|(i, col)| (column_sizes[*col] - auto_floors[i]).max(0.0)).sum();
                if shrinkable > 0.01 {
                    let overflow_w = used_w_before_auto_shrink - cw;
                    let to_shrink = overflow_w.min(shrinkable);
                    for (i, col) in auto_cols.iter().enumerate() {
                        let excess = (column_sizes[*col] - auto_floors[i]).max(0.0);
                        column_sizes[*col] -= to_shrink * (excess / shrinkable);
                    }
                }
            }
        }
        // auto 列先按 justify-content（normal≈stretch）吃掉剩余宽度，再量 auto 行高：
        // 行高预量必须用最终列宽，否则单一 auto 列按 max-content 窄宽换行算出的行高
        // 会在列拉伸后留下幻影空白（PAT-23 菜单行 +60 / PAT-24 教程步 +34）。
        let gaps_w = column_gap * (column_count as f32 - 1.0).max(0.0);
        let used_w: f32 = column_sizes.iter().sum::<f32>() + gaps_w;
        let mut offset_x = 0.0f32;
        let free_w = if cw > 0.0 { (cw - used_w).max(0.0) } else { 0.0 };
        if free_w > 0.5 {
            match grid_content_keyword(&self.keyword(index, "justifyContent", "normal")) {
                "stretch" => {
                    let autos: Vec<usize> = columns.iter().enumerate().filter(|(_, spec)| matches!(spec, TrackSpec::Auto)).map(|(index, _)| index).collect();
                    if !autos.is_empty() {
                        let share = free_w / autos.len() as f32;
                        for index in autos { column_sizes[index] += share; }
                    }
                }
                "center" => offset_x = free_w / 2.0,
                "end" => offset_x = free_w,
                _ => {}
            }
        }

        // 把本层网格信息压栈，供 subgrid 子容器切片（列尺寸此刻已定；行尺寸先给固定值，
        // 定尺寸结束后在 place_grid 前刷新为最终值）。
        let grid_depth = self.grid_parents.len();
        let grid_col_lines = if crate::layout::WASM_BODY7_FAST { std::mem::take(&mut col_lines) } else { col_lines.clone() };
        let grid_row_lines = if crate::layout::WASM_BODY7_FAST { std::mem::take(&mut row_lines) } else { row_lines.clone() };
        self.grid_parents.push(GridInfo {
            col_sizes: column_sizes[..columns.len().min(column_sizes.len())].to_vec(),
            row_sizes: rows.iter().map(|spec| match spec { TrackSpec::Fixed(v) => *v, _ => 0.0 }).collect(),
            col_lines: grid_col_lines,
            row_lines: grid_row_lines,
        });

        // 行高：模板固定值 + 其余按内容（显式高度或量一次）。
        let mut row_sizes: Vec<f32> = vec![0.0; row_count.max(rows.len())];
        for (row, spec) in rows.iter().enumerate() {
            if let TrackSpec::Fixed(value) = spec { row_sizes[row] = *value; }
        }
        for cell in &cells {
            if row_sizes[cell.row] > 0.0 { continue; }
            // 跨行项不参与 per-row 的 max：它按 CSS Grid §8.5 均摊（见下面那趟）。
            if cell.row_span > 1 { continue; }
            let height = if cell.index == ANON {
                if crate::layout::WASM_BODY6_FAST { self.line_height_of_for_style(index, style_value, font_size) } else { self.line_height_of(index, font_size) }
            } else {
                let kid_style = self.style_of(cell.index);
                let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(cell.index, font_size) };
                match if crate::layout::WASM_BODY6_FAST { kid_style.height_len(0.0, kid_font) } else { self.length_key(cell.index, "height", 0.0, kid_font) } {
                    Some(value) => value,
                    None => {
                        let laid = self.layout_box_measure(cell.index, 0.0, 0.0, column_sizes[cell.col].max(0.0), ch, kid_font, base, None, &[]);
                        laid.rect[3]
                    }
                }
            };
            row_sizes[cell.row] = row_sizes[cell.row].max(height);
        }

        // 跨行项：按跨度从小到大，把超出已占高度的部分均摊到它跨的这几行（CSS Grid §8.5 第 3 步）。
        let mut spanning: Vec<&Cell> = cells.iter().filter(|cell| cell.row_span > 1).collect();
        spanning.sort_by_key(|cell| cell.row_span);
        for cell in spanning {
            let height = if cell.index == ANON {
                (if crate::layout::WASM_BODY6_FAST { self.line_height_of_for_style(index, style_value, font_size) } else { self.line_height_of(index, font_size) }) * cell.row_span as f32
            } else {
                let kid_style = self.style_of(cell.index);
                let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(cell.index, font_size) };
                match if crate::layout::WASM_BODY6_FAST { kid_style.height_len(0.0, kid_font) } else { self.length_key(cell.index, "height", 0.0, kid_font) } {
                    Some(value) => value,
                    None => {
                        let col_last = (cell.col + cell.col_span).min(column_sizes.len());
                        let mut col_w = column_gap * (col_last.saturating_sub(cell.col).saturating_sub(1) as f32);
                        for col in cell.col..col_last { col_w += column_sizes[col]; }
                        let laid = self.layout_box_measure(cell.index, 0.0, 0.0, col_w.max(0.0), ch, kid_font, base, None, &[]);
                        laid.rect[3]
                    }
                }
            };
            let last = (cell.row + cell.row_span).min(row_sizes.len());
            if last <= cell.row { continue; }
            let mut current = row_gap * ((last - cell.row).saturating_sub(1) as f32);
            for row in cell.row..last { current += row_sizes[row]; }
            if height > current + 0.01 {
                let share = (height - current) / (last - cell.row) as f32;
                for row in cell.row..last { row_sizes[row] += share; }
            }
        }
                // N1（#208）：行方向 Fr 剩余分配必须在 align-content:stretch 与首趟 place_grid 之前完成，
        // 否则 stretch 会把 Fr 未吃的剩余空间全灌进 Auto 行（#208 因此 row1=0、Auto 行被抬到 710）。
        // 这里直接覆写 Fr 行的临时内容测量值；minmax Fr 行满足 max(min, fr份额)。
        let row_fr_sum: f32 = rows.iter().map(|spec| match spec {
            TrackSpec::Fr(value) => *value,
            TrackSpec::MinMaxFr(_, fr) => *fr,
            _ => 0.0,
        }).sum();
        if row_fr_sum > 0.0 {
            if ch_definite && ch > 0.0 {
                let gaps_for_fr = row_gap * (row_count as f32 - 1.0).max(0.0);
                let mut non_fr_h = 0.0f32;
                for (row, spec) in rows.iter().enumerate() {
                    if !matches!(spec, TrackSpec::Fr(_) | TrackSpec::MinMaxFr(..)) {
                        non_fr_h += row_sizes.get(row).copied().unwrap_or(0.0);
                    }
                }
                let leftover_fr = (ch - non_fr_h - gaps_for_fr).max(0.0);
                for (row, spec) in rows.iter().enumerate() {
                    match spec {
                        TrackSpec::Fr(f) => { row_sizes[row] = leftover_fr * *f / row_fr_sum; }
                        TrackSpec::MinMaxFr(min, f) => { row_sizes[row] = (leftover_fr * *f / row_fr_sum).max(*min); }
                        _ => {}
                    }
                }
            } else {
                // 容器高度 auto（ch<=0）时 fr 行退回内容尺寸，但仍保留 minmax min 下限。
                for (row, spec) in rows.iter().enumerate() {
                    if let TrackSpec::MinMaxFr(min, _) = spec {
                        if row_sizes[row] < *min { row_sizes[row] = *min; }
                    }
                }
            }
        }

        // #212：行向 Auto 负向收缩（对齐 Chrome 实测 CSS Grid §12.4 水填充规则）。
        // 仅在定高内容盒 ch_definite && ch > 0 且总轨道 + gap 超出 ch 时触发：从各 Auto 行 base 下限（显式 min-height
        // 或 auto-min 内容最小高）向各自 growth limit（当前 max-content 行高）做等增量水填充；
        // 下限之和已超预算时保持在下限（与 Chrome M1/M2 一致），Fixed 与 Fr/MinMaxFr 下限不侵吞。
        let mut row_auto_water_shrunk: Vec<usize> = Vec::new();
        if ch_definite && ch > 0.0 {
            let gaps_for_auto = row_gap * (row_count as f32 - 1.0).max(0.0);
            let used_h_before_auto = row_sizes.iter().take(row_count).sum::<f32>() + gaps_for_auto;
            if used_h_before_auto > ch + 0.01 {
                let auto_rows: Vec<usize> = rows.iter().enumerate()
                    .filter(|(r, spec)| *r < row_count && matches!(spec, TrackSpec::Auto))
                    .map(|(r, _)| r)
                    .collect();
                if !auto_rows.is_empty() {
                    let mut non_auto_h = 0.0f32;
                    for (r, spec) in rows.iter().take(row_count).enumerate() {
                        if !matches!(spec, TrackSpec::Auto) { non_auto_h += row_sizes.get(r).copied().unwrap_or(0.0); }
                    }
                    let auto_budget = (ch - non_auto_h - gaps_for_auto).max(0.0);
                    let n_auto = auto_rows.len();
                    let mut bases = vec![0.0f32; n_auto];
                    let mut caps = vec![0.0f32; n_auto];
                    for (i, &r) in auto_rows.iter().enumerate() {
                        let cur = row_sizes[r];
                        caps[i] = cur;
                        let mut floor = 0.0f32;
                        for cell in &cells {
                            if cell.row != r || cell.row_span > 1 { continue; }
                            if cell.index == ANON {
                                floor = floor.max(if crate::layout::WASM_BODY6_FAST { self.line_height_of_for_style(index, style_value, font_size) } else { self.line_height_of(index, font_size) });
                                continue;
                            }
                            let kid_style = self.style_of(cell.index);
                            let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(cell.index, font_size) };
                            let chrome_v = self.padding_edges(cell.index, &kid_style, cw, kid_font).vertical()
                                + self.border_edges(cell.index, &kid_style, cw, kid_font).vertical();
                            let col_w = column_sizes.get(cell.col).copied().unwrap_or(cw).max(0.0);
                            let min_h_raw = if crate::layout::WASM_BODY6_FAST { kid_style.min_height_len(ch, kid_font) } else { self.length_key(cell.index, "minHeight", ch, kid_font) };
                            let item_floor = match min_h_raw {
                                Some(px) => {
                                    if kid_style.is_border_box() { px.max(chrome_v) } else { px.max(0.0) + chrome_v }
                                }
                                None => {
                                    let auto_c = if kid_style.overflow_visible_axis(false) {
                                        self.min_content_height(cell.index, col_w, ch, kid_font, None)
                                    } else { 0.0 };
                                    let h_opt = if crate::layout::WASM_BODY6_FAST { kid_style.height_len(ch, kid_font) } else { self.length_key(cell.index, "height", ch, kid_font) };
                                    let h_c = h_opt.map(|h| if kid_style.is_border_box() { (h - chrome_v).max(0.0) } else { h }).unwrap_or(0.0);
                                    auto_c.max(h_c) + chrome_v
                                }
                            };
                            floor = floor.max(item_floor);
                        }
                        bases[i] = floor.min(cur);
                    }
                    let sum_base: f32 = bases.iter().sum();
                    let sum_cap: f32 = caps.iter().sum();
                    if auto_budget < sum_cap - 0.01 && auto_budget >= sum_base - 0.01 && sum_cap > sum_base + 0.01 {
                        let mut target = bases.clone();
                        let mut active = vec![true; n_auto];
                        let mut active_count = n_auto;
                        for i in 0..n_auto {
                            if target[i] >= caps[i] - 0.0001 { active[i] = false; active_count -= 1; }
                        }
                        let mut remaining = (auto_budget - sum_base).max(0.0);
                        for _ in 0..(2 * n_auto + 2) {
                            if active_count == 0 || remaining <= 0.0001 { break; }
                            let share = remaining / active_count as f32;
                            let mut saturated_this = false;
                            for i in 0..n_auto {
                                if !active[i] { continue; }
                                if target[i] + share > caps[i] - 0.0001 {
                                    let room = (caps[i] - target[i]).max(0.0);
                                    target[i] = caps[i];
                                    remaining = (remaining - room).max(0.0);
                                    active[i] = false;
                                    active_count -= 1;
                                    saturated_this = true;
                                }
                            }
                            if !saturated_this {
                                for i in 0..n_auto {
                                    if active[i] { target[i] += share; }
                                }
                                remaining = 0.0;
                            }
                        }
                        for (i, &r) in auto_rows.iter().enumerate() {
                            if target[i] < row_sizes[r] - 0.01 {
                                row_sizes[r] = target[i];
                                row_auto_water_shrunk.push(r);
                            }
                        }
                    }
                }
            }
        }

        // 剩余空间分配：`align-content` / `justify-content`。
        //
        // 默认值 normal 在 grid 里等价 stretch：**auto 轨道**吃掉剩余空间。少这一步，
        // 单一 auto 轨道就永远等于内容尺寸，`place-items:center` 因此没有着力点——
        // 羊了个羊的菜单卡会贴在容器左上角，而不是居中。
        let gaps_h = row_gap * (row_count as f32 - 1.0).max(0.0);
        let used_h: f32 = row_sizes.iter().take(row_count).sum::<f32>() + gaps_h;
        let mut offset_y = 0.0f32;
        let free_h = if ch > 0.0 { (ch - used_h).max(0.0) } else { 0.0 };
        if free_h > 0.5 {
            match grid_content_keyword(&self.keyword(index, "alignContent", "normal")) {
                "stretch" => {
                    let autos: Vec<usize> = rows.iter().enumerate().filter(|(_, spec)| matches!(spec, TrackSpec::Auto)).map(|(index, _)| index).collect();
                    if !autos.is_empty() {
                        let share = free_h / autos.len() as f32;
                        for index in autos { row_sizes[index] += share; }
                    }
                }
                "center" => offset_y = free_h / 2.0,
                "end" => offset_y = free_h,
                _ => {}
            }
        }

        // 定尺寸已全量完成：把最终轨道尺寸刷回栈，供 place_grid 两趟探针里的 subgrid 子容器切片。
        if let Some(info) = self.grid_parents.get_mut(grid_depth) {
            info.col_sizes = column_sizes[..columns.len().min(column_sizes.len())].to_vec();
            info.row_sizes = row_sizes[..rows.len().min(row_sizes.len())].to_vec();
        }

        // 第一趟：按自然尺寸排，只为拿到真实内容高。        // 第一趟：按自然尺寸排，只为拿到真实内容高。
        self.place_grid(&cells, &rows, &column_sizes, &row_sizes, column_gap, row_gap, cx + offset_x, cy + offset_y, ch, font_size, base, index, false);

        // 自动行高回算：容器靠 auto 行定尺时，行高必须由**落位后**的实际外框撑起来。
        // 少了这一步，菜单卡只有 padding 那么高，子盒溢出格子外——底板不画，命中测试
        // 落到祖先上，按钮点不动。
        let mut grew = false;
        for cell in &cells {
            if cell.index == ANON { continue; }
            // 跨行项同样跳过：它的 rect[3] 是自己的高，拿来抬单行最小值会把均摊结果作废。
            if cell.row_span > 1 { continue; }
            if !rows.get(cell.row).map(|spec| matches!(spec, TrackSpec::Auto)).unwrap_or(false) { continue; }
            // #212：本次按水填充有意收缩的行不因子项自然内容高大于轨道而再抬回去（Chrome 允许子项在收缩轨道内居中双向溢出）。
            if !row_auto_water_shrunk.is_empty() && row_auto_water_shrunk.contains(&cell.row) { continue; }
            let used = match self.out.get(cell.index).and_then(|slot| slot.as_ref()) {
                Some(entry) => {
                    let kid_style = self.style_of(cell.index);
                    let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(cell.index, font_size) };
                    let margin = self.margin_edges(cell.index, &kid_style, cw, kid_font);
                    entry.rect[3] + margin.vertical()
                }
                None => 0.0,
            };
            if used > row_sizes[cell.row] + 0.01 {
                row_sizes[cell.row] = used;
                grew = true;
            }
        }
        // 第二趟：行高已定，stretch 的项这时才撑到行高（居中/靠端也按最终尺寸算）。
        let _ = grew;
        self.place_grid(&cells, &rows, &column_sizes, &row_sizes, column_gap, row_gap, cx + offset_x, cy + offset_y, ch, font_size, base, index, true);

        self.grid_parents.truncate(grid_depth);
let total_rows: f32 = row_sizes.iter().sum::<f32>() + row_gap * (row_count as f32 - 1.0).max(0.0);
        // 非定高（height:auto，ch 仅来自 min-height 下限或 0）取 max(min-height 下限, 轨道总高)，不按 min-height 截断内容（#220）。
        if ch_definite && ch > 0.0 { ch } else { ch.max(total_rows).max(0.0) }
    }



    /// 把格子里的项摆到各自的位置上。
    ///
    /// 三条语义缺一不可（羊了个羊的菜单卡三条全踩过）：
    ///  - 显式 width/height 优先，不能被格子的可用尺寸覆盖；
    ///  - justify-items / align-items 不是 stretch 时尺寸取 fit-content 并居中/靠端；
    ///  - 高度 auto 时**不**强制成行高，否则回算自然高度拿到的只是被压扁后的值。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn place_grid(
        &mut self,
        cells: &[Cell],
        rows: &[TrackSpec],
        column_sizes: &[f32],
        row_sizes: &[f32],
        column_gap: f32,
        row_gap: f32,
        cx: f32,
        cy: f32,
        ch: f32,
        font_size: f32,
        base: Option<[f32; 4]>,
        container: usize,
        // 第一趟按自然尺寸排（行高要靠它回算），第二趟才把 stretch 的项撑到行高。
        final_pass: bool,
    ) {
        let container_style = if crate::layout::WASM_BODY6_FAST { Some(self.style_of(container)) } else { None };
        let justify = grid_align_keyword(if let Some(style_value) = container_style {
            style_value.keyword("justifyItems", "normal")
        } else {
            self.keyword(container, "justifyItems", "normal")
        });
        let align = grid_align_keyword(if let Some(style_value) = container_style {
            style_value.keyword("alignItems", "normal")
        } else {
            self.keyword(container, "alignItems", "normal")
        });
        let _ = rows;
        for cell in cells {
            let mut x = cx;
            for col in 0..cell.col { x += column_sizes[col] + column_gap; }
            let mut y = cy;
            for row in 0..cell.row { y += row_sizes[row] + row_gap; }
            let mut width = 0.0f32;
            for offset in 0..cell.col_span {
                if let Some(size) = column_sizes.get(cell.col + offset) { width += *size; }
            }
            width += column_gap * (cell.col_span as f32 - 1.0).max(0.0);
            let mut height = 0.0f32;
            for offset in 0..cell.row_span {
                if let Some(size) = row_sizes.get(cell.row + offset) { height += *size; }
            }
            height += row_gap * (cell.row_span as f32 - 1.0).max(0.0);

            if cell.index == ANON {
                // 匿名文本项：justify-items / align-items 决定它在格子里的位置；
                // 不是 stretch 时尺寸是 shrink-to-fit（宽取最大内容宽，高取行盒高）。
                let max_content = self.anonymous_text_width(container);
                let natural_h = self.line_height_of(container, font_size);
                let item_w = if justify == "stretch" { width } else { max_content.min(width) };
                let item_h = if align == "stretch" { height } else { natural_h.min(height) };
                let item_x = x + match justify {
                    "center" => (width - item_w) / 2.0,
                    "end" => width - item_w,
                    _ => 0.0,
                };
                let item_y = y + match align {
                    "center" => (height - item_h) / 2.0,
                    "end" => height - item_h,
                    _ => 0.0,
                };
                self.inline_fill(container, item_x, item_y, item_w, item_h, font_size, base, true, &[]);
                continue;
            }

            let kid_style = self.style_of(cell.index);
            let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(cell.index, font_size) };
            let self_justify = if crate::layout::WASM_BODY6_FAST { kid_style.keyword("justifySelf", "auto") } else { self.keyword(cell.index, "justifySelf", "auto") };
            let self_align = if crate::layout::WASM_BODY6_FAST { kid_style.keyword("alignSelf", "auto") } else { self.keyword(cell.index, "alignSelf", "auto") };
            let cell_justify = if self_justify.is_empty() || self_justify == "auto" || self_justify == "normal" {
                justify
            } else {
                grid_align_keyword(self_justify)
            };
            let cell_align = if self_align.is_empty() || self_align == "auto" || self_align == "normal" {
                align
            } else {
                grid_align_keyword(self_align)
            };
            let kid_margin = self.margin_edges(cell.index, &kid_style, width, kid_font);
            let kid_padding = self.padding_edges(cell.index, &kid_style, width, kid_font);
            let kid_border = self.border_edges(cell.index, &kid_style, width, kid_font);
            let chrome = kid_padding.horizontal() + kid_border.horizontal();
            let chrome_v = kid_padding.vertical() + kid_border.vertical();
            let border_box = self.keyword(cell.index, "boxSizing", "content-box") == "border-box";
            let avail_w = (width - kid_margin.horizontal()).max(0.0);
            let declared_w = self.length_key(cell.index, "width", width, kid_font);
            let declared_h = self.length_key(cell.index, "height", height, kid_font);
            let content_w = match declared_w {
                Some(value) => if border_box { (value - chrome).max(0.0) } else { value.max(0.0) },
                None if cell_justify == "stretch" => (avail_w - chrome).max(0.0),
                None => self
                    .intrinsic_width(cell.index, avail_w, kid_font)
                    .min((avail_w - chrome).max(0.0))
                    .max(0.0),
            };
            let content_h = match declared_h {
                Some(value) => Some(if border_box { (value - chrome_v).max(0.0) } else { value.max(0.0) }),
                // 第一趟不撑：撑了子项就永远只有行高那么高，回算自然高度时拿到的是
                // 自己被压扁后的值（菜单卡 60px → 内容溢出格子外）。
                None if final_pass && cell_align == "stretch" => Some((height - kid_margin.vertical() - chrome_v).max(0.0)),
                None => None,
            };
            let forced = Some((content_w, content_h));
            let laid = self.layout_box(cell.index, x + kid_margin.left, y + kid_margin.top, avail_w, ch, kid_font, base, forced, &[]);
            let used_w = laid.rect[2] + kid_margin.horizontal();
            let used_h = laid.rect[3] + kid_margin.vertical();
            let dx = match cell_justify {
                "center" => (width - used_w) / 2.0,
                "end" => width - used_w,
                _ => 0.0,
            };
            let dy = match cell_align {
                "center" => (height - used_h) / 2.0,
                "end" => height - used_h,
                _ => 0.0,
            };
            if dx.abs() > 0.01 || dy.abs() > 0.01 {
                self.layout_box(cell.index, x + kid_margin.left + dx, y + kid_margin.top + dy, avail_w, ch, kid_font, base, forced, &[]);
            }
        }
    }
}

#[cfg(test)]
mod n12_grid_tests {
    use super::{parse_tracks, parse_tracks_b6, parse_track_token_with_font, TrackSpec};

    #[test]
    fn n12_minmax_fr_keeps_rem_min_and_factor_across_parsers() {
        for tracks in [
            parse_tracks("minmax(10rem,1fr) auto", 728.0, 16.0, 18.0),
            parse_tracks_b6("minmax(10rem,1fr) auto", 728.0, 16.0, 18.0),
        ] {
            assert_eq!(tracks.len(), 2);
            match tracks[0] {
                TrackSpec::MinMaxFr(min, fr) => {
                    assert!((min - 160.0).abs() < 1e-4, "10rem should resolve to 160px, got {min}");
                    assert!((fr - 1.0).abs() < 1e-6);
                }
                _ => panic!("expected MinMaxFr for minmax(10rem,1fr)"),
            }
            assert!(matches!(tracks[1], TrackSpec::Auto));
        }
        // em / % / px 下限解析
        match parse_track_token_with_font("minmax(2em, 2fr)", 500.0, 12.0) {
            TrackSpec::MinMaxFr(min, fr) => {
                assert!((min - 24.0).abs() < 1e-4);
                assert!((fr - 2.0).abs() < 1e-6);
            }
            _ => panic!("expected em min MinMaxFr"),
        }
        match parse_track_token_with_font("minmax(10%, 1fr)", 400.0, 16.0) {
            TrackSpec::MinMaxFr(min, _) => assert!((min - 40.0).abs() < 1e-4),
            _ => panic!("expected % min MinMaxFr"),
        }
        // min 内含嵌套括号逗号的 min() 函数
        match parse_track_token_with_font("minmax(min(10rem, 200px), 1fr)", 400.0, 16.0) {
            TrackSpec::MinMaxFr(min, _) => assert!((min - 160.0).abs() < 1e-4),
            _ => panic!("expected nested comma min MaxFr"),
        }
        // 非 fr 上限 minmax 保持原「取上限」语义；普通 token 行为不变
        assert!(matches!(parse_track_token_with_font("minmax(100px, 200px)", 400.0, 16.0), TrackSpec::Fixed(v) if (v - 200.0).abs() < 1e-4));
        assert!(matches!(parse_track_token_with_font("1fr", 400.0, 16.0), TrackSpec::Fr(v) if (v - 1.0).abs() < 1e-6));
        assert!(matches!(parse_track_token_with_font("auto", 400.0, 16.0), TrackSpec::Auto));
        assert!(matches!(parse_track_token_with_font("24px", 400.0, 16.0), TrackSpec::Fixed(v) if (v - 24.0).abs() < 1e-4));
    }
}
