//! 计算样式 -> 数值。只认布局要用的那几类：长度、百分比、关键字。

use serde_json::Value;

pub fn text_of<'a>(style: &'a Value, key: &str) -> &'a str {
    style
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
}

/// 绝对长度。auto / none / normal / 空 都是 None（调用方自己决定含义）。
pub fn length(token: &str) -> Option<f32> {
    let text = token.trim();
    if text.is_empty() || text == "auto" || text == "none" || text == "normal" {
        return None;
    }
    if let Some(number) = text.strip_suffix("px") {
        return number.trim().parse::<f32>().ok();
    }
    text.parse::<f32>().ok()
}

pub fn px(style: &Value, key: &str) -> f32 {
    length(&text_of(style, key)).unwrap_or(0.0)
}

/// 当前 computed font 的 "0" glyph advance（ch 单位）：JS 侧 measure('0') 随样式写入 chWidth。
pub fn ch_width(style: &Value) -> f32 {
    let raw = text_of(style, "chWidth");
    if raw.is_empty() { 0.0 } else { length(raw).unwrap_or(0.0).max(0.0) }
}

/// 判断长度文本里是否有 ch 单位（按 token 边界，避免把 calc 的字母误判）。
pub fn contains_ch_unit(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() < 3 { return false; }
    for index in 0..bytes.len() - 2 {
        let c = bytes[index + 1];
        let h = bytes[index + 2];
        if (c == b'c' || c == b'C') && (h == b'h' || h == b'H') {
            let prev = bytes[index];
            let after = bytes.get(index + 3).copied();
            if (prev.is_ascii_digit() || prev == b'.') && after.map_or(true, |b| !b.is_ascii_alphanumeric()) {
                return true;
            }
        }
    }
    false
}

/// 顶层逗号切分（尊重括号嵌套）：`min(50%, 160px)` → ["50%", "160px"]。
fn split_args(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut start = 0usize;
    for (index, ch) in text.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth -= 1,
            ',' if depth == 0 => {
                out.push(text[start..index].trim());
                start = index + 1;
            }
            _ => {}
        }
    }
    let tail = text[start..].trim();
    if !tail.is_empty() { out.push(tail); }
    out
}

/// 普通长度直接返回。数学函数只比较前缀，不为每次属性读取分配小写副本。
fn math_function(text: &str) -> Option<(&'static str, &str)> {
    if !matches!(text.as_bytes().first(), Some(b'c' | b'C' | b'm' | b'M')) { return None; }
    for name in ["calc", "min", "max", "clamp"] {
        if text.get(..name.len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case(name)) {
            let rest = text[name.len()..].trim_start();
            if rest.starts_with('(') { return Some((name, rest)); }
        }
    }
    None
}

fn skip_space(text: &str, pos: &mut usize) {
    while let Some(ch) = text[*pos..].chars().next() {
        if ch.is_whitespace() { *pos += ch.len_utf8(); } else { break; }
    }
}

/// 一个操作数：括号、函数调用、或数字+单位。
fn parse_primary(text: &str, pos: &mut usize, basis: f32, font: f32, ch: f32) -> Option<f32> {
    skip_space(text, pos);
    let rest = &text[*pos..];
    if rest.is_empty() { return None; }
    if rest.starts_with('(') {
        *pos += 1;
        let value = parse_sum(text, pos, basis, font, ch)?;
        skip_space(text, pos);
        if text[*pos..].starts_with(')') { *pos += 1; }
        return Some(value);
    }
    // 函数调用：calc/min/max/clamp（也允许嵌套在里面）
    let name_len = rest.chars().take_while(|ch| ch.is_ascii_alphabetic()).count();
    if name_len > 0 && rest[name_len..].trim_start().starts_with('(') {
        *pos += name_len;
        skip_space(text, pos);
        let open = *pos;
        *pos += 1;
        let mut depth = 1i32;
        let mut end = *pos;
        for (offset, ch) in text[*pos..].char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 { end = *pos + offset; break; }
                }
                _ => {}
            }
        }
        if depth != 0 { return None; }
        let inner = &text[open + 1..end];
        *pos = end + 1;
        return Some(eval_math(inner, basis, font, ch));
    }
    let length = rest.chars().take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '.' || *ch == '%' || *ch == '-' || *ch == '+').count();
    let token = &rest[..length];
    *pos += length;
    resolved_single(token, basis, font, ch)
}

fn parse_product(text: &str, pos: &mut usize, basis: f32, font: f32, ch: f32) -> Option<f32> {
    let mut value = parse_primary(text, pos, basis, font, ch)?;
    loop {
        skip_space(text, pos);
        let rest = &text[*pos..];
        if let Some(stripped) = rest.strip_prefix('*') {
            let _ = stripped;
            *pos += 1;
            value *= parse_primary(text, pos, basis, font, ch)?;
        } else if rest.starts_with('/') {
            *pos += 1;
            let divisor = parse_primary(text, pos, basis, font, ch)?;
            if divisor == 0.0 { return None; }
            value /= divisor;
        } else {
            break;
        }
    }
    Some(value)
}

