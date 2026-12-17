//! B18 Step2a：LK2 二进制输入帧与 LKO2 Full 快照输出（内核侧）。
//!
//! Step2a 范围（协议 §7/§11.2 I11）：
//! - 唯一新入口 kernel_step(ptr,len) -> usize；旧 JSON ABI 原样保留。
//! - 输入帧 Full / Delta：Node 增删改、样式、文本、视口四类失效。
//! - 输出帧固定 full_snapshot（Step2b 再切增量 changed_boxes）。
//! - Full 保留同 tree_key 的 live NodeId 与 id_high_water；墓碑/未分配 <= high_water 拒绝。
//! - Delta 每帧事务化应用；协议错误保留上一帧已提交 live 状态并置 awaiting_full，等待同 ID Full 自愈。
//!
//! 字节格式（全部小端；varint = 无符号 LEB128 最多 5 字节；f32 = IEEE-754 bits；str = varint 字节长 + UTF-8；
//! opt = u8 0/1 + 值）：
//!   Header: magic "LK2\0"(4) | version u16=2 | kind u8(0=Full,1=Delta) | flags u8(0x01 warm,0x02 disable_template) |
//!           frame_id u32 | viewport {width f32, height f32, dpr f32} | tree_key str
//!   Full body: root_count varint, root_ids[varint]...; style_count varint, (style_id varint, StyleRecord)...;
//!              text_count varint, (text_id varint, TextBundle)...; node_count varint, NodeRecord...
//!   StyleRecord: count varint, (key str, tag u8[0=null,1=str,2=f64le,3=bool] + value)...
//!   NodeRecord: node_id varint, parent_id varint(0xFFFF_FFFF=root), order varint, style_id varint, text_ref varint,
//!               tag str, col_span varint, row_span varint, flags u8(bit0 intrinsic,bit1 first_line,bit2 transform_cb;
//!               bits3..7=0), [intrinsic_w f32, intrinsic_h f32], [first_line_style_id varint, font_metrics opt]
//!   TextBundle: text str, inline opt(count, entries kind u8 0=Text/1=Element{node_id varint}),
//!               text_metrics opt, font_metrics opt
//!   Delta body: ops_count varint, op...（opcode 见下）
//!    0x01 SetViewport {w,h,dpr f32}   0x02 InsertNode NodeRecord   0x03 RemoveSubtree {node_id}
//!    0x04 MoveNode {node_id,new_parent,new_order}   0x05 SetStyle {node_id,style_id}
//!    0x06 SetText {node_id,text_ref}   0x07 SetChildrenOrder {parent_id,count,child_ids...}
//!    0x08 Invalidate {kind u8, has_node u8, [node_id]}   0x09 UpsertStyle {style_id,StyleRecord}
//!    0x0A UpsertText {text_id,TextBundle}   0x0B Reset {}（仅可为唯一 op，下一帧必须 Full）
//!    0x0C/0x0D/0x0E 及未知 op 一律 protocol_error。
//!   Output LKO2: magic "LKO2"(4) | version u16=2 | status u8(0 ok,1 resync,2 protocol_error) | frame_id u32 |
//!                flags u8(bit0 full_snapshot) | stats 8×varint
//!                (cache_hits,cache_misses,invalidated_nodes,reflow_nodes,template_hits,template_misses,template_entries,template_bytes)
//!                if full_snapshot: box_count + BoxDelta*, line_count + LineDelta*；status!=0 时 sections 全空。
//!   BoxDelta: node_id varint, flags u8(RECT=1,CONTENT=2; bits2..7=0), rect[4] f32, content[4] f32（永远必发）。
//!   LineDelta: node_id varint, lines_rev u32, line_count varint, [start varint, end varint, x,width,baseline f32]...

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use serde_json::{Map, Number, Value};

use crate::input::{
    FirstLineNode, FirstLineText, FontMetrics, InlineEntry, LineBox, Node, TextMetrics, Viewport,
};
use crate::layout::{run_nodes_cached, CachedSubtree, LayoutCache};

const MAGIC_IN: &[u8; 4] = b"LK2\0";
const MAGIC_OUT: &[u8; 4] = b"LKO2";
const VERSION: u16 = 2;
const ROOT_SENTINEL: u32 = 0xFFFF_FFFF;
const FLAG_WARM_TEMPLATE: u8 = 0x01;
const FLAG_DISABLE_TEMPLATE: u8 = 0x02;
const NODE_FLAG_INTRINSIC: u8 = 0x01;
const NODE_FLAG_FIRST_LINE: u8 = 0x02;
const NODE_FLAG_TRANSFORM_CB: u8 = 0x04;
const OUT_FLAG_FULL_SNAPSHOT: u8 = 0x01;
const BOX_FLAG_RECT: u8 = 0x01;
const BOX_FLAG_CONTENT: u8 = 0x02;
const STATUS_OK: u8 = 0;
const STATUS_RESYNC: u8 = 1;
const STATUS_PROTOCOL_ERROR: u8 = 2;
/// §4 changed_mask 保留 10 位（0x03FF）；bit10..15 保留必须为 0。
pub const STYLE_ALL: u16 = 0x03FF;
pub const STYLE_FONT: u16 = 0x0001;
pub const STYLE_TEXT: u16 = 0x0002;
pub const STYLE_BOX: u16 = 0x0004;
pub const STYLE_FLEX: u16 = 0x0008;
pub const STYLE_GRID: u16 = 0x0010;
pub const STYLE_ALIGN: u16 = 0x0020;
pub const STYLE_TABLE: u16 = 0x0040;
pub const STYLE_MULTICOL: u16 = 0x0080;
pub const STYLE_CONTAINER: u16 = 0x0100;
pub const STYLE_FIRST_LINE: u16 = 0x0200;
const INHERITED_MASK: u16 = STYLE_FONT | STYLE_TEXT;

#[derive(Clone)]
struct FirstLineRef {
    style_id: u32,
    font_metrics: Option<FontMetrics>,
}

#[derive(Clone)]
struct TextBundle {
    text: String,
    inline: Option<Vec<InlineEntry>>,
    text_metrics: Option<TextMetrics>,
    font_metrics: Option<FontMetrics>,
}

#[derive(Clone)]
struct V2Node {
    parent: Option<u32>,
    order: u32,
    style_id: u32,
    text_ref: u32,
    tag: String,
    col_span: usize,
    row_span: usize,
    transform_containing_block: bool,
    intrinsic: Option<[f32; 2]>,
    first_line: Option<FirstLineRef>,
}

#[derive(Clone, PartialEq, Eq)]
struct LineSig {
    start: usize,
    end: usize,
    x: u32,
    width: u32,
    baseline: u32,
}

