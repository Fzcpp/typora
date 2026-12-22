//! 布局内核：按机制拆分的模块化实现（B18 v2 拆分 Step 1，行为与拆分前逐盒一致）。
//!
//! 入口：`layout_box`（`box_model.rs`）负责盒模型与按 display 分派；各机制拆到
//! `block/inline/text/flex/grid/table/multicol/positioning/intrinsic` 子模块。
//! 本文件保留核心类型、`Engine` 会话基座与 `run/run_nodes` 入口。
//! v2 协议设计见 `layout-kernel/docs/v2-protocol.md`。

/// W1 测量态 out-of-flow 跳过策略（编译期回退开关）：
/// - `0`：关闭（恢复 D1 之前行为：measure pass 照常排 out-of-flow 并写完整缓存）；
/// - `1`：总是跳过（恢复 D1 #132 旧行为：measure pass 跳过 out-of-flow，且不写不完整 absolute 缓存）；
/// - `2`：按帧条件（W1 默认：仅“小 dirty + 存在可复用旧变体”的增量帧关闭跳过，恢复测量缓存；
///   Full/无旧变体/大 dirty 帧保留 D1 跳过收益，measure pass 改存局部测量变体，
///   最终 pass 命中时复用相对盒并只补排 abs）。
///
/// 一键回退旧行为：把本常量改为 `1`（D1）或 `0`（pre-D1）后重建 wasm。
pub const MEASURE_ABS_SKIP_MODE: u8 = 2;

/// DeckWasm2 B：布局热路径样式判定缓存与临时分配削减（编译期回退开关）。
/// 置 false 重建 wasm 恢复基线路径；布局输出 / 固定帧 payload 与 stats 须逐字节一致。
pub const LAYOUT_TRIM_FAST: bool = true;

/// InlineBoxFlex2：inline/box/flex 进一步裁剪热路径分配与重复样式判定（独立编译期回退开关）。
/// 置 false 重建恢复 afeeb82 基线路径；固定帧 payload/stats 须逐字节一致。
pub const INLINE_BOX_FLEX_FAST: bool = true;

/// WasmBody2：inline/box/flex/cache 热路径剩余分配与重复判定削减（独立编译期回退开关）。
/// 置 false 重建恢复 e07acd5 基线路径；固定帧 payload/stats 须逐字节一致。
pub const WASM_BODY2_FAST: bool = true;

/// WasmBody3：inline/box/flex/cache 热路径剩余分配与重复判定削减（独立编译期回退开关）。
/// 置 false 重建恢复 97327ae 基线路径；固定帧 payload/stats 须逐字节一致。
pub const WASM_BODY3_FAST: bool = true;

/// WasmBody4：inline/box/flex 热路径剩余裁剪、稳态工作集扫描与模板快拒标志化（独立编译期回退开关）。
/// 置 false 重建恢复 405bc22 基线路径；固定帧 payload/stats 须逐字节一致。
pub const WASM_BODY4_FAST: bool = true;

/// WasmBody5：inline/box/flex 热路径复算合并与缓存快照裁剪（独立编译期回退开关）。
/// 置 false 重建恢复 8eedf2a 基线路径；固定帧 payload/stats 须逐字节一致。
pub const WASM_BODY5_FAST: bool = true;

/// WasmBody6：deck 本体盒/行内/弹性/网格/定位热路径复用、分配裁剪与编译样式快查（独立编译期回退开关）。
/// 置 false 重建恢复 54ef689 基线路径；固定帧 payload/stats 须逐字节一致。
pub const WASM_BODY6_FAST: bool = true;

/// WasmBody7：deck/battle 布局容器（touched/lines_of）快路径与网格临时分配裁剪（独立编译期回退开关）。
/// 置 false 重建恢复 9bf6538 基线路径；固定帧 payload/stats 须逐字节一致。
pub const WASM_BODY7_FAST: bool = true;

/// WasmBody8：模板命中恢复/缓存写入融合，稳态缓存分配与容器固定成本裁剪（独立编译期回退开关）。
/// 置 false 重建恢复 63fb28d 基线路径；固定帧 payload/stats 须逐字节一致。
pub const WASM_BODY8_FAST: bool = true;

/// WasmBody11：小事件固定税（C5 Engine 每帧 scratch 复用 + C6 宽度备忘跨帧/扩槽 + C3 cache_store
/// 扁平行拷贝）编译期回退开关。置 false 恢复 db86787 基线逐帧分配/32 槽每帧新建/基线行写入路径；
/// wire/输出帧/stats/硬计数须逐字节一致，与 WASM_BODY9/10 开关无耦合。
pub const WASM_BODY11_FAST: bool = true;

/// #187 flex-end 溢出收起语义修复（编译期回退开关）：
/// 置 false 重建 wasm 恢复 9912cda 基线路径：flex-end 负剩余被夹到 0（整组按左锚排布），
/// 且零宽 row flex 容器被当作主轴未定而跳过收缩（尾部文本盒保持自然宽）。
/// 默认 true：flex-end/end/right 保留负剩余起点（负坐标左溢 + overflow:hidden 裁剪），
/// row flex 主轴宽 0 视为确定尺寸，子项照常收缩到 min-width/auto_min。
pub const FLEX_END_OVERFLOW_COLLAPSE_FIX: bool = true;

use std::collections::HashMap;

use crate::input::{Box0, FirstLineText, FontMetrics, InlineEntry, LineBox, Node, Request, Response, TextMetrics, Viewport};
use crate::style;

mod block;
mod box_model;
mod cache;
mod compiled_style;
mod engine;
mod flex;
mod grid;
mod inline;
mod intrinsic;
mod multicol;
mod positioning;
mod table;
mod text;

