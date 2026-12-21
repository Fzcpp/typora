use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fmt::Write as FmtWrite;
use std::rc::Rc;

use serde_json::Value;

use super::*;

type StyleKey = Cow<'static, str>;

#[derive(Clone, Copy, PartialEq, Eq)]
struct StyleSpan {
    start: u32,
    len: u32,
}

/// 原始样式值（仅用于 changed_mask 对拍与未编译键兜底，热布局路径不读）。
/// WasmBody9 快路径用 Span 引用 CompiledStyle.arena 内的连续字符串，解码零散分配。
#[allow(dead_code)]
#[derive(Clone, PartialEq)]
pub(crate) enum StyleRaw {
    Null,
    Str(Rc<str>),
    Span(u32, u32),
    Num(f64),
    Bool(bool),
    Other(Box<str>),
}

macro_rules! style_fields {
    ($($name:ident => $key:literal,)*) => {
        #[derive(Clone, Copy)]
        #[repr(usize)]
        enum Field { $($name,)* }
        const FIELD_COUNT: usize = [$(Field::$name,)*].len();
        const FIELD_SPECS: &[(Field, &str)] = &[$( (Field::$name, $key), )*];
        fn field_index(key: &str) -> Option<usize> {
            match key { $($key => Some(Field::$name as usize),)* _ => None }
        }
        /// Field 下标 → 该 key 在 FIELD_SPECS 全部 key 字典序中的 rank（测试校验用）。
        #[cfg(test)]
        const FIELD_SORT_RANK: [u16; FIELD_COUNT] = [23, 75, 11, 87, 52, 66, 65, 64, 63, 62, 61, 59, 60, 74, 73, 71, 72, 9, 7, 4, 6, 82, 76, 10, 56, 29, 14, 69, 70, 25, 28, 26, 27, 24, 53, 54, 1, 2, 0, 55, 68, 77, 17, 38, 15, 18, 16, 19, 50, 51, 49, 41, 40, 42, 45, 44, 48, 47, 39, 43, 46, 78, 5, 8, 12, 21, 20, 3, 85, 33, 58, 57, 88, 81, 79, 80, 86, 22, 30, 37, 35, 34, 36, 31, 32, 83, 13, 67, 84, 89];
        /// rank → Field 下标（typed 无 extra 时按此顺序直接产出有序 raw_pairs，免排序）。
        const FIELD_SORT_ORDER: [u16; FIELD_COUNT] = [38, 36, 37, 67, 19, 62, 20, 18, 63, 17, 23, 2, 64, 86, 26, 44, 46, 42, 45, 47, 66, 65, 77, 0, 33, 29, 31, 32, 30, 25, 78, 83, 84, 69, 81, 80, 82, 79, 43, 58, 52, 51, 53, 59, 55, 54, 60, 57, 56, 50, 48, 49, 4, 34, 35, 39, 24, 71, 70, 11, 12, 10, 9, 8, 7, 6, 5, 87, 40, 27, 28, 15, 16, 14, 13, 1, 22, 41, 61, 74, 75, 73, 21, 85, 88, 68, 76, 3, 72, 89];
    };
}

style_fields! {
    Display => "display",
    Position => "position",
    BoxSizing => "boxSizing",
    Width => "width",
    Height => "height",
    MinWidth => "minWidth",
    MinHeight => "minHeight",
    MaxWidth => "maxWidth",
    MaxHeight => "maxHeight",
    MarginTop => "marginTop",
    MarginRight => "marginRight",
    MarginBottom => "marginBottom",
    MarginLeft => "marginLeft",
    PaddingTop => "paddingTop",
    PaddingRight => "paddingRight",
    PaddingBottom => "paddingBottom",
    PaddingLeft => "paddingLeft",
    BorderTopWidth => "borderTopWidth",
    BorderRightWidth => "borderRightWidth",
    BorderBottomWidth => "borderBottomWidth",
    BorderLeftWidth => "borderLeftWidth",
    Top => "top",
    Right => "right",
    Bottom => "bottom",
    Left => "left",
    Float => "float",
    Clear => "clear",
    Overflow => "overflow",
    OverflowX => "overflowX",
    FlexDirection => "flexDirection",
    FlexWrap => "flexWrap",
    FlexGrow => "flexGrow",
    FlexShrink => "flexShrink",
    FlexBasis => "flexBasis",
    JustifyContent => "justifyContent",
    JustifyItems => "justifyItems",
    AlignItems => "alignItems",
    AlignSelf => "alignSelf",
    AlignContent => "alignContent",
    JustifySelf => "justifySelf",
    Order => "order",
    RowGap => "rowGap",
    ColumnGap => "columnGap",
    Gap => "gap",
    ColumnCount => "columnCount",
    ColumnWidth => "columnWidth",
    ColumnFill => "columnFill",
    Columns => "columns",
    GridTemplateColumns => "gridTemplateColumns",
    GridTemplateRows => "gridTemplateRows",
    GridTemplateAreas => "gridTemplateAreas",
    GridAutoFlow => "gridAutoFlow",
    GridAutoColumns => "gridAutoColumns",
    GridAutoRows => "gridAutoRows",
    GridColumnStart => "gridColumnStart",
    GridColumnEnd => "gridColumnEnd",
    GridRowStart => "gridRowStart",
    GridRowEnd => "gridRowEnd",
    GridArea => "gridArea",
    GridColumn => "gridColumn",
    GridRow => "gridRow",
    TableLayout => "tableLayout",
    BorderCollapse => "borderCollapse",
    BorderSpacing => "borderSpacing",
    CaptionSide => "captionSide",
    ContainerType => "containerType",
    ContainerName => "containerName",
    AspectRatio => "aspectRatio",
    WebkitLineClamp => "webkitLineClamp",
    FontSize => "fontSize",
    LineHeight => "lineHeight",
    LetterSpacing => "letterSpacing",
    WordSpacing => "wordSpacing",
    TextTransform => "textTransform",
    TextAlign => "textAlign",
    TextIndent => "textIndent",
    WhiteSpace => "whiteSpace",
    Direction => "direction",
    FontFamily => "fontFamily",
    FontWeight => "fontWeight",
    FontStyle => "fontStyle",
    FontStretch => "fontStretch",
    FontVariantNumeric => "fontVariantNumeric",
    FontFeatureSettings => "fontFeatureSettings",
    FontKerning => "fontKerning",
    VerticalAlign => "verticalAlign",
    ChWidth => "chWidth",
    Opacity => "opacity",
    Visibility => "visibility",
    ZIndex => "zIndex",
}

/// 预解析的长度缓存（与旧 Engine 每帧 StyleLengths 完全一致）。
#[derive(Clone, Copy)]
struct StyleLengths {
    line_height: CachedLength,
    line_height_kind: LineHeightKind,
    width: CachedLength,
    height: CachedLength,
    min_width: CachedLength,
    min_height: CachedLength,
    max_width: CachedLength,
    max_height: CachedLength,
    top: CachedLength,
    right: CachedLength,
    bottom: CachedLength,
    left: CachedLength,
    column_width: CachedLength,
    column_gap: CachedLength,
    row_gap: CachedLength,
    flex_basis: CachedLength,
    flex_grow: CachedLength,
    flex_shrink: CachedLength,
    order: CachedLength,
    text_indent: CachedLength,
}

