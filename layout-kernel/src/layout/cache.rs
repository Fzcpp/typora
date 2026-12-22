use super::*;
use std::collections::{HashMap, HashSet};

/// WasmBody10：LayoutCache 分配复用与 cache_store/lookup 瘦身（独立编译期回退开关）。
/// 默认 true：复用跨帧 scratch/快照缓冲、扁平化行存储、cache_lookup 单次查表命中与命中早退。
/// 置 false 重建恢复 9912cda 基线分配与查找路径；wire/输出帧/stats 与硬计数须逐字节一致。
/// 本开关只作用于布局缓存内部，与 WASM_BODY9_FAST / WASM_BODY9_INSERT_FAST 无耦合。
pub(crate) const WASM_BODY10_FAST: bool = true;

/// WasmBody10：跨帧复用缓冲池上限（只保留小输出行缓冲；大子树快照按帧分配及时释放，
/// 避免保留大块线性内存抬高后续分配/增长成本）。
const MAX_POOLED_LINEBOX_BUFS: usize = 32;
const MAX_POOLED_LINEBOX_CAP: usize = 128;

/// W1：判定“小 dirty 增量帧”的脏槽上限。捕获帧 idle=3、timer/elixir=6；
/// 首个 D1 明确正向的捕获帧 dirty=30（deck=333、battle=73），故 16 可稳定分隔。
const MEASURE_ABS_SKIP_SMALL_DIRTY_LIMIT: usize = 16;

/// W1 按帧策略纯函数（可单测）：`mode` 为 `MEASURE_ABS_SKIP_MODE`，
/// `has_old_variants` 表示筛选掉 dirty 槽后仍存在可复用旧缓存变体。
/// 返回 true 表示本帧 measure pass 启用 D1 跳过；false 表示恢复 pre-D1 测量缓存。
pub(super) fn measure_abs_skip_for_frame(mode: u8, dirty_len: usize, has_old_variants: bool) -> bool {
    match mode {
        0 => false,
        1 => true,
        _ => !(dirty_len > 0
            && dirty_len <= MEASURE_ABS_SKIP_SMALL_DIRTY_LIMIT
            && has_old_variants),
    }
}

use crate::v2_template::{
    self, build_constraint_key, canonicalize_subtree, collect_preorder, CanonicalStructure, TemplateEntry,
    TemplateLine, TemplateNode, TemplateRootMeta,
};
use std::rc::Rc;

/// 同一缓存槽位保留的 CallKey 变体上限：trial/forced 布局键与终态键共存，避免互相覆盖。
const VARIANT_CAP: usize = 8;
/// dirty 槽位的子树超过该节点数时跳过普通缓存快照（根级脏祖先每帧整树复制代价高、复用低）。
const DIRTY_STORE_NODE_LIMIT: usize = 256;

fn bits(value: f32) -> u32 { value.to_bits() }

/// 子树缓存的精确输入键：layout_box 的上下文参数逐 bit 入键；绝对 border_x/border_y
/// 不再入键：所有几何按根内容原点存相对值，命中时统一平移恢复（与模板键同源）。
#[derive(Clone, PartialEq, Eq)]
pub(super) struct CallKey {
    absolute: bool,
    border_x: u32,
    border_y: u32,
    containing_width: u32,
    containing_height: u32,
    font: u32,
    base: Option<[u32; 4]>,
    forced: Option<(u32, Option<u32>)>,
    floats: Vec<[u32; 5]>,
}

impl CallKey {
    #[allow(clippy::too_many_arguments)]
    fn new(
        relative: bool,
        border_x: f32, border_y: f32,
        containing_width: f32, containing_height: f32,
        font: f32, base: Option<[f32; 4]>,
        forced: Forced, floats: &[block::FloatBox],
        origin_x: f32, origin_y: f32,
    ) -> Self {
        CallKey {
            absolute: !relative,
            border_x: if relative { 0 } else { bits(border_x) },
            border_y: if relative { 0 } else { bits(border_y) },
            containing_width: bits(containing_width),
            containing_height: bits(containing_height),
            font: bits(font),
            base: if relative {
                None
            } else {
                base.map(|b| [bits(b[0]), bits(b[1]), bits(b[2]), bits(b[3])])
            },
            forced: forced.map(|(w, h)| (bits(w), h.map(bits))),
            floats: floats.iter().map(|item| {
                if relative {
                    let (side, x, top, bottom, width) = item.template_parts();
                    [side as u32, bits(top - origin_y), bits(bottom - origin_y), bits(x - origin_x), bits(width)]
                } else {
                    item.cache_bits()
                }
            }).collect(),
        }
    }
}

// WasmBody11 C3：LineBox 是纯值类型（usize/f32），标记 Copy 后扁平行快照可整段 memcpy（不改字段布局/ABI）。
impl Copy for LineBox {}

/// WasmBody10：行范围存入 CachedSubtree.lines 扁平数组，避免每节点小 Vec 分配/释放。
#[derive(Clone)]
struct CachedNode {
    index: usize,
    rect_rel: [f32; 4],
    content_rel: [f32; 4],
    padding_rel: [f32; 4],
    out_start: u32,
    out_end: u32,
    map_start: u32,
    map_end: u32,
    has_out: bool,
    has_lines_map: bool,
    has_padding: bool,
    effective_font: Option<f32>,
    /// WasmBody8：极少出现的 subgrid 起源改为稀疏 Box 存储。
    subgrid_origin: Option<Box<(usize, usize, usize, usize)>>,
}

impl CachedSubtree {
    /// 本帧内新写入的条目暂存绝对坐标（同原点复用可逐 bit 还原），帧末转回相对坐标供后续帧平移恢复。
    fn convert_fresh_to_relative(&mut self) {
        let ox = self.origin_abs_x;
        let oy = self.origin_abs_y;
        let CachedSubtree { nodes, lines, laid_rect_rel, laid_content_rel, fresh_laid, .. } = self;
        for node in nodes.iter_mut() {
            if node.has_out {
                node.rect_rel[0] -= ox; node.rect_rel[1] -= oy;
                node.content_rel[0] -= ox; node.content_rel[1] -= oy;
                for line in &mut lines[node.out_start as usize..node.out_end as usize] {
                    line.x -= ox; line.baseline -= oy;
                }
            }
            if node.has_lines_map {
                for line in &mut lines[node.map_start as usize..node.map_end as usize] {
                    line.x -= ox; line.baseline -= oy;
                }
            }
            if node.has_padding {
                node.padding_rel[0] -= ox; node.padding_rel[1] -= oy;
            }
        }
        laid_rect_rel[0] -= ox; laid_rect_rel[1] -= oy;
        laid_content_rel[0] -= ox; laid_content_rel[1] -= oy;
        *fresh_laid = None;
    }
}

/// 一个缓存边界（BFC/flex/grid item/绝对定位盒）的整棵相对坐标快照。
/// 键不含绝对原点；命中时按 `border + origin_rel` 平移恢复，与全量重排 bit 等价。
#[derive(Clone)]
pub struct CachedSubtree {
    key: CallKey,
    absolute: bool,
    origin_abs_x: f32,
    origin_abs_y: f32,
    origin_rel_x: f32,
    origin_rel_y: f32,
    /// R1：上一次恢复时的平移目标（内容原点）。目标不变且键相等时整棵子树几何与上帧逐 bit 相同，
    /// 恢复无需把所有节点标 touched（避免 parent 重排把全部干净缓存边界变成输出候选）。
    last_target_x: f32,
    last_target_y: f32,
    laid_rect_rel: [f32; 4],
    laid_content_rel: [f32; 4],
    bottom_margin: f32,
    /// 本帧内刚写入时的原始绝对 Laid：同目标复用时直接返回，避免相对坐标往返的 1 ulp 误差。
    fresh_laid: Option<Laid>,
    /// W1：measure pass 跳过 out-of-flow 后写入的局部快照（仅含常规流几何）；
    /// 最终 pass 命中时复用相对盒、补排 abs 子树并回写完整快照。
    incomplete_out_of_flow: bool,
    nodes: Vec<CachedNode>,
    /// WasmBody11：所有节点的 out_lines / lines_map 连续存放为 LineBox（范围见 CachedNode）。
    lines: Vec<LineBox>,
}

/// Step2c 模板运行模式（每帧由 v2 produce_output 注入；v1/oracle 默认 Off）。
#[derive(Clone, Debug)]
pub(crate) enum TemplateMode {
    Off,
    Live,
    Warm(HashMap<usize, u32>),
}

#[derive(Clone)]
struct PendingTemplate {
    template_id: u32,
    structure: Vec<u8>,
    constraint: Vec<u8>,
    digest: u64,
    max_metrics_rev: u32,
    origin_rel_x: f32,
    origin_rel_y: f32,
    /// W2：结构快指纹，随模板条目一起写入索引。
    quick_key: u64,
}

/// 帧内模板规范结构备忘项：W2 区分“规范成功”“资格失败”“快指纹确定 miss”。
#[derive(Clone)]
enum CanonCacheEntry {
    Ready(Rc<CanonicalStructure>),
    Unusable,
    FastReject,
}

/// live 模板探测准备结果（W2）。
enum LiveProbePrep {
    Ready(Rc<CanonicalStructure>),
    Unusable,
    FastReject,
}

/// WasmBody10：跨帧缓存的纯缓冲池（不携带语义状态；仅在 WASM_BODY10_FAST 下使用）。
/// 只保留帧内簿记缓冲与小型输出行缓冲；子树快照缓冲不跨帧保留，避免抬高线性内存水位。
#[derive(Clone, Default)]
pub(crate) struct CacheScratch {
    touched: Vec<usize>,
    fresh_slots: Vec<usize>,
    canon_cache: HashMap<usize, CanonCacheEntry>,
    linebox_bufs: Vec<Vec<LineBox>>,
    /// WasmBody11 C5：Engine 每帧固定缓冲跨帧复用（随 LayoutCache 往返，独立于 W10 开关）。
    engine_scratch: EngineScratch,
}