pub use cache::{CachedSubtree, LayoutCache};
pub(crate) use cache::{CacheScratch, WASM_BODY10_FAST};
pub(crate) use cache::TemplateMode;
pub use compiled_style::CompiledStyle;
pub(crate) use compiled_style::StyleRaw;
pub(crate) use compiled_style::{style_field_index, style_field_key, STYLE_FIELD_COUNT};

/// 跨语言字体签名向量测试/调试辅助：解析样式 JSON 并返回规范 key 字节。
/// 仅用于测试与开发对拍，不参与布局热路径。
pub fn font_signature_key_of_style_json(style_json: &str) -> Option<Vec<u8>> {
    let value: serde_json::Value = serde_json::from_str(style_json).ok()?;
    let compiled = CompiledStyle::from_value(&value);
    Some(compiled.font_signature_key().to_vec())
}

/// C6 跨语言向量测试/调试辅助：返回 CompiledStyle 的 font_metrics_id（FNV-1a32 canonical key）。
pub fn font_metrics_id_of_style_json(style_json: &str) -> Option<u32> {
    let value: serde_json::Value = serde_json::from_str(style_json).ok()?;
    Some(CompiledStyle::from_value(&value).font_metrics_id())
}

/// 直接按 canonical FontSignature key bytes 计算 FNV-1a32（供向量/协议测试共用）。
pub fn font_metrics_id_of_key(key: &[u8]) -> u32 { compiled_style::fnv1a32(key) }

/// 测试/开发辅助：规范 style key → Field 下标（typed CompiledStyle 帧构造）。
pub fn style_field_index_of(key: &str) -> Option<usize> { compiled_style::style_field_index(key) }

#[derive(Clone, Copy, Default)]
struct Edges {
    top: f32,
    right: f32,
    bottom: f32,
    left: f32,
}

impl Edges {
    fn horizontal(&self) -> f32 { self.left + self.right }
    fn vertical(&self) -> f32 { self.top + self.bottom }
}


/// collapse 模型下边框居中于格线：一个格子在水平方向实际占的边框宽是左右半边之和。
fn effective_border_h(border: &Edges, collapse: bool) -> f32 {
    if collapse {
        (border.left + border.right) / 2.0
    } else {
        border.left + border.right
    }
}

fn effective_border_v(border: &Edges, collapse: bool) -> f32 {
    if collapse {
        (border.top + border.bottom) / 2.0
    } else {
        border.top + border.bottom
    }
}

fn collapse(first: f32, second: f32) -> f32 {
    let positive = first.max(0.0).max(second.max(0.0));
    let negative = first.min(0.0).min(second.min(0.0));
    positive + negative
}

fn clamp_to(value: f32, min: Option<f32>, max: Option<f32>) -> f32 {
    let mut out = value;
    if let Some(limit) = max { if out > limit { out = limit; } }
    if let Some(limit) = min { if out < limit { out = limit; } }
    out
}

#[derive(Clone, Copy)]
enum CachedLength {
    /// 复杂表达式：运行时再解。
    Dynamic,
    /// 已解析；None 表示 auto/none/normal/空等无长度值。
    Known(Option<f32>),
    /// 纯百分比 / em / rem：只缓存系数，运行时乘 basis/font/16。
    Percent(f32),
    Em(f32),
    Rem(f32),
    Ch(f32),
}

fn cached_length(raw: &str) -> CachedLength {
    if raw.is_empty() || raw == "auto" || raw == "none" || raw == "normal" {
        return CachedLength::Known(None);
    }
    if let Some(number) = raw.strip_suffix('%') {
        return match number.trim().parse::<f32>() {
            Ok(value) => CachedLength::Percent(value),
            Err(_) => CachedLength::Dynamic,
        };
    }
    // 与 style::resolved_single 的判定顺序一致：rem 必须先于 em。
    if let Some(number) = raw.strip_suffix("rem") {
        return match number.trim().parse::<f32>() {
            Ok(value) => CachedLength::Rem(value),
            Err(_) => CachedLength::Dynamic,
        };
    }
    if let Some(number) = raw.strip_suffix("ch") {
        return match number.trim().parse::<f32>() {
            Ok(value) => CachedLength::Ch(value),
            Err(_) => CachedLength::Dynamic,
        };
    }
    if let Some(number) = raw.strip_suffix("em") {
        return match number.trim().parse::<f32>() {
            Ok(value) => CachedLength::Em(value),
            Err(_) => CachedLength::Dynamic,
        };
    }
    if raw.contains('%') || raw.contains("em") || style::contains_ch_unit(raw) {
        CachedLength::Dynamic
    } else {
        CachedLength::Known(style::resolved(raw, 0.0, 0.0, 0.0))
    }
}

#[derive(Clone, Copy)]
enum LineHeightKind {
    Normal,
    Factor(f32),
    Absolute(f32),
    Dynamic,
}

fn line_height_kind(raw: &str) -> LineHeightKind {
    if raw.is_empty() || raw == "normal" {
        return LineHeightKind::Normal;
    }
    if let Ok(factor) = raw.parse::<f32>() {
        if factor > 0.0 && factor < 4.0 {
            return LineHeightKind::Factor(factor);
        }
    }
    match cached_length(raw) {
        // line-height: 0 is a real zero-height line box, not a missing value.
        CachedLength::Known(Some(value)) => LineHeightKind::Absolute(value),
        CachedLength::Known(None) => LineHeightKind::Dynamic,
        _ => LineHeightKind::Dynamic,
    }
}

/// 一个已排节点的盒结果（相对 Engine 下标）；v1 Response 再补 path，v2 直接按 slot 下标消费。
#[derive(Clone, Default)]
pub(crate) struct BoxRecord {
    pub(crate) rect: [f32; 4],
    pub(crate) content: [f32; 4],
    pub(crate) lines: Vec<LineBox>,
}