fn cached_edge_value(raw: &str, ch_width: f32) -> Option<f32> {
    if raw.is_empty() {
        return Some(0.0);
    }
    if raw.contains('%') || raw.contains("em") || style::contains_ch_unit(raw) {
        return None;
    }
    Some(style::resolved(raw, 0.0, 0.0, ch_width).unwrap_or(0.0))
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum FsPx {
    Resolved(u32),
    Raw(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum FsField<T> {
    Value(T),
    Raw(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FsStyleField {
    /// 0 = normal, 1 = italic, 2 = oblique, 3 = raw unresolved
    kind: u8,
    angle_bits: Option<u32>,
    raw: String,
}

impl FsStyleField {
    fn normal() -> Self {
        Self { kind: 0, angle_bits: None, raw: String::new() }
    }
}

/// 字体 shaping 签名：字段语义与 src/text/font-signature.js 的 L2FS1 元组 1:1。
/// key 是 UTF-8 规范 JSON tuple（无 "|" 拼接），与 JS FontSignature.key / keyBytes 同字节。
#[allow(dead_code)]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct FontSignature {
    pub(crate) family: Rc<Vec<String>>,
    pub(crate) size_bits: Option<u32>,
    pub(crate) size_raw: String,
    pub(crate) weight: Option<u16>,
    pub(crate) weight_raw: String,
    pub(crate) style_kind: u8,
    pub(crate) style_angle_bits: Option<u32>,
    pub(crate) style_raw: String,
    pub(crate) stretch_bits: Option<u32>,
    pub(crate) stretch_raw: String,
    pub(crate) letter_spacing_bits: Option<u32>,
    pub(crate) letter_spacing_raw: String,
    pub(crate) word_spacing_bits: Option<u32>,
    pub(crate) word_spacing_raw: String,
    pub(crate) text_transform: String,
    pub(crate) text_transform_raw: String,
    pub(crate) variant_numeric: Vec<String>,
    pub(crate) variant_numeric_raw: String,
    pub(crate) feature_entries: Vec<(String, String)>,
    pub(crate) feature_raw: String,
    pub(crate) kerning: String,
    pub(crate) kerning_raw: String,
    pub(crate) direction: String,
    pub(crate) direction_raw: String,
    pub(crate) extra: Vec<String>,
    pub(crate) optional: Vec<String>,
    pub(crate) unresolved: Vec<String>,
    pub(crate) unsupported: Vec<String>,
    pub(crate) key: Vec<u8>,
}

/// 与 split_whitespace + join(" ") 语义一致；输入已规范时借用零分配。
fn fs_trim_collapse_cow(value: &str) -> Cow<'_, str> {
    let mut words = value.split_whitespace();
    let Some(first) = words.next() else { return Cow::Borrowed(""); };
    let base = value.as_ptr() as usize;
    let start = first.as_ptr() as usize - base;
    let mut end = start + first.len();
    let mut contiguous = true;
    for word in words {
        let word_start = word.as_ptr() as usize - base;
        if word_start != end + 1 || value.as_bytes()[end] != b' ' {
            contiguous = false;
            break;
        }
        end = word_start + word.len();
    }
    if contiguous {
        return Cow::Borrowed(&value[start..end]);
    }
    let mut out = String::with_capacity(value.len());
    let mut first = true;
    for word in value.split_whitespace() {
        if !first { out.push(' '); }
        first = false;
        out.push_str(word);
    }
    Cow::Owned(out)
}

fn fs_ascii_lowercase_cow(value: Cow<'_, str>) -> Cow<'_, str> {
    if value.bytes().any(|byte| byte.is_ascii_uppercase()) {
        Cow::Owned(value.to_ascii_lowercase())
    } else {
        value
    }
}

fn fs_ends_with_ignore_ascii_case(text: &str, suffix: &str) -> bool {
    let text = text.as_bytes();
    let suffix = suffix.as_bytes();
    text.len() >= suffix.len() && text[text.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
}

fn fs_is_number(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty() { return false; }
    let mut i = 0usize;
    if bytes[i] == b'+' || bytes[i] == b'-' { i += 1; }
    let mut digits = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_digit() { i += 1; digits += 1; }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() { i += 1; digits += 1; }
    }
    if digits == 0 { return false; }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') { i += 1; }
        let mut exp_digits = 0usize;
        while i < bytes.len() && bytes[i].is_ascii_digit() { i += 1; exp_digits += 1; }
        if exp_digits == 0 { return false; }
    }
    i == bytes.len()
}

fn fs_parse_number(text: &str) -> Option<f64> {
    if !fs_is_number(text) { return None; }
    text.parse::<f64>().ok().filter(|value| value.is_finite())
}

fn fs_f32_bits(value: f32) -> u32 {
    if value == 0.0 { 0 } else { value.to_bits() }
}

/// 入参必须已 fs_trim_collapse。
fn fs_parse_px(normalized: &str) -> FsPx {
    if normalized.is_empty() { return FsPx::Raw(String::new()); }
    let bytes = normalized.as_bytes();
    let has_px_suffix = bytes.len() >= 2
        && (bytes[bytes.len() - 2] == b'p' || bytes[bytes.len() - 2] == b'P')
        && (bytes[bytes.len() - 1] == b'x' || bytes[bytes.len() - 1] == b'X');
    let number_part = if has_px_suffix {
        let prefix = normalized[..normalized.len() - 2].trim();
        if fs_is_number(prefix) { Some(prefix) } else { None }
    } else if fs_is_number(normalized) {
        Some(normalized)
    } else {
        None
    };
    if let Some(text) = number_part {
        if let Some(number) = fs_parse_number(text) {
            return FsPx::Resolved(fs_f32_bits(number as f32));
        }
    }
    FsPx::Raw(normalized.to_string())
}

fn fs_is_generic_family(token: &str) -> bool {
    const GENERIC: [&str; 13] = [
        "sans-serif", "serif", "monospace", "cursive", "fantasy", "system-ui",
        "ui-serif", "ui-sans-serif", "ui-monospace", "ui-rounded", "math", "emoji", "fangsong",
    ];
    GENERIC.iter().any(|item| token.eq_ignore_ascii_case(item))
}

fn fs_push_family_token(part: String, tokens: &mut Vec<String>) {
    if part.is_empty() { return; }
    let whole = match fs_trim_collapse_cow(&part) {
        Cow::Borrowed(text) => text.len() == part.len(),
        Cow::Owned(_) => false,
    };
    let mut token = if whole { part } else { fs_trim_collapse_cow(&part).into_owned() };
    if token.is_empty() { return; }
    if fs_is_generic_family(&token) {
        token.make_ascii_lowercase();
        tokens.push(token);
    } else {
        tokens.push(token);
    }
}

const FAMILY_CACHE_LIMIT: usize = 16;

thread_local! {
    static FAMILY_PARSE_CACHE: RefCell<Vec<(String, Rc<Vec<String>>)>> = const { RefCell::new(Vec::new()) };
}

fn cached_parse_family(raw: &str) -> Rc<Vec<String>> {
    let hit = FAMILY_PARSE_CACHE.with(|cell| {
        let cache = cell.borrow();
        for (key, value) in cache.iter().rev() {
            if key.as_str() == raw { return Some(Rc::clone(value)); }
        }
        None
    });
    if let Some(hit) = hit { return hit; }
    let parsed = Rc::new(fs_parse_family(raw));
    FAMILY_PARSE_CACHE.with(|cell| {
        let mut cache = cell.borrow_mut();
        if cache.len() >= FAMILY_CACHE_LIMIT { cache.remove(0); }
        cache.push((raw.to_string(), Rc::clone(&parsed)));
    });
    parsed
}

fn fs_parse_family(raw: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::with_capacity(6);
    let mut current = String::with_capacity(32);
    let mut quote: Option<char> = None;
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if ch == '\\' {
                if let Some(next) = chars.next() {
                    current.push(next);
                } else {
                    current.push(ch);
                }
                continue;
            }
            if ch == q {
                quote = None;
                continue;
            }
            current.push(ch);
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            continue;
        }
        if ch == ',' {
            let finished = std::mem::replace(&mut current, String::with_capacity(32));
            fs_push_family_token(finished, &mut tokens);
            continue;
        }
        current.push(ch);
    }
    fs_push_family_token(current, &mut tokens);
    if tokens.is_empty() { tokens.push("sans-serif".to_string()); }
    tokens
}

fn fs_parse_weight(raw: &str) -> FsField<u16> {
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() { return FsField::Value(400); }
    if normalized.eq_ignore_ascii_case("normal") { return FsField::Value(400); }
    if normalized.eq_ignore_ascii_case("bold") { return FsField::Value(700); }
    if let Some(number) = fs_parse_number(&normalized) {
        let clamped = (number.round() as i64).clamp(1, 1000) as u16;
        return FsField::Value(clamped);
    }
    FsField::Raw(normalized.into_owned())
}

fn fs_parse_angle_bits(raw: &str) -> Option<u32> {
    let normalized = fs_trim_collapse_cow(raw);
    let suffixes = [("deg", 1u8), ("grad", 2), ("rad", 3), ("turn", 4)];
    for (suffix, kind) in suffixes {
        if fs_ends_with_ignore_ascii_case(&normalized, suffix) {
            let prefix = normalized[..normalized.len() - suffix.len()].trim();
            let number = fs_parse_number(prefix)?;
            let degrees = match kind {
                1 => number,
                2 => number * 0.9,
                3 => number * 180.0 / std::f64::consts::PI,
                _ => number * 360.0,
            };
            return Some(fs_f32_bits(degrees as f32));
        }
    }
    None
}

fn fs_parse_style(raw: &str) -> FsStyleField {
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() { return FsStyleField::normal(); }
    if normalized.eq_ignore_ascii_case("normal") {
        return FsStyleField::normal();
    }
    if normalized.eq_ignore_ascii_case("italic") {
        return FsStyleField { kind: 1, angle_bits: None, raw: String::new() };
    }
    if normalized.eq_ignore_ascii_case("oblique") {
        return FsStyleField { kind: 2, angle_bits: None, raw: String::new() };
    }
    if normalized.len() >= 7 && normalized.as_bytes()[..7].eq_ignore_ascii_case(b"oblique") {
        let rest = normalized[7..].trim();
        if !rest.is_empty() {
            if let Some(bits) = fs_parse_angle_bits(rest) {
                return FsStyleField { kind: 2, angle_bits: Some(bits), raw: String::new() };
            }
        }
    }
    FsStyleField { kind: 3, angle_bits: None, raw: normalized.into_owned() }
}

fn fs_parse_stretch(raw: &str) -> FsField<u32> {
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() { return FsField::Value(fs_f32_bits(100.0)); }
    let keyword = if normalized.eq_ignore_ascii_case("ultra-condensed") { Some(50.0f64) }
        else if normalized.eq_ignore_ascii_case("extra-condensed") { Some(62.5) }
        else if normalized.eq_ignore_ascii_case("condensed") { Some(75.0) }
        else if normalized.eq_ignore_ascii_case("semi-condensed") { Some(87.5) }
        else if normalized.eq_ignore_ascii_case("normal") { Some(100.0) }
        else if normalized.eq_ignore_ascii_case("semi-expanded") { Some(112.5) }
        else if normalized.eq_ignore_ascii_case("expanded") { Some(125.0) }
        else if normalized.eq_ignore_ascii_case("extra-expanded") { Some(150.0) }
        else if normalized.eq_ignore_ascii_case("ultra-expanded") { Some(200.0) }
        else { None };
    if let Some(value) = keyword {
        return FsField::Value(fs_f32_bits(value as f32));
    }
    if normalized.ends_with('%') {
        let prefix = normalized[..normalized.len() - 1].trim();
        if let Some(number) = fs_parse_number(prefix) {
            return FsField::Value(fs_f32_bits(number as f32));
        }
    }
    FsField::Raw(normalized.into_owned())
}

fn fs_parse_spacing(raw: &str) -> FsField<u32> {
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() || normalized.eq_ignore_ascii_case("normal") {
        return FsField::Value(0);
    }
    match fs_parse_px(&normalized) {
        FsPx::Resolved(bits) => FsField::Value(bits),
        FsPx::Raw(raw) => FsField::Raw(raw),
    }
}

fn fs_parse_enum(raw: &str, default: &str, allowed: &[&str]) -> FsField<String> {
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() {
        return FsField::Value(default.to_string());
    }
    if let Some(item) = allowed.iter().find(|item| normalized.eq_ignore_ascii_case(item)) {
        return FsField::Value((*item).to_string());
    }
    FsField::Raw(normalized.into_owned())
}

fn fs_parse_variant_numeric(raw: &str) -> (Vec<String>, bool, String) {
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() || normalized.eq_ignore_ascii_case("normal") {
        return (Vec::new(), false, String::new());
    }
    let mut tokens: Vec<String> = Vec::new();
    let mut unresolved = false;
    for token in normalized.split_whitespace() {
        if token.eq_ignore_ascii_case("normal") {
            unresolved = true;
            continue;
        }
        let mapped = if token.eq_ignore_ascii_case("tnum") { Some("tabular-nums") }
            else if token.eq_ignore_ascii_case("lnum") { Some("lining-nums") }
            else if token.eq_ignore_ascii_case("onum") { Some("oldstyle-nums") }
            else if token.eq_ignore_ascii_case("pnum") { Some("proportional-nums") }
            else if token.eq_ignore_ascii_case("zero") { Some("slashed-zero") }
            else if token.eq_ignore_ascii_case("ordn") { Some("ordinal") }
            else if token.eq_ignore_ascii_case("frac") { Some("diagonal-fractions") }
            else if token.eq_ignore_ascii_case("afrc") { Some("stacked-fractions") }
            else { None };
        if let Some(mapped) = mapped {
            tokens.push(mapped.to_string());
            continue;
        }
        let lower = token.to_ascii_lowercase();
        if !matches!(
            lower.as_str(),
            "ordinal" | "slashed-zero" | "lining-nums" | "oldstyle-nums" | "proportional-nums"
                | "tabular-nums" | "diagonal-fractions" | "stacked-fractions" | "small-caps"
        ) {
            unresolved = true;
        }
        tokens.push(lower);
    }
    tokens.sort();
    tokens.dedup();
    let raw = if unresolved { normalized.into_owned() } else { String::new() };
    (tokens, unresolved, raw)
}

fn fs_normalize_feature_value(raw: &str) -> Option<String> {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() || lower == "on" || lower == "1" { return Some("1".to_string()); }
    if lower == "off" || lower == "0" { return Some("0".to_string()); }
    if lower.parse::<i64>().is_ok() {
        return Some(lower.parse::<i64>().unwrap().to_string());
    }
    None
}

fn fs_is_signed_integer(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.is_empty() { return false; }
    let start = if bytes[0] == b'+' || bytes[0] == b'-' { 1 } else { 0 };
    if start >= bytes.len() { return false; }
    bytes[start..].iter().all(|byte| byte.is_ascii_digit())
}

fn fs_parse_features(raw: &str) -> FsField<Vec<(String, String)>> {
    if raw.is_empty() || raw.eq_ignore_ascii_case("normal") {
        return FsField::Value(Vec::new());
    }
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() || normalized.eq_ignore_ascii_case("normal") {
        return FsField::Value(Vec::new());
    }
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    let mut unresolved = false;
    for part in normalized.split(',') {
        let piece = part.trim();
        if piece.is_empty() { continue; }
        let chars: Vec<char> = piece.chars().collect();
        let first = chars[0];
        let (tag, rest) = if first == '"' || first == '\'' {
            let close = chars.iter().skip(1).position(|&ch| ch == first);
            match close {
                Some(offset) => {
                    let close_index = offset + 1;
                    let tag: String = chars[1..close_index].iter().collect();
                    let rest: String = chars[close_index + 1..].iter().collect();
                    (tag, rest.trim().to_string())
                }
                None => { unresolved = true; break; }
            }
        } else {
            let mut split = piece.splitn(2, char::is_whitespace);
            let tag = split.next().unwrap_or("").to_string();
            let rest = split.next().unwrap_or("").trim().to_string();
            (tag, rest)
        };
        if tag.is_empty() || tag.chars().any(|ch| ch.is_whitespace() || ch == '"' || ch == '\'')
            || tag.contains('\'')
        {
            unresolved = true;
            break;
        }
        let value = if rest.is_empty() {
            "1".to_string()
        } else if fs_is_signed_integer(rest.trim()) {
            fs_normalize_feature_value(rest.trim()).unwrap_or_default()
        } else {
            match fs_normalize_feature_value(&rest) {
                Some(value) => value,
                None => { unresolved = true; break; }
            }
        };
        if value.is_empty() { unresolved = true; break; }
        map.insert(tag, value);
    }
    if unresolved {
        return FsField::Raw(normalized.into_owned());
    }
    FsField::Value(map.into_iter().collect())
}

fn fs_push_quote(out: &mut String, text: &str) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push('"');
    for unit in text.encode_utf16() {
        if unit == 0x22 {
            out.push_str("\\\"");
        } else if unit == 0x5c {
            out.push_str("\\\\");
        } else if (0x20..=0x7e).contains(&unit) {
            out.push(unit as u8 as char);
        } else {
            out.push_str("\\u");
            out.push(HEX[((unit >> 12) & 0xF) as usize] as char);
            out.push(HEX[((unit >> 8) & 0xF) as usize] as char);
            out.push(HEX[((unit >> 4) & 0xF) as usize] as char);
            out.push(HEX[(unit & 0xF) as usize] as char);
        }
    }
    out.push('"');
}

fn fs_push_str_array(out: &mut String, items: &[String]) {
    out.push('[');
    for (index, item) in items.iter().enumerate() {
        if index > 0 { out.push(','); }
        fs_push_quote(out, item);
    }
    out.push(']');
}

fn fs_push_tagged_bits(out: &mut String, tag: &str, field: &FsField<u32>) {
    match field {
        FsField::Value(bits) => {
            out.push_str("[\"");
            out.push_str(tag);
            out.push_str("\",");
            let _ = write!(out, "{}", bits);
            out.push(']');
        }
        FsField::Raw(raw) => {
            out.push_str("[\"raw\",");
            fs_push_quote(out, raw);
            out.push(']');
        }
    }
}

