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
//!   Header: magic "LK2\0"(4) | version u16=2 | kind u8(0=Full,1=Delta) | flags u8(0x01 warm,0x02 disable_template,0x04 typed_style) |
//!           frame_id u32 | viewport {width f32, height f32, dpr f32} | tree_key str
//!   Full body: root_count varint, root_ids[varint]...; style_count varint, (style_id varint, StyleRecord)...;
//!              text_count varint, (text_id varint, TextBundle)...; node_count varint, NodeRecord...
//!   StyleRecord: legacy(count varint, (key str, tag u8[0=null,1=str,2=f64le,3=bool] + value)...)
//!     | typed(flags 0x04): marker u8=0xFF, schema_rev u8=2, font_metrics_id u32, known_count varint,
//!       (field_index varint asc, TaggedValue)..., extra_count varint, (key str, TaggedValue)...;
//!       TaggedValue = tag u8[0=null,1=str,2=f64le,3=bool] + value
//!   NodeRecord: node_id varint, parent_id varint(0xFFFF_FFFF=root), order varint, style_id varint, text_ref varint,
//!               tag str, col_span varint, row_span varint, flags u8(bit0 intrinsic,bit1 first_line,bit2 transform_cb;
//!               bits3..7=0), [intrinsic_w f32, intrinsic_h f32], [first_line_style_id varint, font_metrics opt]
//!   TextBundle: text str, inline opt(count, entries kind u8 0=Text/1=Element{node_id varint}),
//!               text_metrics opt, font_metrics opt, metrics_rev u32（Step2c，bundle 末尾）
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

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use serde_json::Value;

use crate::input::{FirstLineText, FontMetrics, InlineEntry, LineBox, TextMetrics, Viewport};
use crate::layout::{
    run_layout_source, style_field_index, style_field_key, CachedSubtree, CacheScratch, CompiledStyle, LayoutCache,
    LayoutSource, StyleRaw, TemplateMode, WASM_BODY10_FAST, WASM_BODY11_FAST, STYLE_FIELD_COUNT,
};
use crate::v2_template;

const MAGIC_IN: &[u8; 4] = b"LK2\0";
const MAGIC_OUT: &[u8; 4] = b"LKO2";
const VERSION: u16 = 2;
const ROOT_SENTINEL: u32 = 0xFFFF_FFFF;
const FLAG_WARM_TEMPLATE: u8 = 0x01;
const FLAG_DISABLE_TEMPLATE: u8 = 0x02;
const FLAG_TYPED_STYLE: u8 = 0x04;
/// C6 typed CompiledStyle wire schema 版本（与 v2_template::TEMPLATE_STYLE_SCHEMA_REV 同步递增）。
pub const STYLE_SCHEMA_REV: u8 = 2;
const STYLE_TYPED_MARKER: u8 = 0xFF;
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

/// W3：单帧分配/簿记减量开关。true=启用帧内 scratch 复用、延迟 reserve、
/// 栈遍历、栈集合、原地 Delta 会话；false=恢复 W3 之前的 HashSet/reserve/remove+insert 路径。
/// 只影响分配与簿记，不改变任何 wire 字节、缓存/模板统计或事务语义。
const W3_FRAME_ALLOC_SLIM: bool = true;

/// W4：输出编码固定成本优化开关。true=按输出规模预留 Writer/输出缓冲并在布局阶段
/// 缓存本帧 template entries/bytes（不回读 thread_local）；false=恢复 W4 之前的
/// 零预留 Writer 与 encode_output 内 v2_template::stats() 读取。wire 字节不变。
const W4_OUTPUT_PREALLOC: bool = true;

/// WasmBody9：样式解码静态键借用、字段字符串共享、font_metrics_id 缓存与未知键二分查找
/// （编译期回退开关）。置 false 重建恢复 2f06aa3 基线路径；wire/输出帧/统计须逐字节一致。
pub(crate) const WASM_BODY9_FAST: bool = true;

/// WasmBody9-2：InsertNode apply 容量预分配与批量脏标记（独立编译期回退开关，与
/// WASM_BODY9_FAST 互不替代：任一侧置 false 只关闭对应优化；默认 true）。
/// 置 false 重建恢复基线 8875e5b 的逐节点扩容/逐节点脏标记路径；wire/输出帧/统计须逐字节一致。
pub(crate) const WASM_BODY9_INSERT_FAST: bool = true;

#[derive(Clone, PartialEq)]
struct FirstLineRef {
    style_id: u32,
    font_metrics: Option<FontMetrics>,
}

#[derive(Clone, PartialEq)]
struct SlotFirstLine {
    style_idx: usize,
    font_metrics: Option<FontMetrics>,
}

#[derive(Clone, PartialEq)]
struct TextBundle {
    text: String,
    inline: Option<Vec<InlineEntry>>,
    text_metrics: Option<TextMetrics>,
    font_metrics: Option<FontMetrics>,
    metrics_rev: u32,
}

/// 稳定 NodeSlot：索引即槽位（append-only 不复用，NodeId 单调故槽序与 NodeId 序一致）。
#[derive(Clone, PartialEq)]
struct NodeSlot {
    node_id: u32,
    parent: Option<usize>,
    children: Vec<usize>,
    order: u32,
    style_idx: usize,
    text_ref: u32,
    tag: String,
    col_span: usize,
    row_span: usize,
    transform_containing_block: bool,
    intrinsic: Option<[f32; 2]>,
    first_line: Option<SlotFirstLine>,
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
    slots: Vec<Option<NodeSlot>>,
    id_to_slot: HashMap<u32, usize>,
    live_slots: Vec<usize>,
    roots: Vec<usize>,
    styles: Vec<CompiledStyle>,
    style_ids: HashMap<u32, usize>,
    texts: HashMap<u32, TextBundle>,
    awaiting_full: bool,
    line_states: HashMap<u32, LineState>,
    last_boxes: HashMap<u32, ([f32; 4], [f32; 4])>,
    pending_removed: Vec<u32>,
    /// 本帧失效传播（槽位下标）：变更节点 + 祖先；子树缓存按稳定槽位下标命中/失效。
    dirty: HashSet<usize>,
    /// 本帧仅需进入稀疏输出候选、但不强制缓存失效的槽位（display:none 切换的后代）。
    force_output: HashSet<usize>,
    subtree_cache: HashMap<usize, Vec<CachedSubtree>>,
    /// WasmBody10：布局缓存跨帧复用缓冲（仅 WASM_BODY10_FAST 使用）。
    cache_scratch: CacheScratch,
    last_viewport: Option<Viewport3>,
    /// Step2c：本 tree_key 会话的 warm/live 模式（首次帧定 mode；混用 protocol_error）。
    warm: Option<bool>,
    /// warm 帧 TemplateMark 映射：稳定 slot 下标 → template_id（warm/live 隔离）。
    marks: HashMap<usize, u32>,
    /// WasmBody4：position:fixed 槽位全集（随 Insert/Remove/SetStyle/Reset 维护），
    /// 使 layout 终局 fixed 扫描不再遍历全量 live_slots。
    fixed_slots: Vec<usize>,
    /// W3：Delta 帧可复用的事务日志/校验/延迟排序暂存（帧末 clear 保留容量）。
    journal_scratch: Vec<Undo>,
    validation_scratch: DeltaValidation,
    sorts_scratch: PendingSorts,
}

thread_local! {
    static SESSIONS: RefCell<HashMap<String, V2Session>> = RefCell::new(HashMap::new());
}

fn sort_children_of(slots: &mut [Option<NodeSlot>], owner: usize) {
    let mut kids = match slots.get_mut(owner).and_then(|slot| slot.as_mut()) {
        Some(node) => std::mem::take(&mut node.children),
        None => return,
    };
    kids.sort_by(|a, b| {
        let sa = slots[*a].as_ref().expect("child slot");
        let sb = slots[*b].as_ref().expect("child slot");
        sa.order.cmp(&sb.order).then_with(|| sa.node_id.cmp(&sb.node_id))
    });
    if let Some(Some(node)) = slots.get_mut(owner) { node.children = kids; }
}

fn sort_roots(slots: &[Option<NodeSlot>], roots: &mut Vec<usize>) {
    roots.sort_by(|a, b| {
        let sa = slots[*a].as_ref().expect("root slot");
        let sb = slots[*b].as_ref().expect("root slot");
        sa.order.cmp(&sb.order).then_with(|| sa.node_id.cmp(&sb.node_id))
    });
}

/// W3：小规模唯一集合——前 16 项用 Vec 线性查重（无哈希表分配），超过阈值转 HashSet；
/// 关闭 W3 开关时直接使用 HashSet（保持旧数据结构）。
#[derive(Clone)]
enum MarkSet<T: Eq + std::hash::Hash> {
    Small(Vec<T>),
    Large(HashSet<T>),
}

impl<T: Eq + std::hash::Hash> Default for MarkSet<T> {
    fn default() -> Self {
        if W3_FRAME_ALLOC_SLIM { MarkSet::Small(Vec::new()) } else { MarkSet::Large(HashSet::new()) }
    }
}

impl<T: Eq + std::hash::Hash + Copy> MarkSet<T> {
    fn insert(&mut self, value: T) -> bool {
        match self {
            MarkSet::Small(items) => {
                if items.contains(&value) { return false; }
                if items.len() < 16 { items.push(value); return true; }
                let mut set: HashSet<T> = items.drain(..).collect();
                set.insert(value);
                *self = MarkSet::Large(set);
                true
            }
            MarkSet::Large(set) => set.insert(value),
        }
    }
}

/// 帧内批量插入的延迟排序集合：同帧插入同一 parent 的多个子盒只在帧末排序一次；
/// 根插入只标记一次，帧末统一 sort_roots。回滚路径仍按 Undo 各自恢复并排序。
#[derive(Default, Clone)]
struct PendingSorts {
    parents: Vec<usize>,
    roots: bool,
    /// W3：ops_count 提示，仅在首次 note_insert 时按需 reserve（无 Insert 帧零分配）。
    reserve_hint: usize,
    /// WasmBody9-2：本帧 ops_count 预分配提示（首次 InsertNode apply 时一次性预留容器容量）。
    insert_hint: usize,
    insert_preallocated: bool,
    /// 本帧首个新槽位下标：>= 该值的新父节点在本帧已标脏，可跳过 dirty 哈希查重。
    insert_new_slot_start: usize,
    last_dirty_parent: Option<usize>,
    /// WasmBody9-2：根插入触发的全量标脏延迟到帧末 flush 一次性执行，避免逐根全量扫描。
    deferred_all_dirty: bool,
}

impl PendingSorts {
    fn clear(&mut self) {
        self.parents.clear();
        self.roots = false;
        self.reserve_hint = 0;
        self.insert_hint = 0;
        self.insert_preallocated = false;
        self.insert_new_slot_start = 0;
        self.last_dirty_parent = None;
        self.deferred_all_dirty = false;
    }

    fn note_insert(&mut self, parent: Option<usize>) {
        if W3_FRAME_ALLOC_SLIM && self.parents.is_empty() && self.reserve_hint >= 8 {
            self.parents.reserve(self.reserve_hint);
        }
        match parent {
            Some(slot) => self.parents.push(slot),
            None => self.roots = true,
        }
    }

    fn flush(&mut self, session: &mut V2Session) {
        if self.deferred_all_dirty {
            session.mark_all_dirty();
            self.deferred_all_dirty = false;
        }
        let mut parents = std::mem::take(&mut self.parents);
        parents.sort_unstable();
        parents.dedup();
        for &parent in &parents {
            sort_children_of(&mut session.slots, parent);
        }
        parents.clear();
        self.parents = parents;
        if self.roots {
            sort_roots(&session.slots, &mut session.roots);
        }
        self.roots = false;
        self.reserve_hint = 0;
    }
}