/// 布局输入源：v1 节点切片适配器与 v2 稳定 NodeSlot 会话共用同一套布局算法。
pub(crate) trait LayoutSource<'a>: Copy {
    fn slot_count(&self) -> usize;
    fn live_slots(&self) -> &'a [usize];
    fn roots(&self) -> &'a [usize];
    fn children(&self, index: usize) -> &'a [usize];
    fn parent(&self, index: usize) -> Option<usize>;
    fn lookup_path(&self, path: &str) -> Option<usize>;
    fn style_index(&self, index: usize) -> usize;
    fn first_line_style_index(&self, index: usize) -> Option<usize>;
    fn first_line_font_metrics(&self, index: usize) -> Option<&'a FontMetrics>;
    fn text(&self, index: usize) -> &'a str;
    fn tag(&self, index: usize) -> &'a str;
    fn intrinsic(&self, index: usize) -> Option<[f32; 2]>;
    fn col_span(&self, index: usize) -> usize;
    fn row_span(&self, index: usize) -> usize;
    fn transform_containing_block(&self, index: usize) -> bool;
    fn text_metrics(&self, index: usize) -> Option<&'a TextMetrics>;
    fn font_metrics(&self, index: usize) -> Option<&'a FontMetrics>;
    fn inline(&self, index: usize) -> Option<&'a Vec<InlineEntry>>;
    /// TextBundle 的 bundle-level metrics_rev（v1/oracle 恒 0；v2 来自 TextBundle）。
    fn metrics_rev(&self, _index: usize) -> u32 { 0 }
    /// WasmBody4：v2 会话维护的 position:fixed 槽位全集；None 时走全量 live_slots 扫描。
    fn fixed_slots(&self) -> Option<&'a [usize]> { None }
}

/// WasmBody7：行盒暂存容器。B7 用 slot 直存避免每节点 HashMap 哈希；回退档保持基线 HashMap。
struct LinesOf {
    map: HashMap<usize, Vec<LineBox>>,
    slots: Vec<Option<Vec<LineBox>>>,
    /// WasmBody11 C5：本帧由 None 写成 Some 的槽位（帧末只清这些槽）。
    touched: Vec<usize>,
    count: usize,
}

impl LinesOf {
    #[inline]
    fn new(slot_count: usize) -> Self {
        Self {
            map: HashMap::new(),
            slots: if crate::layout::WASM_BODY7_FAST { vec![None; slot_count] } else { Vec::new() },
            touched: Vec::new(),
            count: 0,
        }
    }
    #[inline]
    fn get(&self, index: usize) -> Option<&Vec<LineBox>> {
        if crate::layout::WASM_BODY7_FAST {
            self.slots.get(index).and_then(|slot| slot.as_ref())
        } else {
            self.map.get(&index)
        }
    }
    #[inline]
    fn get_mut(&mut self, index: usize) -> Option<&mut Vec<LineBox>> {
        if crate::layout::WASM_BODY7_FAST {
            self.slots.get_mut(index).and_then(|slot| slot.as_mut())
        } else {
            self.map.get_mut(&index)
        }
    }
    #[inline]
    fn insert(&mut self, index: usize, lines: Vec<LineBox>) {
        if crate::layout::WASM_BODY7_FAST {
            if let Some(slot) = self.slots.get_mut(index) {
                if slot.is_none() {
                    self.count += 1;
                    self.touched.push(index);
                }
                *slot = Some(lines);
            }
        } else {
            self.map.insert(index, lines);
        }
    }
    #[inline]
    fn append(&mut self, index: usize, lines: Vec<LineBox>) {
        if crate::layout::WASM_BODY7_FAST {
            if let Some(slot) = self.slots.get_mut(index) {
                if slot.is_none() {
                    self.count += 1;
                    self.touched.push(index);
                    *slot = Some(Vec::new());
                }
                if let Some(entry) = slot.as_mut() { entry.extend(lines); }
            }
        } else {
            self.map.entry(index).or_default().extend(lines);
        }
    }
    #[inline]
    fn remove(&mut self, index: usize) -> Option<Vec<LineBox>> {
        if crate::layout::WASM_BODY7_FAST {
            if let Some(slot) = self.slots.get_mut(index) {
                let old = slot.take();
                if old.is_some() { self.count -= 1; }
                old
            } else {
                None
            }
        } else {
            self.map.remove(&index)
        }
    }
    #[inline]
    fn is_empty(&self) -> bool {
        if crate::layout::WASM_BODY7_FAST { self.count == 0 } else { self.map.is_empty() }
    }
}

const WIDTH_CACHE_SLOTS: usize = 32;
const WIDTH_CACHE_SLOTS_FAST: usize = 256;

#[derive(Clone, Copy)]
struct WidthCacheEntry {
    index: usize,
    cw: u32,
    font: u32,
    epoch: u32,
    value: u32,
}

impl WidthCacheEntry {
    const EMPTY: Self = Self { index: usize::MAX, cw: 0, font: 0, epoch: 0, value: 0 };
}

/// WasmBody8：帧内 max/min-content 宽度直映备忘。
/// WasmBody11 fast：256 槽跨帧保留；每个槽位记录 (index, cw, font) 的 dirty epoch，
/// 帧前只按 dirty 集合更新按 index 的 epoch 数组（O(dirty)），命中校验逐 bit 键 + epoch；
/// 回退档保持每帧 32 槽新建，epoch 恒 0 等价原行为。
#[derive(Clone, Default)]
struct WidthCache {
    entries: Vec<WidthCacheEntry>,
}

impl WidthCache {
    fn new_baseline() -> Self {
        Self { entries: vec![WidthCacheEntry::EMPTY; WIDTH_CACHE_SLOTS] }
    }

    fn prepare_fast(&mut self, reset: bool) {
        if self.entries.len() != WIDTH_CACHE_SLOTS_FAST {
            self.entries = vec![WidthCacheEntry::EMPTY; WIDTH_CACHE_SLOTS_FAST];
        } else if reset {
            self.entries.fill(WidthCacheEntry::EMPTY);
        }
    }

