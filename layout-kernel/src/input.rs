//! 请求与结果的数据形状。缺字段就报错，宁可炸也不要静默用默认值把差异藏起来。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
pub struct Viewport {
    pub width: f32,
    pub height: f32,
}

/// 平台度量：内核不碰字体，文本宽度与 normal 行高只能由外面给。
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct TextMetrics {
    pub width: f32,
    #[serde(default)]
    pub ascent: f32,
    #[serde(default)]
    pub descent: f32,
    #[serde(default, rename = "normalLineHeight")]
    pub normal_line_height: Option<f32>,
    /// x 的高度：vertical-align: middle 的偏移要按它算。
    #[serde(default, rename = "xHeight")]
    pub x_height: f32,
    /// 这段文本在布局里的行盒上沿（DOM 探针量，CJK 回退字体按回退字体算）。
    #[serde(default, rename = "strutAscent")]
    pub strut_ascent: f32,
    /// 按**实际 line-height** 量出来的行盒上沿与盒高：半行距由平台算，内核不再拟合。
    #[serde(default, rename = "lineAscent")]
    pub line_ascent: f32,
    #[serde(default, rename = "lineBoxHeight")]
    pub line_box_height: f32,
}

/// 行内内容序列：文本段带平台度量，元素段用 path 指回节点。
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum InlineEntry {
    Text {
        width: f32,
        #[serde(default)]
        ascent: f32,
        #[serde(default)]
        descent: f32,
        /// 平台量出的 normal 行高（含 line gap）；行盒高度以它为准。
        #[serde(default, rename = "normalLineHeight")]
        normal_line_height: Option<f32>,
        /// 裁掉首尾空白后的宽度：flex 的匿名 item 用这个，行内流用 width。
        #[serde(default, rename = "trimWidth")]
        trim_width: Option<f32>,
        /// 行盒上沿（DOM 探针）：只给 flex 容器基线用，不参与交叉尺寸。
        #[serde(default, rename = "strutAscent")]
        strut_ascent: f32,
        /// 这段的原文：断行按字符切，回填行盒也按字符偏移切。
        #[serde(default)]
        text: Option<String>,
        /// 这段在 node.text 里的起点（node.text 是各文本段按顺序拼起来的）。
        #[serde(default, rename = "textOffset")]
        text_offset: Option<usize>,
        /// 逐字符步进（按字符边界切，与 Array.from(text) 对齐）：断行只用它，内核不碰字体。
        #[serde(default)]
        advances: Option<Vec<f32>>,
        /// 按实际 line-height 量的行盒上沿与盒高（有它就直用，不再拟合半行距）。
        #[serde(default, rename = "lineAscent")]
        line_ascent: f32,
        #[serde(default, rename = "lineBoxHeight")]
        line_box_height: f32,
        /// 只占位、不产出行盒的生成内容（::before / ::after 的文字）：
        /// 内核不建伪元素盒，但它在父级行内流里占的宽度必须算上，
        /// 否则父级自己的文字会整体左移（pseudo-content 的 12 vs 34.25）。
        #[serde(default, rename = "advanceOnly")]
        advance_only: bool,
        /// 这段文本的**字体自然行高**（按这段文字量，CJK 回退字体才对）：
        /// 半行距 = (line-height − 它) / 2，所以它必须按真实文本量，不能拿 "Hg" 顶替。
        #[serde(default, rename = "naturalLineHeight")]
        natural_line_height: Option<f32>,
        /// ::first-line 样式下的同一段文本度量；只作用于所在块的第一行。
        #[serde(default, rename = "firstLine")]
        first_line: Option<FirstLineText>,
    },
    Element { path: String },
}

/// ::first-line 下的文本度量（宽度、逐字符步进、行盒上下沿）。
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct FirstLineText {
    #[serde(default)]
    pub width: f32,
    #[serde(default)]
    pub ascent: f32,
    #[serde(default)]
    pub descent: f32,
    #[serde(default, rename = "normalLineHeight")]
    pub normal_line_height: Option<f32>,
    #[serde(default, rename = "trimWidth")]
    pub trim_width: Option<f32>,
    #[serde(default, rename = "strutAscent")]
    pub strut_ascent: f32,
    #[serde(default, rename = "naturalLineHeight")]
    pub natural_line_height: Option<f32>,
    #[serde(default, rename = "lineAscent")]
    pub line_ascent: f32,
    #[serde(default, rename = "lineBoxHeight")]
    pub line_box_height: f32,
    #[serde(default)]
    pub advances: Option<Vec<f32>>,
}