impl V2Session {
    fn mark_dirty_with_ancestors(&mut self, slot: usize) {
        let mut cursor = Some(slot);
        let mut guard = 0usize;
        while let Some(current) = cursor {
            if guard > self.slots.len() { break; }
            guard += 1;
            let parent = match self.slots.get(current).and_then(|slot| slot.as_ref()) {
                Some(node) => node.parent,
                None => break,
            };
            if self.dirty.contains(&current) {
                // 脏⇒祖先脏不变式：当前节点已在脏集中即意味着其祖先链均已标脏，提前结束。
                #[cfg(debug_assertions)]
                {
                    let mut ancestor = parent;
                    let mut steps = 0usize;
                    while let Some(ancestor_slot) = ancestor {
                        debug_assert!(
                            self.dirty.contains(&ancestor_slot),
                            "dirty ancestor invariant violated: slot {current} is dirty but ancestor {ancestor_slot} is clean"
                        );
                        steps += 1;
                        if steps > self.slots.len() { break; }
                        ancestor = self.slots.get(ancestor_slot)
                            .and_then(|entry| entry.as_ref())
                            .and_then(|node| node.parent);
                    }
                }
                break;
            }
            self.dirty.insert(current);
            cursor = parent;
        }
    }

    fn mark_dirty_subtree(&mut self, slot: usize) {
        if self.slots.get(slot).and_then(|entry| entry.as_ref()).is_none() { return; }
        // 先标记祖先链（早期退出依赖脏⇒祖先脏不变式），再标记整棵子树；
        // 子树内节点的祖先要么在子树路径上、要么是 slot 的祖先，不变式保持成立。
        self.mark_dirty_with_ancestors(slot);
        if !W3_FRAME_ALLOC_SLIM {
            let mut stack = vec![slot];
            let mut seen: HashSet<usize> = HashSet::new();
            while let Some(current) = stack.pop() {
                if !seen.insert(current) { continue; }
                let kids = match self.slots.get(current).and_then(|entry| entry.as_ref()) {
                    Some(node) => { self.dirty.insert(current); node.children.clone() }
                    None => continue,
                };
                for kid in kids { stack.push(kid); }
            }
            return;
        }
        // W3：合法会话 children 为严格树（Move 已拒绝成环且父子唯一），无需 seen HashSet，
        // 也不 clone children；slot 自身已由 mark_dirty_with_ancestors 标脏，从子节点入栈。
        let slots_len = self.slots.len();
        let V2Session { slots, dirty, .. } = self;
        let mut stack: Vec<usize> = Vec::new();
        if let Some(node) = slots.get(slot).and_then(|entry| entry.as_ref()) {
            if node.children.is_empty() { return; }
            for &kid in node.children.iter().rev() { stack.push(kid); }
        }
        let mut steps = 0usize;
        while let Some(current) = stack.pop() {
            steps += 1;
            if steps > slots_len.saturating_add(1) { break; }
            let Some(node) = slots.get(current).and_then(|entry| entry.as_ref()) else { continue; };
            dirty.insert(current);
            for &kid in node.children.iter().rev() { stack.push(kid); }
        }
    }

    fn mark_subtree_output(&mut self, slot: usize) {
        if self.slots.get(slot).and_then(|entry| entry.as_ref()).is_none() { return; }
        if !W3_FRAME_ALLOC_SLIM {
            let mut stack = vec![slot];
            let mut seen: HashSet<usize> = HashSet::new();
            while let Some(current) = stack.pop() {
                if !seen.insert(current) { continue; }
                self.force_output.insert(current);
                let kids = match self.slots.get(current).and_then(|entry| entry.as_ref()) {
                    Some(node) => node.children.clone(),
                    None => continue,
                };
                for kid in kids { stack.push(kid); }
            }
            return;
        }
        let slots_len = self.slots.len();
        let is_leaf = self.slots.get(slot).and_then(|entry| entry.as_ref())
            .map_or(true, |node| node.children.is_empty());
        if is_leaf {
            self.force_output.insert(slot);
            return;
        }
        let V2Session { slots, force_output, .. } = self;
        let mut stack: Vec<usize> = Vec::new();
        stack.push(slot);
        let mut steps = 0usize;
        while let Some(current) = stack.pop() {
            steps += 1;
            if steps > slots_len.saturating_add(1) { break; }
            let Some(node) = slots.get(current).and_then(|entry| entry.as_ref()) else { continue; };
            force_output.insert(current);
            for &kid in node.children.iter().rev() { stack.push(kid); }
        }
    }

    fn mark_all_dirty(&mut self) {
        self.dirty.extend(self.live_slots.iter().copied());
    }

    fn mark_roots_dirty(&mut self) {
        let roots = self.roots.clone();
        for root in roots { self.mark_dirty_with_ancestors(root); }
    }

    /// WasmBody9-2：首次 InsertNode apply 一次性预分配本帧批量插入所需的容器容量，
    /// 避免逐节点 Vec/HashMap/HashSet 扩容搬移；只影响容量，不改变容器内容或顺序。
    fn reserve_insert_capacity(&mut self, hint: usize) {
        if hint == 0 { return; }
        self.slots.reserve(hint);
        self.id_to_slot.reserve(hint);
        self.live_slots.reserve(hint);
        self.dirty.reserve(hint);
    }
}