    fn reset_fast(&mut self) {
        if self.entries.len() != WIDTH_CACHE_SLOTS_FAST {
            self.entries = vec![WidthCacheEntry::EMPTY; WIDTH_CACHE_SLOTS_FAST];
        } else {
            self.entries.fill(WidthCacheEntry::EMPTY);
        }
    }

    #[inline]
    fn get(&self, index: usize, cw: u32, font: u32, epoch: u32) -> Option<u32> {
        if self.entries.is_empty() { return None; }
        let slot = width_cache_slot(index, cw, font) & (self.entries.len() - 1);
        let entry = &self.entries[slot];
        if entry.index == index && entry.cw == cw && entry.font == font && entry.epoch == epoch {
            Some(entry.value)
        } else {
            None
        }
    }

    #[inline]
    fn put(&mut self, index: usize, cw: u32, font: u32, epoch: u32, value: u32) {
        if self.entries.is_empty() { return; }
        let slot = width_cache_slot(index, cw, font) & (self.entries.len() - 1);
        self.entries[slot] = WidthCacheEntry { index, cw, font, epoch, value };
    }
}

#[inline]
fn width_cache_slot(index: usize, cw: u32, font: u32) -> usize {
    let mut hash = (index as u32).wrapping_mul(0x9E37_79B1);
    hash ^= hash >> 16;
    hash = hash.wrapping_mul(0x85EB_CA6B);
    hash ^= cw;
    hash = hash.rotate_left(13);
    hash ^= font;
    hash = hash.wrapping_mul(0xC2B2_AE35);
    (hash ^ (hash >> 15)) as usize
}

/// WasmBody11 C5：Engine 每帧固定缓冲跨帧复用（随 LayoutCache 往返），避免逐帧 O(slot_count) 分配。
#[derive(Clone, Default)]
pub(crate) struct EngineScratch {
    padding_boxes: Vec<Option<[f32; 4]>>,
    effective_fonts: Vec<Option<f32>>,
    out: Vec<Option<BoxRecord>>,
    lines_of_slots: Vec<Option<Vec<LineBox>>>,
    out_of_flow_cache_fast: Vec<u8>,
    cache_store_stack: Vec<usize>,
    template_preorder_scratch: Vec<usize>,
    fixed_nodes: Vec<(usize, usize)>,
    min_content_width_cache: WidthCache,
    intrinsic_width_cache: WidthCache,
    /// WasmBody11 C6：按 slot 的宽度备忘 dirty epoch（脏帧只更新 dirty 项，查表 O(1) 校验）。
    width_dirty_epochs: Vec<u32>,
    width_epoch_counter: u32,
    /// WasmBody11 C5：上一帧写过的槽位清单（帧末只清这些槽，免 O(slot_count) 全表清零）。
    padding_touched: Vec<usize>,
    out_touched: Vec<usize>,
    oof_touched: Vec<usize>,
    lines_of_touched: Vec<usize>,
}

impl EngineScratch {
    /// WasmBody11 C5：只做容量伸缩（新槽由 resize 初始化为 None/0），旧值已在上一帧末尾按 touched 清零。
    fn prepare(&mut self, slot_count: usize) {
        let width_slots_changed = self.width_dirty_epochs.len() != slot_count;
        if width_slots_changed {
            self.width_dirty_epochs.resize(slot_count, 0);
        }
        self.min_content_width_cache.prepare_fast(width_slots_changed);
        self.intrinsic_width_cache.prepare_fast(width_slots_changed);
        if self.padding_boxes.len() < slot_count {
            self.padding_boxes.resize_with(slot_count, || None);
            self.effective_fonts.resize_with(slot_count, || None);
        } else {
            self.padding_boxes.truncate(slot_count);
            self.effective_fonts.truncate(slot_count);
        }
        self.padding_touched.clear();
        if self.out.len() < slot_count {
            self.out.resize_with(slot_count, || None);
        } else {
            self.out.truncate(slot_count);
        }
        // out_touched 若未被 put_out 消费（v1/提前返回），此处清空避免误清新帧槽位。
        self.out_touched.clear();
        if self.lines_of_slots.len() < slot_count {
            self.lines_of_slots.resize_with(slot_count, || None);
        } else {
            self.lines_of_slots.truncate(slot_count);
        }
        self.lines_of_touched.clear();
        if crate::layout::WASM_BODY2_FAST {
            if self.out_of_flow_cache_fast.len() < slot_count {
                self.out_of_flow_cache_fast.resize(slot_count, 0);
            } else {
                self.out_of_flow_cache_fast.truncate(slot_count);
            }
        } else {
            self.out_of_flow_cache_fast.clear();
        }
        self.oof_touched.clear();
        self.cache_store_stack.clear();
        self.template_preorder_scratch.clear();
        self.fixed_nodes.clear();
    }

    /// 输出层消费完：只把本帧写过的 out 槽清为 None 后归还容量，下一帧 Engine 直接复用。
    pub(crate) fn put_out(&mut self, mut out: Vec<Option<BoxRecord>>) {
        for &index in &self.out_touched {
            out[index] = None;
        }
        self.out_touched.clear();
        self.out = out;
    }
}