fn fs_push_weight_rep(out: &mut String, field: &FsField<u16>) {
    match field {
        FsField::Value(weight) => {
            out.push_str("[\"w\",");
            let _ = write!(out, "{}", weight);
            out.push(']');
        }
        FsField::Raw(raw) => {
            out.push_str("[\"raw\",");
            fs_push_quote(out, raw);
            out.push(']');
        }
    }
}

fn fs_push_style_rep(out: &mut String, field: &FsStyleField) {
    match field.kind {
        0 => out.push_str("[\"n\"]"),
        1 => out.push_str("[\"i\"]"),
        2 => {
            if let Some(bits) = field.angle_bits {
                out.push_str("[\"o\",");
                let _ = write!(out, "{}", bits);
                out.push(']');
            } else {
                out.push_str("[\"o\"]");
            }
        }
        _ => {
            out.push_str("[\"raw\",");
            fs_push_quote(out, &field.raw);
            out.push(']');
        }
    }
}

fn fs_push_keyword_rep(out: &mut String, field: &FsField<String>) {
    match field {
        FsField::Value(value) => fs_push_quote(out, value),
        FsField::Raw(raw) => {
            out.push_str("[\"raw\",");
            fs_push_quote(out, raw);
            out.push_str("]");
        }
    }
}

fn fs_push_feature_rep(out: &mut String, field: &FsField<Vec<(String, String)>>) {
    match field {
        FsField::Value(entries) => {
            out.push_str("[\"entries\"");
            for (tag, value) in entries {
                out.push(',');
                fs_push_quote(out, &format!("{} {}", tag, value));
            }
            out.push(']');
        }
        FsField::Raw(raw) => {
            out.push_str("[\"raw\",");
            fs_push_quote(out, raw);
            out.push(']');
        }
    }
}

struct FontSignatureCacheEntry {
    fingerprint: u64,
    packed: Vec<u8>,
    signature: Rc<FontSignature>,
    font_metrics_id: u32,
}

const FONT_SIGNATURE_CACHE_LIMIT: usize = 32;
const FONT_SIGNATURE_EXTRA_KEYS: [&str; 7] = [
    "writingMode", "textOrientation", "unicodeBidi", "lang",
    "opticalSizing", "variationSettings", "synthesis",
];

thread_local! {
    static FONT_SIGNATURE_CACHE: RefCell<Vec<FontSignatureCacheEntry>> = const { RefCell::new(Vec::new()) };
}

fn font_signature_inputs(style: &CompiledStyle) -> [&str; 19] {
    let mut inputs: [&str; 19] = [""; 19];
    inputs[0] = style.get(Field::FontFamily);
    inputs[1] = style.get(Field::FontSize);
    inputs[2] = style.get(Field::FontWeight);
    inputs[3] = style.get(Field::FontStyle);
    inputs[4] = style.get(Field::FontStretch);
    inputs[5] = style.get(Field::LetterSpacing);
    inputs[6] = style.get(Field::WordSpacing);
    inputs[7] = style.get(Field::TextTransform);
    inputs[8] = style.get(Field::FontVariantNumeric);
    inputs[9] = style.get(Field::FontFeatureSettings);
    inputs[10] = style.get(Field::FontKerning);
    inputs[11] = style.get(Field::Direction);
    if style.has_extra_keys {
        for (slot, key) in inputs[12..].iter_mut().zip(FONT_SIGNATURE_EXTRA_KEYS) {
            *slot = style.raw(key);
        }
    }
    inputs
}

fn font_inputs_fingerprint(inputs: &[&str; 19]) -> u64 {
    let mut hash: u64 = 0x9e3779b97f4a7c15;
    for input in inputs {
        let bytes = input.as_bytes();
        hash ^= bytes.len() as u64;
        hash = hash.wrapping_mul(0xbf58476d1ce4e5b9);
        let mut chunks = bytes.chunks_exact(8);
        for chunk in &mut chunks {
            let word = u64::from_le_bytes(chunk.try_into().unwrap());
            hash ^= word;
            hash = hash.wrapping_mul(0x94d049bb133111eb).rotate_left(27);
        }
        let rem = chunks.remainder();
        if !rem.is_empty() {
            let mut tail = [0u8; 8];
            tail[..rem.len()].copy_from_slice(rem);
            hash ^= u64::from_le_bytes(tail);
            hash = hash.wrapping_mul(0x94d049bb133111eb).rotate_left(31);
        }
    }
    hash ^= hash >> 33;
    hash = hash.wrapping_mul(0xff51afd7ed558ccd);
    hash ^ (hash >> 33)
}

fn packed_inputs_equal(packed: &[u8], inputs: &[&str; 19]) -> bool {
    let mut pos = 0usize;
    for input in inputs {
        if pos + 4 > packed.len() { return false; }
        let len = u32::from_le_bytes([packed[pos], packed[pos + 1], packed[pos + 2], packed[pos + 3]]) as usize;
        pos += 4;
        if len != input.len() || packed.len() - pos < len { return false; }
        if &packed[pos..pos + len] != input.as_bytes() { return false; }
        pos += len;
    }
    pos == packed.len()
}

/// WasmBody9：复用同字体输入组合的 FontSignature 与 font_metrics_id，避免重复解析与哈希。
/// 指纹先筛候选，再按长度前缀打包字节精确比对；命中/未命中路径均不按输入串逐项分配。
fn cached_font_signature(style: &CompiledStyle) -> (Rc<FontSignature>, u32) {
    let inputs = font_signature_inputs(style);
    let fingerprint = font_inputs_fingerprint(&inputs);
    let hit = FONT_SIGNATURE_CACHE.with(|cell| {
        let cache = cell.borrow();
        for entry in cache.iter().rev() {
            if entry.fingerprint == fingerprint && packed_inputs_equal(&entry.packed, &inputs) {
                return Some((Rc::clone(&entry.signature), entry.font_metrics_id));
            }
        }
        None
    });
    if let Some(hit) = hit { return hit; }
    let signature = compile_font_signature(style);
    let font_metrics_id = fnv1a32(&signature.key);
    let signature = Rc::new(signature);
    let mut packed: Vec<u8> = Vec::with_capacity(16 + inputs.iter().map(|input| input.len() + 4).sum::<usize>());
    for input in &inputs {
        packed.extend_from_slice(&(input.len() as u32).to_le_bytes());
        packed.extend_from_slice(input.as_bytes());
    }
    FONT_SIGNATURE_CACHE.with(|cell| {
        let mut cache = cell.borrow_mut();
        if cache.len() >= FONT_SIGNATURE_CACHE_LIMIT { cache.remove(0); }
        cache.push(FontSignatureCacheEntry {
            fingerprint,
            packed,
            signature: Rc::clone(&signature),
            font_metrics_id,
        });
    });
    (signature, font_metrics_id)
}

fn compile_font_signature(style: &CompiledStyle) -> FontSignature {
    let family = cached_parse_family(style.get(Field::FontFamily));
    let size_raw_input = fs_trim_collapse_cow(style.get(Field::FontSize));
    let size_field = if size_raw_input.is_empty() {
        FsField::Value(fs_f32_bits(16.0))
    } else {
        match fs_parse_px(size_raw_input.as_ref()) {
            FsPx::Resolved(bits) => FsField::Value(bits),
            FsPx::Raw(raw) => FsField::Raw(raw),
        }
    };
    let weight_field = fs_parse_weight(style.get(Field::FontWeight));
    let style_field = fs_parse_style(style.get(Field::FontStyle));
    let stretch_field = fs_parse_stretch(style.get(Field::FontStretch));
    let letter_spacing_field = fs_parse_spacing(style.get(Field::LetterSpacing));
    let word_spacing_field = fs_parse_spacing(style.get(Field::WordSpacing));
    let text_transform = fs_parse_enum(
        style.get(Field::TextTransform),
        "none",
        &["none", "uppercase", "lowercase", "capitalize"],
    );
    let (variant_numeric, variant_numeric_unresolved, variant_numeric_raw) =
        fs_parse_variant_numeric(style.get(Field::FontVariantNumeric));
    let feature_field = fs_parse_features(style.get(Field::FontFeatureSettings));
    let kerning = fs_parse_enum(style.get(Field::FontKerning), "auto", &["auto", "normal", "none"]);
    let direction = fs_parse_enum(style.get(Field::Direction), "ltr", &["ltr", "rtl"]);

    let mut extra: Vec<String> = Vec::new();
    let mut optional: Vec<String> = Vec::new();
    let mut unsupported: Vec<String> = Vec::new();
    let raw_writing_mode = style.raw("writingMode");
    if !raw_writing_mode.is_empty() {
        let writing_mode = fs_ascii_lowercase_cow(fs_trim_collapse_cow(raw_writing_mode));
        if !writing_mode.is_empty() && writing_mode != "horizontal-tb" {
            extra.push(format!("writingMode={}", writing_mode.as_ref()));
        }
    }
    let raw_text_orientation = style.raw("textOrientation");
    if !raw_text_orientation.is_empty() {
        let text_orientation = fs_ascii_lowercase_cow(fs_trim_collapse_cow(raw_text_orientation));
        if !text_orientation.is_empty() && text_orientation != "mixed" {
            extra.push(format!("textOrientation={}", text_orientation.as_ref()));
        }
    }
    let raw_unicode_bidi = style.raw("unicodeBidi");
    if !raw_unicode_bidi.is_empty() {
        let unicode_bidi = fs_ascii_lowercase_cow(fs_trim_collapse_cow(raw_unicode_bidi));
        if !unicode_bidi.is_empty() && unicode_bidi != "normal" {
            extra.push(format!("unicodeBidi={}", unicode_bidi.as_ref()));
        }
    }
    extra.sort();
    let raw_lang = style.raw("lang");
    if !raw_lang.is_empty() {
        let lang = fs_trim_collapse_cow(raw_lang);
        if !lang.is_empty() {
            optional.push(format!("lang={}", fs_ascii_lowercase_cow(lang).as_ref()));
            unsupported.push("lang".to_string());
        }
    }
    let raw_optical_sizing = style.raw("opticalSizing");
    if !raw_optical_sizing.is_empty() {
        let optical_sizing = fs_ascii_lowercase_cow(fs_trim_collapse_cow(raw_optical_sizing));
        if !optical_sizing.is_empty() && optical_sizing != "auto" {
            optional.push(format!("opticalSizing={}", optical_sizing.as_ref()));
            unsupported.push("opticalSizing".to_string());
        }
    }
    let raw_variation_settings = style.raw("variationSettings");
    if !raw_variation_settings.is_empty() {
        let variation_settings = fs_ascii_lowercase_cow(fs_trim_collapse_cow(raw_variation_settings));
        if !variation_settings.is_empty() {
            optional.push(format!("variationSettings={}", variation_settings.as_ref()));
            unsupported.push("variationSettings".to_string());
        }
    }
    let raw_synthesis = style.raw("synthesis");
    if !raw_synthesis.is_empty() {
        let synthesis = fs_ascii_lowercase_cow(fs_trim_collapse_cow(raw_synthesis));
        if !synthesis.is_empty() && synthesis != "weight style" {
            optional.push(format!("synthesis={}", synthesis.as_ref()));
            unsupported.push("synthesis".to_string());
        }
    }
    optional.sort();
    unsupported.sort();

    let mut unresolved: Vec<String> = Vec::new();
    if matches!(size_field, FsField::Raw(_)) { unresolved.push("size".to_string()); }
    if matches!(weight_field, FsField::Raw(_)) { unresolved.push("weight".to_string()); }
    if style_field.kind == 3 { unresolved.push("style".to_string()); }
    if matches!(stretch_field, FsField::Raw(_)) { unresolved.push("stretch".to_string()); }
    if matches!(letter_spacing_field, FsField::Raw(_)) { unresolved.push("letterSpacing".to_string()); }
    if matches!(word_spacing_field, FsField::Raw(_)) { unresolved.push("wordSpacing".to_string()); }
    if matches!(text_transform, FsField::Raw(_)) { unresolved.push("textTransform".to_string()); }
    if variant_numeric_unresolved { unresolved.push("variantNumeric".to_string()); }
    if matches!(feature_field, FsField::Raw(_)) { unresolved.push("featureSettings".to_string()); }
    if matches!(kerning, FsField::Raw(_)) { unresolved.push("kerning".to_string()); }
    if matches!(direction, FsField::Raw(_)) { unresolved.push("direction".to_string()); }
    unresolved.sort();

    let mut key = String::with_capacity(160 + style.get(Field::FontFamily).len());
    key.push_str("[\"L2FS1\",");
    fs_push_str_array(&mut key, family.as_slice());
    key.push(',');
    fs_push_tagged_bits(&mut key, "px", &size_field);
    key.push(',');
    fs_push_weight_rep(&mut key, &weight_field);
    key.push(',');
    fs_push_style_rep(&mut key, &style_field);
    key.push(',');
    fs_push_tagged_bits(&mut key, "pct", &stretch_field);
    key.push(',');
    fs_push_tagged_bits(&mut key, "px", &letter_spacing_field);
    key.push(',');
    fs_push_tagged_bits(&mut key, "px", &word_spacing_field);
    key.push(',');
    fs_push_keyword_rep(&mut key, &text_transform);
    key.push(',');
    fs_push_str_array(&mut key, &variant_numeric);
    key.push(',');
    fs_push_feature_rep(&mut key, &feature_field);
    key.push(',');
    fs_push_keyword_rep(&mut key, &kerning);
    key.push(',');
    fs_push_keyword_rep(&mut key, &direction);
    key.push(',');
    fs_push_str_array(&mut key, &extra);
    key.push(',');
    fs_push_str_array(&mut key, &optional);
    key.push(']');

    let (size_bits, size_raw) = match size_field {
        FsField::Value(bits) => (Some(bits), String::new()),
        FsField::Raw(raw) => (None, raw),
    };
    let (weight, weight_raw) = match weight_field {
        FsField::Value(value) => (Some(value), String::new()),
        FsField::Raw(raw) => (None, raw),
    };
    let (stretch_bits, stretch_raw) = match stretch_field {
        FsField::Value(bits) => (Some(bits), String::new()),
        FsField::Raw(raw) => (None, raw),
    };
    let (letter_spacing_bits, letter_spacing_raw) = match letter_spacing_field {
        FsField::Value(bits) => (Some(bits), String::new()),
        FsField::Raw(raw) => (None, raw),
    };
    let (word_spacing_bits, word_spacing_raw) = match word_spacing_field {
        FsField::Value(bits) => (Some(bits), String::new()),
        FsField::Raw(raw) => (None, raw),
    };
    let (text_transform_value, text_transform_raw) = match text_transform {
        FsField::Value(value) => (value, String::new()),
        FsField::Raw(raw) => (raw.clone(), raw),
    };
    let (feature_entries, feature_raw) = match feature_field {
        FsField::Value(entries) => (entries, String::new()),
        FsField::Raw(raw) => (Vec::new(), raw),
    };
    let (kerning_value, kerning_raw) = match kerning {
        FsField::Value(value) => (value, String::new()),
        FsField::Raw(raw) => (raw.clone(), raw),
    };
    let (direction_value, direction_raw) = match direction {
        FsField::Value(value) => (value, String::new()),
        FsField::Raw(raw) => (raw.clone(), raw),
    };

    FontSignature {
        family,
        size_bits,
        size_raw,
        weight,
        weight_raw,
        style_kind: style_field.kind,
        style_angle_bits: style_field.angle_bits,
        style_raw: style_field.raw,
        stretch_bits,
        stretch_raw,
        letter_spacing_bits,
        letter_spacing_raw,
        word_spacing_bits,
        word_spacing_raw,
        text_transform: text_transform_value,
        text_transform_raw,
        variant_numeric,
        variant_numeric_raw,
        feature_entries,
        feature_raw,
        kerning: kerning_value,
        kerning_raw,
        direction: direction_value,
        direction_raw,
        extra,
        optional,
        unresolved,
        unsupported,
        key: key.into_bytes(),
    }
}

