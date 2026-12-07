//! 计算样式 -> 数值。只认布局要用的那几类：长度、百分比、关键字。

use serde_json::Value;

pub fn text_of(style: &Value, key: &str) -> String {
    style
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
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

/// 百分比相对 basis；em 相对 font；其余按绝对长度。
pub fn resolved(token: &str, basis: f32, font: f32) -> Option<f32> {
    let text = token.trim();
    if let Some(number) = text.strip_suffix('%') {
        return number.trim().parse::<f32>().ok().map(|value| basis * value / 100.0);
    }
    if let Some(number) = text.strip_suffix("em") {
        return number.trim().parse::<f32>().ok().map(|value| value * font);
    }
    if let Some(number) = text.strip_suffix("rem") {
        return number.trim().parse::<f32>().ok().map(|value| value * 16.0);
    }
    length(text)
}

pub fn resolved_px(style: &Value, key: &str, basis: f32, font: f32) -> f32 {
    resolved(&text_of(style, key), basis, font).unwrap_or(0.0)
}

pub fn keyword(style: &Value, key: &str, fallback: &str) -> String {
    let value = text_of(style, key);
    if value.is_empty() { fallback.to_string() } else { value }
}