struct Engine<'a, S: LayoutSource<'a>> {
    nodes: S,
    styles: &'a [CompiledStyle],
    /// 每个已排盒最终的 padding box（绝对坐标）：transform 祖先作为 fixed 包含块时取它。
    padding_boxes: Vec<Option<[f32; 4]>>,
    /// 每个已排节点解析后的字号：延后布局的 fixed 子盒继承父级字号。
    effective_fonts: Vec<Option<f32>>,
    out: Vec<Option<BoxRecord>>,
    /// 行内流排出来的文字行：`record` 的时候并进 BoxRecord。
    lines_of: LinesOf,
    /// 祖先网格的已定尺寸轨道与命名线（栈）：subgrid 子容器从这里切片。
    grid_parents: Vec<GridInfo>,
    /// subgrid 子项的格子起源：节点下标 → (列线, 行线, 列跨, 行跨)，在父格定型时写入。
    subgrid_origins: HashMap<usize, (usize, usize, usize, usize)>,
    /// 每帧缓存的子树 out-of-flow 判定（相对坐标缓存仅用于无 abs/fixed 的子树）。
    out_of_flow_cache: HashMap<usize, bool>,
    /// WasmBody2：按 slot 下标直存的 out-of-flow 判定（0=未算，1=无，2=有），避免热路径 HashMap 哈希。
    out_of_flow_cache_fast: Vec<u8>,
    /// WasmBody3：cache_store 遍历子树复用的显式栈，避免每次写入分配临时 Vec。
    cache_store_stack: Vec<usize>,
    /// WasmBody8：模板命中时复用的前序下标缓冲（避免每次命中分配 indices Vec）。
    template_preorder_scratch: Vec<usize>,
    /// WasmBody8：帧内 intrinsic_width / min_content_width 纯查算备忘（index + 宽度/字号 bits）。
    min_content_width_cache: std::cell::RefCell<WidthCache>,
    intrinsic_width_cache: std::cell::RefCell<WidthCache>,
    /// 测量/探测态深度：>0 时跳过 out-of-flow 子树布局（mode=2 时改存局部测量变体，最终 pass 补排 abs）。
    measure_depth: u32,
    /// W1：本帧是否启用测量态 out-of-flow 跳过（由 LayoutCache 按帧条件决定）。
    measure_abs_skip: bool,
    /// v2 子树缓存：None 时走纯重排路径（v1/oracle/测试）。
    cache: Option<LayoutCache>,
    /// WasmBody11 C5：本帧写过的槽位清单（供帧末精确清零，避免整表扫描）。
    padding_touched: Vec<usize>,
    out_touched: Vec<usize>,
    oof_touched: Vec<usize>,
    /// WasmBody11 C6：按 slot 的宽度备忘 dirty epoch（随 scratch 往返）。
    width_dirty_epochs: Vec<u32>,
}

/// 一层父网格的可继承信息：定尺寸后的轨道尺寸与每条线的名字。
struct GridInfo {
    col_sizes: Vec<f32>,
    row_sizes: Vec<f32>,
    col_lines: Vec<Vec<String>>,
    row_lines: Vec<Vec<String>>,
}

#[derive(Clone, Copy)]
struct Laid {
    rect: [f32; 4],
    content: [f32; 4],
    bottom_margin: f32,
}

/// flex item 的主轴/交叉轴尺寸覆盖：.0 = 内容宽，.1 = 内容高（None 表示按样式/内容）。
type Forced = Option<(f32, Option<f32>)>;

/// grid 里的匿名文本项：它没有自己的节点下标，用哨兵值表示。
const ANON: usize = usize::MAX;

pub fn run(request: &Request) -> Response {
    run_nodes(&request.viewport, &request.nodes)
}

/// 布局入口（v1 JSON ABI / oracle）：把节点切片接到同一 CompiledStyle + 布局引擎。
pub fn run_nodes(viewport: &Viewport, nodes: &[Node]) -> Response {
    let (out, _) = run_v1(viewport, nodes, None);
    v1_response(nodes, out)
}

/// 兼容旧 v1 会话缓存入口（v2 已改走 run_layout_source + NodeSlot 缓存）。
pub fn run_nodes_cached(viewport: &Viewport, nodes: &[Node], cache: LayoutCache) -> (Response, LayoutCache) {
    let (out, cache) = run_v1(viewport, nodes, Some(cache));
    (v1_response(nodes, out), cache.expect("cached layout must return cache"))
}

/// v2 会话入口：NodeSlot 源直接提供稳定下标/有序 children/编译样式，不重建全树表。
pub(crate) fn run_layout_source<'a, S: LayoutSource<'a>>(
    viewport: &Viewport,
    source: S,
    styles: &'a [CompiledStyle],
    cache: Option<LayoutCache>,
) -> (Vec<Option<BoxRecord>>, Option<LayoutCache>) {
    run_engine(viewport, source, styles, cache)
}

fn v1_response(nodes: &[Node], out: Vec<Option<BoxRecord>>) -> Response {
    let nodes_out: Vec<Box0> = out.into_iter().enumerate().map(|(index, slot)| match slot {
        Some(item) => Box0 {
            path: nodes[index].path.clone(),
            rect: item.rect,
            content: item.content,
            lines: item.lines,
        },
        None => Box0 {
            path: nodes[index].path.clone(),
            rect: [0.0, 0.0, 0.0, 0.0],
            content: [0.0, 0.0, 0.0, 0.0],
            lines: Vec::new(),
        },
    }).collect();
    Response { version: 0, engine: "typora-layout-rust".to_string(), nodes: nodes_out }
}

#[derive(Clone, Copy)]
struct V1Source<'a> {
    nodes: &'a [Node],
    children: &'a [Vec<usize>],
    parents: &'a [Option<usize>],
    roots: &'a [usize],
    live: &'a [usize],
    paths: &'a HashMap<&'a str, usize>,
    first_styles: &'a [Option<usize>],
}