pub(crate) const STYLE_FIELD_COUNT: usize = FIELD_COUNT;

/// Field 枚举 → 规范 style key（typed CompiledStyle 解码用）。
pub(crate) fn style_field_key(index: usize) -> Option<&'static str> {
    FIELD_SPECS.get(index).map(|(_, key)| *key)
}

/// 规范 style key → Field 枚举下标（JS/Rust 键表一致性由跨语言测试守护）。
pub(crate) fn style_field_index(key: &str) -> Option<usize> { field_index(key) }

/// 确定性 32 位 FNV-1a（与 JS font-signature.js::fnv1a32Bytes 同实现；空 key 返回 0 保留给缺省）。
pub(crate) fn fnv1a32(bytes: &[u8]) -> u32 {
    if bytes.is_empty() { return 0; }
    let mut hash: u32 = 0x811c9dc5;
    for byte in bytes {
        hash ^= *byte as u32;
        hash = hash.wrapping_mul(0x01000193);
    }
    hash
}

/// 与 inline/flex 对齐分支等价的 textAlign 归一分类：0=left/other，1=right/end，2=center。
#[inline]
fn normalized_text_align_kind(raw: &str, rtl: bool) -> u8 {
    match raw {
        "start" => if rtl { 1 } else { 0 },
        "end" => if rtl { 0 } else { 1 },
        "-webkit-center" => 2,
        other => match other { "center" => 2, "right" | "end" => 1, _ => 0 },
    }
}

const LF_DISPLAY_NONE: u32 = 1 << 0;
const LF_FLEX_CONTAINER: u32 = 1 << 1;
const LF_GRID_CONTAINER: u32 = 1 << 2;
const LF_INLINE_DISPLAY: u32 = 1 << 3;
const LF_INLINE_START: u32 = 1 << 4;
const LF_TABLE_CONTAINER: u32 = 1 << 5;
const LF_OUT_OF_FLOW: u32 = 1 << 6;
const LF_FIXED: u32 = 1 << 7;
const LF_POSITIONED: u32 = 1 << 8;
const LF_BFC_STYLE: u32 = 1 << 9;
const LF_BOX_SIZING_BORDER_BOX: u32 = 1 << 10;
const LF_TABLE_CELL: u32 = 1 << 11;
const LF_MARGIN_TOP_AUTO: u32 = 1 << 12;
const LF_MARGIN_RIGHT_AUTO: u32 = 1 << 13;
const LF_MARGIN_BOTTOM_AUTO: u32 = 1 << 14;
const LF_MARGIN_LEFT_AUTO: u32 = 1 << 15;
const LF_OVERFLOW_X_VISIBLE: u32 = 1 << 16;
const LF_OVERFLOW_Y_VISIBLE: u32 = 1 << 17;
const LF_DISPLAY_INLINE_EXACT: u32 = 1 << 18;
const LF_WHITE_SPACE_PRE: u32 = 1 << 19;
const LF_WHITE_SPACE_NOWRAP: u32 = 1 << 20;
const LF_RTL: u32 = 1 << 21;
const LF_CONTAINER_SIZE_INLINE: u32 = 1 << 22;
const LF_CONTAINER_STRICT_SIZE: u32 = 1 << 23;
const LF_HAS_ASPECT_RATIO: u32 = 1 << 24;
const LF_MULTICOL_RAW: u32 = 1 << 25;

#[inline]
fn overflow_axis_visible_raw(primary: &str, fallback: &str) -> bool {
    let chosen = if primary.trim().is_empty() { fallback } else { primary };
    let token = chosen.split_whitespace().next().unwrap_or("visible");
    token.is_empty() || token == "visible"
}

#[inline]
fn raw_text_in<'a>(arena: &'a str, value: &'a StyleRaw) -> &'a str {
    match value {
        StyleRaw::Span(start, len) => {
            let start = *start as usize;
            &arena[start..start + *len as usize]
        }
        StyleRaw::Str(text) => text.as_ref(),
        _ => "",
    }
}

#[inline]
fn raw_kind(value: &StyleRaw) -> u8 {
    match value {
        StyleRaw::Null => 0,
        StyleRaw::Str(_) | StyleRaw::Span(..) => 1,
        StyleRaw::Num(_) => 2,
        StyleRaw::Bool(_) => 3,
        StyleRaw::Other(_) => 4,
    }
}

fn raw_value_eq(a_arena: &str, a: &StyleRaw, b_arena: &str, b: &StyleRaw) -> bool {
    if raw_kind(a) != raw_kind(b) { return false; }
    match a {
        StyleRaw::Null => true,
        StyleRaw::Str(_) | StyleRaw::Span(..) => raw_text_in(a_arena, a) == raw_text_in(b_arena, b),
        StyleRaw::Num(x) => matches!(b, StyleRaw::Num(y) if x == y),
        StyleRaw::Bool(x) => matches!(b, StyleRaw::Bool(y) if x == y),
        StyleRaw::Other(x) => matches!(b, StyleRaw::Other(y) if x == y),
    }
}

#[inline]
fn field_span_from_value(arena: &str, value: &StyleRaw) -> Option<StyleSpan> {
    let StyleRaw::Span(start, len) = value else { return None; };
    let start = *start as usize;
    let text = &arena[start..start + *len as usize];
    let trimmed_start = text.trim_start();
    let lead = text.len() - trimmed_start.len();
    let trimmed = trimmed_start.trim_end();
    if trimmed.is_empty() {
        None
    } else {
        Some(StyleSpan { start: start as u32 + lead as u32, len: trimmed.len() as u32 })
    }
}

fn fields_from_raw_pairs(arena: &str, raw_pairs: &[(StyleKey, StyleRaw)]) -> [Option<StyleSpan>; FIELD_COUNT] {
    let mut fields: [Option<StyleSpan>; FIELD_COUNT] = [None; FIELD_COUNT];
    for (key, value) in raw_pairs {
        let Some(index) = field_index(key.as_ref()) else { continue; };
        fields[index] = field_span_from_value(arena, value);
    }
    fields
}

/// 编译后的节点样式：布局热读键为定长字段（trim 后原文），长度/边距/字号/ch 在编译期预解析；
/// raw_pairs 只用于 SetStyle 的 changed_mask 权威对拍与未编译键兜底，热路径不触碰。
/// WasmBody9：所有字符串值/字段统一落在按样式分配的 arena 内（Span 索引），解码不再逐串分配。
#[derive(Clone)]
pub struct CompiledStyle {
    arena: String,
    fields: [Option<StyleSpan>; FIELD_COUNT],
    lengths: StyleLengths,
    margin_px: [Option<f32>; 4],
    padding_px: [Option<f32>; 4],
    border_px: [Option<f32>; 4],
    ch_width: f32,
    font_size_pre: Option<f32>,
    font_signature: Option<Rc<FontSignature>>,
    font_metrics_id: u32,
    layout_flags: u32,
    text_align_kind: u8,
    has_extra_keys: bool,
    raw_pairs: Vec<(StyleKey, StyleRaw)>,
    template_canonical_cache: RefCell<Option<Rc<Vec<u8>>>>,
}

impl PartialEq for CompiledStyle {
    fn eq(&self, other: &Self) -> bool {
        if self.raw_pairs.len() != other.raw_pairs.len() { return false; }
        self.raw_pairs.iter().zip(other.raw_pairs.iter()).all(|((left_key, left_value), (right_key, right_value))| {
            left_key.as_ref() == right_key.as_ref()
                && raw_value_eq(&self.arena, left_value, &other.arena, right_value)
        })
    }
}

impl CompiledStyle {
    #[inline]
    fn arena_slice(&self, span: StyleSpan) -> &str {
        let start = span.start as usize;
        &self.arena[start..start + span.len as usize]
    }

    #[inline]
    fn raw_text<'a>(&'a self, value: &'a StyleRaw) -> &'a str {
        raw_text_in(&self.arena, value)
    }

    #[inline]
    fn get(&self, field: Field) -> &str {
        match self.fields[field as usize] {
            Some(span) => self.arena_slice(span),
            None => "",
        }
    }

    pub(super) fn from_value(value: &Value) -> Self {
        let mut arena = String::new();
        let mut pairs: BTreeMap<StyleKey, StyleRaw> = BTreeMap::new();
        if let Some(map) = value.as_object() {
            for (key, item) in map {
                let raw = match item {
                    Value::Null => StyleRaw::Null,
                    Value::String(text) => {
                        let start = arena.len() as u32;
                        arena.push_str(text);
                        StyleRaw::Span(start, text.len() as u32)
                    }
                    Value::Number(number) => StyleRaw::Num(number.as_f64().unwrap_or(0.0)),
                    Value::Bool(flag) => StyleRaw::Bool(*flag),
                    other => StyleRaw::Other(format!("{:?}", other).into_boxed_str()),
                };
                pairs.insert(Cow::Owned(key.clone()), raw);
            }
        }
        Self::from_pairs(arena, pairs)
    }

    pub(crate) fn from_entries(entries: Vec<(StyleKey, StyleRaw)>) -> Self {
        Self::from_arena_entries(String::new(), entries)
    }