impl CacheScratch {
    /// 归还 produce_output 消费完的 touched 缓冲；容量留待下一帧复用。
    pub(crate) fn put_touched(&mut self, mut buf: Vec<usize>) {
        buf.clear();
        self.touched = buf;
    }

    /// 回收输出层行盒缓冲（来自上一帧 out_boxes），按容量上限保留复用。
    pub(crate) fn recycle_output_lines(&mut self, mut buf: Vec<LineBox>) {
        if buf.capacity() == 0 || buf.capacity() > MAX_POOLED_LINEBOX_CAP { return; }
        if self.linebox_bufs.len() >= MAX_POOLED_LINEBOX_BUFS { return; }
        buf.clear();
        self.linebox_bufs.push(buf);
    }

    /// WasmBody11 C5：归还本帧输出槽位缓冲（清为 None）供下一帧 Engine 复用。
    pub(crate) fn put_engine_out(&mut self, out: Vec<Option<BoxRecord>>) {
        if crate::layout::WASM_BODY11_FAST {
            self.engine_scratch.put_out(out);
        }
    }
}

/// 每帧交给内核的失效集合 + 跨帧复用的子树缓存（键 = 稳定 slot 下标）。
pub struct LayoutCache {
    pub(super) dirty: HashSet<usize>,
    touched: HashSet<usize>,
    touched_vec: Vec<usize>,
    entries: HashMap<usize, Vec<CachedSubtree>>,
    /// 帧内模板规范结构备忘：同一帧内树/样式/文本不变，同槽位只规范一次。
    canon_cache: HashMap<usize, CanonCacheEntry>,
    /// WasmBody4：本帧写入过的 fresh 变体槽位，into_parts 只转换这些槽位而不是扫全表。
    fresh_slots: Vec<usize>,
    /// WasmBody10：帧内可复用的输出行缓冲（仅 WASM_BODY10_FAST 下从 CacheScratch 移入）。
    reuse_linebox_bufs: Vec<Vec<LineBox>>,
    hits: u32,
    misses: u32,
    reflow_nodes: u32,
    template_mode: TemplateMode,
    template_disable: bool,
    /// W1：本帧 measure pass 是否启用 D1 out-of-flow 跳过。
    measure_abs_skip: bool,
    /// WasmBody11 C5：跨帧 Engine scratch（仅 WASM_BODY11_FAST 下在 new/into_parts 往返）。
    pub(super) engine_scratch: EngineScratch,
}

impl LayoutCache {
    pub fn new(dirty: HashSet<usize>, entries: HashMap<usize, Vec<CachedSubtree>>) -> Self {
        Self::new_with_scratch(dirty, entries, CacheScratch::default())
    }

    /// WasmBody10：从会话级 CacheScratch 接管帧内簿记缓冲与输出行缓冲池。
    pub(crate) fn new_with_scratch(
        dirty: HashSet<usize>,
        mut entries: HashMap<usize, Vec<CachedSubtree>>,
        scratch: CacheScratch,
    ) -> Self {
        // 脏槽位的旧变体全部作废；本帧重新布局写入的新变体可直接参与普通命中。
        if crate::layout::WASM_BODY4_FAST {
            if dirty.len() * 2 < entries.len() {
                for slot in dirty.iter() { entries.remove(slot); }
            } else {
                entries.retain(|slot, _| !dirty.contains(slot));
            }
            // 帧间 entries 由 into_parts 交还，fresh_laid 已在上一帧全部转换并清空；
            // 此处不再全表扫描清零（真值仅 cache_store 本帧新建变体持有）。
        } else {
            entries.retain(|slot, _| !dirty.contains(slot));
            for variants in entries.values_mut() {
                for entry in variants { entry.fresh_laid = None; }
            }
        }
        // WasmBody8：entries 交还链路不会残留空变体列表，快路径直接判表非空避免稳态全表扫描。
        let has_old_variants = if crate::layout::WASM_BODY8_FAST {
            !entries.is_empty()
        } else {
            entries.values().any(|variants| !variants.is_empty())
        };
        let touched_capacity = if crate::layout::WASM_BODY2_FAST { dirty.len().max(8) } else { 0 };
        let measure_abs_skip = measure_abs_skip_for_frame(
            MEASURE_ABS_SKIP_MODE,
            dirty.len(),
            has_old_variants,
        );
        if !WASM_BODY10_FAST {
            return Self {
                dirty,
                touched: if crate::layout::WASM_BODY2_FAST && !crate::layout::WASM_BODY7_FAST { HashSet::with_capacity(touched_capacity) } else { HashSet::new() },
                touched_vec: if crate::layout::WASM_BODY7_FAST { Vec::with_capacity(touched_capacity.max(64)) } else { Vec::new() },
                entries, canon_cache: HashMap::new(), fresh_slots: Vec::new(),
                reuse_linebox_bufs: Vec::new(),
                hits: 0, misses: 0,
                reflow_nodes: 0, template_mode: TemplateMode::Off, template_disable: false,
                measure_abs_skip,
                engine_scratch: scratch.engine_scratch,
            };
        }
        let CacheScratch { mut touched, mut fresh_slots, mut canon_cache, linebox_bufs, engine_scratch } = scratch;
        touched.clear();
        if crate::layout::WASM_BODY7_FAST {
            let needed = touched_capacity.max(64);
            if touched.capacity() < needed { touched.reserve(needed); }
        }
        fresh_slots.clear();
        canon_cache.clear();
        Self {
            dirty,
            touched: if crate::layout::WASM_BODY2_FAST && !crate::layout::WASM_BODY7_FAST { HashSet::with_capacity(touched_capacity) } else { HashSet::new() },
            touched_vec: if crate::layout::WASM_BODY7_FAST { touched } else { Vec::new() },
            entries, canon_cache, fresh_slots,
            reuse_linebox_bufs: linebox_bufs,
            hits: 0, misses: 0,
            reflow_nodes: 0, template_mode: TemplateMode::Off, template_disable: false,
            measure_abs_skip,
            engine_scratch,
        }
    }

    pub(crate) fn measure_abs_skip(&self) -> bool { self.measure_abs_skip }

    pub(crate) fn configure_template(&mut self, mode: TemplateMode, disable: bool) {
        self.template_mode = mode;
        self.template_disable = disable;
    }

    pub(super) fn mark_touched(&mut self, index: usize) {
        if crate::layout::WASM_BODY7_FAST {
            self.touched_vec.push(index);
        } else {
            self.touched.insert(index);
        }
    }

    fn take_linebox_buf(&mut self, min_cap: usize) -> Vec<LineBox> {
        if let Some(pos) = self.reuse_linebox_bufs.iter().position(|buf| buf.capacity() >= min_cap) {
            let mut buf = self.reuse_linebox_bufs.swap_remove(pos);
            buf.clear();
            return buf;
        }
        if let Some(mut buf) = self.reuse_linebox_bufs.pop() {
            buf.clear();
            if buf.capacity() < min_cap { buf.reserve(min_cap); }
            return buf;
        }
        Vec::with_capacity(min_cap)
    }

    pub(crate) fn into_parts(
        self,
    ) -> (HashMap<usize, Vec<CachedSubtree>>, u32, u32, u32, Vec<usize>, HashSet<usize>) {
        let (entries, hits, misses, reflow_nodes, touched, dirty, _scratch) = self.into_parts_with_scratch();
        (entries, hits, misses, reflow_nodes, touched, dirty)
    }

    /// WasmBody10：交还 entries/dirty 的同时把跨帧可复用缓冲装回 CacheScratch。
    pub(crate) fn into_parts_with_scratch(
        mut self,
    ) -> (HashMap<usize, Vec<CachedSubtree>>, u32, u32, u32, Vec<usize>, HashSet<usize>, CacheScratch) {
        if !WASM_BODY10_FAST {
            if crate::layout::WASM_BODY4_FAST {
                let fresh_slots = std::mem::take(&mut self.fresh_slots);
                if crate::layout::WASM_BODY5_FAST && fresh_slots.len() * 2 >= self.entries.len() {
                    for variants in self.entries.values_mut() {
                        for entry in variants.iter_mut() {
                            if entry.fresh_laid.is_some() {
                                entry.convert_fresh_to_relative();
                            }
                        }
                    }
                } else {
                    for slot in fresh_slots {
                        if let Some(variants) = self.entries.get_mut(&slot) {
                            for entry in variants.iter_mut() {
                                if entry.fresh_laid.is_some() {
                                    entry.convert_fresh_to_relative();
                                }
                            }
                        }
                    }
                }
            } else {
                for variants in self.entries.values_mut() {
                    for entry in variants.iter_mut() {
                        if entry.fresh_laid.is_some() {
                            entry.convert_fresh_to_relative();
                        }
                    }
                }
            }
            let touched = if crate::layout::WASM_BODY7_FAST {
                std::mem::take(&mut self.touched_vec)
            } else {
                std::mem::take(&mut self.touched).into_iter().collect()
            };
            let scratch = CacheScratch {
                engine_scratch: std::mem::take(&mut self.engine_scratch),
                ..CacheScratch::default()
            };
            return (self.entries, self.hits, self.misses, self.reflow_nodes, touched, self.dirty, scratch);
        }
        if crate::layout::WASM_BODY4_FAST {
            let convert_all = crate::layout::WASM_BODY5_FAST
                && self.fresh_slots.len() * 2 >= self.entries.len();
            if convert_all {
                for variants in self.entries.values_mut() {
                    for entry in variants.iter_mut() {
                        if entry.fresh_laid.is_some() {
                            entry.convert_fresh_to_relative();
                        }
                    }
                }
            } else {
                for pos in 0..self.fresh_slots.len() {
                    let slot = self.fresh_slots[pos];
                    if let Some(variants) = self.entries.get_mut(&slot) {
                        for entry in variants.iter_mut() {
                            if entry.fresh_laid.is_some() {
                                entry.convert_fresh_to_relative();
                            }
                        }
                    }
                }
            }
        } else {
            for variants in self.entries.values_mut() {
                for entry in variants.iter_mut() {
                    if entry.fresh_laid.is_some() {
                        entry.convert_fresh_to_relative();
                    }
                }
            }
        }
        // W3：把本帧 dirty 集合一并交还调用方（用于构建输出候选后 clear 回填复用容量）。
        let touched = if crate::layout::WASM_BODY7_FAST {
            std::mem::take(&mut self.touched_vec)
        } else {
            std::mem::take(&mut self.touched).into_iter().collect()
        };
        self.fresh_slots.clear();
        self.canon_cache.clear();
        let scratch = CacheScratch {
            touched: Vec::new(),
            fresh_slots: std::mem::take(&mut self.fresh_slots),
            canon_cache: std::mem::take(&mut self.canon_cache),
            linebox_bufs: std::mem::take(&mut self.reuse_linebox_bufs),
            engine_scratch: std::mem::take(&mut self.engine_scratch),
        };
        (self.entries, self.hits, self.misses, self.reflow_nodes, touched, self.dirty, scratch)
    }