#[derive(Clone)]
struct LineState {
    rev: u32,
    lines: Vec<LineSig>,
}

#[derive(Clone, Default)]
struct V2Session {
    high_water: u32,
    live: HashMap<u32, V2Node>,
    roots: Vec<u32>,
    styles: HashMap<u32, Value>,
    texts: HashMap<u32, TextBundle>,
    awaiting_full: bool,
    line_states: HashMap<u32, LineState>,
    last_boxes: HashMap<u32, ([f32; 4], [f32; 4])>,
    pending_removed: Vec<u32>,
    /// 本帧失效传播：变更节点 + 祖先（子树缓存不命中并重算覆盖）。
    dirty: HashSet<u32>,
    /// 跨帧复用的格式上下文子树缓存（键控在 layout 模块内，按路径身份保存）。
    subtree_cache: HashMap<String, CachedSubtree>,
    last_viewport: Option<Viewport3>,
}

thread_local! {
    static SESSIONS: RefCell<HashMap<String, V2Session>> = RefCell::new(HashMap::new());
}

impl V2Session {
    fn mark_dirty_with_ancestors(&mut self, id: u32) {
        let mut cursor = Some(id);
        let mut guard = 0usize;
        while let Some(current) = cursor {
            if guard > self.live.len() { break; }
            guard += 1;
            if !self.live.contains_key(&current) { break; }
            self.dirty.insert(current);
            cursor = self.live.get(&current).and_then(|node| node.parent);
        }
    }

    fn mark_dirty_subtree(&mut self, id: u32) {
        if !self.live.contains_key(&id) { return; }
        let mut stack = vec![id];
        let mut seen: HashSet<u32> = HashSet::new();
        while let Some(current) = stack.pop() {
            if !seen.insert(current) { continue; }
            self.dirty.insert(current);
            for (child_id, node) in &self.live {
                if node.parent == Some(current) { stack.push(*child_id); }
            }
        }
        self.mark_dirty_with_ancestors(id);
    }

    fn mark_all_dirty(&mut self) {
        self.dirty.extend(self.live.keys().copied());
    }
}

struct Reader<'a> { data: &'a [u8], pos: usize }

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self { Self { data, pos: 0 } }
    fn remaining(&self) -> usize { self.data.len().saturating_sub(self.pos) }
    fn take(&mut self, n: usize) -> Result<&'a [u8], ()> {
        if n > self.remaining() { return Err(()); }
        let slice = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Ok(slice)
    }
    fn u8(&mut self) -> Result<u8, ()> { Ok(self.take(1)?[0]) }
    fn bool_(&mut self) -> Result<bool, ()> {
        match self.u8()? { 0 => Ok(false), 1 => Ok(true), _ => Err(()) }
    }
    fn bytes4(&mut self) -> Result<[u8; 4], ()> {
        let b = self.take(4)?;
        Ok([b[0], b[1], b[2], b[3]])
    }
    fn u32le(&mut self) -> Result<u32, ()> { Ok(u32::from_le_bytes(self.bytes4()?)) }
    fn u64le(&mut self) -> Result<u64, ()> {
        let lo = self.u32le()? as u64;
        let hi = self.u32le()? as u64;
        Ok(lo | (hi << 32))
    }
    fn f32le(&mut self) -> Result<f32, ()> { Ok(f32::from_bits(self.u32le()?)) }
    fn varint(&mut self) -> Result<u32, ()> {
        let mut value = 0u32;
        for index in 0..5 {
            let byte = self.u8()?;
            if index == 4 && byte > 0x0F { return Err(()); }
            value |= ((byte & 0x7F) as u32) << (index * 7);
            if byte & 0x80 == 0 { return Ok(value); }
        }
        Err(())
    }
    fn opt_u32(&mut self) -> Result<Option<u32>, ()> {
        if self.bool_()? { Ok(Some(self.varint()?)) } else { Ok(None) }
    }
    fn opt_f32(&mut self) -> Result<Option<f32>, ()> {
        if self.bool_()? { Ok(Some(self.f32le()?)) } else { Ok(None) }
    }
    fn string(&mut self) -> Result<String, ()> {
        let len = self.varint()? as usize;
        if len > self.remaining() { return Err(()); }
        let bytes = self.take(len)?;
        String::from_utf8(bytes.to_vec()).map_err(|_| ())
    }
    fn opt_string(&mut self) -> Result<Option<String>, ()> {
        if self.bool_()? { Ok(Some(self.string()?)) } else { Ok(None) }
    }
    fn count(&mut self) -> Result<usize, ()> {
        let count = self.varint()? as usize;
        // 每项至少占 1 字节：用剩余字节数做天然上限，避免恶意 count 触发巨量分配。
        if count > self.remaining() { return Err(()); }
        Ok(count)
    }
}

struct Writer { buf: Vec<u8> }

impl Writer {
    fn new() -> Self { Self { buf: Vec::new() } }
    fn u8(&mut self, value: u8) { self.buf.push(value); }
    fn u16le(&mut self, value: u16) { self.buf.extend_from_slice(&value.to_le_bytes()); }
    fn u32le(&mut self, value: u32) { self.buf.extend_from_slice(&value.to_le_bytes()); }
    fn f32le(&mut self, value: f32) { self.u32le(value.to_bits()); }
    fn varint(&mut self, mut value: u32) {
        loop {
            let mut byte = (value & 0x7F) as u8;
            value >>= 7;
            if value != 0 { byte |= 0x80; }
            self.buf.push(byte);
            if value == 0 { break; }
        }
    }
    fn finish(self) -> Vec<u8> { self.buf }
}

fn node_path(id: u32) -> String { format!("n{}", id) }

fn parse_node_path(path: &str) -> Option<u32> {
    path.strip_prefix('n')?.parse::<u32>().ok()
}

fn read_u16le(r: &mut Reader) -> Result<u16, ()> {
    let b = r.take(2)?;
    Ok(u16::from_le_bytes([b[0], b[1]]))
}

fn decode_opt_f32_array(r: &mut Reader) -> Result<Option<Vec<f32>>, ()> {
    if !r.bool_()? { return Ok(None); }
    let count = r.count()?;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count { out.push(r.f32le()?); }
    Ok(Some(out))
}

fn decode_style(r: &mut Reader) -> Result<Value, ()> {
    let count = r.count()?;
    let mut map = Map::new();
    for _ in 0..count {
        let key = r.string()?;
        let tag = r.u8()?;
        let value = match tag {
            0 => Value::Null,
            1 => Value::String(r.string()?),
            2 => {
                let bits = r.u64le()?;
                let number = f64::from_bits(bits);
                Number::from_f64(number).map(Value::Number).ok_or(())?
            }
            3 => Value::Bool(r.bool_()?),
            _ => return Err(()),
        };
        if map.insert(key, value).is_some() { return Err(()); }
    }
    Ok(Value::Object(map))
}