impl PendingSorts {
    /// WasmBody9-2：新插入节点批量脏标记——本帧新父节点已标脏无需查重；
    /// 既有父节点按 last_dirty_parent 缓存与 dirty 查重跳过重复祖先扫描。
    fn mark_inserted_dirty(&mut self, session: &mut V2Session, slot: usize, parent: Option<usize>) {
        if let Some(parent) = parent {
            if parent < self.insert_new_slot_start && self.last_dirty_parent != Some(parent) {
                if !session.dirty.contains(&parent) {
                    session.mark_dirty_with_ancestors(parent);
                }
                self.last_dirty_parent = Some(parent);
            }
        }
        session.dirty.insert(slot);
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
    /// W3：借用输入中的 tree_key，避免每个 Delta 帧都分配 String；语义与 string() 相同。
    fn string_ref(&mut self) -> Result<&'a str, ()> {
        let len = self.varint()? as usize;
        if len > self.remaining() { return Err(()); }
        let bytes = self.take(len)?;
        std::str::from_utf8(bytes).map_err(|_| ())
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
    fn with_capacity(capacity: usize) -> Self { Self { buf: Vec::with_capacity(capacity) } }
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

fn decode_style_value(r: &mut Reader) -> Result<StyleRaw, ()> {
    let tag = r.u8()?;
    match tag {
        0 => Ok(StyleRaw::Null),
        1 => {
            let text = r.string_ref()?;
            Ok(StyleRaw::Str(Rc::from(text)))
        }
        2 => {
            let bits = r.u64le()?;
            let number = f64::from_bits(bits);
            if !number.is_finite() { return Err(()); }
            Ok(StyleRaw::Num(number))
        }
        3 => Ok(StyleRaw::Bool(r.bool_()?)),
        _ => Err(()),
    }
}

fn decode_style_value_arena(r: &mut Reader, arena: &mut String) -> Result<StyleRaw, ()> {
    let tag = r.u8()?;
    match tag {
        0 => Ok(StyleRaw::Null),
        1 => {
            let text = r.string_ref()?;
            let start = arena.len() as u32;
            arena.push_str(text);
            Ok(StyleRaw::Span(start, text.len() as u32))
        }
        2 => {
            let bits = r.u64le()?;
            let number = f64::from_bits(bits);
            if !number.is_finite() { return Err(()); }
            Ok(StyleRaw::Num(number))
        }
        3 => Ok(StyleRaw::Bool(r.bool_()?)),
        _ => Err(()),
    }
}

fn decode_style_legacy(r: &mut Reader) -> Result<CompiledStyle, ()> {
    if !WASM_BODY9_FAST {
        let count = r.count()?;
        let mut seen: HashSet<String> = HashSet::with_capacity(count);
        let mut entries: Vec<(Cow<'static, str>, StyleRaw)> = Vec::with_capacity(count);
        for _ in 0..count {
            let key = r.string()?;
            if !seen.insert(key.clone()) { return Err(()); }
            let value = decode_style_value(r)?;
            entries.push((Cow::Owned(key), value));
        }
        return Ok(CompiledStyle::from_entries(entries));
    }
    let count = r.count()?;
    let mut seen: HashSet<String> = HashSet::with_capacity(count);
    let mut arena = String::with_capacity(count.saturating_mul(8));
    let mut entries: Vec<(Cow<'static, str>, StyleRaw)> = Vec::with_capacity(count);
    for _ in 0..count {
        let key = r.string()?;
        if !seen.insert(key.clone()) { return Err(()); }
        let value = decode_style_value_arena(r, &mut arena)?;
        entries.push((Cow::Owned(key), value));
    }
    Ok(CompiledStyle::from_arena_entries(arena, entries))
}

fn decode_style_typed(r: &mut Reader) -> Result<CompiledStyle, ()> {
    if r.u8()? != STYLE_TYPED_MARKER { return Err(()); }
    if r.u8()? != STYLE_SCHEMA_REV { return Err(()); }
    let wire_font_metrics_id = r.u32le()?;
    let field_count = r.count()?;
    if field_count > STYLE_FIELD_COUNT { return Err(()); }
    if !WASM_BODY9_FAST {
        let mut entries: Vec<(Cow<'static, str>, StyleRaw)> = Vec::with_capacity(field_count);
        let mut last_index: Option<usize> = None;
        for _ in 0..field_count {
            let index = r.varint()? as usize;
            if index >= STYLE_FIELD_COUNT { return Err(()); }
            if let Some(last) = last_index {
                if index <= last { return Err(()); }
            }
            last_index = Some(index);
            let key = style_field_key(index).ok_or(())?;
            let value = decode_style_value(r)?;
            entries.push((Cow::Owned(key.to_string()), value));
        }
        let extra_count = r.count()?;
        let mut seen_extra: HashSet<String> = HashSet::with_capacity(extra_count);
        for _ in 0..extra_count {
            let key = r.string()?;
            if style_field_index(&key).is_some() { return Err(()); }
            if !seen_extra.insert(key.clone()) { return Err(()); }
            let value = decode_style_value(r)?;
            entries.push((Cow::Owned(key), value));
        }
        let style = CompiledStyle::from_entries(entries);
        let computed = style.font_metrics_id();
        if wire_font_metrics_id != computed {
            // 缺省 0 仅允许真正空样式（其余非默认样式 0 或任意不匹配都必须 protocol_error）。
            if !(wire_font_metrics_id == 0 && style.is_empty()) { return Err(()); }
        }
        return Ok(style);
    }
    let mut arena = String::with_capacity(field_count.saturating_mul(10).max(16));
    let mut fields: Vec<(u16, StyleRaw)> = Vec::with_capacity(field_count);
    let mut last_index: Option<usize> = None;
    for _ in 0..field_count {
        let index = r.varint()? as usize;
        if index >= STYLE_FIELD_COUNT { return Err(()); }
        if let Some(last) = last_index {
            if index <= last { return Err(()); }
        }
        last_index = Some(index);
        let value = decode_style_value_arena(r, &mut arena)?;
        fields.push((index as u16, value));
    }
    let extra_count = r.count()?;
    let mut extras: Vec<(Cow<'static, str>, StyleRaw)> = Vec::with_capacity(extra_count);
    let mut seen_extra: HashSet<String> = HashSet::with_capacity(extra_count);
    for _ in 0..extra_count {
        let key = r.string()?;
        if style_field_index(&key).is_some() { return Err(()); }
        if !seen_extra.insert(key.clone()) { return Err(()); }
        let value = decode_style_value_arena(r, &mut arena)?;
        extras.push((Cow::Owned(key), value));
    }
    let style = CompiledStyle::from_typed_entries(arena, fields, extras);
    let computed = style.font_metrics_id();
    if wire_font_metrics_id != computed {
        // 缺省 0 仅允许真正空样式（其余非默认样式 0 或任意不匹配都必须 protocol_error）。
        if !(wire_font_metrics_id == 0 && style.is_empty()) { return Err(()); }
    }
    Ok(style)
}

fn decode_style(r: &mut Reader, typed_style: bool) -> Result<CompiledStyle, ()> {
    if typed_style { decode_style_typed(r) } else { decode_style_legacy(r) }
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
    let metrics_rev = r.u32le()?;
    Ok(TextBundle { text, inline, text_metrics, font_metrics, metrics_rev })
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
        "fontSize" | "lineHeight" | "letterSpacing" | "wordSpacing" | "textTransform" | "fontFamily"
        | "fontWeight" | "fontStyle" | "fontStretch" | "fontVariantNumeric" | "fontFeatureSettings"
        | "fontKerning" | "direction" | "font_metrics_id" => STYLE_FONT,
        "whiteSpace" | "textAlign" | "textIndent" => STYLE_TEXT,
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

fn validate_slot_refs(session: &V2Session, slot_index: usize) -> Result<(), ()> {
    let Some(slot) = session.slots.get(slot_index).and_then(|entry| entry.as_ref()) else {
        return Ok(());
    };
    if slot.style_idx >= session.styles.len() { return Err(()); }
    if let Some(first) = &slot.first_line {
        if first.style_idx >= session.styles.len() { return Err(()); }
    }
    let bundle = session.texts.get(&slot.text_ref).ok_or(())?;
    if let Some(inline) = &bundle.inline {
        for entry in inline {
            if let InlineEntry::Element { path } = entry {
                let id = parse_node_path(path).ok_or(())?;
                if !session.id_to_slot.contains_key(&id) { return Err(()); }
            }
        }
    }
    Ok(())
}

fn validate_live_refs(session: &V2Session) -> Result<(), ()> {
    for slot_index in 0..session.slots.len() {
        validate_slot_refs(session, slot_index)?;
    }
    Ok(())
}

/// R1：Delta 仅复核本帧改变引用/插入的槽位；涉及 RemoveSubtree 时仍全量复核
/// （删除可能让其他活节点的 inline element 引用悬空）。语义与每帧全量校验一致。
#[derive(Default, Clone)]
struct DeltaValidation {
    slots: Vec<usize>,
    full_scan: bool,
    /// W3：ops_count 提示；首次 record_slot 时按需 reserve（无/少槽帧避免无效分配）。
    ops_hint: usize,
}

impl DeltaValidation {
    fn clear(&mut self) {
        self.slots.clear();
        self.full_scan = false;
        self.ops_hint = 0;
    }

    fn record_slot(&mut self, slot: usize) {
        if W3_FRAME_ALLOC_SLIM && self.slots.capacity() < self.ops_hint && self.ops_hint >= 8 {
            self.slots.reserve(self.ops_hint);
        }
        self.slots.push(slot);
    }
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
    template_hits: u32,
    template_misses: u32,
    /// W4：布局结束后同一快照里的模板缓存 entries/bytes，encode_output 不再单独借用。
    template_entries: u32,
    template_bytes: u32,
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

#[derive(Clone, Copy)]
struct V2Source<'a> {
    slots: &'a [Option<NodeSlot>],
    texts: &'a HashMap<u32, TextBundle>,
    id_to_slot: &'a HashMap<u32, usize>,
    live_slots: &'a [usize],
    roots: &'a [usize],
    fixed_slots: &'a [usize],
}

impl<'a> LayoutSource<'a> for V2Source<'a> {
    fn slot_count(&self) -> usize { self.slots.len() }
    fn live_slots(&self) -> &'a [usize] { self.live_slots }
    fn roots(&self) -> &'a [usize] { self.roots }
    fn children(&self, index: usize) -> &'a [usize] {
        self.slots[index].as_ref().expect("live slot").children.as_slice()
    }
    fn parent(&self, index: usize) -> Option<usize> {
        self.slots[index].as_ref().expect("live slot").parent
    }
    fn lookup_path(&self, path: &str) -> Option<usize> {
        parse_node_path(path).and_then(|id| self.id_to_slot.get(&id).copied())
    }
    fn style_index(&self, index: usize) -> usize {
        self.slots[index].as_ref().expect("live slot").style_idx
    }
    fn first_line_style_index(&self, index: usize) -> Option<usize> {
        self.slots[index].as_ref().expect("live slot").first_line.as_ref().map(|first| first.style_idx)
    }
    fn first_line_font_metrics(&self, index: usize) -> Option<&'a FontMetrics> {
        self.slots[index].as_ref().expect("live slot").first_line.as_ref().and_then(|first| first.font_metrics.as_ref())
    }
    fn text(&self, index: usize) -> &'a str {
        let slot = self.slots[index].as_ref().expect("live slot");
        self.texts.get(&slot.text_ref).expect("text bundle").text.as_str()
    }
    fn tag(&self, index: usize) -> &'a str {
        self.slots[index].as_ref().expect("live slot").tag.as_str()
    }
    fn intrinsic(&self, index: usize) -> Option<[f32; 2]> {
        self.slots[index].as_ref().expect("live slot").intrinsic
    }
    fn col_span(&self, index: usize) -> usize {
        self.slots[index].as_ref().expect("live slot").col_span
    }
    fn row_span(&self, index: usize) -> usize {
        self.slots[index].as_ref().expect("live slot").row_span
    }
    fn transform_containing_block(&self, index: usize) -> bool {
        self.slots[index].as_ref().expect("live slot").transform_containing_block
    }
    fn text_metrics(&self, index: usize) -> Option<&'a TextMetrics> {
        let slot = self.slots[index].as_ref().expect("live slot");
        self.texts.get(&slot.text_ref).expect("text bundle").text_metrics.as_ref()
    }
    fn font_metrics(&self, index: usize) -> Option<&'a FontMetrics> {
        let slot = self.slots[index].as_ref().expect("live slot");
        self.texts.get(&slot.text_ref).expect("text bundle").font_metrics.as_ref()
    }
    fn inline(&self, index: usize) -> Option<&'a Vec<InlineEntry>> {
        let slot = self.slots[index].as_ref().expect("live slot");
        self.texts.get(&slot.text_ref).expect("text bundle").inline.as_ref()
    }
    fn metrics_rev(&self, index: usize) -> u32 {
        let slot = self.slots[index].as_ref().expect("live slot");
        self.texts.get(&slot.text_ref).expect("text bundle").metrics_rev
    }
    fn fixed_slots(&self) -> Option<&'a [usize]> { Some(self.fixed_slots) }
}

fn line_sig_eq(previous: &[LineSig], lines: &[LineBox]) -> bool {
    if previous.len() != lines.len() { return false; }
    previous.iter().zip(lines.iter()).all(|(prev, line)| {
        prev.start == line.start
            && prev.end == line.end
            && prev.x == line.x.to_bits()
            && prev.width == line.width.to_bits()
            && prev.baseline == line.baseline.to_bits()
    })
}

fn update_line_state(session: &mut V2Session, id: u32, lines: &[LineBox]) -> (bool, u32) {
    match session.line_states.get(&id) {
        Some(previous) => {
            if line_sig_eq(&previous.lines, lines) {
                return (false, previous.rev);
            }
            let rev = previous.rev.wrapping_add(1);
            let sig = line_sig(lines);
            if let Some(state) = session.line_states.get_mut(&id) {
                state.rev = rev;
                state.lines = sig;
            }
            (true, rev)
        }
        None => {
            let sig = line_sig(lines);
            let changed = !sig.is_empty();
            session.line_states.insert(id, LineState { rev: 0, lines: sig });
            (changed, 0)
        }
    }
}

fn produce_output(session: &mut V2Session, viewport: &Viewport3, full_snapshot: bool, disable_template: bool) -> Result<OutputData, ()> {
    let dirty = std::mem::take(&mut session.dirty);
    let mut forced_output = std::mem::take(&mut session.force_output);
    let invalidated_nodes = dirty.iter()
        .filter(|slot| session.slots.get(**slot).and_then(|entry| entry.as_ref()).is_some())
        .count().min(u32::MAX as usize) as u32;
    let before_template = v2_template::stats();
    let mut cache = LayoutCache::new_with_scratch(
        dirty,
        std::mem::take(&mut session.subtree_cache),
        std::mem::take(&mut session.cache_scratch),
    );
    let template_mode = if session.warm == Some(true) {
        TemplateMode::Warm(session.marks.clone())
    } else {
        TemplateMode::Live
    };
    cache.configure_template(template_mode, disable_template);
    let layout_viewport = Viewport { width: viewport.width, height: viewport.height };
    let (mut out_boxes, cache_out) = {
        let source = V2Source {
            slots: &session.slots,
            texts: &session.texts,
            id_to_slot: &session.id_to_slot,
            live_slots: &session.live_slots,
            roots: &session.roots,
            fixed_slots: &session.fixed_slots,
        };
        run_layout_source(&layout_viewport, source, &session.styles, Some(cache))
    };
    let after_template = v2_template::stats();
    let template_hits = after_template.hits.saturating_sub(before_template.hits).min(u32::MAX as u64) as u32;
    let template_misses = after_template.misses.saturating_sub(before_template.misses).min(u32::MAX as u64) as u32;
    let template_entries = after_template.entries.min(u32::MAX as usize) as u32;
    let template_bytes = after_template.bytes.min(u32::MAX as usize) as u32;
    let (entries, cache_hits, cache_misses, reflow_nodes, touched, mut dirty_slots, cache_scratch) = cache_out
        .expect("cached layout returns cache")
        .into_parts_with_scratch();
    session.subtree_cache = entries;
    session.cache_scratch = cache_scratch;
    let mut boxes: Vec<OutBox> = Vec::new();
    let mut lines_out: Vec<OutLine> = Vec::new();
    let mut removed_ids: Vec<u32> = Vec::new();
    if full_snapshot {
        boxes.reserve(session.live_slots.len());
        lines_out.reserve(session.live_slots.len());
        let live_count = session.live_slots.len();
        for position in 0..live_count {
            let slot_index = session.live_slots[position];
            let id = session.slots[slot_index].as_ref().ok_or(())?.node_id;
            let (rect, content, lines_ref) = match out_boxes.get(slot_index).and_then(|entry| entry.as_ref()) {
                Some(record) => (record.rect, record.content, record.lines.as_slice()),
                None => ([0.0; 4], [0.0; 4], &[][..]),
            };
            let (_changed, rev) = update_line_state(session, id, lines_ref);
            lines_out.push(OutLine { id, rev, lines: lines_ref.to_vec() });
            boxes.push(OutBox { id, flags: BOX_FLAG_RECT | BOX_FLAG_CONTENT, rect, content });
            session.last_boxes.insert(id, (rect, content));
        }
    } else {
        removed_ids = std::mem::take(&mut session.pending_removed);
        removed_ids.sort_unstable();
        removed_ids.dedup();
        let mut ordered: Vec<usize>;
        if W3_FRAME_ALLOC_SLIM {
            // W3：dirty/forced/touched 直接用 Vec 合并排序去重，避免 dirty.clone() 与 candidates HashSet 分配。
            let mut slots_vec: Vec<usize> = Vec::with_capacity(
                dirty_slots.len().saturating_add(forced_output.len()).saturating_add(touched.len()),
            );
            slots_vec.extend(dirty_slots.iter().copied());
            slots_vec.extend(forced_output.drain());
            slots_vec.extend(touched.iter().copied());
            slots_vec.sort_unstable();
            slots_vec.dedup();
            ordered = slots_vec;
        } else {
            let mut candidates: HashSet<usize> = dirty_slots.clone();
            candidates.extend(forced_output.iter().copied());
            candidates.extend(touched.iter().copied());
            ordered = candidates.into_iter().collect();
            ordered.sort_unstable();
        }
        for slot_index in ordered {
            let Some(slot) = session.slots.get(slot_index).and_then(|entry| entry.as_ref()) else { continue; };
            let id = slot.node_id;
            let record = out_boxes.get(slot_index).and_then(|entry| entry.as_ref());
            let (rect, content) = record.map(|item| (item.rect, item.content)).unwrap_or(([0.0; 4], [0.0; 4]));
            let flags = match session.last_boxes.get(&id) {
                Some((prev_rect, prev_content)) => {
                    let mut value = 0u8;
                    if !same_f32_4(prev_rect, &rect) { value |= BOX_FLAG_RECT; }
                    if !same_f32_4(prev_content, &content) { value |= BOX_FLAG_CONTENT; }
                    value
                }
                None => BOX_FLAG_RECT | BOX_FLAG_CONTENT,
            };
            if flags != 0 {
                boxes.push(OutBox { id, flags, rect, content });
                session.last_boxes.insert(id, (rect, content));
            }
            let lines_ref = record.map(|item| item.lines.as_slice()).unwrap_or(&[]);
            let (changed, rev) = update_line_state(session, id, lines_ref);
            if changed {
                lines_out.push(OutLine { id, rev, lines: lines_ref.to_vec() });
            }
        }
    }
    if W3_FRAME_ALLOC_SLIM {
        // W3：清空后回填 session.dirty，保留 HashSet 容量供下一帧失效传播复用。
        dirty_slots.clear();
        session.dirty = dirty_slots;
    }
    if WASM_BODY10_FAST {
        session.cache_scratch.put_touched(touched);
        for slot in out_boxes.iter_mut() {
            if let Some(record) = slot.as_mut() {
                let lines = std::mem::take(&mut record.lines);
                session.cache_scratch.recycle_output_lines(lines);
            }
        }
    }
    if WASM_BODY11_FAST {
        // WasmBody11 C5：输出消费完的 out 槽位清空后归还 EngineScratch，下一帧 Engine 直接复用。
        session.cache_scratch.put_engine_out(out_boxes);
    }
    session.last_viewport = Some(*viewport);
    Ok(OutputData {
        boxes, lines: lines_out, removed: removed_ids, invalidated_nodes, reflow_nodes,
        cache_hits, cache_misses, template_hits, template_misses, template_entries, template_bytes,
    })
}