impl<'a> LayoutSource<'a> for V1Source<'a> {
    fn slot_count(&self) -> usize { self.nodes.len() }
    fn live_slots(&self) -> &'a [usize] { self.live }
    fn roots(&self) -> &'a [usize] { self.roots }
    fn children(&self, index: usize) -> &'a [usize] { self.children[index].as_slice() }
    fn parent(&self, index: usize) -> Option<usize> { self.parents[index] }
    fn lookup_path(&self, path: &str) -> Option<usize> { self.paths.get(path).copied() }
    fn style_index(&self, index: usize) -> usize { index }
    fn first_line_style_index(&self, index: usize) -> Option<usize> { self.first_styles[index] }
    fn first_line_font_metrics(&self, index: usize) -> Option<&'a FontMetrics> {
        self.nodes[index].first_line.as_ref().and_then(|first| first.font_metrics.as_ref())
    }
    fn text(&self, index: usize) -> &'a str { &self.nodes[index].text }
    fn tag(&self, index: usize) -> &'a str { &self.nodes[index].tag }
    fn intrinsic(&self, index: usize) -> Option<[f32; 2]> { self.nodes[index].intrinsic }
    fn col_span(&self, index: usize) -> usize { self.nodes[index].col_span }
    fn row_span(&self, index: usize) -> usize { self.nodes[index].row_span }
    fn transform_containing_block(&self, index: usize) -> bool { self.nodes[index].transform_containing_block }
    fn text_metrics(&self, index: usize) -> Option<&'a TextMetrics> { self.nodes[index].text_metrics.as_ref() }
    fn font_metrics(&self, index: usize) -> Option<&'a FontMetrics> { self.nodes[index].font_metrics.as_ref() }
    fn inline(&self, index: usize) -> Option<&'a Vec<InlineEntry>> { self.nodes[index].inline.as_ref() }
}

fn run_v1<'a>(viewport: &Viewport, nodes: &'a [Node], cache: Option<LayoutCache>) -> (Vec<Option<BoxRecord>>, Option<LayoutCache>) {
    let count = nodes.len();
    let paths: HashMap<&'a str, usize> = nodes.iter().enumerate().map(|(index, node)| (node.path.as_str(), index)).collect();
    let parents: Vec<Option<usize>> = nodes.iter().map(|node| node.parent.as_deref().and_then(|path| paths.get(path).copied())).collect();
    let mut children: Vec<Vec<usize>> = vec![Vec::new(); count];
    let mut roots: Vec<usize> = Vec::new();
    for (index, node) in nodes.iter().enumerate() {
        match node.parent.as_deref() {
            None => roots.push(index),
            Some(parent_path) => {
                if let Some(parent) = paths.get(parent_path).copied() { children[parent].push(index); }
            }
        }
    }
    let mut styles: Vec<CompiledStyle> = Vec::with_capacity(count);
    for node in nodes { styles.push(CompiledStyle::from_value(&node.style)); }
    let mut first_styles: Vec<Option<usize>> = vec![None; count];
    for (index, node) in nodes.iter().enumerate() {
        if let Some(first) = &node.first_line {
            let style_index = styles.len();
            styles.push(CompiledStyle::from_value(&first.style));
            first_styles[index] = Some(style_index);
        }
    }
    let live: Vec<usize> = (0..count).collect();
    let source = V1Source { nodes, children: &children, parents: &parents, roots: &roots, live: &live, paths: &paths, first_styles: &first_styles };
    run_engine(viewport, source, &styles, cache)
}