fn decode_font_metrics(r: &mut Reader) -> Result<FontMetrics, ()> {
    let ascent = r.f32le()?;
    let descent = r.f32le()?;
    let strut_ascent = r.f32le()?;
    let normal_line_height = r.opt_f32()?;
    let line_ascent = r.f32le()?;
    let line_box_height = r.f32le()?;
    let primary_normal_line_height = r.opt_f32()?;
    let primary_line_ascent = r.opt_f32()?;
    Ok(FontMetrics {
        ascent, descent, strut_ascent, normal_line_height,
        line_ascent, line_box_height, primary_normal_line_height, primary_line_ascent,
    })
}

fn decode_text_metrics(r: &mut Reader) -> Result<TextMetrics, ()> {
    let width = r.f32le()?;
    let ascent = r.f32le()?;
    let descent = r.f32le()?;
    let normal_line_height = r.opt_f32()?;
    let x_height = r.f32le()?;
    let strut_ascent = r.f32le()?;
    let line_ascent = r.f32le()?;
    let line_box_height = r.f32le()?;
    Ok(TextMetrics {
        width, ascent, descent, normal_line_height, x_height,
        strut_ascent, line_ascent, line_box_height,
    })
}

fn decode_first_line_text(r: &mut Reader) -> Result<FirstLineText, ()> {
    let width = r.f32le()?;
    let ascent = r.f32le()?;
    let descent = r.f32le()?;
    let normal_line_height = r.opt_f32()?;
    let trim_width = r.opt_f32()?;
    let strut_ascent = r.f32le()?;
    let natural_line_height = r.opt_f32()?;
    let line_ascent = r.f32le()?;
    let line_box_height = r.f32le()?;
    let advances = decode_opt_f32_array(r)?;
    Ok(FirstLineText {
        width, ascent, descent, normal_line_height, trim_width, strut_ascent,
        natural_line_height, line_ascent, line_box_height, advances,
    })
}

fn decode_opt_first_line_text(r: &mut Reader) -> Result<Option<FirstLineText>, ()> {
    if r.bool_()? { Ok(Some(decode_first_line_text(r)?)) } else { Ok(None) }
}

fn decode_inline_entry(r: &mut Reader) -> Result<InlineEntry, ()> {
    let kind = r.u8()?;
    match kind {
        0 => {
            let width = r.f32le()?;
            let ascent = r.f32le()?;
            let descent = r.f32le()?;
            let normal_line_height = r.opt_f32()?;
            let trim_width = r.opt_f32()?;
            let strut_ascent = r.f32le()?;
            let text = r.opt_string()?;
            let text_offset = r.opt_u32()?.map(|v| v as usize);
            let advances = decode_opt_f32_array(r)?;
            let line_ascent = r.f32le()?;
            let line_box_height = r.f32le()?;
            let advance_only = r.bool_()?;
            let natural_line_height = r.opt_f32()?;
            let first_line = decode_opt_first_line_text(r)?;
            Ok(InlineEntry::Text {
                width, ascent, descent, normal_line_height, trim_width, strut_ascent,
                text, text_offset, advances, line_ascent, line_box_height,
                advance_only, natural_line_height, first_line,
            })
        }
        1 => {
            let node_id = r.varint()?;
            if node_id == 0 || node_id == ROOT_SENTINEL { return Err(()); }
            Ok(InlineEntry::Element { path: node_path(node_id) })
        }
        _ => Err(()),
    }
}

fn decode_text_bundle(r: &mut Reader) -> Result<TextBundle, ()> {
    let text = r.string()?;
    let inline = if r.bool_()? {
        let count = r.count()?;
        let mut entries = Vec::with_capacity(count);
        for _ in 0..count { entries.push(decode_inline_entry(r)?); }
        Some(entries)
    } else { None };
    let text_metrics = if r.bool_()? { Some(decode_text_metrics(r)?) } else { None };
    let font_metrics = if r.bool_()? { Some(decode_font_metrics(r)?) } else { None };
    Ok(TextBundle { text, inline, text_metrics, font_metrics })
}

#[derive(Clone)]
struct ParsedNode {
    id: u32,
    parent: Option<u32>,
    order: u32,
    style_id: u32,
    text_ref: u32,
    tag: String,
    col_span: usize,
    row_span: usize,
    transform_containing_block: bool,
    intrinsic: Option<[f32; 2]>,
    first_line: Option<FirstLineRef>,
}

fn decode_node_record(r: &mut Reader) -> Result<ParsedNode, ()> {
    let id = r.varint()?;
    if id == 0 || id == ROOT_SENTINEL { return Err(()); }
    let parent_raw = r.varint()?;
    let parent = if parent_raw == ROOT_SENTINEL {
        None
    } else if parent_raw == 0 {
        return Err(());
    } else {
        Some(parent_raw)
    };
    let order = r.varint()?;
    let style_id = r.varint()?;
    if style_id == 0 { return Err(()); }
    let text_ref = r.varint()?;
    if text_ref == 0 { return Err(()); }
    let tag = r.string()?;
    let col_span = r.varint()? as usize;
    let row_span = r.varint()? as usize;
    let flags = r.u8()?;
    if flags & !(NODE_FLAG_INTRINSIC | NODE_FLAG_FIRST_LINE | NODE_FLAG_TRANSFORM_CB) != 0 { return Err(()); }
    let intrinsic = if flags & NODE_FLAG_INTRINSIC != 0 {
        Some([r.f32le()?, r.f32le()?])
    } else { None };
    let first_line = if flags & NODE_FLAG_FIRST_LINE != 0 {
        let style_id = r.varint()?;
        if style_id == 0 { return Err(()); }
        let font_metrics = if r.bool_()? { Some(decode_font_metrics(r)?) } else { None };
        Some(FirstLineRef { style_id, font_metrics })
    } else { None };
    Ok(ParsedNode {
        id, parent, order, style_id, text_ref, tag, col_span, row_span,
        transform_containing_block: flags & NODE_FLAG_TRANSFORM_CB != 0,
        intrinsic, first_line,
    })
}