    pub fn entry_count(&self) -> usize { self.entries.len() }

    /// 取出同槽位中键完全匹配的最新变体（命中后由调用方放回 MRU 尾）。
    fn take_variant(&mut self, index: usize, key: &CallKey) -> Option<CachedSubtree> {
        let list = self.entries.get_mut(&index)?;
        let pos = list.iter().rposition(|entry| entry.key == *key)?;
        Some(list.remove(pos))
    }

    #[inline]
    fn track_fresh(&mut self, index: usize, entry: &CachedSubtree) {
        if crate::layout::WASM_BODY4_FAST && entry.fresh_laid.is_some() {
            self.fresh_slots.push(index);
        }
    }

    /// 写入变体：同键替换并移到 MRU 尾，超上限淘汰最久未用变体。
    fn put_variant(&mut self, index: usize, entry: CachedSubtree) {
        self.track_fresh(index, &entry);
        let list = self.entries.entry(index).or_default();
        if let Some(pos) = list.iter().position(|item| item.key == entry.key) {
            list.remove(pos);
        }
        while list.len() >= VARIANT_CAP { list.remove(0); }
        list.push(entry);
    }

    /// 命中取出后放回 MRU 尾：同键变体已取出且取出后长度必小于上限，无需重复键扫描/插入表项。
    #[inline]
    fn put_variant_back(&mut self, index: usize, entry: CachedSubtree) {
        self.track_fresh(index, &entry);
        if let Some(list) = self.entries.get_mut(&index) {
            if list.len() < VARIANT_CAP {
                list.push(entry);
                return;
            }
        }
        self.put_variant(index, entry);
    }

    pub(super) fn note_reflow(&mut self) {
        self.reflow_nodes = self.reflow_nodes.saturating_add(1);
    }
}

/// W2：快拒路径的 constraint 可用性预检（无分配）；与 build_constraint_key 的失败条件同口径，
/// 使快拒时的 template_misses 计数与旧“构建 constraint 失败不计数”行为一致。
fn constraint_inputs_usable(
    containing_width: f32,
    containing_height: f32,
    forced: Forced,
    font: f32,
    floats: &[block::FloatBox],
    origin_x: f32,
    origin_y: f32,
) -> bool {
    if floats.len() > 64 { return false; }
    if !v2_template::constraint_scalars_usable(containing_width, containing_height, forced, font, 16.0) {
        return false;
    }
    floats.iter().all(|item| {
        let (_side, x, top, bottom, width) = item.template_parts();
        v2_template::constraint_float_values_usable(x, top, bottom, width, origin_x, origin_y)
    })
}

pub(super) enum CacheLookup {
    Hit(Laid),
    Store(CacheTicket),
    None,
}