#[derive(Clone, Copy)]
struct Viewport3 { width: f32, height: f32, dpr: f32 }

fn encode_output(status: u8, frame_id: u32, output: Option<&OutputData>, full_snapshot: bool) -> Vec<u8> {
    // W4：按输出规模预留编码缓冲，避免小容量 Vec 多次扩容拷贝。
    let capacity = if W4_OUTPUT_PREALLOC {
        match (status, output) {
            (STATUS_OK, Some(data)) => {
                let removed_len = if full_snapshot { 0 } else { data.removed.len() };
                let line_items: usize = data.lines.iter().map(|item| item.lines.len()).sum();
                let mut cap = 64usize;
                cap = cap.saturating_add(removed_len.saturating_mul(5));
                cap = cap.saturating_add(data.boxes.len().saturating_mul(40));
                cap = cap.saturating_add(data.lines.len().saturating_mul(20));
                cap = cap.saturating_add(line_items.saturating_mul(24));
                cap
            }
            _ => 64,
        }
    } else {
        0
    };
    let mut w = Writer::with_capacity(capacity);
    w.buf.extend_from_slice(MAGIC_OUT);
    w.u16le(VERSION);
    w.u8(status);
    w.u32le(frame_id);
    w.u8(if full_snapshot { OUT_FLAG_FULL_SNAPSHOT } else { 0 });
    let (invalidated, reflow, cache_hits, cache_misses, template_hits, template_misses) = match output {
        Some(o) => (o.invalidated_nodes, o.reflow_nodes, o.cache_hits, o.cache_misses, o.template_hits, o.template_misses),
        None => (0, 0, 0, 0, 0, 0),
    };
    // W4：produce_output 的 after_template 快照已带 entries/bytes；关闭优化时回退旧回读。
    let (template_entries, template_bytes) = if W4_OUTPUT_PREALLOC {
        match output {
            Some(data) => (data.template_entries, data.template_bytes),
            None => (0, 0),
        }
    } else {
        let template_stats = v2_template::stats();
        if output.is_some() {
            (template_stats.entries.min(u32::MAX as usize) as u32, template_stats.bytes.min(u32::MAX as usize) as u32)
        } else {
            (0, 0)
        }
    };
    w.varint(cache_hits);
    w.varint(cache_misses);
    w.varint(invalidated);
    w.varint(reflow);
    w.varint(template_hits);
    w.varint(template_misses);
    w.varint(template_entries);
    w.varint(template_bytes);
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

/// R1/P1-6：Full 重建只在布局输入与上一帧逐字段一致且视口未变时接管旧的子树缓存。
/// 结构/风格/文本/firstLine/meta/marks/roots 任一变化（含 extraKey 变化强制 Full 的
/// firstLine/transformContainingBlock）都保守丢弃，避免按稳定槽位复用到失配子树。
fn cache_compatible(previous: &V2Session, next: &V2Session, viewport: &Viewport3) -> bool {
    if previous.warm != next.warm { return false; }
    if previous.slots != next.slots { return false; }
    if previous.roots != next.roots { return false; }
    if previous.live_slots != next.live_slots { return false; }
    if previous.styles != next.styles { return false; }
    if previous.style_ids != next.style_ids { return false; }
    if previous.texts != next.texts { return false; }
    if previous.marks != next.marks { return false; }
    match previous.last_viewport {
        Some(last) => last.width.to_bits() == viewport.width.to_bits()
            && last.height.to_bits() == viewport.height.to_bits()
            && last.dpr.to_bits() == viewport.dpr.to_bits(),
        None => false,
    }
}

fn build_session_from_full(prev: Option<&V2Session>, r: &mut Reader, warm: bool, typed_style: bool) -> Result<V2Session, ()> {
    if let Some(previous) = prev {
        if previous.warm != Some(warm) { return Err(()); }
    }
    let root_count = r.count()?;
    let mut root_ids = Vec::with_capacity(root_count);
    for _ in 0..root_count {
        let id = r.varint()?;
        if id == 0 || id == ROOT_SENTINEL { return Err(()); }
        root_ids.push(id);
    }
    let style_count = r.count()?;
    let mut styles: Vec<CompiledStyle> = Vec::with_capacity(style_count);
    let mut style_ids: HashMap<u32, usize> = HashMap::with_capacity(style_count);
    for _ in 0..style_count {
        let style_id = r.varint()?;
        if style_id == 0 { return Err(()); }
        let style = decode_style(r, typed_style)?;
        if style_ids.insert(style_id, styles.len()).is_some() { return Err(()); }
        styles.push(style);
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
        if node.style_id == 0 || !style_ids.contains_key(&node.style_id) { return Err(()); }
        if !texts.contains_key(&node.text_ref) { return Err(()); }
        if let Some(first) = &node.first_line {
            if !style_ids.contains_key(&first.style_id) { return Err(()); }
        }
        parsed.insert(node.id, node);
    }
    let mut raw_marks: Vec<(u32, u32)> = Vec::new();
    if warm {
        let marks_count = r.count()?;
        let mut seen_nodes: HashSet<u32> = HashSet::with_capacity(marks_count);
        let mut seen_templates: HashSet<u32> = HashSet::with_capacity(marks_count);
        for _ in 0..marks_count {
            let node_id = r.varint()?;
            let template_id = r.varint()?;
            if template_id == 0 { return Err(()); }
            if !seen_nodes.insert(node_id) || !seen_templates.insert(template_id) { return Err(()); }
            raw_marks.push((node_id, template_id));
        }
    }
    if r.remaining() != 0 { return Err(()); }
    let mut root_set: HashSet<u32> = HashSet::with_capacity(root_ids.len());
    for id in &root_ids {
        if !root_set.insert(*id) { return Err(()); }
        let node = parsed.get(id).ok_or(())?;
        if node.parent.is_some() { return Err(()); }
    }
    for node in parsed.values() {
        if node.parent.is_none() && !root_set.contains(&node.id) { return Err(()); }
        if node.id == node.parent.unwrap_or(0) { return Err(()); }
        if let Some(parent) = node.parent { if !parsed.contains_key(&parent) { return Err(()); } }
    }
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
        if let Some(kids) = children.get(&id) { for kid in kids.iter().rev() { stack.push(*kid); } }
    }
    if seen.len() != parsed.len() { return Err(()); }
    if let Some(previous) = prev {
        for id in parsed.keys() {
            if !previous.id_to_slot.contains_key(id) && *id <= previous.high_water { return Err(()); }
        }
    }
    let max_id = parsed.keys().copied().max().unwrap_or(0);
    let high_water = match prev {
        Some(previous) => previous.high_water.max(max_id),
        None => max_id,
    };
    // 槽位按 NodeId 升序分配：稳定槽序与 NodeId 序一致，输出顺序免排序。
    let mut ordered_ids: Vec<u32> = parsed.keys().copied().collect();
    ordered_ids.sort_unstable();
    let mut slots: Vec<Option<NodeSlot>> = Vec::with_capacity(ordered_ids.len());
    let mut id_to_slot: HashMap<u32, usize> = HashMap::with_capacity(ordered_ids.len());
    for id in &ordered_ids {
        let node = parsed.get(id).ok_or(())?;
        let style_idx = *style_ids.get(&node.style_id).ok_or(())?;
        let first_line = match &node.first_line {
            Some(first) => Some(SlotFirstLine {
                style_idx: *style_ids.get(&first.style_id).ok_or(())?,
                font_metrics: first.font_metrics.clone(),
            }),
            None => None,
        };
        let slot_index = slots.len();
        slots.push(Some(NodeSlot {
            node_id: node.id,
            parent: None,
            children: Vec::new(),
            order: node.order,
            style_idx,
            text_ref: node.text_ref,
            tag: node.tag.clone(),
            col_span: node.col_span,
            row_span: node.row_span,
            transform_containing_block: node.transform_containing_block,
            intrinsic: node.intrinsic,
            first_line,
        }));
        id_to_slot.insert(node.id, slot_index);
    }
    for id in &ordered_ids {
        let node = parsed.get(id).ok_or(())?;
        let slot_index = *id_to_slot.get(id).ok_or(())?;
        if let Some(parent_id) = node.parent {
            let parent_slot = *id_to_slot.get(&parent_id).ok_or(())?;
            slots[slot_index].as_mut().ok_or(())?.parent = Some(parent_slot);
            slots[parent_slot].as_mut().ok_or(())?.children.push(slot_index);
        }
    }
    for index in 0..slots.len() {
        let has_children = slots[index].as_ref().map(|node| !node.children.is_empty()).unwrap_or(false);
        if has_children { sort_children_of(&mut slots, index); }
    }
    let mut marks: HashMap<usize, u32> = HashMap::with_capacity(raw_marks.len());
    for (node_id, template_id) in raw_marks {
        let slot = *id_to_slot.get(&node_id).ok_or(())?;
        marks.insert(slot, template_id);
    }
    let mut roots: Vec<usize> = Vec::with_capacity(root_ids.len());
    for (position, id) in root_ids.iter().enumerate() {
        let slot_index = *id_to_slot.get(id).ok_or(())?;
        slots[slot_index].as_mut().ok_or(())?.order = position as u32;
        roots.push(slot_index);
    }
    sort_roots(&slots, &mut roots);
    let fixed_slots: Vec<usize> = (0..slots.len())
        .filter(|slot| slots[*slot].as_ref().map(|node| styles[node.style_idx].is_fixed()).unwrap_or(false))
        .collect();
    let live_slots: Vec<usize> = (0..slots.len()).collect();
    let mut session = V2Session {
        high_water,
        slots,
        id_to_slot,
        live_slots,
        roots,
        styles,
        style_ids,
        texts,
        awaiting_full: false,
        line_states: HashMap::new(),
        last_boxes: HashMap::new(),
        pending_removed: Vec::new(),
        dirty: HashSet::new(),
        force_output: HashSet::new(),
        subtree_cache: HashMap::new(),
        cache_scratch: CacheScratch::default(),
        last_viewport: None,
        warm: Some(warm),
        marks,
        fixed_slots,
        journal_scratch: Vec::new(),
        validation_scratch: DeltaValidation::default(),
        sorts_scratch: PendingSorts::default(),
    };
    if let Some(previous) = prev {
        for (id, state) in &previous.line_states {
            if session.id_to_slot.contains_key(id) { session.line_states.insert(*id, state.clone()); }
        }
    }
    validate_live_refs(&session)?;
    Ok(session)
}