    /// WasmBody9 快路径：arena 由解码器按 wire 顺序预填，entries 值已是 Span；复用同一 arena 零拷贝。
    pub(crate) fn from_arena_entries(mut arena: String, mut entries: Vec<(StyleKey, StyleRaw)>) -> Self {
        let has_owned = entries.iter().any(|(_, value)| matches!(value, StyleRaw::Str(_)));
        if has_owned {
            for (_, value) in entries.iter_mut() {
                if let StyleRaw::Str(text) = value {
                    let start = arena.len() as u32;
                    arena.push_str(text);
                    *value = StyleRaw::Span(start, text.len() as u32);
                }
            }
        }
        if crate::layout::WASM_BODY5_FAST {
            // W5：按 key 原地稳定排序并保留同键最后写入，等价于 BTreeMap 插入后的升序表；
            // 字段一次直填，省去 BTreeMap 分配与逐字段查表。raw_pairs 有序性（changed_mask/
            // template canonical bytes 依赖）与同键后写覆盖语义保持不变。
            let mut raw_pairs = entries;
            raw_pairs.sort_by(|a, b| a.0.cmp(&b.0));
            let mut write = 0usize;
            let len = raw_pairs.len();
            for read in 0..len {
                if read + 1 < len && raw_pairs[read].0 == raw_pairs[read + 1].0 {
                    continue;
                }
                if write != read {
                    raw_pairs.swap(write, read);
                }
                write += 1;
            }
            raw_pairs.truncate(write);
            let has_extra_keys = raw_pairs.iter().any(|(key, _)| field_index(key.as_ref()).is_none());
            let fields = fields_from_raw_pairs(&arena, &raw_pairs);
            return Self::from_fields_and_raw(arena, fields, raw_pairs, has_extra_keys);
        }
        // 同键后写覆盖（与 serde_json Map 行为一致）。
        let mut pairs: BTreeMap<StyleKey, StyleRaw> = BTreeMap::new();
        for (key, value) in entries {
            pairs.insert(key, value);
        }
        Self::from_pairs(arena, pairs)
    }

    /// typed 快路径：解码头保证已知字段按 Field 下标严格递增且无重复、extra 唯一且非字段键。
    /// 无 extra 时按静态 FIELD_SORT_ORDER 把字段值直接排入字典序位置，零比较、零排序；
    /// 有 extra 时按 key 排序合并（协议保证键唯一，无需去重）。
    pub(crate) fn from_typed_entries(mut arena: String, fields: Vec<(u16, StyleRaw)>, mut extras: Vec<(StyleKey, StyleRaw)>) -> Self {
        debug_assert!(fields.iter().all(|(_, value)| !matches!(value, StyleRaw::Str(_))));
        for (_, value) in extras.iter_mut() {
            if let StyleRaw::Str(text) = value {
                let start = arena.len() as u32;
                arena.push_str(text);
                *value = StyleRaw::Span(start, text.len() as u32);
            }
        }
        let has_extra_keys = !extras.is_empty();
        let mut field_spans: [Option<StyleSpan>; FIELD_COUNT] = [None; FIELD_COUNT];
        let raw_pairs: Vec<(StyleKey, StyleRaw)> = if extras.is_empty() {
            let field_len = fields.len();
            let mut slots: [Option<StyleRaw>; FIELD_COUNT] = std::array::from_fn(|_| None);
            for (index, value) in fields {
                let idx = index as usize;
                field_spans[idx] = field_span_from_value(&arena, &value);
                slots[idx] = Some(value);
            }
            let mut raw_pairs: Vec<(StyleKey, StyleRaw)> = Vec::with_capacity(field_len);
            for &index in FIELD_SORT_ORDER.iter() {
                if let Some(value) = slots[index as usize].take() {
                    raw_pairs.push((Cow::Borrowed(FIELD_SPECS[index as usize].1), value));
                }
            }
            raw_pairs
        } else {
            let mut raw_pairs: Vec<(StyleKey, StyleRaw)> = Vec::with_capacity(fields.len() + extras.len());
            for (index, value) in fields {
                let idx = index as usize;
                field_spans[idx] = field_span_from_value(&arena, &value);
                raw_pairs.push((Cow::Borrowed(FIELD_SPECS[idx].1), value));
            }
            raw_pairs.append(&mut extras);
            raw_pairs.sort_unstable_by(|a, b| a.0.cmp(&b.0));
            raw_pairs
        };
        Self::from_fields_and_raw(arena, field_spans, raw_pairs, has_extra_keys)
    }

    fn from_pairs(arena: String, pairs: BTreeMap<StyleKey, StyleRaw>) -> Self {
        let raw_pairs: Vec<(StyleKey, StyleRaw)> = pairs.into_iter().collect();
        let has_extra_keys = raw_pairs.iter().any(|(key, _)| field_index(key.as_ref()).is_none());
        let fields = fields_from_raw_pairs(&arena, &raw_pairs);
        Self::from_fields_and_raw(arena, fields, raw_pairs, has_extra_keys)
    }

    fn from_fields_and_raw(arena: String, fields: [Option<StyleSpan>; FIELD_COUNT], raw_pairs: Vec<(StyleKey, StyleRaw)>, has_extra_keys: bool) -> Self {
        let mut style = CompiledStyle {
            arena,
            fields,
            lengths: StyleLengths {
                line_height: CachedLength::Dynamic,
                line_height_kind: LineHeightKind::Normal,
                width: CachedLength::Dynamic,
                height: CachedLength::Dynamic,
                min_width: CachedLength::Dynamic,
                min_height: CachedLength::Dynamic,
                max_width: CachedLength::Dynamic,
                max_height: CachedLength::Dynamic,
                top: CachedLength::Dynamic,
                right: CachedLength::Dynamic,
                bottom: CachedLength::Dynamic,
                left: CachedLength::Dynamic,
                column_width: CachedLength::Dynamic,
                column_gap: CachedLength::Dynamic,
                row_gap: CachedLength::Dynamic,
                flex_basis: CachedLength::Dynamic,
                flex_grow: CachedLength::Dynamic,
                flex_shrink: CachedLength::Dynamic,
                order: CachedLength::Dynamic,
                text_indent: CachedLength::Dynamic,
            },
            margin_px: [None; 4],
            padding_px: [None; 4],
            border_px: [None; 4],
            ch_width: 0.0,
            font_size_pre: None,
            font_signature: None,
            font_metrics_id: 0,
            layout_flags: 0,
            text_align_kind: 0,
            has_extra_keys,
            raw_pairs,
            template_canonical_cache: RefCell::new(None),
        };
        style.finish_compile();
        style
    }

    /// 未知键/兜底原文（与旧 style::text_of 同语义：仅字符串值，trim 后返回）。
    pub(super) fn raw(&self, key: &str) -> &str {
        if let Some(index) = field_index(key) {
            return match self.fields[index] {
                Some(span) => self.arena_slice(span),
                None => "",
            };
        }
        if !self.has_extra_keys { return ""; }
        if crate::v2::WASM_BODY9_FAST {
            if let Ok(index) = self.raw_pairs.binary_search_by(|(candidate, _)| candidate.as_ref().cmp(key)) {
                return self.raw_text(&self.raw_pairs[index].1).trim();
            }
            return "";
        }
        for (candidate, value) in &self.raw_pairs {
            if candidate.as_ref() == key {
                return self.raw_text(value).trim();
            }
        }
        ""
    }

    pub(super) fn keyword<'b>(&'b self, key: &str, fallback: &'b str) -> &'b str {
        let value = self.raw(key);
        if value.is_empty() { fallback } else { value }
    }

    fn finish_compile(&mut self) {
        let ch_raw = self.get(Field::ChWidth);
        let ch_width = if ch_raw.is_empty() { 0.0 } else { style::length(ch_raw).unwrap_or(0.0).max(0.0) };
        self.ch_width = ch_width;
        let lh = self.get(Field::LineHeight);
        self.lengths = StyleLengths {
            line_height: cached_length(lh),
            line_height_kind: line_height_kind(lh),
            width: cached_length(self.get(Field::Width)),
            height: cached_length(self.get(Field::Height)),
            min_width: cached_length(self.get(Field::MinWidth)),
            min_height: cached_length(self.get(Field::MinHeight)),
            max_width: cached_length(self.get(Field::MaxWidth)),
            max_height: cached_length(self.get(Field::MaxHeight)),
            top: cached_length(self.get(Field::Top)),
            right: cached_length(self.get(Field::Right)),
            bottom: cached_length(self.get(Field::Bottom)),
            left: cached_length(self.get(Field::Left)),
            column_width: cached_length(self.get(Field::ColumnWidth)),
            column_gap: cached_length(self.get(Field::ColumnGap)),
            row_gap: cached_length(self.get(Field::RowGap)),
            flex_basis: cached_length(self.get(Field::FlexBasis)),
            flex_grow: cached_length(self.get(Field::FlexGrow)),
            flex_shrink: cached_length(self.get(Field::FlexShrink)),
            order: cached_length(self.get(Field::Order)),
            text_indent: cached_length(self.get(Field::TextIndent)),
        };
        let edge = |field: Field| cached_edge_value(self.get(field), ch_width);
        let margin_px = [edge(Field::MarginTop), edge(Field::MarginRight), edge(Field::MarginBottom), edge(Field::MarginLeft)];
        let padding_px = [edge(Field::PaddingTop), edge(Field::PaddingRight), edge(Field::PaddingBottom), edge(Field::PaddingLeft)];
        let border_px = [edge(Field::BorderTopWidth), edge(Field::BorderRightWidth), edge(Field::BorderBottomWidth), edge(Field::BorderLeftWidth)];
        self.margin_px = margin_px;
        self.padding_px = padding_px;
        self.border_px = border_px;
        let raw_font = self.get(Field::FontSize);
        self.font_size_pre = if raw_font.is_empty() || raw_font.contains("em") || style::contains_ch_unit(raw_font) {
            None
        } else {
            style::resolved(raw_font, 16.0, 16.0, ch_width).filter(|size| *size > 0.0)
        };
        if crate::v2::WASM_BODY9_FAST {
            let (signature, font_metrics_id) = cached_font_signature(self);
            self.font_metrics_id = font_metrics_id;
            self.font_signature = Some(signature);
        } else {
            let signature = compile_font_signature(self);
            self.font_metrics_id = fnv1a32(&signature.key);
            self.font_signature = Some(Rc::new(signature));
        }
        self.layout_flags = self.compute_layout_flags();
        self.text_align_kind = self.compute_text_align_kind();
    }

    fn compute_text_align_kind(&self) -> u8 {
        normalized_text_align_kind(self.keyword("textAlign", "start"), self.keyword("direction", "ltr") == "rtl")
    }

    fn compute_layout_flags(&self) -> u32 {
        let display = self.display();
        let position = self.position();
        let overflow = self.keyword("overflow", "visible");
        let float_value = self.keyword("float", "none");
        let mut flags = 0u32;
        if display == "none" { flags |= LF_DISPLAY_NONE; }
        if display.contains("flex") { flags |= LF_FLEX_CONTAINER; }
        if display.contains("grid") { flags |= LF_GRID_CONTAINER; }
        if display.contains("inline") { flags |= LF_INLINE_DISPLAY; }
        if display.starts_with("inline") { flags |= LF_INLINE_START; }
        if matches!(display, "table" | "inline-table") { flags |= LF_TABLE_CONTAINER; }
        if matches!(position, "absolute" | "fixed") { flags |= LF_OUT_OF_FLOW; }
        if position == "fixed" { flags |= LF_FIXED; }
        if position != "static" { flags |= LF_POSITIONED; }
        if overflow != "visible" || float_value != "none" || matches!(position, "absolute" | "fixed")
            || display.contains("inline-block") || display.contains("inline-flex")
            || display.contains("inline-grid") || display.contains("inline-table")
            || display == "flow-root" || display == "table-cell" || display == "flex" || display == "grid" {
            flags |= LF_BFC_STYLE;
        }
        if self.keyword("boxSizing", "content-box") == "border-box" { flags |= LF_BOX_SIZING_BORDER_BOX; }
        if display == "table-cell" { flags |= LF_TABLE_CELL; }
        if self.raw("marginTop") == "auto" { flags |= LF_MARGIN_TOP_AUTO; }
        if self.raw("marginRight") == "auto" { flags |= LF_MARGIN_RIGHT_AUTO; }
        if self.raw("marginBottom") == "auto" { flags |= LF_MARGIN_BOTTOM_AUTO; }
        if self.raw("marginLeft") == "auto" { flags |= LF_MARGIN_LEFT_AUTO; }
        let overflow = self.raw("overflow");
        if overflow_axis_visible_raw(self.raw("overflowX"), overflow) { flags |= LF_OVERFLOW_X_VISIBLE; }
        if overflow_axis_visible_raw(self.raw("overflowY"), overflow) { flags |= LF_OVERFLOW_Y_VISIBLE; }
        if display == "inline" { flags |= LF_DISPLAY_INLINE_EXACT; }
        let white_space = self.keyword("whiteSpace", "normal");
        if white_space.contains("pre") { flags |= LF_WHITE_SPACE_PRE; }
        if white_space.contains("nowrap") || white_space == "pre" { flags |= LF_WHITE_SPACE_NOWRAP; }
        if self.keyword("direction", "ltr") == "rtl" { flags |= LF_RTL; }
        let container_type = self.keyword("containerType", "normal");
        if container_type == "size" || container_type == "inline-size" { flags |= LF_CONTAINER_SIZE_INLINE; }
        if container_type == "size" { flags |= LF_CONTAINER_STRICT_SIZE; }
        let aspect_ratio = self.raw("aspectRatio");
        if !aspect_ratio.is_empty() && aspect_ratio != "auto" { flags |= LF_HAS_ASPECT_RATIO; }
        if crate::layout::WASM_BODY6_FAST
            && (!self.get(Field::ColumnCount).is_empty()
                || !self.get(Field::ColumnWidth).is_empty()
                || !self.get(Field::Columns).is_empty())
        {
            flags |= LF_MULTICOL_RAW;
        }
        flags
    }

