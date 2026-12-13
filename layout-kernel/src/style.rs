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

fn skip_space(text: &str, pos: &mut usize) {
    while let Some(ch) = text[*pos..].chars().next() {
        if ch.is_whitespace() { *pos += ch.len_utf8(); } else { break; }
    }
}

/// 一个操作数：括号、函数调用、或数字+单位。
fn parse_primary(text: &str, pos: &mut usize, basis: f32, font: f32) -> Option<f32> {
    skip_space(text, pos);
    let rest = &text[*pos..];
    if rest.is_empty() { return None; }
    if rest.starts_with('(') {
        *pos += 1;
        let value = parse_sum(text, pos, basis, font)?;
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
        return Some(eval_math(inner, basis, font));
    }
    let length = rest.chars().take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '.' || *ch == '%' || *ch == '-' || *ch == '+').count();
    let token = &rest[..length];
    *pos += length;
    resolved_single(token, basis, font)
}

fn parse_product(text: &str, pos: &mut usize, basis: f32, font: f32) -> Option<f32> {
    let mut value = parse_primary(text, pos, basis, font)?;
    loop {
        skip_space(text, pos);
        let rest = &text[*pos..];
        if let Some(stripped) = rest.strip_prefix('*') {
            let _ = stripped;
            *pos += 1;
            value *= parse_primary(text, pos, basis, font)?;
        } else if rest.starts_with('/') {
            *pos += 1;
            let divisor = parse_primary(text, pos, basis, font)?;
            if divisor == 0.0 { return None; }
            value /= divisor;
        } else {
            break;
        }
    }
    Some(value)
}

fn parse_sum(text: &str, pos: &mut usize, basis: f32, font: f32) -> Option<f32> {
    let mut value = parse_product(text, pos, basis, font)?;
    loop {
        skip_space(text, pos);
        let rest = &text[*pos..];
        if rest.starts_with('+') {
            *pos += 1;
            value += parse_product(text, pos, basis, font)?;
        } else if rest.starts_with('-') {
            *pos += 1;
            value -= parse_product(text, pos, basis, font)?;
        } else {
            break;
        }
    }
    Some(value)
}

/// `calc()` / `min()` / `max()` / `clamp()` 求值；不是数学函数就按单个长度解。
pub fn eval_math(expr: &str, basis: f32, font: f32) -> f32 {
    let text = expr.trim();
    let lower = text.to_ascii_lowercase();
    for name in ["calc", "min", "max", "clamp"] {
        if lower.starts_with(name) {
            let rest = text[name.len()..].trim_start();
            if let Some(inner) = rest.strip_prefix('(').and_then(|value| value.strip_suffix(')')) {
                let args = split_args(inner);
                let values: Vec<f32> = args.iter().map(|arg| eval_math(arg, basis, font)).collect();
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
    }
    let mut pos = 0usize;
    parse_sum(text, &mut pos, basis, font).unwrap_or(0.0)
}

/// 单个 token：百分比 / em / rem / px / 纯数字。
fn resolved_single(token: &str, basis: f32, font: f32) -> Option<f32> {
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
    if let Some(number) = text.strip_suffix("em") {
        return number.trim().parse::<f32>().ok().map(|value| value * font);
    }
    length(text)
}
/// 百分比相对 basis；em 相对 font；其余按绝对长度。数学函数交给 eval_math。
pub fn resolved(token: &str, basis: f32, font: f32) -> Option<f32> {
    let text = token.trim();
    let lower = text.to_ascii_lowercase();
    for name in ["calc", "min", "max", "clamp"] {
        if lower.starts_with(name) && lower[name.len()..].trim_start().starts_with('(') {
            return Some(eval_math(text, basis, font));
        }
    }
    resolved_single(text, basis, font)
}

pub fn resolved_px(style: &Value, key: &str, basis: f32, font: f32) -> f32 {
    resolved(&text_of(style, key), basis, font).unwrap_or(0.0)
}

pub fn keyword<'a>(style: &'a Value, key: &str, fallback: &'a str) -> &'a str {
    let value = text_of(style, key);
    if value.is_empty() { fallback } else { value }
}