fn run_engine<'a, S: LayoutSource<'a>>(
    viewport: &Viewport,
    source: S,
    styles: &'a [CompiledStyle],
    mut cache: Option<LayoutCache>,
) -> (Vec<Option<BoxRecord>>, Option<LayoutCache>) {
    let slot_count = source.slot_count();
    let measure_abs_skip = match cache.as_ref() {
        Some(cache) => cache.measure_abs_skip(),
        None => cache::measure_abs_skip_for_frame(MEASURE_ABS_SKIP_MODE, 0, false),
    };
    let mut scratch = if crate::layout::WASM_BODY11_FAST {
        let mut scratch = cache.as_mut().map(|c| std::mem::take(&mut c.engine_scratch)).unwrap_or_default();
        scratch.prepare(slot_count);
        if let Some(cache) = cache.as_ref() {
            if !cache.dirty.is_empty() {
                scratch.width_epoch_counter = scratch.width_epoch_counter.wrapping_add(1);
                if scratch.width_epoch_counter == 0 {
                    // 极端回绕：清空备忘与 epoch 表，避免旧条目 epoch 巧合命中。
                    scratch.min_content_width_cache.reset_fast();
                    scratch.intrinsic_width_cache.reset_fast();
                    scratch.width_dirty_epochs.fill(0);
                    scratch.width_epoch_counter = 1;
                }
                let epoch = scratch.width_epoch_counter;
                for &index in &cache.dirty {
                    if let Some(slot) = scratch.width_dirty_epochs.get_mut(index) { *slot = epoch; }
                }
            }
        }
        scratch
    } else {
        EngineScratch::default()
    };
    let mut engine = if crate::layout::WASM_BODY11_FAST {
        Engine {
            nodes: source,
            styles,
            padding_boxes: std::mem::take(&mut scratch.padding_boxes),
            effective_fonts: std::mem::take(&mut scratch.effective_fonts),
            out: std::mem::take(&mut scratch.out),
            lines_of: LinesOf {
                map: HashMap::new(),
                slots: std::mem::take(&mut scratch.lines_of_slots),
                touched: std::mem::take(&mut scratch.lines_of_touched),
                count: 0,
            },
            grid_parents: Vec::new(),
            subgrid_origins: HashMap::new(),
            out_of_flow_cache: HashMap::new(),
            out_of_flow_cache_fast: std::mem::take(&mut scratch.out_of_flow_cache_fast),
            cache_store_stack: std::mem::take(&mut scratch.cache_store_stack),
            template_preorder_scratch: std::mem::take(&mut scratch.template_preorder_scratch),
            min_content_width_cache: std::cell::RefCell::new(std::mem::take(&mut scratch.min_content_width_cache)),
            intrinsic_width_cache: std::cell::RefCell::new(std::mem::take(&mut scratch.intrinsic_width_cache)),
            measure_depth: 0,
            measure_abs_skip,
            cache,
            padding_touched: std::mem::take(&mut scratch.padding_touched),
            out_touched: std::mem::take(&mut scratch.out_touched),
            oof_touched: std::mem::take(&mut scratch.oof_touched),
            width_dirty_epochs: std::mem::take(&mut scratch.width_dirty_epochs),
        }
    } else {
        Engine {
            nodes: source,
            styles,
            padding_boxes: vec![None; slot_count],
            effective_fonts: vec![None; slot_count],
            out: vec![None; slot_count],
            lines_of: LinesOf::new(slot_count),
            grid_parents: Vec::new(),
            subgrid_origins: HashMap::new(),
            out_of_flow_cache: HashMap::new(),
            out_of_flow_cache_fast: if crate::layout::WASM_BODY2_FAST { vec![0u8; slot_count] } else { Vec::new() },
            cache_store_stack: Vec::new(),
            template_preorder_scratch: Vec::new(),
            min_content_width_cache: std::cell::RefCell::new(WidthCache::new_baseline()),
            intrinsic_width_cache: std::cell::RefCell::new(WidthCache::new_baseline()),
            measure_depth: 0,
            measure_abs_skip,
            cache,
            padding_touched: Vec::new(),
            out_touched: Vec::new(),
            oof_touched: Vec::new(),
            width_dirty_epochs: Vec::new(),
        }
    };
    // display:none 节点不进入排版（父容器跳过 / 根跳过），输出层按无盒记录零盒；
    // 不再每帧全量扫描 live_slots 预写零记录（R1 去 O(N) 固定成本）。
    let live_slots = source.live_slots();
    let viewport_base = [0.0, 0.0, viewport.width, viewport.height];
    let roots = source.roots();
    for root in roots {
        let root = *root;
        if engine.is_fixed(root) { continue; }
        if engine.is_out_of_flow(root) {
            engine.layout_absolute(root, viewport_base, 16.0);
            continue;
        }
        let root_style = engine.style_of(root);
        let root_margin = engine.margin_edges(root, root_style, viewport.width, 16.0);
        let root_y = engine.escaping_top(root, viewport.width, 16.0);
        let initial = [0.0, 0.0, viewport.width, viewport.height];
        engine.layout_box(root, root_margin.left, root_y, viewport.width, viewport.height, 16.0, Some(initial), None, &[]);
    }
    if crate::layout::WASM_BODY11_FAST {
        let mut fixed_nodes = std::mem::take(&mut scratch.fixed_nodes);
        if crate::layout::WASM_BODY4_FAST {
            match source.fixed_slots() {
                Some(fixed_slots) => {
                    for &index in fixed_slots { fixed_nodes.push((engine.depth_of(index), index)); }
                }
                None => {
                    for &index in live_slots {
                        if engine.is_fixed(index) { fixed_nodes.push((engine.depth_of(index), index)); }
                    }
                }
            }
        } else {
            for &index in live_slots {
                if engine.is_fixed(index) { fixed_nodes.push((engine.depth_of(index), index)); }
            }
        }
        // (depth,index) 键唯一，unstable 排序结果与基线稳定排序逐项一致，且免去临时排序缓冲。
        fixed_nodes.sort_unstable_by_key(|(depth, index)| (*depth, *index));
        for &(_, index) in fixed_nodes.iter() {
            if engine.is_display_none(index) || engine.has_display_none_ancestor(index) { continue; }
            let base = engine
                .nearest_transform_ancestor(index)
                .and_then(|ancestor| engine.padding_boxes[ancestor])
                .unwrap_or(viewport_base);
            let parent_font = engine.nodes.parent(index)
                .and_then(|parent| engine.effective_fonts[parent])
                .unwrap_or(16.0);
            engine.layout_absolute(index, base, parent_font);
        }
        scratch.fixed_nodes = fixed_nodes;
    } else {
        let mut fixed_nodes: Vec<(usize, usize)> = if crate::layout::WASM_BODY4_FAST {
            match source.fixed_slots() {
                Some(fixed_slots) => fixed_slots.iter().copied()
                    .map(|index| (engine.depth_of(index), index))
                    .collect(),
                None => live_slots.iter().copied()
                    .filter(|index| engine.is_fixed(*index))
                    .map(|index| (engine.depth_of(index), index))
                    .collect(),
            }
        } else {
            live_slots.iter().copied()
                .filter(|index| engine.is_fixed(*index))
                .map(|index| (engine.depth_of(index), index))
                .collect()
        };
        fixed_nodes.sort_by_key(|(depth, index)| (*depth, *index));
        for (_, index) in fixed_nodes {
            if engine.is_display_none(index) || engine.has_display_none_ancestor(index) { continue; }
            let base = engine
                .nearest_transform_ancestor(index)
                .and_then(|ancestor| engine.padding_boxes[ancestor])
                .unwrap_or(viewport_base);
            let parent_font = engine.nodes.parent(index)
                .and_then(|parent| engine.effective_fonts[parent])
                .unwrap_or(16.0);
            engine.layout_absolute(index, base, parent_font);
        }
    }
    let cache_out = engine.cache.take();
    let out = engine.out;
    if crate::layout::WASM_BODY11_FAST {
        // WasmBody11 C5：只清本帧写过的槽位（touched 清单），不扫全 slot 表。
        for &index in &engine.padding_touched {
            engine.padding_boxes[index] = None;
            engine.effective_fonts[index] = None;
        }
        engine.padding_touched.clear();
        for &index in &engine.oof_touched {
            if let Some(slot) = engine.out_of_flow_cache_fast.get_mut(index) { *slot = 0; }
        }
        engine.oof_touched.clear();
        let LinesOf { map: _, mut slots, mut touched, count: _ } = engine.lines_of;
        for &index in &touched {
            slots[index] = None;
        }
        touched.clear();
        scratch.padding_boxes = engine.padding_boxes;
        scratch.effective_fonts = engine.effective_fonts;
        scratch.padding_touched = engine.padding_touched;
        scratch.out = Vec::new();
        // out_touched 留给 put_out 消费本帧 out 缓冲时清除对应槽位。
        scratch.out_touched = engine.out_touched;
        scratch.lines_of_slots = slots;
        scratch.lines_of_touched = touched;
        scratch.out_of_flow_cache_fast = engine.out_of_flow_cache_fast;
        scratch.oof_touched = engine.oof_touched;
        scratch.cache_store_stack = engine.cache_store_stack;
        scratch.template_preorder_scratch = engine.template_preorder_scratch;
        scratch.min_content_width_cache = engine.min_content_width_cache.into_inner();
        scratch.intrinsic_width_cache = engine.intrinsic_width_cache.into_inner();
        scratch.width_dirty_epochs = engine.width_dirty_epochs;
        if let Some(mut cache_out) = cache_out {
            cache_out.engine_scratch = scratch;
            (out, Some(cache_out))
        } else {
            (out, None)
        }
    } else {
        (out, cache_out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wasm_body11_width_cache_epoch_reuse_and_reset() {
        let mut cache = WidthCache::default();
        cache.prepare_fast(true);
        assert_eq!(cache.entries.len(), WIDTH_CACHE_SLOTS_FAST);
        let cw = 390.0f32.to_bits();
        let font = 16.0f32.to_bits();
        cache.put(7, cw, font, 0, 1234);
        assert_eq!(cache.get(7, cw, font, 0), Some(1234));
        assert_eq!(cache.get(7, 391.0f32.to_bits(), font, 0), None);
        assert_eq!(cache.get(7, cw, font, 1), None, "epoch 变化使旧条目失效");
        cache.prepare_fast(false);
        assert_eq!(cache.get(7, cw, font, 0), Some(1234), "未 reset 保留跨帧条目");
        cache.prepare_fast(true);
        assert_eq!(cache.get(7, cw, font, 0), None);
        let mut baseline = WidthCache::new_baseline();
        baseline.put(3, 1, 2, 0, 99);
        assert_eq!(baseline.entries.len(), WIDTH_CACHE_SLOTS);
        assert_eq!(baseline.get(3, 1, 2, 0), Some(99));
        assert_eq!(baseline.get(3, 1, 2, 1), None);
    }

    #[test]
    fn wasm_body11_engine_scratch_lazy_clear_and_out_recycle() {
        let mut scratch = EngineScratch::default();
        scratch.prepare(4);
        assert_eq!(scratch.padding_boxes.len(), 4);
        assert_eq!(scratch.effective_fonts.len(), 4);
        assert_eq!(scratch.out.len(), 4);
        assert_eq!(scratch.lines_of_slots.len(), 4);
        assert_eq!(scratch.out_of_flow_cache_fast.len(), 4);
        assert_eq!(scratch.width_dirty_epochs.len(), 4);
        assert!(scratch.padding_boxes.iter().all(|slot| slot.is_none()));
        assert!(scratch.out.iter().all(|slot| slot.is_none()));
        assert!(scratch.out_of_flow_cache_fast.iter().all(|&value| value == 0));
        // 模拟帧末按 touched 清零（与 run_engine 的清理路径同构）
        scratch.padding_boxes[1] = Some([1.0; 4]);
        scratch.effective_fonts[1] = Some(16.0);
        scratch.padding_touched.push(1);
        scratch.out_of_flow_cache_fast[2] = 2;
        scratch.oof_touched.push(2);
        scratch.lines_of_slots[3] = Some(Vec::new());
        scratch.lines_of_touched.push(3);
        for &index in &scratch.padding_touched {
            scratch.padding_boxes[index] = None;
            scratch.effective_fonts[index] = None;
        }
        for &index in &scratch.oof_touched {
            scratch.out_of_flow_cache_fast[index] = 0;
        }
        for &index in &scratch.lines_of_touched {
            scratch.lines_of_slots[index] = None;
        }
        scratch.padding_touched.clear();
        scratch.oof_touched.clear();
        scratch.lines_of_touched.clear();
        assert!(scratch.padding_boxes.iter().all(|slot| slot.is_none()));
        assert!(scratch.effective_fonts.iter().all(|slot| slot.is_none()));
        assert!(scratch.out_of_flow_cache_fast.iter().all(|&value| value == 0));
        assert!(scratch.lines_of_slots.iter().all(|slot| slot.is_none()));
        // out 缓冲归还只清 out_touched 槽并保留容量
        scratch.out_touched = vec![0, 1];
        let out = vec![
            Some(BoxRecord { rect: [0.0; 4], content: [0.0; 4], lines: Vec::new() }),
            Some(BoxRecord { rect: [1.0; 4], content: [2.0; 4], lines: Vec::new() }),
            None,
            None,
        ];
        scratch.put_out(out);
        assert!(scratch.out.iter().all(|slot| slot.is_none()));
        assert_eq!(scratch.out.len(), 4);
        assert!(scratch.out_touched.is_empty());
        let cap = scratch.out.capacity();
        scratch.prepare(4);
        assert!(scratch.out.capacity() >= cap);
        assert!(scratch.out.iter().all(|slot| slot.is_none()));
    }

    #[test]
    fn wasm_body11_lines_of_touched_tracks_none_to_some() {
        let mut lines = LinesOf {
            map: HashMap::new(),
            slots: vec![None, None, None],
            touched: Vec::new(),
            count: 0,
        };
        lines.insert(1, vec![LineBox { start: 0, end: 1, x: 0.0, width: 1.0, baseline: 2.0 }]);
        lines.append(2, Vec::new());
        lines.insert(1, Vec::new());
        lines.append(2, vec![LineBox::default()]);
        assert_eq!(lines.count, 2);
        assert_eq!(lines.touched, vec![1, 2], "同槽位重复写只登记一次");
        lines.remove(2);
        assert_eq!(lines.count, 1);
        for &index in &lines.touched {
            lines.slots[index] = None;
        }
        lines.touched.clear();
        assert!(lines.slots.iter().all(|slot| slot.is_none()));
    }
}