fn style_key_mask(key: &str) -> Option<u16> {
    let mask = match key {
        "fontSize" | "lineHeight" | "letterSpacing" | "textTransform" | "fontFamily"
        | "fontWeight" | "fontStyle" | "fontVariantNumeric" | "fontFeatureSettings" | "fontKerning" => STYLE_FONT,
        "whiteSpace" | "textAlign" | "textIndent" | "direction" => STYLE_TEXT,
        "display" | "position" | "boxSizing" | "width" | "height" | "minWidth" | "minHeight"
        | "maxWidth" | "maxHeight" | "marginTop" | "marginRight" | "marginBottom" | "marginLeft"
        | "paddingTop" | "paddingRight" | "paddingBottom" | "paddingLeft"
        | "borderTopWidth" | "borderRightWidth" | "borderBottomWidth" | "borderLeftWidth"
        | "top" | "right" | "bottom" | "left" | "float" | "clear" | "overflow" => STYLE_BOX,
        "flexDirection" | "flexWrap" | "flexGrow" | "flexShrink" | "flexBasis" => STYLE_FLEX,
        "gridTemplateColumns" | "gridTemplateRows" | "gridAutoFlow" | "gridColumnStart"
        | "gridColumnEnd" | "gridRowStart" | "gridRowEnd" | "gridAutoColumns" | "gridAutoRows"
        | "gridTemplateAreas" | "gridArea" => STYLE_GRID,
        "justifyContent" | "alignContent" | "alignItems" | "alignSelf" | "justifyItems"
        | "justifySelf" | "rowGap" | "columnGap" | "gap" | "order" => STYLE_ALIGN,
        "tableLayout" | "borderCollapse" | "borderSpacing" | "captionSide" => STYLE_TABLE,
        "columnCount" | "columnWidth" | "columnFill" | "columns" => STYLE_MULTICOL,
        "containerType" | "containerName" | "aspectRatio" | "webkitLineClamp" => STYLE_CONTAINER,
        // 仅绘制层字段：不影响布局盒，变化时 changed_mask=0（内核忽略）。
        "opacity" | "visibility" | "zIndex" => 0,
        _ => return None,
    };
    Some(mask)
}

/// §4/§11.1：按位表从旧/新 CompiledStyle 权威计算 changed_mask（未知字段差异保守 STYLE_ALL）。
pub fn style_changed_mask(old: &Value, new: &Value) -> u16 {
    let (Some(old_map), Some(new_map)) = (old.as_object(), new.as_object()) else {
        return STYLE_ALL;
    };
    let mut keys: HashSet<&str> = HashSet::new();
    for key in old_map.keys() { keys.insert(key.as_str()); }
    for key in new_map.keys() { keys.insert(key.as_str()); }
    let mut mask = 0u16;
    for key in keys {
        if old_map.get(key) == new_map.get(key) { continue; }
        match style_key_mask(key) {
            Some(bits) => mask |= bits,
            None => return STYLE_ALL,
        }
    }
    mask & STYLE_ALL
}

fn validate_live_refs(session: &V2Session) -> Result<(), ()> {
    let live_ids: HashSet<u32> = session.live.keys().copied().collect();
    for node in session.live.values() {
        if !session.styles.contains_key(&node.style_id) { return Err(()); }
        if let Some(first_line) = &node.first_line {
            if !session.styles.contains_key(&first_line.style_id) { return Err(()); }
        }
        let bundle = session.texts.get(&node.text_ref).ok_or(())?;
        if let Some(inline) = &bundle.inline {
            for entry in inline {
                if let InlineEntry::Element { path } = entry {
                    let id = parse_node_path(path).ok_or(())?;
                    if !live_ids.contains(&id) { return Err(()); }
                }
            }
        }
    }
    Ok(())
}

struct OutBox { id: u32, flags: u8, rect: [f32; 4], content: [f32; 4] }
struct OutLine { id: u32, rev: u32, lines: Vec<LineBox> }
struct OutputData {
    boxes: Vec<OutBox>,
    lines: Vec<OutLine>,
    removed: Vec<u32>,
    invalidated_nodes: u32,
    reflow_nodes: u32,
    cache_hits: u32,
    cache_misses: u32,
}

fn same_f32_4(a: &[f32; 4], b: &[f32; 4]) -> bool {
    a.iter().zip(b.iter()).all(|(left, right)| left.to_bits() == right.to_bits())
}


fn line_sig(lines: &[LineBox]) -> Vec<LineSig> {
    lines.iter().map(|line| LineSig {
        start: line.start, end: line.end,
        x: line.x.to_bits(), width: line.width.to_bits(), baseline: line.baseline.to_bits(),
    }).collect()
}