    #[allow(dead_code)]
    pub(crate) fn font_signature(&self) -> &FontSignature {
        self.font_signature.as_deref().expect("font signature not compiled")
    }
    pub(crate) fn font_signature_key(&self) -> &[u8] {
        &self.font_signature.as_deref().expect("font signature not compiled").key
    }
    pub(crate) fn font_metrics_id(&self) -> u32 { self.font_metrics_id }
    pub(crate) fn is_empty(&self) -> bool { self.raw_pairs.is_empty() }

    /// Step2c TemplateKey 结构规范字节：raw_pairs 逐键（BTreeMap→key 升序）编码 + font_signature_key。
    /// 数值 -0.0 归一为 +0.0（仅键）；未知键保留（StyleRaw::Other 用 tag=4 兜底）。
    pub(crate) fn template_canonical_bytes(&self) -> Rc<Vec<u8>> {
        if let Some(cached) = self.template_canonical_cache.borrow().as_ref() {
            return Rc::clone(cached);
        }
        fn push_str(out: &mut Vec<u8>, text: &str) {
            out.extend_from_slice(&(text.len() as u32).to_le_bytes());
            out.extend_from_slice(text.as_bytes());
        }
        let mut out: Vec<u8> = Vec::new();
        for (key, value) in &self.raw_pairs {
            push_str(&mut out, key);
            match value {
                StyleRaw::Null => out.push(0),
                StyleRaw::Str(_) | StyleRaw::Span(..) => { out.push(1); push_str(&mut out, self.raw_text(value)); }
                StyleRaw::Num(number) => {
                    out.push(2);
                    let normalized = if *number == 0.0 { 0.0f64 } else { *number };
                    out.extend_from_slice(&normalized.to_bits().to_le_bytes());
                }
                StyleRaw::Bool(flag) => { out.push(3); out.push(if *flag { 1 } else { 0 }); }
                StyleRaw::Other(text) => { out.push(4); push_str(&mut out, text); }
            }
        }
        let font_key = self.font_signature_key();
        out.extend_from_slice(&(font_key.len() as u32).to_le_bytes());
        out.extend_from_slice(font_key);
        let cached = Rc::new(out);
        *self.template_canonical_cache.borrow_mut() = Some(Rc::clone(&cached));
        cached
    }

    pub(super) fn ch_width(&self) -> f32 { self.ch_width }
    pub(super) fn font_size_pre(&self) -> Option<f32> { self.font_size_pre }
    pub(super) fn margin_px(&self) -> &[Option<f32>; 4] { &self.margin_px }
    pub(super) fn padding_px(&self) -> &[Option<f32>; 4] { &self.padding_px }
    pub(super) fn border_px(&self) -> &[Option<f32>; 4] { &self.border_px }
    pub(super) fn line_height_kind(&self) -> LineHeightKind { self.lengths.line_height_kind }