pub(super) struct CacheTicket {
    index: usize,
    key: CallKey,
    absolute: bool,
    origin_rel_x: f32,
    origin_rel_y: f32,
    template: Option<PendingTemplate>,
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {
    /// 相对坐标缓存只服务纯流式子树：含 absolute/fixed（依赖外部 base）的子树
    /// 仍用绝对键，避免平移恢复把外部锚定的绝对盒一起搬走。
    pub(super) fn subtree_has_out_of_flow(&mut self, index: usize) -> bool {
        if crate::layout::WASM_BODY2_FAST {
            let cached = self.out_of_flow_cache_fast.get(index).copied().unwrap_or(0);
            if cached != 0 { return cached == 2; }
            let found = if self.style_of(index).is_out_of_flow() {
                true
            } else {
                let mut any = false;
                for &kid in self.nodes.children(index) {
                    if self.subtree_has_out_of_flow(kid) {
                        any = true;
                        break;
                    }
                }
                any
            };
            self.set_out_of_flow_cache(index, if found { 2 } else { 1 });
            return found;
        }
        if let Some(cached) = self.out_of_flow_cache.get(&index) {
            return *cached;
        }
        if self.style_of(index).is_out_of_flow() {
            self.out_of_flow_cache.insert(index, true);
            return true;
        }
        let mut found = false;
        for &kid in self.nodes.children(index) {
            if self.subtree_has_out_of_flow(kid) {
                found = true;
                break;
            }
        }
        self.out_of_flow_cache.insert(index, found);
        found
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn cache_lookup(
        &mut self,
        index: usize,
        border_x: f32, border_y: f32,
        containing_width: f32, containing_height: f32,
        font: f32, base: Option<[f32; 4]>, forced: Forced,
        floats: &[block::FloatBox],
        origin_x: f32, origin_y: f32,
    ) -> CacheLookup {
        if self.cache.is_none() { return CacheLookup::None; }
        // subgrid/网格子项依赖父轨约束，第一版保守不缓存。
        if !self.grid_parents.is_empty() { return CacheLookup::None; }
        let relative = if crate::layout::WASM_BODY5_FAST {
            let style = self.style_of(index);
            if !self.is_bfc_root_with_style(index, style) { return CacheLookup::None; }
            if crate::layout::WASM_BODY2_FAST {
                let cached = self.out_of_flow_cache_fast.get(index).copied().unwrap_or(0);
                if cached != 0 {
                    cached == 1
                } else {
                    let found = if style.is_out_of_flow() {
                        true
                    } else {
                        let mut any = false;
                        for &kid in self.nodes.children(index) {
                            if self.subtree_has_out_of_flow(kid) { any = true; break; }
                        }
                        any
                    };
                    self.set_out_of_flow_cache(index, if found { 2 } else { 1 });
                    !found
                }
            } else {
                !self.subtree_has_out_of_flow(index)
            }
        } else {
            if !self.is_bfc_root(index) { return CacheLookup::None; }
            !self.subtree_has_out_of_flow(index)
        };
        let absolute = !relative;
        let origin_rel_x = origin_x - border_x;
        let origin_rel_y = origin_y - border_y;
        let key = CallKey::new(relative, border_x, border_y, containing_width, containing_height, font, base, forced, floats, origin_x, origin_y);

        let (is_live, is_warm, disabled, warm_mark) = match self.cache.as_ref() {
            Some(cache) => {
                let live = matches!(cache.template_mode, TemplateMode::Live);
                let warm = matches!(cache.template_mode, TemplateMode::Warm(_));
                let mark = match &cache.template_mode {
                    TemplateMode::Warm(marks) => marks.get(&index).copied(),
                    _ => None,
                };
                (live, warm, cache.template_disable, mark)
            }
            None => (false, false, false, None),
        };

        // 普通 LayoutCache 优先于模板查找：同 slot 允许多个 CallKey 变体共存（trial/forced 与终态键
        // 不再互相覆盖）；dirty 槽旧变体已在 LayoutCache::new 清空，本帧新写入的变体可立即复用。
        if WASM_BODY10_FAST {
            // WasmBody10：命中路径单次 HashMap 查表（取出与放回共用一次 entries 借用），
            // 新条目同原点直接逐 bit 还原；不完整测量快照交给补排路径。
            // 仅临时移出 entries 表；LayoutCache 本体保留在 self.cache，restore 内 mark_touched/行缓冲池仍可用。
            let mut entries = std::mem::take(&mut self.cache.as_mut().expect("cache checked above").entries);
            let mut fast_hit: Option<(Laid, Option<CachedSubtree>)> = None;
            let mut add_hit = false;
            if let Some(list) = entries.get_mut(&index) {
                if let Some(pos) = list.iter().rposition(|entry| entry.key == key) {
                    let mut entry = list.remove(pos);
                    if entry.fresh_laid.is_some() {
                        if entry.origin_abs_x.to_bits() == origin_x.to_bits()
                            && entry.origin_abs_y.to_bits() == origin_y.to_bits()
                        {
                            // 本帧新条目暂存绝对坐标：同原点复用直接逐 bit 还原（仍会重队 out 盒，防止被其他变体覆盖）。
                            let laid = self.restore_cached_with(&entry, 0.0, 0.0, false, false);
                            if entry.incomplete_out_of_flow && self.measure_depth == 0 {
                                fast_hit = Some((laid, Some(entry)));
                            } else {
                                list.push(entry);
                                add_hit = true;
                                fast_hit = Some((laid, None));
                            }
                        } else {
                            // 本帧新条目但布局原点不同：相对恢复可能 1 ulp 偏离重排，按 miss 重新布局保证 bit-exact。
                            list.push(entry);
                        }
                    } else {
                        let (target_x, target_y) = if entry.absolute {
                            (entry.origin_abs_x, entry.origin_abs_y)
                        } else {
                            (border_x + entry.origin_rel_x, border_y + entry.origin_rel_y)
                        };
                        let same_target = entry.last_target_x.to_bits() == target_x.to_bits()
                            && entry.last_target_y.to_bits() == target_y.to_bits();
                        let laid = self.restore_cached_with(&entry, target_x, target_y, true, !same_target);
                        entry.last_target_x = target_x;
                        entry.last_target_y = target_y;
                        if entry.incomplete_out_of_flow && self.measure_depth == 0 {
                            fast_hit = Some((laid, Some(entry)));
                        } else {
                            list.push(entry);
                            add_hit = true;
                            fast_hit = Some((laid, None));
                        }
                    }
                }
            }
            if add_hit {
                if let Some(cache) = self.cache.as_mut() {
                    cache.hits = cache.hits.saturating_add(1);
                }
            }
            if let Some(cache) = self.cache.as_mut() {
                cache.entries = entries;
            }
            if let Some((laid, pending)) = fast_hit {
                if let Some(entry) = pending {
                    self.complete_incomplete_entry(index, &entry, laid);
                }
                return CacheLookup::Hit(laid);
            }
        } else if let Some(mut entry) = self.cache.as_mut().and_then(|cache| cache.take_variant(index, &key)) {
            let (target_x, target_y) = if entry.absolute {
                (entry.origin_abs_x, entry.origin_abs_y)
            } else {
                (border_x + entry.origin_rel_x, border_y + entry.origin_rel_y)
            };
            let same_target = entry.last_target_x.to_bits() == target_x.to_bits()
                && entry.last_target_y.to_bits() == target_y.to_bits();
            if entry.fresh_laid.is_some() {
                if entry.origin_abs_x.to_bits() == origin_x.to_bits()
                    && entry.origin_abs_y.to_bits() == origin_y.to_bits()
                {
                    // 本帧新条目暂存绝对坐标：同原点复用直接逐 bit 还原（仍会重队 out 盒，防止被其他变体覆盖）。
                    let laid = self.restore_cached_with(&entry, 0.0, 0.0, false, false);
                    if entry.incomplete_out_of_flow && self.measure_depth == 0 {
                        self.complete_incomplete_entry(index, &entry, laid);
                    } else {
                        if let Some(cache) = self.cache.as_mut() {
                            cache.hits = cache.hits.saturating_add(1);
                            if crate::layout::WASM_BODY3_FAST { cache.put_variant_back(index, entry); } else { cache.put_variant(index, entry); }
                        }
                    }
                    return CacheLookup::Hit(laid);
                }
                // 本帧新条目但布局原点不同：相对恢复可能 1 ulp 偏离重排，按 miss 重新布局保证 bit-exact。
                if let Some(cache) = self.cache.as_mut() {
                    if crate::layout::WASM_BODY3_FAST { cache.put_variant_back(index, entry); } else { cache.put_variant(index, entry); }
                }
            } else {
                let laid = self.restore_cached_with(&entry, target_x, target_y, true, !same_target);
                entry.last_target_x = target_x;
                entry.last_target_y = target_y;
                if entry.incomplete_out_of_flow && self.measure_depth == 0 {
                    self.complete_incomplete_entry(index, &entry, laid);
                } else {
                    if let Some(cache) = self.cache.as_mut() {
                        cache.hits = cache.hits.saturating_add(1);
                        if crate::layout::WASM_BODY3_FAST { cache.put_variant_back(index, entry); } else { cache.put_variant(index, entry); }
                    }
                }
                return CacheLookup::Hit(laid);
            }
        }
        if let Some(cache) = self.cache.as_mut() {
            cache.misses = cache.misses.saturating_add(1);
        }

        let mut pending_template: Option<PendingTemplate> = None;
        // 子树含 absolute/fixed 时模板规范必失败（canonicalize_subtree 拒绝），直接跳过探测。
        if relative && is_live && !disabled && v2_template::has_entries() {
            match self.live_template_structure(index) {
                LiveProbePrep::FastReject => {
                    // W2：快指纹不在模板缓存中，确定性 miss，跳过完整 canonicalize/constraint/probe；
                    // 仅在旧路径能构建 constraint 时记一次 miss，保持 template_misses 口径一致。
                    if constraint_inputs_usable(containing_width, containing_height, forced, font, floats, origin_x, origin_y) {
                        v2_template::note_miss_only();
                    }
                }
                LiveProbePrep::Unusable => {}
                LiveProbePrep::Ready(canon) => {
                    let floats_parts: Vec<(u8, f32, f32, f32, f32)> = floats.iter().map(|item| item.template_parts()).collect();
                    if let Ok(constraint) = build_constraint_key(
                        containing_width, containing_height, forced, font, 16.0,
                        &floats_parts, origin_x, origin_y,
                        v2_template::current_viewport_gen(), canon.max_metrics_rev,
                    ) {
                        let digest = v2_template::digest_with_structure(canon.structure_digest, &constraint);
                        if let Some(entry) = v2_template::probe_live_parts(&canon.bytes, &constraint, digest) {
                            let target_x = border_x + entry.meta.origin_rel_x;
                            let target_y = border_y + entry.meta.origin_rel_y;
                            if crate::layout::WASM_BODY8_FAST {
                                // WasmBody8：模板命中恢复几何的同时直接构造普通缓存快照，
                                // 省掉 restore_template 后再由 cache_store 重扫子树/回读字段。
                                let mut indices = std::mem::take(&mut self.template_preorder_scratch);
                                self.fill_preorder(index, &mut indices);
                                if indices.len() == entry.nodes.len() {
                                    // 长度对齐才进入命中恢复；此处移动 key，避免命中路径克隆 CallKey.floats。
                                    let laid = self.restore_template_and_store(
                                        index, key, absolute, origin_rel_x, origin_rel_y,
                                        &indices, entry.as_ref(), target_x, target_y,
                                    );
                                    self.template_preorder_scratch = indices;
                                    return CacheLookup::Hit(laid);
                                }
                                self.template_preorder_scratch = indices;
                            } else {
                                let indices = collect_preorder(&self.nodes, index);
                                if let Some(laid) = self.restore_template(&indices, entry.as_ref(), target_x, target_y) {
                                    // 模板命中后写入普通 LayoutCache，后续帧直接普通相对缓存命中。
                                    let ticket = CacheTicket { index, key, absolute, origin_rel_x, origin_rel_y, template: None };
                                    self.cache_store(ticket, laid);
                                    return CacheLookup::Hit(laid);
                                }
                            }
                        }
                    }
                }
            }
        } else if relative && is_warm && !disabled {
            if let Some(template_id) = warm_mark {
                if let Some(canon) = self.canonical_structure(index) {
                    let floats_parts: Vec<(u8, f32, f32, f32, f32)> = floats.iter().map(|item| item.template_parts()).collect();
                    if let Ok(constraint) = build_constraint_key(
                        containing_width, containing_height, forced, font, 16.0,
                        &floats_parts, origin_x, origin_y,
                        v2_template::current_viewport_gen(), canon.max_metrics_rev,
                    ) {
                        let digest = v2_template::digest_with_structure(canon.structure_digest, &constraint);
                        pending_template = Some(PendingTemplate {
                            template_id,
                            structure: canon.bytes.clone(),
                            constraint,
                            digest,
                            max_metrics_rev: canon.max_metrics_rev,
                            origin_rel_x,
                            origin_rel_y,
                            quick_key: canon.quick_key,
                        });
                    }
                }
            }
        }

        if let Some(cache) = self.cache.as_mut() {
            cache.reflow_nodes = cache.reflow_nodes.saturating_add(1);
        }
        CacheLookup::Store(CacheTicket { index, key, absolute, origin_rel_x, origin_rel_y, template: pending_template })
    }

    /// 帧内模板规范结构备忘：同一帧内树/样式/文本不变，同槽位的规范字节、摘要与 max_metrics_rev 一致。
    fn canonical_structure(&mut self, index: usize) -> Option<Rc<CanonicalStructure>> {
        if let Some(cached) = self.cache.as_ref().and_then(|cache| cache.canon_cache.get(&index)) {
            return match cached {
                CanonCacheEntry::Ready(canon) => Some(canon.clone()),
                CanonCacheEntry::Unusable | CanonCacheEntry::FastReject => None,
            };
        }
        let computed = canonicalize_subtree(&self.nodes, self.styles, index).ok().map(Rc::new);
        let stored = match &computed {
            Some(canon) => CanonCacheEntry::Ready(canon.clone()),
            None => CanonCacheEntry::Unusable,
        };
        if let Some(cache) = self.cache.as_mut() {
            cache.canon_cache.insert(index, stored);
        }
        computed
    }

    /// W2：live 模板探测前置检查。先算轻量结构快指纹，若 TemplateCache 中不存在同快指纹候选
    /// 则缓存 FastReject（同帧后续探测直接确定 miss，不再 canonicalize/构建 constraint/探测）。
    /// 快指纹存在候选时再走完整 canonicalize，保持模板命中与精确逐字节比较语义不变。
    fn live_template_structure(&mut self, index: usize) -> LiveProbePrep {
        if let Some(cached) = self.cache.as_ref().and_then(|cache| cache.canon_cache.get(&index)) {
            return match cached {
                CanonCacheEntry::Ready(canon) => LiveProbePrep::Ready(canon.clone()),
                CanonCacheEntry::Unusable => LiveProbePrep::Unusable,
                CanonCacheEntry::FastReject => LiveProbePrep::FastReject,
            };
        }
        if v2_template::TEMPLATE_FAST_REJECT {
            match v2_template::fast_structure_key(&self.nodes, self.styles, index) {
                Ok(quick_key) => {
                    if !v2_template::has_structure_quick(quick_key) {
                        if let Some(cache) = self.cache.as_mut() {
                            cache.canon_cache.insert(index, CanonCacheEntry::FastReject);
                        }
                        return LiveProbePrep::FastReject;
                    }
                }
                Err(_) => {
                    if let Some(cache) = self.cache.as_mut() {
                        cache.canon_cache.insert(index, CanonCacheEntry::Unusable);
                    }
                    return LiveProbePrep::Unusable;
                }
            }
        }
        let computed = canonicalize_subtree(&self.nodes, self.styles, index).ok().map(Rc::new);
        let result = match &computed {
            Some(canon) => LiveProbePrep::Ready(canon.clone()),
            None => LiveProbePrep::Unusable,
        };
        let stored = match &computed {
            Some(canon) => CanonCacheEntry::Ready(canon.clone()),
            None => CanonCacheEntry::Unusable,
        };
        if let Some(cache) = self.cache.as_mut() {
            cache.canon_cache.insert(index, stored);
        }
        result
    }

    /// WasmBody10：输出行盒优先从缓存池取缓冲，避免每次命中恢复都分配 Vec<LineBox>。
    fn take_output_line_buf(&mut self, min_cap: usize) -> Vec<LineBox> {
        if WASM_BODY10_FAST {
            if let Some(cache) = self.cache.as_mut() {
                return cache.take_linebox_buf(min_cap);
            }
        }
        Vec::with_capacity(min_cap)
    }

    fn cached_lines_to_output(
        &mut self,
        source: &[LineBox],
        target_x: f32,
        target_y: f32,
        add: bool,
    ) -> Vec<LineBox> {
        if crate::layout::WASM_BODY3_FAST && source.is_empty() {
            return Vec::new();
        }
        let mut lines = self.take_output_line_buf(source.len());
        if add {
            lines.extend(source.iter().map(|line| LineBox {
                start: line.start,
                end: line.end,
                x: line.x + target_x,
                width: line.width,
                baseline: line.baseline + target_y,
            }));
        } else {
            // WasmBody11 C3：LineBox 为 Copy，本帧新条目原值写回整段拷贝。
            lines.extend_from_slice(source);
        }
        lines
    }

    /// add=true：按 target 平移恢复（相对坐标快照）；add=false：原值写回（本帧新条目的绝对坐标快照）。
    fn restore_cached_with(&mut self, entry: &CachedSubtree, target_x: f32, target_y: f32, add: bool, touch: bool) -> Laid {
        for node in &entry.nodes {
            let index = node.index;
            if touch { self.mark_touched(index); }
            if node.has_out {
                let rect = if add {
                    [node.rect_rel[0] + target_x, node.rect_rel[1] + target_y, node.rect_rel[2], node.rect_rel[3]]
                } else {
                    node.rect_rel
                };
                let content = if add {
                    [node.content_rel[0] + target_x, node.content_rel[1] + target_y, node.content_rel[2], node.content_rel[3]]
                } else {
                    node.content_rel
                };
                let source = &entry.lines[node.out_start as usize..node.out_end as usize];
                let lines = self.cached_lines_to_output(source, target_x, target_y, add);
                self.set_out(index, Some(BoxRecord { rect, content, lines }));
            } else {
                self.set_out(index, None);
            }
            if node.has_lines_map {
                let source = &entry.lines[node.map_start as usize..node.map_end as usize];
                let lines = self.cached_lines_to_output(source, target_x, target_y, add);
                self.lines_of.insert(index, lines);
            } else if !crate::layout::WASM_BODY2_FAST || !self.lines_of.is_empty() {
                self.lines_of.remove(index);
            }
            let padding = if node.has_padding {
                Some(if add {
                    [node.padding_rel[0] + target_x, node.padding_rel[1] + target_y, node.padding_rel[2], node.padding_rel[3]]
                } else {
                    node.padding_rel
                })
            } else {
                None
            };
            self.write_padding_font(index, padding, node.effective_font);
            match node.subgrid_origin.as_deref() {
                Some(origin) => { self.subgrid_origins.insert(index, *origin); }
                None => {
                    if !crate::layout::WASM_BODY2_FAST || !self.subgrid_origins.is_empty() {
                        self.subgrid_origins.remove(&index);
                    }
                }
            }
        }
        let (rect, content) = if add {
            (
                [entry.laid_rect_rel[0] + target_x, entry.laid_rect_rel[1] + target_y, entry.laid_rect_rel[2], entry.laid_rect_rel[3]],
                [entry.laid_content_rel[0] + target_x, entry.laid_content_rel[1] + target_y, entry.laid_content_rel[2], entry.laid_content_rel[3]],
            )
        } else {
            (entry.laid_rect_rel, entry.laid_content_rel)
        };
        Laid { rect, content, bottom_margin: entry.bottom_margin }
    }

    fn restore_template(&mut self, indices: &[usize], entry: &TemplateEntry, target_x: f32, target_y: f32) -> Option<Laid> {
        if indices.len() != entry.nodes.len() { return None; }
        for (position, index) in indices.iter().copied().enumerate() {
            self.mark_touched(index);
            let node = &entry.nodes[position];
            if node.has_out {
                let rect = [
                    node.rect_rel[0] + target_x,
                    node.rect_rel[1] + target_y,
                    node.rect_rel[2],
                    node.rect_rel[3],
                ];
                let content = [
                    node.content_rel[0] + target_x,
                    node.content_rel[1] + target_y,
                    node.content_rel[2],
                    node.content_rel[3],
                ];
                let lines: Vec<LineBox> = if crate::layout::WASM_BODY3_FAST && node.lines.is_empty() {
                    Vec::new()
                } else {
                    let mut lines = self.take_output_line_buf(node.lines.len());
                    lines.extend(node.lines.iter().map(|line| LineBox {
                        start: line.start as usize,
                        end: line.end as usize,
                        x: line.x_rel + target_x,
                        width: line.width,
                        baseline: line.baseline_rel + target_y,
                    }));
                    lines
                };
                self.set_out(index, Some(BoxRecord { rect, content, lines }));
                if !crate::layout::WASM_BODY2_FAST || !self.lines_of.is_empty() {
                    self.lines_of.remove(index);
                }
            } else {
                self.set_out(index, None);
                if !crate::layout::WASM_BODY2_FAST || !self.lines_of.is_empty() {
                    self.lines_of.remove(index);
                }
            }
            let padding = if node.has_padding {
                Some([
                    node.padding_rel[0] + target_x,
                    node.padding_rel[1] + target_y,
                    node.padding_rel[2],
                    node.padding_rel[3],
                ])
            } else {
                None
            };
            self.write_padding_font(index, padding, node.effective_font);
            if !crate::layout::WASM_BODY2_FAST || !self.subgrid_origins.is_empty() {
                self.subgrid_origins.remove(&index);
            }
        }
        let meta = &entry.meta;
        Some(Laid {
            rect: [
                meta.laid_rect_rel[0] + target_x,
                meta.laid_rect_rel[1] + target_y,
                meta.laid_rect_rel[2],
                meta.laid_rect_rel[3],
            ],
            content: [
                meta.laid_content_rel[0] + target_x,
                meta.laid_content_rel[1] + target_y,
                meta.laid_content_rel[2],
                meta.laid_content_rel[3],
            ],
            bottom_margin: meta.bottom_margin,
        })
    }

    /// WasmBody8：把模板子树前序下标写入复用缓冲（顺序与 collect_preorder 完全一致）。
    #[inline(never)]
    fn fill_preorder(&mut self, root: usize, out: &mut Vec<usize>) {
        out.clear();
        let mut stack = std::mem::take(&mut self.cache_store_stack);
        stack.clear();
        stack.push(root);
        while let Some(current) = stack.pop() {
            out.push(current);
            let kids = self.nodes.children(current);
            for kid in kids.iter().rev() { stack.push(*kid); }
        }
        stack.clear();
        self.cache_store_stack = stack;
    }

    /// WasmBody8：模板命中时一次前序遍历同时恢复几何并构造 LayoutCache 快照。
    /// 写入的 out/padding/effective_fonts 与 restore_template 逐 bit 一致，缓存快照与
    /// 原 restore_template + cache_store 的落盘值一致（仅内部 nodes 顺序改为前序）。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn restore_template_and_store(
        &mut self,
        root: usize,
        key: CallKey,
        absolute: bool,
        origin_rel_x: f32,
        origin_rel_y: f32,
        indices: &[usize],
        entry: &TemplateEntry,
        target_x: f32,
        target_y: f32,
    ) -> Laid {
        let dirty_slot = match self.cache.as_ref() {
            Some(cache) if !cache.dirty.is_empty() => cache.dirty.contains(&root),
            _ => false,
        };
        // WasmBody10：模板前序已给出节点数，节点缓冲按需一次分配；行存储扁平追加。
        let mut cached_nodes: Vec<CachedNode> = Vec::with_capacity(indices.len().max(8));
        let mut cached_lines: Vec<LineBox> = Vec::new();
        let mut too_large_dirty = false;
        for (position, node_index) in indices.iter().copied().enumerate() {
            self.mark_touched(node_index);
            let node = &entry.nodes[position];
            let mut has_out = false;
            let mut rect = [0.0f32; 4];
            let mut content = [0.0f32; 4];
            let out_start = cached_lines.len();
            if node.has_out {
                has_out = true;
                rect = [
                    node.rect_rel[0] + target_x,
                    node.rect_rel[1] + target_y,
                    node.rect_rel[2],
                    node.rect_rel[3],
                ];
                content = [
                    node.content_rel[0] + target_x,
                    node.content_rel[1] + target_y,
                    node.content_rel[2],
                    node.content_rel[3],
                ];
                let mut lines: Vec<LineBox> = if node.lines.is_empty() {
                    Vec::new()
                } else {
                    self.take_output_line_buf(node.lines.len())
                };
                if !node.lines.is_empty() {
                    cached_lines.reserve(node.lines.len());
                    for line in &node.lines {
                        let item = LineBox {
                            start: line.start as usize,
                            end: line.end as usize,
                            x: line.x_rel + target_x,
                            width: line.width,
                            baseline: line.baseline_rel + target_y,
                        };
                        lines.push(item);
                        cached_lines.push(item);
                    }
                }
                self.set_out(node_index, Some(BoxRecord { rect, content, lines }));
            } else {
                self.set_out(node_index, None);
            }
            if !crate::layout::WASM_BODY2_FAST || !self.lines_of.is_empty() {
                self.lines_of.remove(node_index);
            }
            let padding = if node.has_padding {
                Some([
                    node.padding_rel[0] + target_x,
                    node.padding_rel[1] + target_y,
                    node.padding_rel[2],
                    node.padding_rel[3],
                ])
            } else {
                None
            };
            self.write_padding_font(node_index, padding, node.effective_font);
            if !crate::layout::WASM_BODY2_FAST || !self.subgrid_origins.is_empty() {
                self.subgrid_origins.remove(&node_index);
            }
            if dirty_slot && cached_nodes.len() >= DIRTY_STORE_NODE_LIMIT {
                too_large_dirty = true;
            }
            if !too_large_dirty {
                let out_end = cached_lines.len();
                cached_nodes.push(CachedNode {
                    index: node_index,
                    rect_rel: rect,
                    content_rel: content,
                    padding_rel: padding.unwrap_or([0.0; 4]),
                    out_start: out_start as u32,
                    out_end: out_end as u32,
                    map_start: 0,
                    map_end: 0,
                    has_out,
                    has_lines_map: false,
                    has_padding: node.has_padding,
                    effective_font: node.effective_font,
                    subgrid_origin: None,
                });
            }
        }
        let meta = &entry.meta;
        let laid = Laid {
            rect: [
                meta.laid_rect_rel[0] + target_x,
                meta.laid_rect_rel[1] + target_y,
                meta.laid_rect_rel[2],
                meta.laid_rect_rel[3],
            ],
            content: [
                meta.laid_content_rel[0] + target_x,
                meta.laid_content_rel[1] + target_y,
                meta.laid_content_rel[2],
                meta.laid_content_rel[3],
            ],
            bottom_margin: meta.bottom_margin,
        };
        let (origin_x, origin_y) = match self.out.get(root).and_then(|item| item.as_ref()) {
            Some(record) => (record.content[0], record.content[1]),
            None => return laid,
        };
        let incomplete_out_of_flow = self.measure_depth > 0 && absolute;
        if !too_large_dirty {
            if let Some(cache) = self.cache.as_mut() {
                cache.put_variant(root, CachedSubtree {
                    key,
                    absolute,
                    origin_abs_x: origin_x,
                    origin_abs_y: origin_y,
                    origin_rel_x,
                    origin_rel_y,
                    last_target_x: origin_x,
                    last_target_y: origin_y,
                    laid_rect_rel: laid.rect,
                    laid_content_rel: laid.content,
                    bottom_margin: laid.bottom_margin,
                    fresh_laid: Some(laid),
                    incomplete_out_of_flow,
                    nodes: cached_nodes,
                    lines: cached_lines,
                });
            }
        }
        laid
    }

    fn capture_template(&mut self, root_index: usize, pending: PendingTemplate, laid: Laid) {
        let Some(root_record) = self.out.get(root_index).and_then(|entry| entry.as_ref()) else { return; };
        let origin_x = root_record.content[0];
        let origin_y = root_record.content[1];
        let indices = collect_preorder(&self.nodes, root_index);
        if indices.is_empty() || indices.len() > v2_template::TEMPLATE_MAX_NODES { return; }
        let mut nodes: Vec<TemplateNode> = Vec::with_capacity(indices.len());
        let mut line_count = 0u32;
        for index in indices {
            let mut has_out = false;
            let mut rect_rel = [0.0f32; 4];
            let mut content_rel = [0.0f32; 4];
            let mut lines: Vec<TemplateLine> = Vec::new();
            if let Some(record) = self.out.get(index).and_then(|entry| entry.as_ref()) {
                has_out = true;
                rect_rel = [
                    record.rect[0] - origin_x, record.rect[1] - origin_y,
                    record.rect[2], record.rect[3],
                ];
                content_rel = [
                    record.content[0] - origin_x, record.content[1] - origin_y,
                    record.content[2], record.content[3],
                ];
                lines = record.lines.iter().map(|line| TemplateLine {
                    start: line.start as u32,
                    end: line.end as u32,
                    x_rel: line.x - origin_x,
                    width: line.width,
                    baseline_rel: line.baseline - origin_y,
                }).collect();
                line_count = line_count.saturating_add(lines.len() as u32);
            }
            let padding = self.padding_boxes.get(index).copied().flatten();
            let padding_rel = match padding {
                Some(pad) => [pad[0] - origin_x, pad[1] - origin_y, pad[2], pad[3]],
                None => [0.0; 4],
            };
            nodes.push(TemplateNode {
                rect_rel,
                content_rel,
                has_padding: padding.is_some(),
                padding_rel,
                effective_font: self.effective_fonts.get(index).copied().flatten(),
                has_out,
                lines,
            });
        }
        let meta = TemplateRootMeta {
            origin_rel_x: pending.origin_rel_x,
            origin_rel_y: pending.origin_rel_y,
            laid_rect_rel: [
                laid.rect[0] - origin_x, laid.rect[1] - origin_y,
                laid.rect[2], laid.rect[3],
            ],
            laid_content_rel: [
                laid.content[0] - origin_x, laid.content[1] - origin_y,
                laid.content[2], laid.content[3],
            ],
            bottom_margin: laid.bottom_margin,
            node_count: nodes.len() as u32,
            line_count,
            max_metrics_rev: pending.max_metrics_rev,
        };
        let entry = TemplateEntry::new(
            pending.template_id, pending.digest, pending.structure, pending.constraint, nodes, meta, pending.quick_key,
        );
        v2_template::insert_entry(entry);
    }

    /// W1：补排局部测量快照在 measure pass 跳过的 abs 子树（fixed 仍由 run_engine 末尾统一布局）。
    fn supplement_out_of_flow(&mut self, root: usize, entry: &CachedSubtree) {
        let root_base = entry.key.base.map(|b| [
            f32::from_bits(b[0]), f32::from_bits(b[1]), f32::from_bits(b[2]), f32::from_bits(b[3]),
        ]);
        let root_font = f32::from_bits(entry.key.font);
        let mut stack: Vec<(usize, Option<[f32; 4]>, f32)> = vec![(root, root_base, root_font)];
        while let Some((node, base, inherited_font)) = stack.pop() {
            let Some(abs_base) = self.padding_boxes.get(node).copied().flatten() else { continue; };
            let font_size = self.effective_fonts.get(node).copied().flatten().unwrap_or(inherited_font);
            let positioned = self.is_positioned(node);
            let child_base = if positioned { Some(abs_base) } else { base };
            let base_for_abs = if positioned { abs_base } else { base.unwrap_or(abs_base) };
            for &kid in self.nodes.children(node) {
                if self.is_display_none(kid) { continue; }
                if self.is_out_of_flow(kid) {
                    if self.is_fixed(kid) { continue; }
                    self.layout_absolute(kid, base_for_abs, font_size);
                    continue;
                }
                stack.push((kid, child_base, font_size));
            }
        }
    }

    /// W1：最终 pass 命中局部测量快照后，复用已恢复的相对/常规流盒，只补排 abs，
    /// 并立即用完整结果替换同键变体，避免后续帧重复补排。
    fn complete_incomplete_entry(&mut self, index: usize, entry: &CachedSubtree, laid: Laid) {
        self.supplement_out_of_flow(index, entry);
        let key = entry.key.clone();
        let absolute = entry.absolute;
        let origin_rel_x = entry.origin_rel_x;
        let origin_rel_y = entry.origin_rel_y;
        self.cache_store(
            CacheTicket { index, key, absolute, origin_rel_x, origin_rel_y, template: None },
            laid,
        );
        if let Some(cache) = self.cache.as_mut() {
            cache.hits = cache.hits.saturating_add(1);
        }
    }

    pub(super) fn cache_store(&mut self, ticket: CacheTicket, laid: Laid) {
        if self.cache.is_none() { return; }
        let CacheTicket { index, key, absolute, origin_rel_x, origin_rel_y, template } = ticket;
        // 测量/探测态下含 out-of-flow 的子树跳过了 abs 子盒布局：
        // - mode=1（D1 回退）：保持旧行为，直接不写不完整快照；
        // - mode=2（W1 默认）：写入带 incomplete 标记的局部快照（只含常规流相对盒），
        //   最终 pass 命中时补排 abs 并回写完整变体；
        // - mode=0 不增加 measure_depth，不会进入此分支。
        // 相对子树不含 out-of-flow，measure 态行为不变。模板 warm/live 路径在真实调用中不会
        // 对 absolute 子树产生 template（live/warm 均要求 relative）。
        let incomplete_out_of_flow = if self.measure_depth > 0 && absolute {
            if MEASURE_ABS_SKIP_MODE == 1 { return; }
            true
        } else {
            false
        };
        let Some(root_record) = self.out.get(index).and_then(|entry| entry.as_ref()) else { return; };
        let origin_x = root_record.content[0];
        let origin_y = root_record.content[1];
        let dirty_slot = if crate::layout::WASM_BODY3_FAST {
            match self.cache.as_ref() {
                Some(cache) if !cache.dirty.is_empty() => cache.dirty.contains(&index),
                _ => false,
            }
        } else {
            self.cache.as_ref().map(|cache| cache.dirty.contains(&index)).unwrap_or(false)
        };
        let mut stack = if crate::layout::WASM_BODY3_FAST {
            let mut stack = std::mem::take(&mut self.cache_store_stack);
            stack.clear();
            stack.push(index);
            stack
        } else {
            vec![index]
        };
        let mut nodes: Vec<CachedNode>;
        let mut lines: Vec<LineBox>;
        let mut too_large_dirty = false;
        if crate::layout::WASM_BODY11_FAST {
            // WasmBody11 C3：保留计数预遍历（大子树一次分配；去掉会触发反复扩容，timer 实测显著变慢），
            // 但 dirty 槽计数超过上限即判定基线最终会丢弃：直接置 too_large_dirty 跳过第二遍节点/行构建，
            // 仅保留其后的 capture_template（无其他外部副作用），落盘节点/键与基线一致。
            let mut count = 0usize;
            while let Some(current) = stack.pop() {
                count += 1;
                if dirty_slot && count > DIRTY_STORE_NODE_LIMIT { break; }
                for &kid in self.nodes.children(current) { stack.push(kid); }
            }
            if dirty_slot && count > DIRTY_STORE_NODE_LIMIT {
                too_large_dirty = true;
                nodes = Vec::new();
                lines = Vec::new();
            } else {
                stack.clear();
                stack.push(index);
                let node_cap = count.next_power_of_two().max(8);
                nodes = Vec::with_capacity(node_cap);
                lines = if WASM_BODY10_FAST { Vec::with_capacity(count) } else { Vec::new() };
            }
        } else if crate::layout::WASM_BODY8_FAST {
            // WasmBody8：先数子树节点，按与基线相同的 2 的幂容量一次分配，避免大子树反复扩容搬移；
            // dirty 槽最多数到上限+1，超过则回退基线容量/遍历路径（仍按原语义构满上限后丢弃）。
            let mut count = 0usize;
            while let Some(current) = stack.pop() {
                count += 1;
                if dirty_slot && count > DIRTY_STORE_NODE_LIMIT { break; }
                for &kid in self.nodes.children(current) { stack.push(kid); }
            }
            stack.clear();
            stack.push(index);
            let node_cap = if dirty_slot && count > DIRTY_STORE_NODE_LIMIT {
                8
            } else {
                count.next_power_of_two().max(8)
            };
            nodes = Vec::with_capacity(node_cap);
            // WasmBody10：行存储为单条扁平缓冲，按节点数预留上限避免扩容；关闭开关恢复基线逐节点小 Vec。
            lines = if WASM_BODY10_FAST { Vec::with_capacity(count) } else { Vec::new() };
        } else {
            nodes = Vec::with_capacity(8);
            lines = if WASM_BODY10_FAST { Vec::with_capacity(8) } else { Vec::new() };
        }
        if !too_large_dirty {
        while let Some(current) = stack.pop() {
            if dirty_slot && nodes.len() >= DIRTY_STORE_NODE_LIMIT {
                too_large_dirty = true;
                break;
            }
            let out_start = lines.len();
            let mut node = CachedNode {
                index: current,
                rect_rel: [0.0; 4],
                content_rel: [0.0; 4],
                padding_rel: [0.0; 4],
                out_start: 0,
                out_end: 0,
                map_start: 0,
                map_end: 0,
                has_out: false,
                has_lines_map: false,
                has_padding: false,
                effective_font: self.effective_fonts[current],
                subgrid_origin: if self.subgrid_origins.is_empty() { None } else { self.subgrid_origins.get(&current).copied().map(Box::new) },
            };
            if let Some(record) = self.out[current].as_ref() {
                node.has_out = true;
                node.rect_rel = record.rect;
                node.content_rel = record.content;
                if !crate::layout::WASM_BODY5_FAST || !record.lines.is_empty() {
                    lines.extend(record.lines.iter().copied());
                }
            }
            node.out_start = out_start as u32;
            node.out_end = lines.len() as u32;
            let map_start = lines.len();
            if !self.lines_of.is_empty() {
                if let Some(node_lines) = self.lines_of.get(current) {
                    node.has_lines_map = true;
                    if !crate::layout::WASM_BODY5_FAST || !node_lines.is_empty() {
                        lines.extend(node_lines.iter().copied());
                    }
                }
            }
            node.map_start = map_start as u32;
            node.map_end = lines.len() as u32;
            if let Some(pad) = self.padding_boxes[current] {
                node.has_padding = true;
                node.padding_rel = pad;
            }
            nodes.push(node);
            for &kid in self.nodes.children(current) { stack.push(kid); }
        }
        }
        if crate::layout::WASM_BODY3_FAST {
            stack.clear();
            self.cache_store_stack = stack;
        }
        let laid_rect_rel = laid.rect;
        let laid_content_rel = laid.content;
        if !too_large_dirty {
            if let Some(cache) = self.cache.as_mut() {
                cache.put_variant(index, CachedSubtree {
                    key, absolute, origin_abs_x: origin_x, origin_abs_y: origin_y,
                    origin_rel_x, origin_rel_y,
                    last_target_x: origin_x, last_target_y: origin_y,
                    laid_rect_rel, laid_content_rel,
                    bottom_margin: laid.bottom_margin, fresh_laid: Some(laid),
                    incomplete_out_of_flow, nodes, lines,
                });
            }
        }
        if let Some(pending) = template {
            self.capture_template(index, pending, laid);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(id: u32) -> CallKey {
        CallKey {
            absolute: false,
            border_x: 0,
            border_y: 0,
            containing_width: id,
            containing_height: 0,
            font: 0,
            base: None,
            forced: None,
            floats: Vec::new(),
        }
    }

    fn entry(id: u32) -> CachedSubtree {
        CachedSubtree {
            key: key(id),
            absolute: false,
            origin_abs_x: 0.0,
            origin_abs_y: 0.0,
            origin_rel_x: 0.0,
            origin_rel_y: 0.0,
            last_target_x: 0.0,
            last_target_y: 0.0,
            laid_rect_rel: [0.0; 4],
            laid_content_rel: [0.0; 4],
            bottom_margin: 0.0,
            fresh_laid: None,
            incomplete_out_of_flow: false,
            nodes: Vec::new(),
            lines: Vec::new(),
        }
    }

    #[test]
    fn measure_abs_skip_mode_selects_frames() {
        // 0 = pre-D1 关闭；1 = 恢复 D1 无条件跳过。
        assert!(!measure_abs_skip_for_frame(0, 0, false));
        assert!(!measure_abs_skip_for_frame(0, 6, true));
        assert!(measure_abs_skip_for_frame(1, 0, false));
        assert!(measure_abs_skip_for_frame(1, 6, true));
        // 2 = W1 按帧：小 dirty + 旧变体 -> 恢复测量缓存；整屏/无旧变体/大 dirty -> D1。
        assert!(!measure_abs_skip_for_frame(2, 1, true));
        assert!(!measure_abs_skip_for_frame(2, 6, true));
        assert!(!measure_abs_skip_for_frame(2, MEASURE_ABS_SKIP_SMALL_DIRTY_LIMIT, true));
        assert!(measure_abs_skip_for_frame(2, 0, true));
        assert!(measure_abs_skip_for_frame(2, 6, false));
        assert!(measure_abs_skip_for_frame(2, MEASURE_ABS_SKIP_SMALL_DIRTY_LIMIT + 1, true));
    }

    #[test]
    fn new_uses_frame_policy_after_dirty_retain() {
        let mut entries = HashMap::new();
        entries.insert(2, vec![entry(20)]);
        let dirty: HashSet<usize> = [1usize].into_iter().collect();
        let cache = LayoutCache::new(dirty, entries);
        assert_eq!(
            cache.measure_abs_skip(),
            measure_abs_skip_for_frame(MEASURE_ABS_SKIP_MODE, 1, true),
            "小 dirty + clean 槽旧变体"
        );
        let dirty: HashSet<usize> = [2usize].into_iter().collect();
        let mut entries = HashMap::new();
        entries.insert(2, vec![entry(20)]);
        let cache = LayoutCache::new(dirty, entries);
        assert_eq!(
            cache.measure_abs_skip(),
            measure_abs_skip_for_frame(MEASURE_ABS_SKIP_MODE, 1, false),
            "dirty 槽旧变体被清空后视为无旧变体"
        );
    }

    #[test]
    fn variant_cache_reuses_matching_keys_and_evicts_oldest() {
        let mut cache = LayoutCache::new(HashSet::new(), HashMap::new());
        cache.put_variant(7, entry(1));
        cache.put_variant(7, entry(2));
        assert!(cache.take_variant(7, &key(99)).is_none());
        let hit = cache.take_variant(7, &key(1)).expect("matching variant");
        assert_eq!(hit.key.containing_width, 1);
        cache.put_variant(7, hit);
        cache.put_variant(7, entry(1));
        let list = cache.entries.get(&7).expect("variant list");
        assert_eq!(list.len(), 2, "同键替换不增加变体数");
        assert_eq!(list.last().map(|item| item.key.containing_width), Some(1), "命中/替换后位于 MRU 尾");
        for id in 3..=(VARIANT_CAP as u32 + 2) {
            cache.put_variant(7, entry(id));
        }
        let list = cache.entries.get(&7).expect("variant list");
        let newest = VARIANT_CAP as u32 + 2;
        assert_eq!(list.len(), VARIANT_CAP, "变体数上限");
        assert_eq!(list.last().map(|item| item.key.containing_width), Some(newest));
        assert!(list.iter().all(|item| item.key.containing_width > 1), "最久未用变体被淘汰");
        assert!(cache.take_variant(7, &key(newest)).is_some());
        assert!(cache.take_variant(7, &key(1)).is_none(), "被淘汰变体不再命中");
    }

    #[test]
    fn variant_cache_put_back_preserves_mru_tail_and_cap() {
        let mut cache = LayoutCache::new(HashSet::new(), HashMap::new());
        cache.put_variant(3, entry(1));
        cache.put_variant(3, entry(2));
        let taken = cache.take_variant(3, &key(1)).expect("matching variant");
        cache.put_variant_back(3, taken);
        let list = cache.entries.get(&3).expect("variant list");
        assert_eq!(list.len(), 2);
        assert_eq!(list.last().map(|item| item.key.containing_width), Some(1), "命中放回后位于 MRU 尾");
        cache.put_variant_back(9, entry(5));
        assert_eq!(cache.entries.get(&9).map(|items| items.len()), Some(1), "缺失槽位回退 put_variant");
        for id in 3..=(VARIANT_CAP as u32 + 2) {
            cache.put_variant(3, entry(id));
        }
        let newest = VARIANT_CAP as u32 + 2;
        let taken = cache.take_variant(3, &key(newest)).expect("newest variant");
        cache.put_variant_back(3, taken);
        let list = cache.entries.get(&3).expect("variant list");
        assert_eq!(list.len(), VARIANT_CAP);
        assert_eq!(list.last().map(|item| item.key.containing_width), Some(newest));
        assert!(list.iter().all(|item| item.key.containing_width >= newest - (VARIANT_CAP as u32 - 1)), "满列表取出放回不误淘汰");
    }

    #[test]
    fn new_drops_all_stale_variants_for_dirty_slots_only() {
        let mut entries = HashMap::new();
        entries.insert(1, vec![entry(10), entry(11)]);
        entries.insert(2, vec![entry(20)]);
        let dirty: HashSet<usize> = [1usize].into_iter().collect();
        let mut cache = LayoutCache::new(dirty, entries);
        assert!(cache.take_variant(1, &key(10)).is_none(), "dirty 槽旧变体 A 清除");
        assert!(cache.take_variant(1, &key(11)).is_none(), "dirty 槽旧变体 B 清除");
        assert!(cache.take_variant(2, &key(20)).is_some(), "clean 槽变体保留");
        assert_eq!(cache.entry_count(), 1);
    }

    fn entry_with_buffers(id: u32, node_cap: usize, line_cap: usize) -> CachedSubtree {
        let mut e = entry(id);
        let mut nodes = Vec::with_capacity(node_cap);
        let mut lines = Vec::with_capacity(line_cap);
        lines.push(LineBox { start: 0, end: 1, x: 2.0, width: 3.0, baseline: 4.0 });
        nodes.push(CachedNode {
            index: 0,
            rect_rel: [0.0; 4],
            content_rel: [0.0; 4],
            padding_rel: [0.0; 4],
            out_start: 0,
            out_end: 1,
            map_start: 0,
            map_end: 0,
            has_out: true,
            has_lines_map: false,
            has_padding: false,
            effective_font: None,
            subgrid_origin: None,
        });
        e.nodes = nodes;
        e.lines = lines;
        e
    }

    #[test]
    fn wasm_body10_flat_lines_convert_fresh_to_relative() {
        let mut e = entry(1);
        e.origin_abs_x = 10.0;
        e.origin_abs_y = 20.0;
        e.laid_rect_rel = [10.0, 20.0, 100.0, 50.0];
        e.laid_content_rel = [11.0, 21.0, 90.0, 40.0];
        e.fresh_laid = Some(Laid {
            rect: [10.0, 20.0, 100.0, 50.0],
            content: [11.0, 21.0, 90.0, 40.0],
            bottom_margin: 0.0,
        });
        e.lines = vec![
            LineBox { start: 0, end: 2, x: 12.0, width: 30.0, baseline: 25.0 },
            LineBox { start: 2, end: 4, x: 14.0, width: 40.0, baseline: 27.0 },
            LineBox { start: 1, end: 3, x: 13.0, width: 50.0, baseline: 28.0 },
        ];
        e.nodes = vec![
            CachedNode {
                index: 5,
                rect_rel: [10.0, 20.0, 60.0, 30.0],
                content_rel: [11.0, 21.0, 50.0, 20.0],
                padding_rel: [11.0, 22.0, 3.0, 4.0],
                out_start: 0,
                out_end: 2,
                map_start: 2,
                map_end: 3,
                has_out: true,
                has_lines_map: true,
                has_padding: true,
                effective_font: Some(16.0),
                subgrid_origin: None,
            },
            CachedNode {
                index: 6,
                rect_rel: [0.0; 4],
                content_rel: [0.0; 4],
                padding_rel: [0.0; 4],
                out_start: 0,
                out_end: 0,
                map_start: 0,
                map_end: 0,
                has_out: false,
                has_lines_map: false,
                has_padding: false,
                effective_font: None,
                subgrid_origin: None,
            },
        ];
        e.convert_fresh_to_relative();
        assert_eq!(e.laid_rect_rel, [0.0, 0.0, 100.0, 50.0]);
        assert_eq!(e.laid_content_rel, [1.0, 1.0, 90.0, 40.0]);
        assert!(e.fresh_laid.is_none());
        assert_eq!(e.nodes[0].rect_rel, [0.0, 0.0, 60.0, 30.0]);
        assert_eq!(e.nodes[0].content_rel, [1.0, 1.0, 50.0, 20.0]);
        assert_eq!(e.nodes[0].padding_rel, [1.0, 2.0, 3.0, 4.0]);
        assert_eq!(e.lines[0].x, 2.0);
        assert_eq!(e.lines[0].baseline, 5.0);
        assert_eq!(e.lines[1].x, 4.0);
        assert_eq!(e.lines[1].baseline, 7.0);
        assert_eq!(e.lines[2].x, 3.0);
        assert_eq!(e.lines[2].baseline, 8.0);
    }

    #[test]
    fn wasm_body10_new_with_scratch_preserves_semantics_and_reuses_bookkeeping() {
        let mut scratch = CacheScratch::default();
        scratch.put_touched(Vec::with_capacity(128));
        let mut entries = HashMap::new();
        entries.insert(1, vec![entry_with_buffers(10, 16, 8), entry_with_buffers(11, 32, 16)]);
        entries.insert(2, vec![entry_with_buffers(20, 8, 4)]);
        let dirty: HashSet<usize> = [1usize].into_iter().collect();
        let mut cache = LayoutCache::new_with_scratch(dirty, entries, scratch);
        assert_eq!(cache.entry_count(), 1, "dirty 槽旧变体全部清除，clean 槽保留");
        assert!(cache.take_variant(1, &key(10)).is_none());
        assert!(cache.take_variant(2, &key(20)).is_some());
        assert_eq!(
            cache.measure_abs_skip(),
            measure_abs_skip_for_frame(MEASURE_ABS_SKIP_MODE, 1, true),
        );
        if WASM_BODY10_FAST {
            assert!(cache.touched_vec.capacity() >= 128, "touched 缓冲跨帧复用");
            cache.canon_cache.insert(99, CanonCacheEntry::Unusable);
        }
        let mut fresh = entry_with_buffers(10, 64, 32);
        fresh.origin_abs_x = 5.0;
        fresh.origin_abs_y = 7.0;
        fresh.nodes[0].rect_rel = [5.0, 7.0, 10.0, 11.0];
        fresh.lines[0] = LineBox { start: 0, end: 1, x: 6.0, width: 3.0, baseline: 8.0 };
        fresh.fresh_laid = Some(Laid {
            rect: [5.0, 7.0, 10.0, 11.0],
            content: [5.0, 7.0, 10.0, 11.0],
            bottom_margin: 0.0,
        });
        cache.put_variant(1, fresh);
        assert_eq!(cache.entries.get(&1).map(|items| items.len()), Some(1));
        let (entries, hits, misses, reflow, touched, dirty_out, mut scratch_out) = cache.into_parts_with_scratch();
        assert_eq!((hits, misses, reflow), (0, 0, 0));
        assert_eq!(dirty_out.len(), 1);
        assert!(entries.contains_key(&1) && entries.contains_key(&2));
        let stored = entries.get(&1).and_then(|items| items.first()).expect("stored fresh variant");
        assert!(stored.fresh_laid.is_none(), "帧末 fresh 已转相对");
        assert_eq!(stored.nodes[0].rect_rel, [0.0, 0.0, 10.0, 11.0]);
        assert_eq!(stored.lines[0].x, 1.0);
        assert_eq!(stored.lines[0].baseline, 1.0);
        assert!(touched.is_empty());
        scratch_out.put_touched(touched);
        if WASM_BODY10_FAST {
            assert!(scratch_out.touched.capacity() >= 128, "归还 touched 保留容量");
            assert!(scratch_out.fresh_slots.capacity() >= 1, "fresh_slots 缓冲归还");
            assert!(scratch_out.canon_cache.capacity() >= 1, "canon_cache 容量归还");
            assert!(scratch_out.canon_cache.is_empty(), "canon_cache 帧末清空");
        }
    }

    #[test]
    fn wasm_body10_put_variant_evicts_oldest_with_flat_entries() {
        let mut cache = LayoutCache::new(HashSet::new(), HashMap::new());
        for id in 1..=(VARIANT_CAP as u32 + 3) {
            cache.put_variant(5, entry_with_buffers(id, 16, 8));
        }
        let list = cache.entries.get(&5).expect("variant list");
        assert_eq!(list.len(), VARIANT_CAP);
        let newest = VARIANT_CAP as u32 + 3;
        assert_eq!(list.last().map(|item| item.key.containing_width), Some(newest));
        assert!(cache.take_variant(5, &key(1)).is_none(), "最老变体已淘汰");
        assert!(cache.take_variant(5, &key(newest)).is_some());
    }

    #[test]
    fn wasm_body10_scratch_pool_caps_and_touched_recycle() {
        let mut scratch = CacheScratch::default();
        let mut touched = Vec::with_capacity(72);
        touched.push(1);
        scratch.put_touched(touched);
        assert_eq!(scratch.touched.capacity(), 72);
        assert!(scratch.touched.is_empty());

        let mut line_buf = Vec::with_capacity(4);
        line_buf.push(LineBox { start: 0, end: 1, x: 2.0, width: 3.0, baseline: 4.0 });
        scratch.recycle_output_lines(line_buf);
        assert_eq!(scratch.linebox_bufs.len(), 1);
        assert!(scratch.linebox_bufs[0].is_empty());
        scratch.recycle_output_lines(Vec::with_capacity(MAX_POOLED_LINEBOX_CAP + 1));
        assert_eq!(scratch.linebox_bufs.len(), 1, "超大输出缓冲不回收");
        for _ in 0..(MAX_POOLED_LINEBOX_BUFS + 8) {
            scratch.recycle_output_lines(Vec::with_capacity(2));
        }
        assert_eq!(scratch.linebox_bufs.len(), MAX_POOLED_LINEBOX_BUFS);

        if WASM_BODY10_FAST {
            let mut cache = LayoutCache::new(HashSet::new(), HashMap::new());
            let buf = cache.take_linebox_buf(3);
            assert!(buf.is_empty() && buf.capacity() >= 3);
        }
    }
}