fn produce_output(session: &mut V2Session, viewport: &Viewport3, full_snapshot: bool) -> Result<OutputData, ()> {
    let invalidated_nodes = session.dirty.iter().filter(|id| session.live.contains_key(id)).count().min(u32::MAX as usize) as u32;
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (id, node) in &session.live {
        if let Some(parent) = node.parent { children.entry(parent).or_default().push(*id); }
    }
    for kids in children.values_mut() {
        kids.sort_by(|a, b| {
            let na = &session.live[a];
            let nb = &session.live[b];
            na.order.cmp(&nb.order).then_with(|| a.cmp(b))
        });
    }
    let mut roots = session.roots.clone();
    for id in &roots { if !session.live.contains_key(id) { return Err(()); } }
    roots.sort_by(|a, b| {
        let na = &session.live[a];
        let nb = &session.live[b];
        na.order.cmp(&nb.order).then_with(|| a.cmp(b))
    });
    let mut order_ids: Vec<u32> = Vec::with_capacity(session.live.len());
    let mut stack: Vec<u32> = roots.iter().rev().copied().collect();
    let mut seen: HashSet<u32> = HashSet::with_capacity(session.live.len());
    while let Some(id) = stack.pop() {
        if !seen.insert(id) { return Err(()); }
        order_ids.push(id);
        if let Some(kids) = children.get(&id) {
            for kid in kids.iter().rev() { stack.push(*kid); }
        }
    }
    if order_ids.len() != session.live.len() { return Err(()); }

    let mut nodes: Vec<Node> = Vec::with_capacity(order_ids.len());
    for id in &order_ids {
        let node = session.live.get(id).ok_or(())?;
        let bundle = session.texts.get(&node.text_ref).ok_or(())?;
        let style = session.styles.get(&node.style_id).ok_or(())?.clone();
        let first_line = match &node.first_line {
            Some(first) => {
                let style = session.styles.get(&first.style_id).ok_or(())?.clone();
                Some(FirstLineNode { style, font_metrics: first.font_metrics.clone() })
            }
            None => None,
        };
        nodes.push(Node {
            path: node_path(*id),
            parent: node.parent.map(node_path),
            tag: node.tag.clone(),
            text: bundle.text.clone(),
            style,
            text_metrics: bundle.text_metrics.clone(),
            inline: bundle.inline.clone(),
            font_metrics: bundle.font_metrics.clone(),
            first_line,
            intrinsic: node.intrinsic,
            col_span: node.col_span,
            row_span: node.row_span,
            order_index: node.order as usize,
            transform_containing_block: node.transform_containing_block,
        });
    }

    let dirty_paths: HashSet<String> = session.dirty.iter()
        .filter(|id| session.live.contains_key(id))
        .map(|id| node_path(*id))
        .collect();
    let entries = std::mem::take(&mut session.subtree_cache);
    let layout_viewport = Viewport { width: viewport.width, height: viewport.height };
    let (response, cache_out) = run_nodes_cached(&layout_viewport, &nodes, LayoutCache::new(dirty_paths, entries));
    let (entries, cache_hits, cache_misses, reflow_nodes) = cache_out.into_parts();
    session.subtree_cache = entries;
    let mut by_id: HashMap<u32, crate::input::Box0> = HashMap::with_capacity(response.nodes.len());
    for box0 in response.nodes {
        let id = parse_node_path(&box0.path).ok_or(())?;
        by_id.insert(id, box0);
    }
    let mut ids: Vec<u32> = session.live.keys().copied().collect();
    ids.sort_unstable();
    let mut all_boxes: Vec<OutBox> = Vec::with_capacity(ids.len());
    let mut all_lines: Vec<OutLine> = Vec::with_capacity(ids.len());
    let mut line_changed: Vec<bool> = Vec::with_capacity(ids.len());
    let mut next_boxes: HashMap<u32, ([f32; 4], [f32; 4])> = HashMap::with_capacity(ids.len());
    let mut next_states: HashMap<u32, LineState> = HashMap::with_capacity(ids.len());
    for id in &ids {
        let (rect, content, lines) = match by_id.remove(id) {
            Some(box0) => (box0.rect, box0.content, box0.lines),
            None => ([0.0; 4], [0.0; 4], Vec::new()),
        };
        let sig = line_sig(&lines);
        let (state, changed) = match session.line_states.get(id) {
            Some(previous) => {
                let differs = previous.lines != sig;
                let rev = if differs { previous.rev.wrapping_add(1) } else { previous.rev };
                (LineState { rev, lines: sig.clone() }, differs)
            }
            // 新节点首次出现：无行时无需发 changed_lines，有行时 rev 从 0 起。
            None => (LineState { rev: 0, lines: sig.clone() }, !sig.is_empty()),
        };
        all_lines.push(OutLine { id: *id, rev: state.rev, lines });
        line_changed.push(changed);
        next_states.insert(*id, state);
        all_boxes.push(OutBox { id: *id, flags: BOX_FLAG_RECT | BOX_FLAG_CONTENT, rect, content });
        next_boxes.insert(*id, (rect, content));
    }
    let mut boxes = Vec::new();
    let mut lines_out = Vec::new();
    let mut removed_ids = Vec::new();
    if full_snapshot {
        boxes = all_boxes;
        lines_out = all_lines;
    } else {
        removed_ids = std::mem::take(&mut session.pending_removed);
        removed_ids.sort_unstable();
        removed_ids.dedup();
        for item in &all_boxes {
            let mut flags = 0u8;
            match session.last_boxes.get(&item.id) {
                Some((prev_rect, prev_content)) => {
                    if !same_f32_4(prev_rect, &item.rect) { flags |= BOX_FLAG_RECT; }
                    if !same_f32_4(prev_content, &item.content) { flags |= BOX_FLAG_CONTENT; }
                }
                None => flags = BOX_FLAG_RECT | BOX_FLAG_CONTENT,
            }
            if flags != 0 {
                boxes.push(OutBox { id: item.id, flags, rect: item.rect, content: item.content });
            }
        }
        for (index, item) in all_lines.into_iter().enumerate() {
            if line_changed[index] { lines_out.push(item); }
        }
    }
    session.line_states = next_states;
    session.last_boxes = next_boxes;
    session.last_viewport = Some(*viewport);
    session.dirty.clear();
    Ok(OutputData { boxes, lines: lines_out, removed: removed_ids, invalidated_nodes, reflow_nodes, cache_hits, cache_misses })
}

#[derive(Clone, Copy)]
struct Viewport3 { width: f32, height: f32, dpr: f32 }

fn encode_output(status: u8, frame_id: u32, output: Option<&OutputData>, full_snapshot: bool) -> Vec<u8> {
    let mut w = Writer::new();
    w.buf.extend_from_slice(MAGIC_OUT);
    w.u16le(VERSION);
    w.u8(status);
    w.u32le(frame_id);
    w.u8(if full_snapshot { OUT_FLAG_FULL_SNAPSHOT } else { 0 });
    let (invalidated, reflow, cache_hits, cache_misses) = match output {
        Some(o) => (o.invalidated_nodes, o.reflow_nodes, o.cache_hits, o.cache_misses),
        None => (0, 0, 0, 0),
    };
    w.varint(cache_hits);
    w.varint(cache_misses);
    w.varint(invalidated);
    w.varint(reflow);
    w.varint(0); // template_hits
    w.varint(0); // template_misses
    w.varint(0); // template_entries
    w.varint(0); // template_bytes
    let encode_boxes = |w: &mut Writer, boxes: &[OutBox]| {
        w.varint(boxes.len() as u32);
        for item in boxes {
            w.varint(item.id);
            w.u8(item.flags);
            for value in item.rect { w.f32le(value); }
            for value in item.content { w.f32le(value); }
        }
    };
    let encode_lines = |w: &mut Writer, lines: &[OutLine]| {
        w.varint(lines.len() as u32);
        for item in lines {
            w.varint(item.id);
            w.u32le(item.rev);
            w.varint(item.lines.len() as u32);
            for line in &item.lines {
                w.varint(line.start as u32);
                w.varint(line.end as u32);
                w.f32le(line.x);
                w.f32le(line.width);
                w.f32le(line.baseline);
            }
        }
    };
    match (status, output) {
        (STATUS_OK, Some(data)) => {
            if full_snapshot {
                encode_boxes(&mut w, &data.boxes);
                encode_lines(&mut w, &data.lines);
            } else {
                w.varint(data.removed.len() as u32);
                for id in &data.removed { w.varint(*id); }
                encode_boxes(&mut w, &data.boxes);
                encode_lines(&mut w, &data.lines);
            }
        }
        _ => {
            w.varint(0); // removed / boxes
            w.varint(0); // changed_boxes / lines
            if !full_snapshot { w.varint(0); } // changed_lines
        }
    }
    w.finish()
}

fn encode_error(frame_id: u32, status: u8) -> Vec<u8> {
    encode_output(status, frame_id, None, true)
}