/// R1：Delta 原地事务撤销日志。大对象（NodeSlot/LineState/CachedSubtree/整表）
/// 通过 move 进入日志，出错逆序回放；成功帧直接丢弃，不再深拷贝 V2Session。
#[derive(Clone)]
enum Undo {
    Inserted { slot: usize, node_id: u32, parent: Option<usize>, old_high_water: u32 },
    RemovedSubtree {
        slots: Vec<(usize, NodeSlot)>,
        line_states: Vec<(u32, LineState)>,
        last_boxes: Vec<(u32, ([f32; 4], [f32; 4]))>,
        marks: Vec<(usize, u32)>,
        cache: Vec<(usize, Vec<CachedSubtree>)>,
        parent: Option<usize>,
    },
    Moved { slot: usize, old_parent: Option<usize>, old_order: u32 },
    SetStyle { slot: usize, old_style_idx: usize },
    SetText { slot: usize, old_text_ref: u32 },
    Order { parent: Option<usize>, old_orders: Vec<(usize, u32)> },
    AddedStyle { style_id: u32 },
    AddedText { text_id: u32 },
    Mark { slot: usize, previous: Option<u32> },
    CacheCleared(HashMap<usize, Vec<CachedSubtree>>),
}

fn rollback_delta(session: &mut V2Session, journal: &mut Vec<Undo>) {
    while let Some(entry) = journal.pop() {
        match entry {
            Undo::Inserted { slot, node_id, parent, old_high_water } => {
                match parent {
                    Some(parent_slot) => {
                        if let Some(Some(parent_node)) = session.slots.get_mut(parent_slot) {
                            parent_node.children.retain(|kid| *kid != slot);
                        }
                        sort_children_of(&mut session.slots, parent_slot);
                    }
                    None => {
                        session.roots.retain(|root| *root != slot);
                        sort_roots(&session.slots, &mut session.roots);
                    }
                }
                session.id_to_slot.remove(&node_id);
                session.live_slots.retain(|item| *item != slot);
                debug_assert_eq!(slot + 1, session.slots.len(), "insert undo slot must be last");
                session.slots.truncate(slot);
                session.high_water = old_high_water;
            }
            Undo::RemovedSubtree { slots, line_states, last_boxes, marks, cache, parent } => {
                let mut restored: Vec<(usize, Option<usize>)> = Vec::with_capacity(slots.len());
                for (slot, node) in slots {
                    let id = node.node_id;
                    let node_parent = node.parent;
                    session.slots[slot] = Some(node);
                    session.id_to_slot.insert(id, slot);
                    session.live_slots.push(slot);
                    restored.push((slot, node_parent));
                }
                session.live_slots.sort_unstable();
                for (node_id, state) in line_states { session.line_states.insert(node_id, state); }
                for (node_id, boxes) in last_boxes { session.last_boxes.insert(node_id, boxes); }
                for (slot, template_id) in marks { session.marks.insert(slot, template_id); }
                for (slot, item) in cache { session.subtree_cache.insert(slot, item); }
                match parent {
                    Some(parent_slot) => {
                        if let Some(Some(parent_node)) = session.slots.get_mut(parent_slot) {
                            for (slot, node_parent) in &restored {
                                if *node_parent == Some(parent_slot) { parent_node.children.push(*slot); }
                            }
                        }
                        sort_children_of(&mut session.slots, parent_slot);
                    }
                    None => {
                        for (slot, node_parent) in &restored {
                            if node_parent.is_none() { session.roots.push(*slot); }
                        }
                        sort_roots(&session.slots, &mut session.roots);
                    }
                }
            }
            Undo::Moved { slot, old_parent, old_order } => {
                let current_parent = session.slots.get(slot)
                    .and_then(|entry| entry.as_ref())
                    .and_then(|node| node.parent);
                match current_parent {
                    Some(parent) => {
                        if let Some(Some(parent_node)) = session.slots.get_mut(parent) {
                            parent_node.children.retain(|kid| *kid != slot);
                        }
                        sort_children_of(&mut session.slots, parent);
                    }
                    None => {
                        session.roots.retain(|root| *root != slot);
                        sort_roots(&session.slots, &mut session.roots);
                    }
                }
                if let Some(Some(node)) = session.slots.get_mut(slot) {
                    node.parent = old_parent;
                    node.order = old_order;
                }
                match old_parent {
                    Some(parent) => {
                        if let Some(Some(parent_node)) = session.slots.get_mut(parent) {
                            parent_node.children.push(slot);
                        }
                        sort_children_of(&mut session.slots, parent);
                    }
                    None => {
                        session.roots.push(slot);
                        sort_roots(&session.slots, &mut session.roots);
                    }
                }
            }
            Undo::SetStyle { slot, old_style_idx } => {
                if let Some(Some(node)) = session.slots.get_mut(slot) { node.style_idx = old_style_idx; }
            }
            Undo::SetText { slot, old_text_ref } => {
                if let Some(Some(node)) = session.slots.get_mut(slot) { node.text_ref = old_text_ref; }
            }
            Undo::Order { parent, old_orders } => {
                for (slot, old_order) in old_orders {
                    if let Some(Some(node)) = session.slots.get_mut(slot) { node.order = old_order; }
                }
                match parent {
                    Some(parent_slot) => sort_children_of(&mut session.slots, parent_slot),
                    None => sort_roots(&session.slots, &mut session.roots),
                }
            }
            Undo::AddedStyle { style_id } => {
                if session.style_ids.remove(&style_id).is_some() { session.styles.pop(); }
            }
            Undo::AddedText { text_id } => { session.texts.remove(&text_id); }
            Undo::Mark { slot, previous } => {
                match previous {
                    Some(template_id) => { session.marks.insert(slot, template_id); }
                    None => { session.marks.remove(&slot); }
                }
            }
            Undo::CacheCleared(map) => { session.subtree_cache = map; }
        }
    }
    // 成功帧提交后 dirty/pending_removed 必为空（produce_output 消费），回滚直接清空即可。
    session.dirty.clear();
    session.force_output.clear();
    session.pending_removed.clear();
    if crate::layout::WASM_BODY4_FAST {
        session.fixed_slots.clear();
        for (slot, node) in session.slots.iter().enumerate() {
            if let Some(node) = node {
                if session.styles.get(node.style_idx).map(|style| style.is_fixed()).unwrap_or(false) {
                    session.fixed_slots.push(slot);
                }
            }
        }
    }
}

fn apply_delta(
    session: &mut V2Session,
    header_viewport: Viewport3,
    r: &mut Reader,
    warm: bool,
    typed_style: bool,
    journal: &mut Vec<Undo>,
    validation: &mut DeltaValidation,
    pending_sorts: &mut PendingSorts,
) -> Result<Viewport3, ()> {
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
        session.slots.clear();
        session.id_to_slot.clear();
        session.live_slots.clear();
        session.roots.clear();
        session.styles.clear();
        session.style_ids.clear();
        session.texts.clear();
        session.line_states.clear();
        session.last_boxes.clear();
        session.pending_removed.clear();
        session.dirty.clear();
        session.force_output.clear();
        session.subtree_cache.clear();
        session.marks.clear();
        session.fixed_slots.clear();
        session.last_viewport = None;
        session.awaiting_full = true;
        return Ok(header_viewport);
    }
    let ops_count_usize = ops_count as usize;
    journal.reserve(ops_count_usize);
    if W3_FRAME_ALLOC_SLIM {
        validation.ops_hint = ops_count_usize;
        pending_sorts.reserve_hint = ops_count_usize;
    } else {
        validation.slots.reserve(ops_count_usize);
        pending_sorts.parents.reserve(ops_count_usize);
    }
    if WASM_BODY9_INSERT_FAST {
        pending_sorts.insert_hint = ops_count_usize;
    }
    let mut viewport = header_viewport;
    // W3：模板标记去重集合按需分配（小集合零哈希表分配；关闭开关时退回 HashSet）。
    let mut frame_mark_nodes: MarkSet<usize> = MarkSet::default();
    let mut frame_mark_templates: MarkSet<u32> = MarkSet::default();
    apply_delta_op(session, first_op, &mut viewport, r, warm, typed_style, &mut frame_mark_nodes, &mut frame_mark_templates, &mut *pending_sorts, journal, validation)?;
    for _ in 1..ops_count {
        let op = r.u8()?;
        if op == 0x0B { return Err(()); }
        apply_delta_op(session, op, &mut viewport, r, warm, typed_style, &mut frame_mark_nodes, &mut frame_mark_templates, &mut *pending_sorts, journal, validation)?;
    }
    if r.remaining() != 0 { return Err(()); }
    pending_sorts.flush(session);
    Ok(viewport)
}

