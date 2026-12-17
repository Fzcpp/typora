use std::collections::BTreeMap;

use serde_json::Value;

use super::*;

/// 原始样式值（仅用于 changed_mask 对拍与未编译键兜底，热布局路径不读）。
#[allow(dead_code)]
#[derive(Clone, PartialEq)]
pub(crate) enum StyleRaw {
    Null,
    Str(Box<str>),
    Num(f64),
    Bool(bool),
    Other(Box<str>),
}

impl StyleRaw {
    fn from_value(value: &Value) -> Self {
        match value {
            Value::Null => StyleRaw::Null,
            Value::String(text) => StyleRaw::Str(text.clone().into_boxed_str()),
            Value::Number(number) => StyleRaw::Num(number.as_f64().unwrap_or(0.0)),
            Value::Bool(flag) => StyleRaw::Bool(*flag),
            other => StyleRaw::Other(format!("{:?}", other).into_boxed_str()),
        }
    }
    fn as_text(&self) -> &str {
        match self {
            StyleRaw::Str(text) => text,
            _ => "",
        }
    }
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

/// 编译后的节点样式：布局热读键为定长字段（trim 后原文），长度/边距/字号/ch 在编译期预解析；
/// `raw_pairs` 只用于 SetStyle 的 changed_mask 权威对拍与未编译键兜底，热路径不触碰。
#[derive(Clone)]
pub struct CompiledStyle {
    fields: Vec<Option<Box<str>>>,
    lengths: StyleLengths,
    margin_px: [Option<f32>; 4],
    padding_px: [Option<f32>; 4],
    border_px: [Option<f32>; 4],
    ch_width: f32,
    font_size_pre: Option<f32>,
    raw_pairs: Vec<(Box<str>, StyleRaw)>,
}

impl PartialEq for CompiledStyle {
    fn eq(&self, other: &Self) -> bool {
        self.raw_pairs == other.raw_pairs
    }
}

impl CompiledStyle {
    fn get(&self, field: Field) -> &str {
        self.fields[field as usize].as_deref().unwrap_or("")
    }

    pub(super) fn from_value(value: &Value) -> Self {
        let mut pairs: BTreeMap<Box<str>, StyleRaw> = BTreeMap::new();
        if let Some(map) = value.as_object() {
            for (key, item) in map {
                pairs.insert(key.as_str().into(), StyleRaw::from_value(item));
            }
        }
        Self::from_pairs(pairs)
    }

    pub(crate) fn from_entries(entries: Vec<(Box<str>, StyleRaw)>) -> Self {
        // 同键后写覆盖（与 serde_json Map 行为一致）。
        let mut pairs: BTreeMap<Box<str>, StyleRaw> = BTreeMap::new();
        for (key, value) in entries {
            pairs.insert(key, value);
        }
        Self::from_pairs(pairs)
    }

    fn from_pairs(pairs: BTreeMap<Box<str>, StyleRaw>) -> Self {
        let mut fields: Vec<Option<Box<str>>> = vec![None; FIELD_COUNT];
        for (field, key) in FIELD_SPECS {
            if let Some(StyleRaw::Str(text)) = pairs.get(*key) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    fields[*field as usize] = Some(trimmed.to_string().into_boxed_str());
                }
            }
        }
        let raw_pairs: Vec<(Box<str>, StyleRaw)> = pairs.into_iter().collect();
        let mut style = CompiledStyle {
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
            raw_pairs,
        };
        style.finish_compile();
        style
    }

    /// 未知键/兜底原文（与旧 style::text_of 同语义：仅字符串值，trim 后返回）。
    pub(super) fn raw(&self, key: &str) -> &str {
        if let Some(index) = field_index(key) {
            return self.fields[index].as_deref().unwrap_or("");
        }
        for (candidate, value) in &self.raw_pairs {
            if candidate.as_ref() == key {
                return value.as_text().trim();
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
    }

    pub(super) fn ch_width(&self) -> f32 { self.ch_width }
    pub(super) fn font_size_pre(&self) -> Option<f32> { self.font_size_pre }
    pub(super) fn margin_px(&self) -> &[Option<f32>; 4] { &self.margin_px }
    pub(super) fn padding_px(&self) -> &[Option<f32>; 4] { &self.padding_px }
    pub(super) fn border_px(&self) -> &[Option<f32>; 4] { &self.border_px }
    pub(super) fn line_height_kind(&self) -> LineHeightKind { self.lengths.line_height_kind }

    pub(super) fn display(&self) -> &str {
        let value = self.get(Field::Display);
        if value.is_empty() { "block" } else { value }
    }
    pub(super) fn position(&self) -> &str {
        let value = self.get(Field::Position);
        if value.is_empty() { "static" } else { value }
    }
    pub(super) fn is_display_none(&self) -> bool { self.display() == "none" }
    pub(super) fn is_out_of_flow(&self) -> bool { matches!(self.position(), "absolute" | "fixed") }
    pub(super) fn is_flex_container(&self) -> bool { self.display().contains("flex") }
    pub(super) fn is_grid_container(&self) -> bool { self.display().contains("grid") }

    pub(super) fn resolved_px(&self, key: &str, basis: f32, font: f32) -> f32 {
        style::resolved(self.raw(key), basis, font, self.ch_width).unwrap_or(0.0)
    }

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
        let mut mask = 0u16;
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
                        (left_key.as_ref(), left_value != right_value)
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