fn build_session_from_full(prev: Option<&V2Session>, r: &mut Reader) -> Result<V2Session, ()> {
    let root_count = r.count()?;
    let mut root_ids = Vec::with_capacity(root_count);
    for _ in 0..root_count {
        let id = r.varint()?;
        if id == 0 || id == ROOT_SENTINEL { return Err(()); }
        root_ids.push(id);
    }
    let style_count = r.count()?;
    let mut styles: HashMap<u32, Value> = HashMap::with_capacity(style_count);
    for _ in 0..style_count {
        let style_id = r.varint()?;
        if style_id == 0 { return Err(()); }
        let style = decode_style(r)?;
        if styles.insert(style_id, style).is_some() { return Err(()); }
    }
    let text_count = r.count()?;
    let mut texts: HashMap<u32, TextBundle> = HashMap::with_capacity(text_count);
    for _ in 0..text_count {
        let text_id = r.varint()?;
        if text_id == 0 { return Err(()); }
        let bundle = decode_text_bundle(r)?;
        if texts.insert(text_id, bundle).is_some() { return Err(()); }
    }
    let node_count = r.count()?;
    let mut parsed: HashMap<u32, ParsedNode> = HashMap::with_capacity(node_count);
    for _ in 0..node_count {
        let node = decode_node_record(r)?;
        if parsed.contains_key(&node.id) { return Err(()); }
        if node.style_id == 0 || !styles.contains_key(&node.style_id) { return Err(()); }
        if !texts.contains_key(&node.text_ref) { return Err(()); }
        if let Some(first) = &node.first_line {
            if !styles.contains_key(&first.style_id) { return Err(()); }
        }
        parsed.insert(node.id, node);
    }
    if r.remaining() != 0 { return Err(()); }
    // 根集合/顺序一致：每个 parent=ROOT 的节点必须在 root_ids 中且仅出现一次。
    let mut root_set: HashSet<u32> = HashSet::with_capacity(root_ids.len());
    for id in &root_ids {
        if !root_set.insert(*id) { return Err(()); }
        let node = parsed.get(id).ok_or(())?;
        if node.parent.is_some() { return Err(()); }
    }
    for node in parsed.values() {
        if node.parent.is_none() && !root_set.contains(&node.id) { return Err(()); }
        if node.id == node.parent.unwrap_or(0) { return Err(()); }
        if let Some(parent) = node.parent {
            if !parsed.contains_key(&parent) { return Err(()); }
        }
    }
    // 环/孤儿/多重可达校验：按 (order, id) DFS roots，visited 必须恰好覆盖所有节点。
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for node in parsed.values() {
        if let Some(parent) = node.parent { children.entry(parent).or_default().push(node.id); }
    }
    for kids in children.values_mut() {
        kids.sort_by(|a, b| {
            let na = &parsed[a];
            let nb = &parsed[b];
            na.order.cmp(&nb.order).then_with(|| a.cmp(b))
        });
    }
    let mut seen: HashSet<u32> = HashSet::with_capacity(parsed.len());
    let mut stack: Vec<u32> = root_ids.iter().rev().copied().collect();
    while let Some(id) = stack.pop() {
        if !seen.insert(id) { return Err(()); }
        if let Some(kids) = children.get(&id) {
            for kid in kids.iter().rev() { stack.push(*kid); }
        }
    }
    if seen.len() != parsed.len() { return Err(()); }
    // ID 生命周期：已知 tree_key 仅允许旧 live ∪ 新分配 (> high_water)。
    if let Some(previous) = prev {
        for id in parsed.keys() {
            if !previous.live.contains_key(id) && *id <= previous.high_water {
                return Err(());
            }
        }
    }
    let max_id = parsed.keys().copied().max().unwrap_or(0);
    let high_water = match prev {
        Some(previous) => previous.high_water.max(max_id),
        None => max_id,
    };
    let mut live: HashMap<u32, V2Node> = HashMap::with_capacity(parsed.len());
    for (id, node) in parsed {
        let is_root = node.parent.is_none();
        let order = if is_root {
            // root_ids 顺序即根兄弟顺序：归一化为序号，后续 Delta 根插入同规则排序。
            root_ids.iter().position(|root| *root == id).ok_or(())? as u32
        } else { node.order };
        live.insert(id, V2Node {
            parent: node.parent, order, style_id: node.style_id, text_ref: node.text_ref,
            tag: node.tag, col_span: node.col_span, row_span: node.row_span,
            transform_containing_block: node.transform_containing_block,
            intrinsic: node.intrinsic, first_line: node.first_line,
        });
    }
    let mut session = V2Session {
        high_water,
        live,
        roots: root_ids,
        styles,
        texts,
        awaiting_full: false,
        line_states: HashMap::new(),
        last_boxes: HashMap::new(),
        pending_removed: Vec::new(),
        dirty: HashSet::new(),
        subtree_cache: HashMap::new(),
        last_viewport: None,
    };
    if let Some(previous) = prev {
        for (id, state) in &previous.line_states {
            if session.live.contains_key(id) { session.line_states.insert(*id, state.clone()); }
        }
    }
    validate_live_refs(&session)?;
    Ok(session)
}

fn apply_delta(session: &mut V2Session, header_viewport: Viewport3, r: &mut Reader) -> Result<Viewport3, ()> {
    let ops_count = r.count()?;
    if ops_count == 0 {
        if r.remaining() != 0 { return Err(()); }
        return Ok(header_viewport);
    }
    let first_op = r.u8()?;
    if first_op == 0x0B {
        // Reset 必须是 Delta 帧唯一 op。
        if ops_count != 1 || r.remaining() != 0 { return Err(()); }
        session.high_water = 0;
        session.live.clear();
        session.roots.clear();
        session.styles.clear();
        session.texts.clear();
        session.line_states.clear();
        session.last_boxes.clear();
        session.pending_removed.clear();
        session.dirty.clear();
        session.subtree_cache.clear();
        session.last_viewport = None;
        session.awaiting_full = true;
        return Ok(header_viewport);
    }
    let mut viewport = header_viewport;
    apply_delta_op(session, first_op, &mut viewport, r)?;
    for _ in 1..ops_count {
        let op = r.u8()?;
        if op == 0x0B { return Err(()); }
        apply_delta_op(session, op, &mut viewport, r)?;
    }
    if r.remaining() != 0 { return Err(()); }
    Ok(viewport)
}