fn apply_delta_op(
    session: &mut V2Session,
    op: u8,
    viewport: &mut Viewport3,
    r: &mut Reader,
    warm: bool,
    typed_style: bool,
    frame_mark_nodes: &mut MarkSet<usize>,
    frame_mark_templates: &mut MarkSet<u32>,
    pending_sorts: &mut PendingSorts,
    journal: &mut Vec<Undo>,
    validation: &mut DeltaValidation,
) -> Result<(), ()> {
    match op {
        0x01 => {
            viewport.width = r.f32le()?;
            viewport.height = r.f32le()?;
            viewport.dpr = r.f32le()?;
        }
        0x02 => {
            let node = decode_node_record(r)?;
            if WASM_BODY9_INSERT_FAST && !pending_sorts.insert_preallocated {
                pending_sorts.insert_preallocated = true;
                pending_sorts.insert_new_slot_start = session.slots.len();
                let hint = pending_sorts.insert_hint;
                if hint > 0 { session.reserve_insert_capacity(hint); }
            }
            if node.id <= session.high_water { return Err(()); }
            let style_idx = *session.style_ids.get(&node.style_id).ok_or(())?;
            if !session.texts.contains_key(&node.text_ref) { return Err(()); }
            let first_line = match &node.first_line {
                Some(first) => Some(SlotFirstLine {
                    style_idx: *session.style_ids.get(&first.style_id).ok_or(())?,
                    font_metrics: first.font_metrics.clone(),
                }),
                None => None,
            };
            let parent_slot = match node.parent {
                Some(parent) => {
                    let slot = *session.id_to_slot.get(&parent).ok_or(())?;
                    if session.slots.get(slot).and_then(|entry| entry.as_ref()).is_none() { return Err(()); }
                    Some(slot)
                }
                None => None,
            };
            let node_id = node.id;
            let slot_index = session.slots.len();
            let old_high_water = session.high_water;
            validation.record_slot(slot_index);
            journal.push(Undo::Inserted { slot: slot_index, node_id, parent: parent_slot, old_high_water });
            session.slots.push(Some(NodeSlot {
                node_id,
                parent: parent_slot,
                children: Vec::new(),
                order: node.order,
                style_idx,
                text_ref: node.text_ref,
                tag: node.tag,
                col_span: node.col_span,
                row_span: node.row_span,
                transform_containing_block: node.transform_containing_block,
                intrinsic: node.intrinsic,
                first_line,
            }));
            session.id_to_slot.insert(node_id, slot_index);
            session.high_water = node_id;
            session.live_slots.push(slot_index);
            if session.styles[style_idx].is_fixed() {
                session.fixed_slots.push(slot_index);
            }
            match parent_slot {
                Some(parent) => {
                    if let Some(Some(parent_node)) = session.slots.get_mut(parent) {
                        parent_node.children.push(slot_index);
                    }
                    pending_sorts.note_insert(Some(parent));
                }
                None => {
                    session.roots.push(slot_index);
                    pending_sorts.note_insert(None);
                }
            }
            if WASM_BODY9_INSERT_FAST {
                pending_sorts.mark_inserted_dirty(session, slot_index, parent_slot);
                if parent_slot.is_none() { pending_sorts.deferred_all_dirty = true; }
            } else if let Some(parent) = parent_slot {
                session.mark_dirty_with_ancestors(parent);
                session.mark_dirty_with_ancestors(slot_index);
            } else {
                session.mark_dirty_with_ancestors(slot_index);
                session.mark_all_dirty();
            }
        }
        0x03 => {
            let node_id = r.varint()?;
            let slot_index = *session.id_to_slot.get(&node_id).ok_or(())?;
            validation.full_scan = true;
            let removed_parent = session.slots.get(slot_index).and_then(|entry| entry.as_ref()).ok_or(())?.parent;
            let mut removed: Vec<usize> = vec![slot_index];
            let mut index = 0usize;
            while index < removed.len() {
                let current = removed[index];
                index += 1;
                let kids = session.slots[current].as_ref().map(|node| node.children.clone()).unwrap_or_default();
                for kid in kids { if !removed.contains(&kid) { removed.push(kid); } }
            }
            let removed_set: HashSet<usize> = removed.iter().copied().collect();
            let mut undo_slots: Vec<(usize, NodeSlot)> = Vec::with_capacity(removed.len());
            let mut undo_line_states: Vec<(u32, LineState)> = Vec::new();
            let mut undo_last_boxes: Vec<(u32, ([f32; 4], [f32; 4]))> = Vec::new();
            let mut undo_marks: Vec<(usize, u32)> = Vec::new();
            let mut undo_cache: Vec<(usize, Vec<CachedSubtree>)> = Vec::new();
            for slot in &removed {
                if let Some(node) = session.slots[*slot].take() {
                    let id = node.node_id;
                    session.id_to_slot.remove(&id);
                    if let Some(state) = session.line_states.remove(&id) { undo_line_states.push((id, state)); }
                    if let Some(boxes) = session.last_boxes.remove(&id) { undo_last_boxes.push((id, boxes)); }
                    session.pending_removed.push(id);
                    undo_slots.push((*slot, node));
                }
                session.dirty.remove(slot);
                if let Some(entry) = session.subtree_cache.remove(slot) { undo_cache.push((*slot, entry)); }
                if let Some(template_id) = session.marks.remove(slot) { undo_marks.push((*slot, template_id)); }
            }
            journal.push(Undo::RemovedSubtree {
                slots: undo_slots,
                line_states: undo_line_states,
                last_boxes: undo_last_boxes,
                marks: undo_marks,
                cache: undo_cache,
                parent: removed_parent,
            });
            session.live_slots.retain(|slot| !removed_set.contains(slot));
            session.fixed_slots.retain(|slot| !removed_set.contains(slot));
            match removed_parent {
                Some(parent) => {
                    if let Some(Some(parent_node)) = session.slots.get_mut(parent) {
                        parent_node.children.retain(|kid| !removed_set.contains(kid));
                    }
                    session.mark_dirty_with_ancestors(parent);
                }
                None => {
                    session.roots.retain(|root| !removed_set.contains(root));
                    session.mark_all_dirty();
                }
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
            let slot_index = match session.id_to_slot.get(&node_id).copied() {
                Some(slot) if session.slots.get(slot).and_then(|entry| entry.as_ref()).is_some() => slot,
                _ => return Err(()),
            };
            let new_parent_slot = match new_parent {
                Some(parent_id) => {
                    let slot = *session.id_to_slot.get(&parent_id).ok_or(())?;
                    if session.slots.get(slot).and_then(|entry| entry.as_ref()).is_none() { return Err(()); }
                    Some(slot)
                }
                None => None,
            };
            if let Some(parent_slot) = new_parent_slot {
                let mut cursor = Some(parent_slot);
                let mut guard = 0usize;
                while let Some(current) = cursor {
                    if guard > session.slots.len() { break; }
                    guard += 1;
                    if current == slot_index { return Err(()); }
                    cursor = session.slots[current].as_ref().and_then(|node| node.parent);
                }
            }
            let old_parent = session.slots[slot_index].as_ref().ok_or(())?.parent;
            let old_order = session.slots[slot_index].as_ref().ok_or(())?.order;
            journal.push(Undo::Moved { slot: slot_index, old_parent, old_order });
            match old_parent {
                Some(parent) => {
                    if let Some(Some(parent_node)) = session.slots.get_mut(parent) {
                        parent_node.children.retain(|kid| *kid != slot_index);
                    }
                }
                None => { session.roots.retain(|root| *root != slot_index); }
            }
            if let Some(Some(node)) = session.slots.get_mut(slot_index) {
                node.parent = new_parent_slot;
                node.order = new_order;
            }
            if let Some(parent_slot) = new_parent_slot {
                if let Some(Some(parent_node)) = session.slots.get_mut(parent_slot) {
                    parent_node.children.push(slot_index);
                }
                sort_children_of(&mut session.slots, parent_slot);
            } else {
                session.roots.push(slot_index);
                sort_roots(&session.slots, &mut session.roots);
            }
            session.mark_dirty_subtree(slot_index);
            if let Some(parent) = old_parent { session.mark_dirty_with_ancestors(parent); }
            if let Some(parent) = new_parent_slot { session.mark_dirty_with_ancestors(parent); }
            if old_parent.is_none() || new_parent_slot.is_none() { session.mark_roots_dirty(); }
        }
        0x05 => {
            let node_id = r.varint()?;
            let style_id = r.varint()?;
            if style_id == 0 { return Err(()); }
            let new_style_idx = *session.style_ids.get(&style_id).ok_or(())?;
            let slot_index = *session.id_to_slot.get(&node_id).ok_or(())?;
            let old_style_idx = session.slots.get(slot_index).and_then(|entry| entry.as_ref()).ok_or(())?.style_idx;
            let changed_mask = session.styles[old_style_idx].changed_mask(&session.styles[new_style_idx]);
            let old_display_none = session.styles[old_style_idx].display() == "none";
            let new_display_none = session.styles[new_style_idx].display() == "none";
            let old_fixed = session.styles[old_style_idx].is_fixed();
            let new_fixed = session.styles[new_style_idx].is_fixed();
            journal.push(Undo::SetStyle { slot: slot_index, old_style_idx });
            if let Some(Some(node)) = session.slots.get_mut(slot_index) {
                node.style_idx = new_style_idx;
            }
            if crate::layout::WASM_BODY4_FAST && old_fixed != new_fixed {
                if new_fixed {
                    if !session.fixed_slots.contains(&slot_index) { session.fixed_slots.push(slot_index); }
                } else {
                    session.fixed_slots.retain(|slot| *slot != slot_index);
                }
            }
            if old_display_none != new_display_none {
                // 隐藏/显示切换：布局会跳过 display:none 子树，后代不会被 record/touch；
                // 只把后代加入稀疏输出候选（force_output），不强制其缓存失效（保持缓存命中与模板口径）。
                session.mark_dirty_with_ancestors(slot_index);
                session.mark_subtree_output(slot_index);
            } else if changed_mask != 0 {
                if changed_mask & INHERITED_MASK != 0 {
                    session.mark_dirty_subtree(slot_index);
                } else {
                    session.mark_dirty_with_ancestors(slot_index);
                }
            }
        }
        0x06 => {
            let node_id = r.varint()?;
            let text_ref = r.varint()?;
            if !session.texts.contains_key(&text_ref) { return Err(()); }
            let slot_index = *session.id_to_slot.get(&node_id).ok_or(())?;
            let old_text_ref = session.slots.get(slot_index).and_then(|entry| entry.as_ref()).ok_or(())?.text_ref;
            journal.push(Undo::SetText { slot: slot_index, old_text_ref });
            validation.record_slot(slot_index);
            if let Some(Some(node)) = session.slots.get_mut(slot_index) {
                node.text_ref = text_ref;
            }
            session.mark_dirty_with_ancestors(slot_index);
        }
        0x07 => {
            let parent_raw = r.varint()?;
            let count = r.count()?;
            let mut ids = Vec::with_capacity(count);
            for _ in 0..count { ids.push(r.varint()?); }
            let parent_slot = if parent_raw == ROOT_SENTINEL {
                None
            } else if parent_raw == 0 {
                return Err(());
            } else { Some(*session.id_to_slot.get(&parent_raw).ok_or(())?) };
            if let Some(parent) = parent_slot {
                if session.slots.get(parent).and_then(|slot| slot.as_ref()).is_none() { return Err(()); }
            }
            let expected_ids: Vec<u32> = match parent_slot {
                Some(parent) => session.slots[parent].as_ref().ok_or(())?.children.iter()
                    .map(|kid| session.slots[*kid].as_ref().expect("child slot").node_id).collect(),
                None => session.roots.iter()
                    .map(|root| session.slots[*root].as_ref().expect("root slot").node_id).collect(),
            };
            if expected_ids.len() != ids.len() { return Err(()); }
            let expected_set: HashSet<u32> = expected_ids.iter().copied().collect();
            let mut id_set: HashSet<u32> = HashSet::with_capacity(ids.len());
            for id in &ids {
                if !id_set.insert(*id) || !expected_set.contains(id) { return Err(()); }
            }
            let mut sorted_ids = ids.clone();
            sorted_ids.sort_unstable();
            let mut sorted_expected = expected_ids;
            sorted_expected.sort_unstable();
            if sorted_ids != sorted_expected { return Err(()); }
            let mut slot_ids: Vec<usize> = Vec::with_capacity(ids.len());
            let mut old_orders: Vec<(usize, u32)> = Vec::with_capacity(ids.len());
            for id in &ids {
                let slot = *session.id_to_slot.get(id).ok_or(())?;
                let old_order = session.slots.get(slot).and_then(|entry| entry.as_ref()).ok_or(())?.order;
                slot_ids.push(slot);
                old_orders.push((slot, old_order));
            }
            journal.push(Undo::Order { parent: parent_slot, old_orders });
            for (position, slot) in slot_ids.iter().enumerate() {
                if let Some(Some(node)) = session.slots.get_mut(*slot) {
                    node.order = position as u32;
                }
            }
            match parent_slot {
                Some(parent) => {
                    if let Some(Some(parent_node)) = session.slots.get_mut(parent) {
                        parent_node.children = slot_ids;
                    }
                    sort_children_of(&mut session.slots, parent);
                    session.mark_dirty_with_ancestors(parent);
                }
                None => {
                    session.roots = slot_ids;
                    sort_roots(&session.slots, &mut session.roots);
                    session.mark_roots_dirty();
                }
            }
        }
        0x08 => {
            let kind = r.u8()?;
            if r.bool_()? {
                let node_id = r.varint()?;
                let slot_index = *session.id_to_slot.get(&node_id).ok_or(())?;
                if kind == 2 || kind == 4 {
                    session.mark_dirty_subtree(slot_index);
                } else {
                    session.mark_dirty_with_ancestors(slot_index);
                }
            } else {
                session.mark_all_dirty();
                if kind == 0 || kind == 8 {
                    let cleared = std::mem::take(&mut session.subtree_cache);
                    journal.push(Undo::CacheCleared(cleared));
                }
            }
        }
        0x09 => {
            let style_id = r.varint()?;
            if style_id == 0 { return Err(()); }
            let style = decode_style(r, typed_style)?;
            if let Some(existing) = session.style_ids.get(&style_id) {
                if session.styles[*existing] != style { return Err(()); }
            } else {
                let style_idx = session.styles.len();
                session.styles.push(style);
                session.style_ids.insert(style_id, style_idx);
                journal.push(Undo::AddedStyle { style_id });
            }
        }
        0x0A => {
            let text_id = r.varint()?;
            if text_id == 0 { return Err(()); }
            let bundle = decode_text_bundle(r)?;
            if let Some(existing) = session.texts.get(&text_id) {
                if existing.text != bundle.text
                    || existing.metrics_rev != bundle.metrics_rev
                    || existing.text_metrics != bundle.text_metrics
                    || existing.font_metrics != bundle.font_metrics
                    || !same_inline(existing.inline.as_ref(), bundle.inline.as_ref())
                {
                    return Err(());
                }
            } else {
                session.texts.insert(text_id, bundle);
                journal.push(Undo::AddedText { text_id });
            }
        }
        0x0D => {
            if !warm { return Err(()); }
            let node_id = r.varint()?;
            let template_id = r.varint()?;
            if template_id == 0 { return Err(()); }
            let slot = *session.id_to_slot.get(&node_id).ok_or(())?;
            if session.slots.get(slot).and_then(|entry| entry.as_ref()).is_none() { return Err(()); }
            if !frame_mark_nodes.insert(slot) || !frame_mark_templates.insert(template_id) { return Err(()); }
            let previous = session.marks.insert(slot, template_id);
            journal.push(Undo::Mark { slot, previous });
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

fn parse_header<'a>(r: &mut Reader<'a>, frame_id: &mut u32) -> Result<(FrameKind, u8, Viewport3, &'a str), ()> {
    let magic = r.take(4)?;
    if magic != MAGIC_IN { return Err(()); }
    let version = read_u16le(r)?;
    if version != VERSION { return Err(()); }
    let kind = match r.u8()? { 0 => FrameKind::Full, 1 => FrameKind::Delta, _ => return Err(()) };
    let flags = r.u8()?;
    if flags & !(FLAG_WARM_TEMPLATE | FLAG_DISABLE_TEMPLATE | FLAG_TYPED_STYLE) != 0 { return Err(()); }
    *frame_id = r.u32le()?;
    let viewport = Viewport3 { width: r.f32le()?, height: r.f32le()?, dpr: r.f32le()? };
    let tree_key = r.string_ref()?;
    Ok((kind, flags, viewport, tree_key))
}

/// W3：Delta 帧核心流程（事务应用 → 复验 → 输出）。在调用方持有的 session 上执行，
/// 不自行 remove/insert 会话表；可复用 scratch 保留容量至帧末。
fn delta_step_session(
    session: &mut V2Session,
    frame_id: u32,
    header_viewport: Viewport3,
    r: &mut Reader,
    warm_flag: bool,
    typed_style: bool,
    disable_template: bool,
) -> Vec<u8> {
    if session.awaiting_full {
        return encode_error(frame_id, STATUS_PROTOCOL_ERROR);
    }
    if session.warm != Some(warm_flag) {
        session.awaiting_full = true;
        return encode_error(frame_id, STATUS_PROTOCOL_ERROR);
    }
    let mut journal = if W3_FRAME_ALLOC_SLIM {
        let mut journal = std::mem::take(&mut session.journal_scratch);
        journal.clear();
        journal
    } else { Vec::new() };
    let mut validation = if W3_FRAME_ALLOC_SLIM {
        let mut validation = std::mem::take(&mut session.validation_scratch);
        validation.clear();
        validation
    } else { DeltaValidation::default() };
    let mut pending_sorts = if W3_FRAME_ALLOC_SLIM {
        let mut sorts = std::mem::take(&mut session.sorts_scratch);
        sorts.clear();
        sorts
    } else { PendingSorts::default() };
    let response = (|| -> Vec<u8> {
        let viewport = match apply_delta(
            session, header_viewport, r, warm_flag, typed_style, &mut journal, &mut validation, &mut pending_sorts,
        ) {
            Ok(viewport) => viewport,
            Err(()) => {
                rollback_delta(session, &mut journal);
                session.awaiting_full = true;
                return encode_error(frame_id, STATUS_PROTOCOL_ERROR);
            }
        };
        if session.awaiting_full {
            // Reset 帧：清空后返回空 full snapshot（下一帧必须 Full）。
            let template_stats = v2_template::stats();
            let output = OutputData {
                boxes: Vec::new(),
                lines: Vec::new(),
                removed: Vec::new(),
                invalidated_nodes: 1,
                reflow_nodes: 0,
                cache_hits: 0,
                cache_misses: 0,
                template_hits: 0,
                template_misses: 0,
                template_entries: template_stats.entries.min(u32::MAX as usize) as u32,
                template_bytes: template_stats.bytes.min(u32::MAX as usize) as u32,
            };
            return encode_output(STATUS_OK, frame_id, Some(&output), false);
        }
        let refs_valid = if validation.full_scan {
            validate_live_refs(session).is_ok()
        } else {
            validation.slots.iter().all(|slot| validate_slot_refs(session, *slot).is_ok())
        };
        if !refs_valid {
            rollback_delta(session, &mut journal);
            session.awaiting_full = true;
            return encode_error(frame_id, STATUS_PROTOCOL_ERROR);
        }
        let viewport_changed = session.last_viewport.map_or(true, |previous| {
            previous.width.to_bits() != viewport.width.to_bits()
                || previous.height.to_bits() != viewport.height.to_bits()
                || previous.dpr.to_bits() != viewport.dpr.to_bits()
        });
        if viewport_changed {
            session.mark_all_dirty();
            let cleared = std::mem::take(&mut session.subtree_cache);
            journal.push(Undo::CacheCleared(cleared));
        }
        let output = match produce_output(session, &viewport, false, disable_template) {
            Ok(output) => output,
            Err(()) => {
                rollback_delta(session, &mut journal);
                session.awaiting_full = true;
                return encode_error(frame_id, STATUS_PROTOCOL_ERROR);
            }
        };
        journal.clear();
        encode_output(STATUS_OK, frame_id, Some(&output), false)
    })();
    if W3_FRAME_ALLOC_SLIM {
        journal.clear();
        validation.clear();
        pending_sorts.clear();
        session.journal_scratch = journal;
        session.validation_scratch = validation;
        session.sorts_scratch = pending_sorts;
    }
    response
}

pub fn step(input: &[u8]) -> Vec<u8> {
    let mut r = Reader::new(input);
    let mut frame_id = 0u32;
    let header = parse_header(&mut r, &mut frame_id);
    let (kind, flags, header_viewport, tree_key) = match header {
        Ok(header) => header,
        Err(()) => return encode_error(frame_id, STATUS_PROTOCOL_ERROR),
    };
    let warm_flag = flags & FLAG_WARM_TEMPLATE != 0;
    let disable_template = flags & FLAG_DISABLE_TEMPLATE != 0;
    let typed_style = flags & FLAG_TYPED_STYLE != 0;
    v2_template::note_viewport(header_viewport.width, header_viewport.height, header_viewport.dpr);
    match kind {
        FrameKind::Full => {
            let tree_key_owned = tree_key.to_owned();
            let mut previous = SESSIONS.with(|slot| slot.borrow_mut().remove(tree_key));
            let result = (|| -> Result<(V2Session, OutputData), ()> {
                let mut session = build_session_from_full(previous.as_ref(), &mut r, warm_flag, typed_style)?;
                if let Some(prev) = previous.as_mut() {
                    if cache_compatible(prev, &session, &header_viewport) {
                        // 输入逐字段一致：直接 move 旧子树缓存，避免 Full 后冷缓存与克隆。
                        session.subtree_cache = std::mem::take(&mut prev.subtree_cache);
                    }
                }
                let output = produce_output(&mut session, &header_viewport, true, disable_template)?;
                Ok((session, output))
            })();
            match result {
                Ok((session, output)) => {
                    SESSIONS.with(|slot| { slot.borrow_mut().insert(tree_key_owned, session); });
                    encode_output(STATUS_OK, frame_id, Some(&output), true)
                }
                Err(()) => {
                    if let Some(mut prev) = previous {
                        prev.awaiting_full = true;
                        SESSIONS.with(|slot| { slot.borrow_mut().insert(tree_key_owned, prev); });
                    }
                    encode_error(frame_id, STATUS_PROTOCOL_ERROR)
                }
            }
        }
        FrameKind::Delta => {
            if W3_FRAME_ALLOC_SLIM {
                // W3：原地修改会话，避免每帧 remove+insert 与 tree_key String clone。
                SESSIONS.with(|slot| {
                    let mut sessions = slot.borrow_mut();
                    let Some(session) = sessions.get_mut(tree_key) else {
                        return encode_error(frame_id, STATUS_RESYNC);
                    };
                    delta_step_session(session, frame_id, header_viewport, &mut r, warm_flag, typed_style, disable_template)
                })
            } else {
                let Some(mut session) = SESSIONS.with(|slot| slot.borrow_mut().remove(tree_key)) else {
                    return encode_error(frame_id, STATUS_RESYNC);
                };
                let response = delta_step_session(
                    &mut session, frame_id, header_viewport, &mut r, warm_flag, typed_style, disable_template,
                );
                SESSIONS.with(|slot| { slot.borrow_mut().insert(tree_key.to_owned(), session); });
                response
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
    fn style_schema_rev_matches_template_constraint_rev() {
        assert_eq!(STYLE_SCHEMA_REV, 2);
        assert_eq!(crate::v2_template::TEMPLATE_STYLE_SCHEMA_REV, STYLE_SCHEMA_REV as u32);
    }

    #[test]
    fn unknown_field_diff_is_conservative_all() {
        let old = serde_json::json!({"display":"block","weirdKey":"a"});
        let new = serde_json::json!({"display":"block","weirdKey":"b"});
        assert_eq!(style_changed_mask(&old, &new), STYLE_ALL);
    }

    fn test_push_str(w: &mut Writer, text: &str) {
        w.varint(text.len() as u32);
        w.buf.extend_from_slice(text.as_bytes());
    }

    fn test_push_style_value(w: &mut Writer, value: &StyleRaw) {
        match value {
            StyleRaw::Null => w.u8(0),
            StyleRaw::Str(text) => { w.u8(1); test_push_str(w, text); }
            StyleRaw::Num(number) => {
                w.u8(2);
                let bits = number.to_bits();
                w.u32le(bits as u32);
                w.u32le((bits >> 32) as u32);
            }
            StyleRaw::Bool(flag) => { w.u8(3); w.u8(if *flag { 1 } else { 0 }); }
            StyleRaw::Span(..) => panic!("StyleRaw::Span is not a valid wire value"),
            StyleRaw::Other(_) => panic!("StyleRaw::Other is not a valid wire value"),
        }
    }

    #[test]
    fn wasm_body9_typed_and_legacy_decode_are_equivalent() {
        let pairs: Vec<(&str, StyleRaw)> = vec![
            ("display", StyleRaw::Str(Rc::from(" flex "))),
            ("fontFamily", StyleRaw::Str(Rc::from("Inter"))),
            ("fontSize", StyleRaw::Str(Rc::from("14px"))),
            ("fontWeight", StyleRaw::Str(Rc::from("700"))),
            ("opacity", StyleRaw::Str(Rc::from("0.5"))),
            ("writingMode", StyleRaw::Str(Rc::from("vertical-rl"))),
            ("lang", StyleRaw::Str(Rc::from("zh-CN"))),
            ("unknownNum", StyleRaw::Num(1.5)),
            ("unknownBool", StyleRaw::Bool(true)),
            ("unknownNull", StyleRaw::Null),
        ];
        let mut lw = Writer::with_capacity(128);
        lw.varint(pairs.len() as u32);
        for (key, value) in &pairs {
            test_push_str(&mut lw, key);
            test_push_style_value(&mut lw, value);
        }
        let legacy_bytes = lw.finish();
        let legacy = decode_style_legacy(&mut Reader::new(&legacy_bytes)).expect("legacy decode");
        let font_id = legacy.font_metrics_id();
        assert_ne!(font_id, 0);

        let mut known: Vec<(usize, &str, &StyleRaw)> = Vec::new();
        let mut extras: Vec<(&str, &StyleRaw)> = Vec::new();
        for (key, value) in &pairs {
            match style_field_index(key) {
                Some(index) => known.push((index, *key, value)),
                None => extras.push((*key, value)),
            }
        }
        known.sort_by_key(|item| item.0);
        extras.sort_by_key(|item| item.0);
        let build_typed = |wire_font_id: u32| -> Vec<u8> {
            let mut tw = Writer::with_capacity(128);
            tw.u8(0xFF);
            tw.u8(STYLE_SCHEMA_REV);
            tw.u32le(wire_font_id);
            tw.varint(known.len() as u32);
            for (index, _, value) in &known {
                tw.varint(*index as u32);
                test_push_style_value(&mut tw, value);
            }
            tw.varint(extras.len() as u32);
            for (key, value) in &extras {
                test_push_str(&mut tw, key);
                test_push_style_value(&mut tw, value);
            }
            tw.finish()
        };
        let typed_bytes = build_typed(font_id);
        let typed = decode_style_typed(&mut Reader::new(&typed_bytes)).expect("typed decode");
        assert!(typed == legacy, "typed/legacy decoded styles must compare equal");
        assert_eq!(typed.font_metrics_id(), font_id);
        assert_eq!(typed.font_signature(), legacy.font_signature());
        assert_eq!(typed.template_canonical_bytes(), legacy.template_canonical_bytes());
        assert!(!typed.is_empty());

        // font_metrics_id 失配仍必须拒绝。
        let bad = build_typed(font_id.wrapping_add(1));
        assert!(decode_style_typed(&mut Reader::new(&bad)).is_err());
        // 空样式 wire 0 允许；非空样式 wire 0 拒绝。
        let mut empty = Writer::with_capacity(8);
        empty.u8(0xFF);
        empty.u8(STYLE_SCHEMA_REV);
        empty.u32le(0);
        empty.varint(0);
        empty.varint(0);
        let empty_bytes = empty.finish();
        assert!(decode_style_typed(&mut Reader::new(&empty_bytes)).is_ok());
        let mut nonempty_zero = Writer::with_capacity(64);
        nonempty_zero.u8(0xFF);
        nonempty_zero.u8(STYLE_SCHEMA_REV);
        nonempty_zero.u32le(0);
        nonempty_zero.varint(0);
        nonempty_zero.varint(1);
        test_push_str(&mut nonempty_zero, "writingMode");
        test_push_style_value(&mut nonempty_zero, &StyleRaw::Str(Rc::from("vertical-rl")));
        let nonempty_zero_bytes = nonempty_zero.finish();
        assert!(decode_style_typed(&mut Reader::new(&nonempty_zero_bytes)).is_err());
    }

    fn insert_test_slot(session: &mut V2Session, node_id: u32, parent: Option<usize>) -> usize {
        let slot = session.slots.len();
        session.slots.push(Some(NodeSlot {
            node_id,
            parent,
            children: Vec::new(),
            order: 0,
            style_idx: 0,
            text_ref: 0,
            tag: String::new(),
            col_span: 0,
            row_span: 0,
            transform_containing_block: false,
            intrinsic: None,
            first_line: None,
        }));
        session.id_to_slot.insert(node_id, slot);
        session.live_slots.push(slot);
        session.high_water = node_id;
        slot
    }

    fn test_session_chain() -> V2Session {
        let mut session = V2Session::default();
        insert_test_slot(&mut session, 1, None);
        insert_test_slot(&mut session, 2, Some(0));
        insert_test_slot(&mut session, 3, Some(1));
        session
    }

    fn baseline_insert_dirty(session: &mut V2Session, slot: usize, parent: Option<usize>) {
        if let Some(parent) = parent {
            session.mark_dirty_with_ancestors(parent);
        }
        session.mark_dirty_with_ancestors(slot);
    }

    #[test]
    fn wasm_body9_insert_fast_reserve_capacity_hint() {
        let mut session = V2Session::default();
        session.reserve_insert_capacity(96);
        assert!(session.slots.capacity() >= 96);
        assert!(session.id_to_slot.capacity() >= 96);
        assert!(session.live_slots.capacity() >= 96);
        assert!(session.dirty.capacity() >= 96);
        session.reserve_insert_capacity(0);
    }

    #[test]
    fn wasm_body9_insert_fast_dirty_marking_matches_baseline() {
        let base = test_session_chain();

        // 既有父节点未脏：快路径只需标脏父祖先链与新槽位。
        let mut fast = base.clone();
        let mut slow = base.clone();
        let slot = insert_test_slot(&mut fast, 100, Some(2));
        assert_eq!(slot, insert_test_slot(&mut slow, 100, Some(2)));
        let mut pending = PendingSorts::default();
        pending.insert_new_slot_start = slot;
        pending.mark_inserted_dirty(&mut fast, slot, Some(2));
        baseline_insert_dirty(&mut slow, slot, Some(2));
        assert_eq!(fast.dirty, slow.dirty);

        // 既有父节点已脏：不应重复遍历祖先，结果集一致。
        let mut dirty_base = base.clone();
        dirty_base.mark_dirty_with_ancestors(2);
        let mut fast = dirty_base.clone();
        let mut slow = dirty_base.clone();
        let slot = insert_test_slot(&mut fast, 101, Some(2));
        insert_test_slot(&mut slow, 101, Some(2));
        let mut pending = PendingSorts::default();
        pending.insert_new_slot_start = slot;
        pending.mark_inserted_dirty(&mut fast, slot, Some(2));
        baseline_insert_dirty(&mut slow, slot, Some(2));
        assert_eq!(fast.dirty, slow.dirty);

        // 本帧新插入父节点（>= insert_new_slot_start）已标脏：跳过 dirty 查重。
        let mut fast = base.clone();
        let mut slow = base.clone();
        let new_parent = insert_test_slot(&mut fast, 102, Some(1));
        insert_test_slot(&mut slow, 102, Some(1));
        for s in [&mut fast, &mut slow] {
            s.mark_dirty_with_ancestors(1);
            s.dirty.insert(new_parent);
        }
        let child = insert_test_slot(&mut fast, 103, Some(new_parent));
        insert_test_slot(&mut slow, 103, Some(new_parent));
        let mut pending = PendingSorts::default();
        pending.insert_new_slot_start = new_parent;
        pending.mark_inserted_dirty(&mut fast, child, Some(new_parent));
        baseline_insert_dirty(&mut slow, child, Some(new_parent));
        assert_eq!(fast.dirty, slow.dirty);
        assert!(fast.dirty.contains(&new_parent) && fast.dirty.contains(&child));

        // last_dirty_parent 缓存只跳过重复查重，不改变脏集合。
        let mut fast = base.clone();
        let mut slow = base.clone();
        let mut pending = PendingSorts::default();
        pending.insert_new_slot_start = 3;
        let sequence = [Some(2usize), Some(2), Some(1), Some(2), Some(0)];
        for (offset, parent) in sequence.into_iter().enumerate() {
            let node_id = 200 + offset as u32;
            let slot = insert_test_slot(&mut fast, node_id, parent);
            insert_test_slot(&mut slow, node_id, parent);
            pending.mark_inserted_dirty(&mut fast, slot, parent);
            baseline_insert_dirty(&mut slow, slot, parent);
        }
        assert_eq!(fast.dirty, slow.dirty);
    }

    #[test]
    fn wasm_body9_insert_fast_deferred_roots_match_baseline() {
        let base = test_session_chain();
        let mut fast = base.clone();
        let mut slow = base.clone();
        let root_a = insert_test_slot(&mut fast, 300, None);
        insert_test_slot(&mut slow, 300, None);
        let root_b = insert_test_slot(&mut fast, 301, None);
        insert_test_slot(&mut slow, 301, None);
        let mut pending = PendingSorts::default();
        pending.insert_new_slot_start = root_a;
        pending.mark_inserted_dirty(&mut fast, root_a, None);
        pending.mark_inserted_dirty(&mut fast, root_b, None);
        pending.deferred_all_dirty = true;
        pending.flush(&mut fast);
        baseline_insert_dirty(&mut slow, root_a, None);
        slow.mark_all_dirty();
        baseline_insert_dirty(&mut slow, root_b, None);
        slow.mark_all_dirty();
        assert_eq!(fast.dirty, slow.dirty);
        for slot in 0..slow.slots.len() {
            assert!(fast.dirty.contains(&slot), "deferred mark_all_dirty must cover live slot {slot}");
        }
        assert!(!pending.deferred_all_dirty);

        pending.insert_hint = 42;
        pending.insert_preallocated = true;
        pending.insert_new_slot_start = 7;
        pending.last_dirty_parent = Some(1);
        pending.deferred_all_dirty = true;
        pending.clear();
        assert_eq!(pending.insert_hint, 0);
        assert!(!pending.insert_preallocated);
        assert_eq!(pending.insert_new_slot_start, 0);
        assert_eq!(pending.last_dirty_parent, None);
        assert!(!pending.deferred_all_dirty);
    }
}