/// 节点的 ::first-line 样式与字体度量：首行行盒的 strut 取它。
#[derive(Debug, Clone, Deserialize)]
pub struct FirstLineNode {
    #[serde(default)]
    pub style: serde_json::Value,
    #[serde(default, rename = "fontMetrics")]
    pub font_metrics: Option<FontMetrics>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Node {
    pub path: String,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub tag: String,
    #[serde(default)]
    pub text: String,
    /// 计算样式的原始字符串（"12px" / "auto" / "50%"），由内核自己解析。
    #[serde(default)]
    pub style: serde_json::Value,
    /// 平台量出来的文本宽度/上下沿（只有带文本的节点才有）。
    #[serde(default, rename = "textMetrics")]
    pub text_metrics: Option<TextMetrics>,
    /// 直接子内容的顺序（文本段与元素混排）：行内流按这个顺序排。
    #[serde(default)]
    pub inline: Option<Vec<InlineEntry>>,
    /// 节点字体的度量（每个节点都有）：strut 行盒与半行距都用它。
    #[serde(default, rename = "fontMetrics")]
    pub font_metrics: Option<FontMetrics>,
    /// ::first-line 的样式与字体度量（没有首行规则时为 None）。
    #[serde(default, rename = "firstLine")]
    pub first_line: Option<FirstLineNode>,
    /// replaced 元素的固有尺寸（canvas 的 width/height 属性、img 的 natural 尺寸）：
    /// CSS 没给尺寸时它就是内容盒尺寸，只给一个轴时按宽高比缩放另一个轴。
    #[serde(default)]
    pub intrinsic: Option<[f32; 2]>,
    /// 表格跨格（HTML colspan/rowspan）：table_layout 的网格放置要用。
    #[serde(default = "one_span", rename = "colSpan")]
    pub col_span: usize,
    #[serde(default = "one_span", rename = "rowSpan")]
    pub row_span: usize,
    /// 元素兄弟间的顺序（文本节点不算）：持久 session 按它重建兄弟序。
    #[serde(default, rename = "orderIndex")]
    pub order_index: usize,
    /// 该元素的 transform 非 none：它建立包含块，fixed 后代相对它的 padding box 定位。
    #[serde(default, rename = "transformContainingBlock")]
    pub transform_containing_block: bool,
}

fn one_span() -> usize {
    1
}

/// 字体度量（与文本无关）：无文本容器的 strut 行盒要用它。
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct FontMetrics {
    #[serde(default)]
    pub ascent: f32,
    #[serde(default)]
    pub descent: f32,
    /// 行盒上沿（DOM 探针量，CJK 回退字体按回退字体算）。
    #[serde(default, rename = "strutAscent")]
    pub strut_ascent: f32,
    #[serde(default, rename = "normalLineHeight")]
    pub normal_line_height: Option<f32>,
    /// 按实际 line-height 量的 strut 上沿与盒高：容器的行盒直接用它。
    #[serde(default, rename = "lineAscent")]
    pub line_ascent: f32,
    #[serde(default, rename = "lineBoxHeight")]
    pub line_box_height: f32,
    /// line-height:normal 的 strut 取主字体（不是 CJK 回退字体）的自然行高与上沿。
    #[serde(default, rename = "primaryNormalLineHeight")]
    pub primary_normal_line_height: Option<f32>,
    #[serde(default, rename = "primaryLineAscent")]
    pub primary_line_ascent: Option<f32>,
}

#[derive(Debug, Deserialize)]
pub struct Request {
    pub viewport: Viewport,
    pub nodes: Vec<Node>,
    /// 持久 session 的树标识（stateless 的 layout_len 忽略）。
    #[serde(default)]
    pub tree: String,
}

/// 增量请求：upsert 的节点按 path 覆盖/新增，remove 按 path（子树一并）删除。
/// reset=true 时先清空该树（首次全量或出错自愈时用）。
#[derive(Debug, Deserialize)]
pub struct DeltaRequest {
    pub viewport: Viewport,
    #[serde(default)]
    pub tree: String,
    #[serde(default)]
    pub reset: bool,
    #[serde(default)]
    pub remove: Vec<String>,
    #[serde(default)]
    pub upsert: Vec<Node>,
}

/// 一行文字：字符区间 + 落点与基线（字符偏移相对 node.text）。
#[derive(Debug, Clone, Default, Serialize)]
pub struct LineBox {
    pub start: usize,
    pub end: usize,
    pub x: f32,
    pub width: f32,
    pub baseline: f32,
}

#[derive(Debug, Clone, Serialize)]
pub struct Box0 {
    pub path: String,
    /// border box [x, y, w, h]
    pub rect: [f32; 4],
    /// content box [x, y, w, h]
    pub content: [f32; 4],
    /// 这个节点自己排出来的文字行（没有文字就不发，省得结果变胖）。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub lines: Vec<LineBox>,
}

#[derive(Debug, Serialize)]
pub struct Response {
    pub version: u32,
    pub engine: String,
    pub nodes: Vec<Box0>,
}