fn apply_delta_op(session: &mut V2Session, op: u8, viewport: &mut Viewport3, r: &mut Reader) -> Result<(), ()> {
    match op {
        0x01 => {
            viewport.width = r.f32le()?;
            viewport.height = r.f32le()?;
            viewport.dpr = r.f32le()?;
        }
        0x02 => {
            let node = decode_node_record(r)?;
            if node.id <= session.high_water { return Err(()); }
            if !session.styles.contains_key(&node.style_id) { return Err(()); }
            if !session.texts.contains_key(&node.text_ref) { return Err(()); }
            if let Some(first) = &node.first_line {
                if !session.styles.contains_key(&first.style_id) { return Err(()); }
            }
            if let Some(parent) = node.parent {
                if !session.live.contains_key(&parent) { return Err(()); }
            }
            let is_root = node.parent.is_none();
            session.high_water = node.id;
            session.live.insert(node.id, V2Node {
                parent: node.parent, order: node.order, style_id: node.style_id, text_ref: node.text_ref,
                tag: node.tag, col_span: node.col_span, row_span: node.row_span,
                transform_containing_block: node.transform_containing_block,
                intrinsic: node.intrinsic, first_line: node.first_line,
            });
            if is_root { session.roots.push(node.id); }
            let inserted = node.id;
            session.mark_dirty_with_ancestors(inserted);
            if let Some(parent) = node.parent {
                session.mark_dirty_with_ancestors(parent);
            } else {
                session.mark_all_dirty();
            }
        }
        0x03 => {
            let node_id = r.varint()?;
            if !session.live.contains_key(&node_id) { return Err(()); }
            let removed_parent = session.live.get(&node_id).and_then(|node| node.parent);
            let mut removed: Vec<u32> = vec![node_id];
            let mut index = 0usize;
            while index < removed.len() {
                let current = removed[index];
                index += 1;
                for (id, node) in &session.live {
                    if node.parent == Some(current) { removed.push(*id); }
                }
            }
            let mut removed_set: HashSet<u32> = HashSet::with_capacity(removed.len());
            for id in &removed { removed_set.insert(*id); }
            session.live.retain(|id, _| !removed_set.contains(id));
            session.roots.retain(|id| !removed_set.contains(id));
            for id in &removed {
                session.line_states.remove(id);
                session.last_boxes.remove(id);
                session.pending_removed.push(*id);
                session.dirty.remove(id);
                session.subtree_cache.remove(&node_path(*id));
            }
            match removed_parent {
                Some(parent) => session.mark_dirty_with_ancestors(parent),
                None => session.mark_all_dirty(),
            }
        }
        0x04 => {
            let node_id = r.varint()?;
            let new_parent_raw = r.varint()?;
            let new_order = r.varint()?;
            let new_parent = if new_parent_raw == ROOT_SENTINEL {
                None
            } else if new_parent_raw == 0 {
                return Err(());
            } else { Some(new_parent_raw) };
            if !session.live.contains_key(&node_id) { return Err(()); }
            let old_parent = session.live.get(&node_id).and_then(|node| node.parent);
            if let Some(parent) = new_parent {
                if !session.live.contains_key(&parent) { return Err(()); }
                // 不能移动到自身子树。
                let mut cursor = Some(parent);
                while let Some(current) = cursor {
                    if current == node_id { return Err(()); }
                    cursor = session.live.get(&current).and_then(|node| node.parent);
                }
            }
            session.roots.retain(|id| *id != node_id);
            if let Some(node) = session.live.get_mut(&node_id) {
                node.parent = new_parent;
                node.order = new_order;
            }
            if new_parent.is_none() { session.roots.push(node_id); }
            session.mark_dirty_subtree(node_id);
            if let Some(parent) = old_parent { session.mark_dirty_with_ancestors(parent); }
            if let Some(parent) = new_parent { session.mark_dirty_with_ancestors(parent); }
            if old_parent.is_none() || new_parent.is_none() {
                let roots = session.roots.clone();
                for root in roots { session.mark_dirty_with_ancestors(root); }
            }
        }
        0x05 => {
            let node_id = r.varint()?;
            let style_id = r.varint()?;
            if style_id == 0 { return Err(()); }
            if !session.styles.contains_key(&style_id) { return Err(()); }
            let old_style_id = session.live.get(&node_id).ok_or(())?.style_id;
            let old_style = session.styles.get(&old_style_id).ok_or(())?;
            let new_style = session.styles.get(&style_id).ok_or(())?;
            let changed_mask = style_changed_mask(old_style, new_style);
            session.live.get_mut(&node_id).ok_or(())?.style_id = style_id;
            if changed_mask != 0 {
                if changed_mask & INHERITED_MASK != 0 {
                    session.mark_dirty_subtree(node_id);
                } else {
                    session.mark_dirty_with_ancestors(node_id);
                }
            }
        }
        0x06 => {
            let node_id = r.varint()?;
            let text_ref = r.varint()?;
            if !session.texts.contains_key(&text_ref) { return Err(()); }
            {
                let node = session.live.get_mut(&node_id).ok_or(())?;
                node.text_ref = text_ref;
            }
            session.mark_dirty_with_ancestors(node_id);
        }
        0x07 => {
            let parent_raw = r.varint()?;
            let count = r.count()?;
            let mut ids = Vec::with_capacity(count);
            for _ in 0..count { ids.push(r.varint()?); }
            let parent = if parent_raw == ROOT_SENTINEL {
                None
            } else if parent_raw == 0 {
                return Err(());
            } else { Some(parent_raw) };
            if let Some(p) = parent { if !session.live.contains_key(&p) { return Err(()); } }
            let mut expected: Vec<u32> = session.live.iter()
                .filter(|(_, node)| node.parent == parent)
                .map(|(id, _)| *id)
                .collect();
            if expected.len() != ids.len() { return Err(()); }
            let mut id_set: HashSet<u32> = HashSet::with_capacity(ids.len());
            for id in &ids {
                if !id_set.insert(*id) { return Err(()); }
                if !expected.contains(id) { return Err(()); }
            }
            expected.sort_unstable();
            let mut sorted_ids = ids.clone();
            sorted_ids.sort_unstable();
            if expected != sorted_ids { return Err(()); }
            for (index, id) in ids.iter().enumerate() {
                session.live.get_mut(id).ok_or(())?.order = index as u32;
            }
            if parent.is_none() { session.roots = ids; }
            match parent {
                Some(parent_id) => session.mark_dirty_with_ancestors(parent_id),
                None => {
                    let roots = session.roots.clone();
                    for root in roots { session.mark_dirty_with_ancestors(root); }
                }
            }
        }
        0x08 => {
            let kind = r.u8()?;
            if r.bool_()? {
                let node_id = r.varint()?;
                if !session.live.contains_key(&node_id) { return Err(()); }
                if kind == 2 || kind == 4 {
                    session.mark_dirty_subtree(node_id);
                } else {
                    session.mark_dirty_with_ancestors(node_id);
                }
            } else {
                session.mark_all_dirty();
                if kind == 0 || kind == 8 { session.subtree_cache.clear(); }
            }
        }
        0x09 => {
            let style_id = r.varint()?;
            if style_id == 0 { return Err(()); }
            let style = decode_style(r)?;
            if let Some(existing) = session.styles.get(&style_id) {
                if existing != &style { return Err(()); }
            } else {
                session.styles.insert(style_id, style);
            }
        }
        0x0A => {
            let text_id = r.varint()?;
            if text_id == 0 { return Err(()); }
            let bundle = decode_text_bundle(r)?;
            if let Some(existing) = session.texts.get(&text_id) {
                if existing.text != bundle.text
                    || existing.text_metrics != bundle.text_metrics
                    || existing.font_metrics != bundle.font_metrics
                    || !same_inline(existing.inline.as_ref(), bundle.inline.as_ref())
                {
                    return Err(());
                }
            } else {
                session.texts.insert(text_id, bundle);
            }
        }
        _ => return Err(()),
    }
    Ok(())
}