fn parse_sum(text: &str, pos: &mut usize, basis: f32, font: f32, ch: f32) -> Option<f32> {
    let mut value = parse_product(text, pos, basis, font, ch)?;
    loop {
        skip_space(text, pos);
        let rest = &text[*pos..];
        if rest.starts_with('+') {
            *pos += 1;
            value += parse_product(text, pos, basis, font, ch)?;
        } else if rest.starts_with('-') {
            *pos += 1;
            value -= parse_product(text, pos, basis, font, ch)?;
        } else {
            break;
        }
    }
    Some(value)
}

/// `calc()` / `min()` / `max()` / `clamp()` 求值；不是数学函数就按单个长度解。
pub fn eval_math(expr: &str, basis: f32, font: f32, ch: f32) -> f32 {
    let text = expr.trim();
    if let Some((name, rest)) = math_function(text) {
        if let Some(inner) = rest.strip_prefix('(').and_then(|value| value.strip_suffix(')')) {
            let args = split_args(inner);
            let values: Vec<f32> = args.iter().map(|arg| eval_math(arg, basis, font, ch)).collect();
            return match name {
                "calc" => values.first().copied().unwrap_or(0.0),
                "min" => values.iter().copied().reduce(f32::min).unwrap_or(0.0),
                "max" => values.iter().copied().reduce(f32::max).unwrap_or(0.0),
                _ => {
                    let low = values.first().copied().unwrap_or(0.0);
                    let mid = values.get(1).copied().unwrap_or(low);
                    let high = values.get(2).copied().unwrap_or(mid);
                    mid.max(low).min(high)
                }
            };
        }
    }
    let mut pos = 0usize;
    parse_sum(text, &mut pos, basis, font, ch).unwrap_or(0.0)
}

/// 单个 token：百分比 / em / rem / px / 纯数字。
fn resolved_single(token: &str, basis: f32, font: f32, ch: f32) -> Option<f32> {
    let text = token.trim();
    if text.is_empty() { return None; }
    if let Some(number) = text.strip_suffix('%') {
        return number.trim().parse::<f32>().ok().map(|value| basis * value / 100.0);
    }
    // rem 必须先于 em 判： "25rem" 也以 em 结尾，先截 em 会得到 "25r" 解析失败返回 0，
    // 于是 min(25rem, 100%) 在内核里恒为 0（盒子头菜单 NAV 宽 0、按钮 0.22px 点不到）。
    if let Some(number) = text.strip_suffix("rem") {
        return number.trim().parse::<f32>().ok().map(|value| value * 16.0);
    }
    if let Some(number) = text.strip_suffix("ch") {
        // chWidth 未注入（旧管线或回退开关）时保持旧语义：不解析，避免把长度误算成 0。
        if ch > 0.0 {
            return number.trim().parse::<f32>().ok().map(|value| value * ch);
        }
        return None;
    }
    if let Some(number) = text.strip_suffix("em") {
        return number.trim().parse::<f32>().ok().map(|value| value * font);
    }
    length(text)
}
/// 常见整数 `12px` / `-4px` 的快速解析；小数/科学计数法仍走 f32::from_str，
/// 保证与原来逐字节相同的 f32 舍入结果（不能自己做十进制累加）。
#[inline]
fn fast_px(text: &str) -> Option<f32> {
    let bytes = text.as_bytes();
    if bytes.len() < 3 || !bytes.ends_with(b"px") {
        return None;
    }
    let number = &bytes[..bytes.len() - 2];
    let mut index = 0usize;
    let negative = match number.first() {
        Some(b'-') => { index = 1; true }
        Some(b'+') => { index = 1; false }
        _ => false,
    };
    let start = index;
    let mut whole = 0u64;
    while index < number.len() && number[index].is_ascii_digit() {
        whole = whole * 10 + u64::from(number[index] - b'0');
        index += 1;
        if index - start > 8 {
            return None;
        }
    }
    if index == start || index != number.len() {
        return None;
    }
    let value = whole as f32;
    Some(if negative { -value } else { value })
}

/// 百分比相对 basis；em 相对 font；其余按绝对长度。数学函数交给 eval_math。
pub fn resolved(token: &str, basis: f32, font: f32, ch: f32) -> Option<f32> {
    let text = token.trim();
    if let Some(value) = fast_px(text) {
        return Some(value);
    }
    if math_function(text).is_some() { return Some(eval_math(text, basis, font, ch)); }
    resolved_single(text, basis, font, ch)
}

pub fn resolved_px(style: &Value, key: &str, basis: f32, font: f32) -> f32 {
    resolved(&text_of(style, key), basis, font, ch_width(style)).unwrap_or(0.0)
}