    pub(crate) fn display(&self) -> &str {
        let value = self.get(Field::Display);
        if value.is_empty() { "block" } else { value }
    }
    pub(crate) fn position(&self) -> &str {
        let value = self.get(Field::Position);
        if value.is_empty() { "static" } else { value }
    }
    pub(super) fn is_display_none(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_DISPLAY_NONE) != 0 } else { self.display() == "none" }
    }
    pub(crate) fn is_out_of_flow(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_OUT_OF_FLOW) != 0 } else { matches!(self.position(), "absolute" | "fixed") }
    }
    pub(crate) fn is_fixed(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_FIXED) != 0 } else { self.position() == "fixed" }
    }
    pub(super) fn is_positioned(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_POSITIONED) != 0 } else { self.position() != "static" }
    }
    pub(super) fn is_flex_container(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_FLEX_CONTAINER) != 0 } else { self.display().contains("flex") }
    }
    pub(crate) fn is_grid_container(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_GRID_CONTAINER) != 0 } else { self.display().contains("grid") }
    }
    pub(super) fn is_inline_display(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_INLINE_DISPLAY) != 0 } else { self.display().contains("inline") }
    }
    pub(super) fn is_inline_start(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_INLINE_START) != 0 } else { self.display().starts_with("inline") }
    }
    pub(super) fn is_table_container(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_TABLE_CONTAINER) != 0 } else { matches!(self.display(), "table" | "inline-table") }
    }
    pub(super) fn has_bfc_style(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST {
            (self.layout_flags & LF_BFC_STYLE) != 0
        } else {
            let display = self.display();
            let overflow = self.keyword("overflow", "visible");
            let float_value = self.keyword("float", "none");
            let position = self.position();
            !matches!(overflow, "visible") || float_value != "none" || matches!(position, "absolute" | "fixed")
                || display.contains("inline-block") || display.contains("inline-flex")
                || display.contains("inline-grid") || display.contains("inline-table")
                || display == "flow-root" || display == "table-cell" || display == "flex" || display == "grid"
        }
    }
    pub(super) fn text_align_kind(&self) -> u8 {
        if crate::layout::INLINE_BOX_FLEX_FAST {
            self.text_align_kind
        } else {
            normalized_text_align_kind(self.keyword("textAlign", "start"), self.keyword("direction", "ltr") == "rtl")
        }
    }
    pub(super) fn is_border_box(&self) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST { (self.layout_flags & LF_BOX_SIZING_BORDER_BOX) != 0 } else { self.keyword("boxSizing", "content-box") == "border-box" }
    }
    pub(super) fn is_table_cell(&self) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST { (self.layout_flags & LF_TABLE_CELL) != 0 } else { self.display() == "table-cell" }
    }
    pub(super) fn margin_top_auto(&self) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST { (self.layout_flags & LF_MARGIN_TOP_AUTO) != 0 } else { self.raw("marginTop") == "auto" }
    }
    pub(super) fn margin_right_auto(&self) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST { (self.layout_flags & LF_MARGIN_RIGHT_AUTO) != 0 } else { self.raw("marginRight") == "auto" }
    }
    pub(super) fn margin_bottom_auto(&self) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST { (self.layout_flags & LF_MARGIN_BOTTOM_AUTO) != 0 } else { self.raw("marginBottom") == "auto" }
    }
    pub(super) fn margin_left_auto(&self) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST { (self.layout_flags & LF_MARGIN_LEFT_AUTO) != 0 } else { self.raw("marginLeft") == "auto" }
    }
    pub(super) fn overflow_visible_axis(&self, row_axis: bool) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST {
            if row_axis { (self.layout_flags & LF_OVERFLOW_X_VISIBLE) != 0 } else { (self.layout_flags & LF_OVERFLOW_Y_VISIBLE) != 0 }
        } else if row_axis {
            overflow_axis_visible_raw(self.raw("overflowX"), self.raw("overflow"))
        } else {
            overflow_axis_visible_raw(self.raw("overflowY"), self.raw("overflow"))
        }
    }
    pub(super) fn is_display_inline_exact(&self) -> bool {
        if crate::layout::WASM_BODY2_FAST { (self.layout_flags & LF_DISPLAY_INLINE_EXACT) != 0 } else { self.display() == "inline" }
    }
    pub(super) fn white_space_flags(&self) -> (bool, bool) {
        if crate::layout::WASM_BODY2_FAST {
            ((self.layout_flags & LF_WHITE_SPACE_PRE) != 0, (self.layout_flags & LF_WHITE_SPACE_NOWRAP) != 0)
        } else {
            let white_space = self.keyword("whiteSpace", "normal");
            (white_space.contains("pre"), white_space.contains("nowrap") || white_space == "pre")
        }
    }
    pub(super) fn is_rtl(&self) -> bool {
        if crate::layout::WASM_BODY2_FAST { (self.layout_flags & LF_RTL) != 0 } else { self.keyword("direction", "ltr") == "rtl" }
    }
    pub(super) fn is_size_container(&self) -> bool {
        if crate::layout::WASM_BODY2_FAST {
            (self.layout_flags & LF_CONTAINER_SIZE_INLINE) != 0
        } else {
            let container_type = self.keyword("containerType", "normal");
            container_type == "size" || container_type == "inline-size"
        }
    }
    pub(super) fn is_strict_size_container(&self) -> bool {
        if crate::layout::WASM_BODY2_FAST {
            (self.layout_flags & LF_CONTAINER_STRICT_SIZE) != 0
        } else {
            self.keyword("containerType", "normal") == "size"
        }
    }
    pub(super) fn has_aspect_ratio(&self) -> bool {
        if crate::layout::WASM_BODY2_FAST {
            (self.layout_flags & LF_HAS_ASPECT_RATIO) != 0
        } else {
            let raw = self.raw("aspectRatio");
            !raw.is_empty() && raw != "auto"
        }
    }
    #[cfg(test)]
    pub(crate) fn layout_flags_for_test(&self) -> u32 { self.layout_flags }

    pub(super) fn resolved_px(&self, key: &str, basis: f32, font: f32) -> f32 {
        style::resolved(self.raw(key), basis, font, self.ch_width).unwrap_or(0.0)
    }

    #[inline]
    pub(super) fn has_multicol_style(&self) -> bool {
        if crate::layout::WASM_BODY6_FAST {
            (self.layout_flags & LF_MULTICOL_RAW) != 0
        } else {
            !self.get(Field::ColumnCount).is_empty()
                || !self.get(Field::ColumnWidth).is_empty()
                || !self.get(Field::Columns).is_empty()
        }
    }

    #[inline]
    fn resolve_length_slot(&self, slot: CachedLength, key: &str, basis: f32, font: f32) -> Option<f32> {
        match slot {
            CachedLength::Known(value) => value,
            CachedLength::Percent(value) => Some(basis * value / 100.0),
            CachedLength::Em(value) => Some(value * font),
            CachedLength::Rem(value) => Some(value * 16.0),
            CachedLength::Ch(value) => if self.ch_width > 0.0 { Some(value * self.ch_width) } else { None },
            _ => style::resolved(self.raw(key), basis, font, self.ch_width),
        }
    }

    #[inline] pub(super) fn line_height_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.line_height, "lineHeight", basis, font) }
    #[inline] pub(super) fn width_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.width, "width", basis, font) }
    #[inline] pub(super) fn height_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.height, "height", basis, font) }
    #[inline] pub(super) fn min_width_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.min_width, "minWidth", basis, font) }
    #[inline] pub(super) fn min_height_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.min_height, "minHeight", basis, font) }
    #[inline] pub(super) fn max_width_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.max_width, "maxWidth", basis, font) }
    #[inline] pub(super) fn max_height_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.max_height, "maxHeight", basis, font) }
    #[inline] pub(super) fn top_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.top, "top", basis, font) }
    #[inline] pub(super) fn right_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.right, "right", basis, font) }
    #[inline] pub(super) fn bottom_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.bottom, "bottom", basis, font) }
    #[inline] pub(super) fn left_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.left, "left", basis, font) }
    #[inline] pub(super) fn column_width_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.column_width, "columnWidth", basis, font) }
    #[inline] pub(super) fn column_gap_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.column_gap, "columnGap", basis, font) }
    #[inline] pub(super) fn row_gap_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.row_gap, "rowGap", basis, font) }
    #[inline] pub(super) fn flex_basis_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.flex_basis, "flexBasis", basis, font) }
    #[inline] pub(super) fn flex_grow_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.flex_grow, "flexGrow", basis, font) }
    #[inline] pub(super) fn flex_shrink_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.flex_shrink, "flexShrink", basis, font) }
    #[inline] pub(super) fn order_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.order, "order", basis, font) }
    #[inline] pub(super) fn text_indent_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths.text_indent, "textIndent", basis, font) }

    pub(super) fn length_key(&self, key: &str, basis: f32, font: f32) -> Option<f32> {
        let lengths = &self.lengths;
        let slot = match key {
            "lineHeight" => Some(lengths.line_height),
            "width" => Some(lengths.width),
            "height" => Some(lengths.height),
            "minWidth" => Some(lengths.min_width),
            "minHeight" => Some(lengths.min_height),
            "maxWidth" => Some(lengths.max_width),
            "maxHeight" => Some(lengths.max_height),
            "top" => Some(lengths.top),
            "right" => Some(lengths.right),
            "bottom" => Some(lengths.bottom),
            "left" => Some(lengths.left),
            "columnWidth" => Some(lengths.column_width),
            "columnGap" => Some(lengths.column_gap),
            "rowGap" => Some(lengths.row_gap),
            "flexBasis" => Some(lengths.flex_basis),
            "flexGrow" => Some(lengths.flex_grow),
            "flexShrink" => Some(lengths.flex_shrink),
            "order" => Some(lengths.order),
            "textIndent" => Some(lengths.text_indent),
            _ => None,
        };
        match slot {
            Some(CachedLength::Known(value)) => value,
            Some(CachedLength::Percent(value)) => Some(basis * value / 100.0),
            Some(CachedLength::Em(value)) => Some(value * font),
            Some(CachedLength::Rem(value)) => Some(value * 16.0),
            Some(CachedLength::Ch(value)) => if self.ch_width > 0.0 { Some(value * self.ch_width) } else { None },
            _ => style::resolved(self.raw(key), basis, font, self.ch_width),
        }
    }

    /// 与旧 `style_changed_mask(&Value,&Value)` 等价的权威 changed_mask（按原始键值对逐键对拍）。
    pub(crate) fn changed_mask(&self, next: &CompiledStyle) -> u16 {
        let mut mask = if self.font_metrics_id != next.font_metrics_id { style::MASK_FONT } else { 0u16 };
        let (mut i, mut j) = (0usize, 0usize);
        while i < self.raw_pairs.len() || j < next.raw_pairs.len() {
            let (key, changed) = if j >= next.raw_pairs.len() {
                let (key, _) = &self.raw_pairs[i];
                i += 1;
                (key.as_ref(), true)
            } else if i >= self.raw_pairs.len() {
                let (key, _) = &next.raw_pairs[j];
                j += 1;
                (key.as_ref(), true)
            } else {
                let (left_key, left_value) = &self.raw_pairs[i];
                let (right_key, right_value) = &next.raw_pairs[j];
                match left_key.cmp(right_key) {
                    std::cmp::Ordering::Less => { i += 1; (left_key.as_ref(), true) }
                    std::cmp::Ordering::Greater => { j += 1; (right_key.as_ref(), true) }
                    std::cmp::Ordering::Equal => {
                        i += 1;
                        j += 1;
                        (left_key.as_ref(), !raw_value_eq(&self.arena, left_value, &next.arena, right_value))
                    }
                }
            };
            if changed {
                match style::key_mask(key) {
                    Some(bits) => mask |= bits,
                    None => return style::MASK_ALL,
                }
            }
        }
        mask & style::MASK_ALL
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn style(value: serde_json::Value) -> CompiledStyle {
        CompiledStyle::from_value(&value)
    }

    #[test]
    fn font_metrics_id_matches_canonical_key_and_mask_rules() {
        let base = style(serde_json::json!({ "fontSize": "12px", "lineHeight": "20px", "opacity": "1" }));
        assert_eq!(base.font_metrics_id(), fnv1a32(base.font_signature_key()));
        assert_ne!(base.font_metrics_id(), 0);

        // lineHeight 改变 → STYLE_FONT，但不属于 FontSignature，font_metrics_id 不变
        let lh = style(serde_json::json!({ "fontSize": "12px", "lineHeight": "26px", "opacity": "1" }));
        assert_eq!(lh.font_metrics_id(), base.font_metrics_id());
        assert_eq!(base.changed_mask(&lh) & style::MASK_FONT, style::MASK_FONT);

        // fontSize 改变 → font_metrics_id 与 STYLE_FONT 同步变化
        let fs = style(serde_json::json!({ "fontSize": "16px", "lineHeight": "20px", "opacity": "1" }));
        assert_ne!(fs.font_metrics_id(), base.font_metrics_id());
        assert_eq!(base.changed_mask(&fs), style::MASK_FONT);

        // paint-only 变化 → changed_mask 0 且 font_metrics_id 不变
        let paint = style(serde_json::json!({ "fontSize": "12px", "lineHeight": "20px", "opacity": "0.5" }));
        assert_eq!(paint.font_metrics_id(), base.font_metrics_id());
        assert_eq!(base.changed_mask(&paint), 0);
    }

    #[test]
    fn text_align_kind_matches_baseline_normalization() {
        let cases = [
            ("start", 0u8), ("end", 1), ("center", 2), ("right", 1), ("left", 0),
            ("-webkit-center", 2), ("unknown", 0),
        ];
        for (align, expected_ltr) in cases {
            for (direction, rtl) in [("ltr", false), ("rtl", true)] {
                let style = style(serde_json::json!({ "textAlign": align, "direction": direction }));
                let raw = style.keyword("textAlign", "start");
                let actual = style.text_align_kind();
                assert_eq!(actual, normalized_text_align_kind(raw, rtl), "align={align} dir={direction}");
                if !rtl { assert_eq!(actual, expected_ltr, "align={align} ltr"); }
                else if align == "start" { assert_eq!(actual, 1); }
                else if align == "end" { assert_eq!(actual, 0); }
                else { assert_eq!(actual, expected_ltr, "align={align} rtl"); }
            }
        }
    }

    #[test]
    fn layout_flags_match_string_predicates() {
        let cases = [
            serde_json::json!({}),
            serde_json::json!({ "display": "none" }),
            serde_json::json!({ "display": "flex" }),
            serde_json::json!({ "display": "inline-flex" }),
            serde_json::json!({ "display": "grid" }),
            serde_json::json!({ "display": "inline-grid" }),
            serde_json::json!({ "display": "inline" }),
            serde_json::json!({ "display": "inline-block" }),
            serde_json::json!({ "display": "table" }),
            serde_json::json!({ "display": "inline-table" }),
            serde_json::json!({ "display": "flow-root" }),
            serde_json::json!({ "display": "table-cell" }),
            serde_json::json!({ "position": "relative" }),
            serde_json::json!({ "position": "absolute" }),
            serde_json::json!({ "position": "fixed" }),
            serde_json::json!({ "overflow": "hidden" }),
            serde_json::json!({ "float": "left" }),
        ];
        for value in cases {
            let style = style(value.clone());
            let display = style.display();
            let position = style.position();
            let overflow = style.keyword("overflow", "visible");
            let float_value = style.keyword("float", "none");
            let flags = style.layout_flags_for_test();
            let expect_bfc = !matches!(overflow, "visible") || float_value != "none"
                || matches!(position, "absolute" | "fixed")
                || display.contains("inline-block") || display.contains("inline-flex")
                || display.contains("inline-grid") || display.contains("inline-table")
                || display == "flow-root" || display == "table-cell" || display == "flex" || display == "grid";
            assert_eq!(style.is_display_none(), display == "none", "{value}");
            assert_eq!(style.is_out_of_flow(), matches!(position, "absolute" | "fixed"), "{value}");
            assert_eq!(style.is_fixed(), position == "fixed", "{value}");
            assert_eq!(style.is_positioned(), position != "static", "{value}");
            assert_eq!(style.is_flex_container(), display.contains("flex"), "{value}");
            assert_eq!(style.is_grid_container(), display.contains("grid"), "{value}");
            assert_eq!(style.is_inline_display(), display.contains("inline"), "{value}");
            assert_eq!(style.is_inline_start(), display.starts_with("inline"), "{value}");
            assert_eq!(style.is_table_container(), matches!(display, "table" | "inline-table"), "{value}");
            assert_eq!(style.has_bfc_style(), expect_bfc, "{value}");
            assert_eq!((flags & LF_DISPLAY_NONE) != 0, display == "none", "{value}");
            assert_eq!((flags & LF_OUT_OF_FLOW) != 0, matches!(position, "absolute" | "fixed"), "{value}");
            assert_eq!((flags & LF_BFC_STYLE) != 0, expect_bfc, "{value}");
        }
    }

    #[test]
    fn layout_flags_extra_box_predicates_match_baseline() {
        let cases = [
            serde_json::json!({}),
            serde_json::json!({ "boxSizing": "border-box" }),
            serde_json::json!({ "boxSizing": "content-box" }),
            serde_json::json!({ "display": "table-cell" }),
            serde_json::json!({ "display": "table-cell", "boxSizing": "border-box" }),
            serde_json::json!({ "marginTop": "auto", "marginLeft": "auto" }),
            serde_json::json!({ "marginRight": "auto", "marginBottom": "auto" }),
            serde_json::json!({ "marginTop": "4px", "marginRight": "0px", "marginBottom": "auto", "marginLeft": "auto" }),
            serde_json::json!({ "overflow": "hidden" }),
            serde_json::json!({ "overflow": "visible" }),
            serde_json::json!({ "overflow": "hidden", "overflowX": "visible" }),
            serde_json::json!({ "overflow": "hidden", "overflowY": "visible" }),
            serde_json::json!({ "overflow": "auto", "overflowX": "hidden visible" }),
            serde_json::json!({ "overflowX": "scroll", "overflowY": "visible" }),
            serde_json::json!({ "overflow": "hidden", "overflowX": "   ", "overflowY": "" }),
            serde_json::json!({ "overflow": " visible  hidden ", "overflowX": "  " }),
        ];
        let axis_visible = |primary: &str, fallback: &str| -> bool {
            let chosen = if primary.trim().is_empty() { fallback } else { primary };
            let token = chosen.split_whitespace().next().unwrap_or("visible");
            token.is_empty() || token == "visible"
        };
        for value in cases {
            let style = style(value.clone());
            let flags = style.layout_flags_for_test();
            let border_box = style.keyword("boxSizing", "content-box") == "border-box";
            let table_cell = style.display() == "table-cell";
            assert_eq!(style.is_border_box(), border_box, "{value}");
            assert_eq!((flags & LF_BOX_SIZING_BORDER_BOX) != 0, border_box, "{value}");
            assert_eq!(style.is_table_cell(), table_cell, "{value}");
            assert_eq!((flags & LF_TABLE_CELL) != 0, table_cell, "{value}");
            assert_eq!(style.margin_top_auto(), style.raw("marginTop") == "auto", "{value}");
            assert_eq!(style.margin_right_auto(), style.raw("marginRight") == "auto", "{value}");
            assert_eq!(style.margin_bottom_auto(), style.raw("marginBottom") == "auto", "{value}");
            assert_eq!(style.margin_left_auto(), style.raw("marginLeft") == "auto", "{value}");
            assert_eq!((flags & LF_MARGIN_TOP_AUTO) != 0, style.raw("marginTop") == "auto", "{value}");
            assert_eq!((flags & LF_MARGIN_RIGHT_AUTO) != 0, style.raw("marginRight") == "auto", "{value}");
            assert_eq!((flags & LF_MARGIN_BOTTOM_AUTO) != 0, style.raw("marginBottom") == "auto", "{value}");
            assert_eq!((flags & LF_MARGIN_LEFT_AUTO) != 0, style.raw("marginLeft") == "auto", "{value}");
            let overflow = style.raw("overflow");
            let x_visible = axis_visible(style.raw("overflowX"), overflow);
            let y_visible = axis_visible(style.raw("overflowY"), overflow);
            assert_eq!(style.overflow_visible_axis(true), x_visible, "{value}");
            assert_eq!(style.overflow_visible_axis(false), y_visible, "{value}");
            assert_eq!((flags & LF_OVERFLOW_X_VISIBLE) != 0, x_visible, "{value}");
            assert_eq!((flags & LF_OVERFLOW_Y_VISIBLE) != 0, y_visible, "{value}");
        }
    }

    #[test]
    fn layout_flags_body2_predicates_match_baseline() {
        let cases = [
            serde_json::json!({}),
            serde_json::json!({ "display": "inline" }),
            serde_json::json!({ "display": "inline-block" }),
            serde_json::json!({ "display": "block" }),
            serde_json::json!({ "whiteSpace": "normal" }),
            serde_json::json!({ "whiteSpace": "pre" }),
            serde_json::json!({ "whiteSpace": "pre-wrap" }),
            serde_json::json!({ "whiteSpace": "nowrap" }),
            serde_json::json!({ "whiteSpace": "pre-line" }),
            serde_json::json!({ "direction": "ltr" }),
            serde_json::json!({ "direction": "rtl" }),
            serde_json::json!({ "containerType": "size" }),
            serde_json::json!({ "containerType": "inline-size" }),
            serde_json::json!({ "containerType": "normal" }),
            serde_json::json!({ "aspectRatio": "16 / 9" }),
            serde_json::json!({ "aspectRatio": "auto" }),
            serde_json::json!({ "aspectRatio": "" }),
            serde_json::json!({ "aspectRatio": "1" }),
        ];
        for value in cases {
            let style = style(value.clone());
            let flags = style.layout_flags_for_test();
            let display_inline = style.display() == "inline";
            let white_space = style.keyword("whiteSpace", "normal");
            let preserve = white_space.contains("pre");
            let nowrap = white_space.contains("nowrap") || white_space == "pre";
            let rtl = style.keyword("direction", "ltr") == "rtl";
            let container_type = style.keyword("containerType", "normal");
            let size_any = container_type == "size" || container_type == "inline-size";
            let size_strict = container_type == "size";
            let aspect = style.raw("aspectRatio");
            let has_aspect = !aspect.is_empty() && aspect != "auto";
            assert_eq!(style.is_display_inline_exact(), display_inline, "{value}");
            assert_eq!((flags & LF_DISPLAY_INLINE_EXACT) != 0, display_inline, "{value}");
            assert_eq!(style.white_space_flags(), (preserve, nowrap), "{value}");
            assert_eq!((flags & LF_WHITE_SPACE_PRE) != 0, preserve, "{value}");
            assert_eq!((flags & LF_WHITE_SPACE_NOWRAP) != 0, nowrap, "{value}");
            assert_eq!(style.is_rtl(), rtl, "{value}");
            assert_eq!((flags & LF_RTL) != 0, rtl, "{value}");
            assert_eq!(style.is_size_container(), size_any, "{value}");
            assert_eq!((flags & LF_CONTAINER_SIZE_INLINE) != 0, size_any, "{value}");
            assert_eq!(style.is_strict_size_container(), size_strict, "{value}");
            assert_eq!((flags & LF_CONTAINER_STRICT_SIZE) != 0, size_strict, "{value}");
            assert_eq!(style.has_aspect_ratio(), has_aspect, "{value}");
            assert_eq!((flags & LF_HAS_ASPECT_RATIO) != 0, has_aspect, "{value}");
        }
    }

    const FONT_CACHE_TEST_INPUTS: [(&str, &str); 19] = [
        ("fontFamily", "\"Inter\", sans-serif"),
        ("fontSize", "14px"),
        ("fontWeight", "700"),
        ("fontStyle", "italic"),
        ("fontStretch", "75%"),
        ("letterSpacing", "0.5px"),
        ("wordSpacing", "2px"),
        ("textTransform", "uppercase"),
        ("fontVariantNumeric", "tabular-nums"),
        ("fontFeatureSettings", "\"kern\" 1"),
        ("fontKerning", "normal"),
        ("direction", "rtl"),
        ("writingMode", "vertical-rl"),
        ("textOrientation", "upright"),
        ("unicodeBidi", "embed"),
        ("lang", "zh-CN"),
        ("opticalSizing", "none"),
        ("variationSettings", "\"wght\" 600"),
        ("synthesis", "none"),
    ];

    fn style_with_pairs(pairs: &[(&str, &str)]) -> CompiledStyle {
        let mut map = serde_json::Map::new();
        for (key, value) in pairs {
            map.insert((*key).to_string(), serde_json::Value::String((*value).to_string()));
        }
        CompiledStyle::from_value(&serde_json::Value::Object(map))
    }

    #[test]
    fn wasm_body9_font_signature_cache_matches_uncached_for_all_inputs() {
        let base_pairs: Vec<(&str, &str)> = FONT_CACHE_TEST_INPUTS.to_vec();
        let base = style_with_pairs(&base_pairs);
        let reference = compile_font_signature(&base);
        assert_eq!(base.font_signature(), &reference);
        assert_eq!(base.font_metrics_id(), fnv1a32(&reference.key));
        let base_inputs = font_signature_inputs(&base);
        let expected_inputs: Vec<&str> = FONT_CACHE_TEST_INPUTS.iter().map(|(_, value)| *value).collect();
        assert_eq!(base_inputs.iter().copied().collect::<Vec<&str>>(), expected_inputs);

        let (cached_a, id_a) = cached_font_signature(&base);
        let (cached_b, id_b) = cached_font_signature(&base);
        assert_eq!(cached_a.as_ref(), &reference);
        assert_eq!(id_a, fnv1a32(&reference.key));
        assert_eq!(id_a, id_b);
        assert!(Rc::ptr_eq(&cached_a, &cached_b), "同输入应命中缓存并复用 FontSignature");

        // 仅非字体字段变化时缓存输入不变，仍应命中同一 Rc。
        let mut paint_pairs = base_pairs.clone();
        paint_pairs.push(("opacity", "0.5"));
        paint_pairs.push(("display", "flex"));
        let paint = style_with_pairs(&paint_pairs);
        let (cached_paint, id_paint) = cached_font_signature(&paint);
        assert_eq!(cached_paint.as_ref(), &compile_font_signature(&paint));
        assert_eq!(id_paint, id_a);
        assert!(Rc::ptr_eq(&cached_a, &cached_paint), "非字体字段变化不应使字体缓存失效");

        // 逐个改动 19 个字体输入：缓存结果必须始终等于无缓存编译。
        let variants: [(&str, &str); 19] = [
            ("fontFamily", "\"Roboto\", monospace"),
            ("fontSize", "18px"),
            ("fontWeight", "400"),
            ("fontStyle", "oblique 10deg"),
            ("fontStretch", "125%"),
            ("letterSpacing", "1px"),
            ("wordSpacing", "3px"),
            ("textTransform", "lowercase"),
            ("fontVariantNumeric", "oldstyle-nums"),
            ("fontFeatureSettings", "\"liga\" 0"),
            ("fontKerning", "none"),
            ("direction", "ltr"),
            ("writingMode", "sideways-rl"),
            ("textOrientation", "mixed"),
            ("unicodeBidi", "bidi-override"),
            ("lang", "ja"),
            ("opticalSizing", "auto"),
            ("variationSettings", "\"wght\" 300"),
            ("synthesis", "weight"),
        ];
        for (key, value) in variants {
            let mut pairs = base_pairs.clone();
            pairs.iter_mut().find(|(k, _)| *k == key).unwrap().1 = value;
            let variant = style_with_pairs(&pairs);
            let expected = compile_font_signature(&variant);
            let (cached, id) = cached_font_signature(&variant);
            assert_eq!(cached.as_ref(), &expected, "variant {key}");
            assert_eq!(id, fnv1a32(&expected.key), "variant {key}");
            assert_ne!(font_signature_inputs(&variant), base_inputs, "variant {key} 必须改变缓存输入");
            assert_ne!(cached.key, reference.key, "variant {key} 必须改变字体签名");
        }
    }

    #[test]
    fn wasm_body9_entries_share_arena_and_raw_lookup_matches_baseline() {
        let entries: Vec<(Cow<'static, str>, StyleRaw)> = vec![
            (Cow::Borrowed("fontFamily"), StyleRaw::Str(Rc::from("Inter"))),
            (Cow::Borrowed("fontSize"), StyleRaw::Str(Rc::from("  Roboto  "))),
            (Cow::Borrowed("fontWeight"), StyleRaw::Str(Rc::from("700"))),
            (Cow::Owned("aaaUnknown".to_string()), StyleRaw::Str(Rc::from("  x  "))),
            (Cow::Owned("zzzUnknown".to_string()), StyleRaw::Str(Rc::from(" y "))),
            (Cow::Owned("zzzUnknown".to_string()), StyleRaw::Str(Rc::from("z"))),
        ];
        let style = CompiledStyle::from_entries(entries);

        // 字符串全部并入 arena Span；未裁剪字段与 raw_pairs 共用同一字节区间，裁剪字段仅偏移切片。
        assert_eq!(style.get(Field::FontFamily), "Inter");
        assert_eq!(style.get(Field::FontSize), "Roboto");
        let (_, raw_family) = style.raw_pairs.iter().find(|(k, _)| k == "fontFamily").unwrap();
        let StyleRaw::Span(start, len) = raw_family else { panic!("fontFamily should be span"); };
        assert_eq!(&style.arena.as_str()[*start as usize..(*start + *len) as usize], "Inter");
        let family_field = style.fields[Field::FontFamily as usize].unwrap();
        assert_eq!((family_field.start, family_field.len), (*start, *len));
        let (_, raw_size) = style.raw_pairs.iter().find(|(k, _)| k == "fontSize").unwrap();
        let StyleRaw::Span(start, len) = raw_size else { panic!("fontSize should be span"); };
        assert_eq!(&style.arena.as_str()[*start as usize..(*start + *len) as usize], "  Roboto  ");
        let size_field = style.fields[Field::FontSize as usize].unwrap();
        assert_eq!(style.arena_slice(size_field), "Roboto");
        assert_eq!(size_field.start, *start + 2);
        assert_eq!(size_field.len, 6);

        // raw_pairs 必须按 key 升序且同键后写覆盖（二分查找前提）。
        let keys_order: Vec<&str> = style.raw_pairs.iter().map(|(k, _)| k.as_ref()).collect();
        let mut sorted = keys_order.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(keys_order, sorted);
        assert_eq!(style.raw("zzzUnknown"), "z");

        // 二分查找结果与基线线性扫描逐 key 一致（含未知键、缺失键、大小写不同）。
        let baseline_raw = |key: &str| -> &str {
            if let Some(index) = field_index(key) {
                return match style.fields[index] {
                    Some(span) => style.arena_slice(span),
                    None => "",
                };
            }
            for (candidate, value) in &style.raw_pairs {
                if candidate.as_ref() == key { return style.raw_text(value).trim(); }
            }
            ""
        };
        let keys = [
            "aaaUnknown", "fontFamily", "fontSize", "fontWeight", "zzzUnknown", "zzzUnknown ",
            "AAAUNKNOWN", "missing", "",
        ];
        for key in keys {
            assert_eq!(style.raw(key), baseline_raw(key), "raw({key:?})");
        }
        assert_eq!(style.raw("aaaUnknown"), "x");
        assert_eq!(style.raw("missing"), "");
    }

    #[test]
    fn wasm_body9_family_cache_reuses_parsed_tokens() {
        let raw = "\"Inter\", system-ui, sans-serif";
        let first = cached_parse_family(raw);
        let second = cached_parse_family(raw);
        assert!(Rc::ptr_eq(&first, &second));
        assert_eq!(first.as_slice(), fs_parse_family(raw).as_slice());
        let other_raw = "\"Roboto\", monospace";
        let other = cached_parse_family(other_raw);
        assert!(!Rc::ptr_eq(&first, &other));
        assert_eq!(other.as_slice(), fs_parse_family(other_raw).as_slice());
    }

    #[test]
    fn field_sort_rank_matches_lexicographic_field_keys() {
        let mut order: Vec<usize> = (0..FIELD_COUNT).collect();
        order.sort_by(|a, b| FIELD_SPECS[*a].1.cmp(FIELD_SPECS[*b].1));
        for (rank, index) in order.iter().enumerate() {
            assert_eq!(FIELD_SORT_RANK[*index] as usize, rank);
            assert_eq!(FIELD_SORT_ORDER[rank] as usize, *index);
        }
    }

    #[test]
    fn typed_fast_sort_matches_generic_sort_with_arena() {
        let order = [0usize, 1, 2, 69, 79]; // display, position, boxSizing, fontSize, fontWeight
        let values = [" block ", " relative ", " border-box ", " 14px ", "700"];
        let generic_entries: Vec<(Cow<'static, str>, StyleRaw)> = order.iter().zip(values.iter())
            .map(|(index, value)| (Cow::Borrowed(style_field_key(*index).unwrap()), StyleRaw::Str(Rc::from(*value))))
            .collect();
        let generic = CompiledStyle::from_entries(generic_entries);

        let mut arena = String::new();
        let mut typed_fields: Vec<(u16, StyleRaw)> = Vec::new();
        for (index, value) in order.iter().zip(values.iter()) {
            let start = arena.len() as u32;
            arena.push_str(value);
            typed_fields.push((*index as u16, StyleRaw::Span(start, value.len() as u32)));
        }
        let typed = CompiledStyle::from_typed_entries(arena, typed_fields, Vec::new());
        assert!(typed == generic);
        assert_eq!(typed.template_canonical_bytes(), generic.template_canonical_bytes());
        assert_eq!(typed.font_metrics_id(), generic.font_metrics_id());
        assert_eq!(typed.font_signature(), generic.font_signature());
        assert_eq!(typed.raw("display"), "block");
        assert_eq!(typed.raw("fontSize"), "14px");
    }
}