fn same_inline(a: Option<&Vec<InlineEntry>>, b: Option<&Vec<InlineEntry>>) -> bool {
    a == b
}

#[derive(Clone, Copy)]
enum FrameKind { Full, Delta }

pub fn step(input: &[u8]) -> Vec<u8> {
    let mut r = Reader::new(input);
    let mut frame_id = 0u32;
    let header = (|| -> Result<(FrameKind, u8, Viewport3, String), ()> {
        let magic = r.take(4)?;
        if magic != MAGIC_IN { return Err(()); }
        let version = read_u16le(&mut r)?;
        if version != VERSION { return Err(()); }
        let kind = match r.u8()? { 0 => FrameKind::Full, 1 => FrameKind::Delta, _ => return Err(()) };
        let flags = r.u8()?;
        if flags & !(FLAG_WARM_TEMPLATE | FLAG_DISABLE_TEMPLATE) != 0 { return Err(()); }
        frame_id = r.u32le()?;
        let viewport = Viewport3 { width: r.f32le()?, height: r.f32le()?, dpr: r.f32le()? };
        let tree_key = r.string()?;
        Ok((kind, flags, viewport, tree_key))
    })();
    let (kind, _flags, header_viewport, tree_key) = match header {
        Ok(header) => header,
        Err(()) => return encode_error(frame_id, STATUS_PROTOCOL_ERROR),
    };
    match kind {
        FrameKind::Full => {
            let previous = SESSIONS.with(|slot| slot.borrow().get(&tree_key).cloned());
            let result = (|| -> Result<(V2Session, OutputData), ()> {
                let mut session = build_session_from_full(previous.as_ref(), &mut r)?;
                let output = produce_output(&mut session, &header_viewport, true)?;
                Ok((session, output))
            })();
            match result {
                Ok((session, output)) => {
                    SESSIONS.with(|slot| { slot.borrow_mut().insert(tree_key, session); });
                    encode_output(STATUS_OK, frame_id, Some(&output), true)
                }
                Err(()) => {
                    if previous.is_some() {
                        SESSIONS.with(|slot| {
                            if let Some(existing) = slot.borrow_mut().get_mut(&tree_key) {
                                existing.awaiting_full = true;
                            }
                        });
                    }
                    encode_error(frame_id, STATUS_PROTOCOL_ERROR)
                }
            }
        }
        FrameKind::Delta => {
            let previous = SESSIONS.with(|slot| slot.borrow().get(&tree_key).cloned());
            let Some(previous) = previous else {
                return encode_error(frame_id, STATUS_RESYNC);
            };
            if previous.awaiting_full {
                return encode_error(frame_id, STATUS_PROTOCOL_ERROR);
            }
            let result = (|| -> Result<(V2Session, OutputData), ()> {
                let mut session = previous.clone();
                let viewport = apply_delta(&mut session, header_viewport, &mut r)?;
                if session.awaiting_full {
                    // Reset 帧：清空后返回空 full snapshot（下一帧必须 Full）。
                    return Ok((session, OutputData { boxes: Vec::new(), lines: Vec::new(), removed: Vec::new(), invalidated_nodes: 1, reflow_nodes: 0, cache_hits: 0, cache_misses: 0 }));
                }
                validate_live_refs(&session)?;
                let viewport_changed = session.last_viewport.map_or(true, |previous| {
                    previous.width.to_bits() != viewport.width.to_bits()
                        || previous.height.to_bits() != viewport.height.to_bits()
                        || previous.dpr.to_bits() != viewport.dpr.to_bits()
                });
                if viewport_changed {
                    session.mark_all_dirty();
                    session.subtree_cache.clear();
                }
                let output = produce_output(&mut session, &viewport, false)?;
                Ok((session, output))
            })();
            match result {
                Ok((session, output)) => {
                    SESSIONS.with(|slot| { slot.borrow_mut().insert(tree_key, session); });
                    encode_output(STATUS_OK, frame_id, Some(&output), false)
                }
                Err(()) => {
                    SESSIONS.with(|slot| {
                        if let Some(existing) = slot.borrow_mut().get_mut(&tree_key) {
                            existing.awaiting_full = true;
                        }
                    });
                    encode_error(frame_id, STATUS_PROTOCOL_ERROR)
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changed_mask_groups_and_paint_only() {
        let old = serde_json::json!({"display":"block","width":"100px","fontSize":"12px","opacity":"1"});
        let new = serde_json::json!({"display":"flex","width":"100px","fontSize":"12px","opacity":"0.5"});
        assert_eq!(style_changed_mask(&old, &new), STYLE_BOX);
        let new_text = serde_json::json!({"display":"block","width":"100px","fontSize":"12px","opacity":"0.5","textAlign":"center"});
        assert_eq!(style_changed_mask(&old, &new_text), STYLE_TEXT);
        let new_font = serde_json::json!({"display":"block","width":"100px","fontSize":"14px","opacity":"1"});
        assert_eq!(style_changed_mask(&old, &new_font), STYLE_FONT);
        let paint_only = serde_json::json!({"display":"block","width":"100px","fontSize":"12px","opacity":"0.2"});
        assert_eq!(style_changed_mask(&old, &paint_only), 0);
    }

    #[test]
    fn unknown_field_diff_is_conservative_all() {
        let old = serde_json::json!({"display":"block","weirdKey":"a"});
        let new = serde_json::json!({"display":"block","weirdKey":"b"});
        assert_eq!(style_changed_mask(&old, &new), STYLE_ALL);
    }
}