pub fn keyword<'a>(style: &'a Value, key: &str, fallback: &'a str) -> &'a str {
    let value = text_of(style, key);
    if value.is_empty() { fallback } else { value }
}

/// §4/§11.1 changed_mask 位表（10 位，保留位必须为 0）。
pub const MASK_FONT: u16 = 0x0001;
pub const MASK_TEXT: u16 = 0x0002;
pub const MASK_BOX: u16 = 0x0004;
pub const MASK_FLEX: u16 = 0x0008;
pub const MASK_GRID: u16 = 0x0010;
pub const MASK_ALIGN: u16 = 0x0020;
pub const MASK_TABLE: u16 = 0x0040;
pub const MASK_MULTICOL: u16 = 0x0080;
pub const MASK_CONTAINER: u16 = 0x0100;
pub const MASK_FIRST_LINE: u16 = 0x0200;
pub const MASK_ALL: u16 = 0x03FF;

/// 键 → changed_mask 位；`None` 表示未知键（调用方保守按 MASK_ALL）。
pub fn key_mask(key: &str) -> Option<u16> {
    let mask = match key {
        "fontSize" | "lineHeight" | "letterSpacing" | "wordSpacing" | "textTransform" | "fontFamily"
        | "fontWeight" | "fontStyle" | "fontStretch" | "fontVariantNumeric" | "fontFeatureSettings"
        | "fontKerning" | "direction" | "font_metrics_id" => MASK_FONT,
        "whiteSpace" | "textAlign" | "textIndent" | "verticalAlign" => MASK_TEXT,
        "display" | "position" | "boxSizing" | "width" | "height" | "minWidth" | "minHeight"
        | "maxWidth" | "maxHeight" | "marginTop" | "marginRight" | "marginBottom" | "marginLeft"
        | "paddingTop" | "paddingRight" | "paddingBottom" | "paddingLeft"
        | "borderTopWidth" | "borderRightWidth" | "borderBottomWidth" | "borderLeftWidth"
        | "top" | "right" | "bottom" | "left" | "float" | "clear" | "overflow" => MASK_BOX,
        "flexDirection" | "flexWrap" | "flexGrow" | "flexShrink" | "flexBasis" => MASK_FLEX,
        "gridTemplateColumns" | "gridTemplateRows" | "gridAutoFlow" | "gridColumnStart"
        | "gridColumnEnd" | "gridRowStart" | "gridRowEnd" | "gridAutoColumns" | "gridAutoRows"
        | "gridTemplateAreas" | "gridArea" => MASK_GRID,
        "justifyContent" | "alignContent" | "alignItems" | "alignSelf" | "justifyItems"
        | "justifySelf" | "rowGap" | "columnGap" | "gap" | "order" => MASK_ALIGN,
        "tableLayout" | "borderCollapse" | "borderSpacing" | "captionSide" => MASK_TABLE,
        "columnCount" | "columnWidth" | "columnFill" | "columns" => MASK_MULTICOL,
        "containerType" | "containerName" | "aspectRatio" | "webkitLineClamp" => MASK_CONTAINER,
        // 仅绘制层字段：不影响布局盒，变化时 changed_mask=0（内核忽略）。
        "opacity" | "visibility" | "zIndex" => 0,
        _ => return None,
    };
    Some(mask)
}

#[cfg(test)]
mod tests {
    use super::{contains_ch_unit, key_mask, resolved, MASK_TEXT};

    #[test]
    fn vertical_align_maps_to_text_mask_not_unknown() {
        assert_eq!(key_mask("verticalAlign"), Some(MASK_TEXT));
        assert_ne!(key_mask("verticalAlign"), None);
    }

    #[test]
    fn math_names_ignore_ascii_case_and_keep_unit_bases() {
        assert_eq!(resolved("CaLc(50% - 2em)", 200.0, 12.0, 7.5), Some(76.0));
        assert_eq!(resolved("mIn (25rem, 100%)", 640.0, 12.0, 7.5), Some(400.0));
        assert_eq!(resolved("MAX(10px, 25%)", 80.0, 12.0, 7.5), Some(20.0));
        assert_eq!(resolved("cLaMp(8px, 4em, 30px)", 80.0, 12.0, 7.5), Some(30.0));
        assert_eq!(resolved("min-content", 80.0, 12.0, 7.5), None);
        assert_eq!(resolved("m宽度", 80.0, 12.0, 7.5), None);
        assert_eq!(resolved("46ch", 530.0, 14.0, 7.546875), Some(347.15625));
        assert_eq!(resolved("calc(50% - 2ch)", 400.0, 14.0, 7.546875), Some(184.90625));
        assert_eq!(resolved("min(46ch, 100%)", 640.0, 14.0, 7.546875), Some(347.15625));
        assert_eq!(resolved("46ch", 530.0, 14.0, 0.0), None);
        assert!(contains_ch_unit("calc(46ch - 2px)"));
        assert!(!contains_ch_unit("calc(10px + 2px)"));
    }
}
