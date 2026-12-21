use super::*;
use std::collections::{HashMap, HashSet};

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

#[derive(Clone)]
struct CachedLine {
    start: usize,
    end: usize,
    x_rel: f32,
    width: f32,
    baseline_rel: f32,
}

#[derive(Clone)]
struct CachedNode {
    index: usize,
    has_out: bool,
    rect_rel: [f32; 4],
    content_rel: [f32; 4],
    out_lines: Vec<CachedLine>,
    has_lines_map: bool,
    lines_map: Vec<CachedLine>,
    has_padding: bool,
    padding_rel: [f32; 4],
    effective_font: Option<f32>,
    /// WasmBody8：极少出现的 subgrid 起源改为稀疏 Box 存储，CachedNode 从约 160B 压到约 128B。
    subgrid_origin: Option<Box<(usize, usize, usize, usize)>>,
}

impl CachedSubtree {
    /// 本帧内新写入的条目暂存绝对坐标（同原点复用可逐 bit 还原），帧末转回相对坐标供后续帧平移恢复。
    fn convert_fresh_to_relative(&mut self) {
        let ox = self.origin_abs_x;
        let oy = self.origin_abs_y;
        for node in &mut self.nodes {
            if node.has_out {
                node.rect_rel[0] -= ox; node.rect_rel[1] -= oy;
                node.content_rel[0] -= ox; node.content_rel[1] -= oy;
                for line in &mut node.out_lines { line.x_rel -= ox; line.baseline_rel -= oy; }
            }
            if node.has_lines_map {
                for line in &mut node.lines_map { line.x_rel -= ox; line.baseline_rel -= oy; }
            }
            if node.has_padding {
                node.padding_rel[0] -= ox; node.padding_rel[1] -= oy;
            }
        }
        self.laid_rect_rel[0] -= ox; self.laid_rect_rel[1] -= oy;
        self.laid_content_rel[0] -= ox; self.laid_content_rel[1] -= oy;
        self.fresh_laid = None;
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
    hits: u32,
    misses: u32,
    reflow_nodes: u32,
    template_mode: TemplateMode,
    template_disable: bool,
    /// W1：本帧 measure pass 是否启用 D1 out-of-flow 跳过。
    measure_abs_skip: bool,
}

impl LayoutCache {
    pub fn new(dirty: HashSet<usize>, mut entries: HashMap<usize, Vec<CachedSubtree>>) -> Self {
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
        Self {
            dirty,
            touched: if crate::layout::WASM_BODY2_FAST && !crate::layout::WASM_BODY7_FAST { HashSet::with_capacity(touched_capacity) } else { HashSet::new() },
            touched_vec: if crate::layout::WASM_BODY7_FAST { Vec::with_capacity(touched_capacity.max(64)) } else { Vec::new() },
            entries, canon_cache: HashMap::new(), fresh_slots: Vec::new(), hits: 0, misses: 0,
            reflow_nodes: 0, template_mode: TemplateMode::Off, template_disable: false,
            measure_abs_skip,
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

    pub fn into_parts(mut self) -> (HashMap<usize, Vec<CachedSubtree>>, u32, u32, u32, Vec<usize>, HashSet<usize>) {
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
        // W3：把本帧 dirty 集合一并交还调用方（用于构建输出候选后 clear 回填复用容量）。
        let touched = if crate::layout::WASM_BODY7_FAST { self.touched_vec } else { self.touched.into_iter().collect() };
        (self.entries, self.hits, self.misses, self.reflow_nodes, touched, self.dirty)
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
            if let Some(slot) = self.out_of_flow_cache_fast.get_mut(index) {
                *slot = if found { 2 } else { 1 };
            }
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
                    if let Some(slot) = self.out_of_flow_cache_fast.get_mut(index) {
                        *slot = if found { 2 } else { 1 };
                    }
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
        if let Some(mut entry) = self.cache.as_mut().and_then(|cache| cache.take_variant(index, &key)) {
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

    /// add=true：按 target 平移恢复（相对坐标快照）；add=false：原值写回（本帧新条目的绝对坐标快照）。
    fn restore_cached_with(&mut self, entry: &CachedSubtree, target_x: f32, target_y: f32, add: bool, touch: bool) -> Laid {
        let map_lines = |source: &[CachedLine]| -> Vec<LineBox> {
            if crate::layout::WASM_BODY3_FAST && source.is_empty() {
                return Vec::new();
            }
            if add {
                source.iter().map(|line| LineBox {
                    start: line.start,
                    end: line.end,
                    x: line.x_rel + target_x,
                    width: line.width,
                    baseline: line.baseline_rel + target_y,
                }).collect()
            } else {
                source.iter().map(|line| LineBox {
                    start: line.start,
                    end: line.end,
                    x: line.x_rel,
                    width: line.width,
                    baseline: line.baseline_rel,
                }).collect()
            }
        };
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
                let lines: Vec<LineBox> = if crate::layout::WASM_BODY3_FAST {
                    map_lines(&node.out_lines)
                } else {
                    node.out_lines.iter().map(|line| LineBox {
                        start: line.start,
                        end: line.end,
                        x: if add { line.x_rel + target_x } else { line.x_rel },
                        width: line.width,
                        baseline: if add { line.baseline_rel + target_y } else { line.baseline_rel },
                    }).collect()
                };
                self.out[index] = Some(BoxRecord { rect, content, lines });
            } else {
                self.out[index] = None;
            }
            if node.has_lines_map {
                let lines: Vec<LineBox> = if crate::layout::WASM_BODY3_FAST {
                    map_lines(&node.lines_map)
                } else {
                    node.lines_map.iter().map(|line| LineBox {
                        start: line.start,
                        end: line.end,
                        x: if add { line.x_rel + target_x } else { line.x_rel },
                        width: line.width,
                        baseline: if add { line.baseline_rel + target_y } else { line.baseline_rel },
                    }).collect()
                };
                self.lines_of.insert(index, lines);
            } else if !crate::layout::WASM_BODY2_FAST || !self.lines_of.is_empty() {
                self.lines_of.remove(index);
            }
            self.padding_boxes[index] = if node.has_padding {
                Some(if add {
                    [node.padding_rel[0] + target_x, node.padding_rel[1] + target_y, node.padding_rel[2], node.padding_rel[3]]
                } else {
                    node.padding_rel
                })
            } else {
                None
            };
            self.effective_fonts[index] = node.effective_font;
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
                    node.lines.iter().map(|line| LineBox {
                        start: line.start as usize,
                        end: line.end as usize,
                        x: line.x_rel + target_x,
                        width: line.width,
                        baseline: line.baseline_rel + target_y,
                    }).collect()
                };
                self.out[index] = Some(BoxRecord { rect, content, lines });
                if !crate::layout::WASM_BODY2_FAST || !self.lines_of.is_empty() {
                    self.lines_of.remove(index);
                }
            } else {
                self.out[index] = None;
                if !crate::layout::WASM_BODY2_FAST || !self.lines_of.is_empty() {
                    self.lines_of.remove(index);
                }
            }
            self.padding_boxes[index] = if node.has_padding {
                Some([
                    node.padding_rel[0] + target_x,
                    node.padding_rel[1] + target_y,
                    node.padding_rel[2],
                    node.padding_rel[3],
                ])
            } else {
                None
            };
            self.effective_fonts[index] = node.effective_font;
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
        let mut cached_nodes: Vec<CachedNode> = Vec::with_capacity(8);
        let mut too_large_dirty = false;
        for (position, node_index) in indices.iter().copied().enumerate() {
            self.mark_touched(node_index);
            let node = &entry.nodes[position];
            let mut has_out = false;
            let mut rect = [0.0f32; 4];
            let mut content = [0.0f32; 4];
            let mut cached_lines: Vec<CachedLine> = Vec::new();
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
                let mut lines: Vec<LineBox> = Vec::new();
                if !node.lines.is_empty() {
                    lines.reserve(node.lines.len());
                    cached_lines.reserve(node.lines.len());
                    for line in &node.lines {
                        let start = line.start as usize;
                        let end = line.end as usize;
                        let x = line.x_rel + target_x;
                        let baseline = line.baseline_rel + target_y;
                        lines.push(LineBox { start, end, x, width: line.width, baseline });
                        cached_lines.push(CachedLine {
                            start, end, x_rel: x, width: line.width, baseline_rel: baseline,
                        });
                    }
                }
                self.out[node_index] = Some(BoxRecord { rect, content, lines });
            } else {
                self.out[node_index] = None;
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
            self.padding_boxes[node_index] = padding;
            self.effective_fonts[node_index] = node.effective_font;
            if !crate::layout::WASM_BODY2_FAST || !self.subgrid_origins.is_empty() {
                self.subgrid_origins.remove(&node_index);
            }
            if dirty_slot && cached_nodes.len() >= DIRTY_STORE_NODE_LIMIT {
                too_large_dirty = true;
            }
            if !too_large_dirty {
                cached_nodes.push(CachedNode {
                    index: node_index,
                    has_out,
                    rect_rel: rect,
                    content_rel: content,
                    out_lines: cached_lines,
                    has_lines_map: false,
                    lines_map: Vec::new(),
                    has_padding: node.has_padding,
                    padding_rel: padding.unwrap_or([0.0; 4]),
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
        if crate::layout::WASM_BODY8_FAST {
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
            if dirty_slot && count > DIRTY_STORE_NODE_LIMIT {
                nodes = Vec::with_capacity(8);
            } else {
                nodes = Vec::with_capacity(count.next_power_of_two().max(8));
            }
        } else {
            nodes = Vec::with_capacity(8);
        }
        let mut too_large_dirty = false;
        while let Some(current) = stack.pop() {
            if dirty_slot && nodes.len() >= DIRTY_STORE_NODE_LIMIT {
                too_large_dirty = true;
                break;
            }
            let mut node = CachedNode {
                index: current,
                has_out: false,
                rect_rel: [0.0; 4],
                content_rel: [0.0; 4],
                out_lines: Vec::new(),
                has_lines_map: false,
                lines_map: Vec::new(),
                has_padding: false,
                padding_rel: [0.0; 4],
                effective_font: self.effective_fonts[current],
                subgrid_origin: if self.subgrid_origins.is_empty() { None } else { self.subgrid_origins.get(&current).copied().map(Box::new) },
            };
            if let Some(record) = self.out[current].as_ref() {
                node.has_out = true;
                node.rect_rel = record.rect;
                node.content_rel = record.content;
                if !crate::layout::WASM_BODY5_FAST || !record.lines.is_empty() {
                    node.out_lines = record.lines.iter().map(|line| CachedLine {
                        start: line.start,
                        end: line.end,
                        x_rel: line.x,
                        width: line.width,
                        baseline_rel: line.baseline,
                    }).collect();
                }
            }
            if !self.lines_of.is_empty() {
                if let Some(lines) = self.lines_of.get(current) {
                    node.has_lines_map = true;
                    if !crate::layout::WASM_BODY5_FAST || !lines.is_empty() {
                        node.lines_map = lines.iter().map(|line| CachedLine {
                            start: line.start,
                            end: line.end,
                            x_rel: line.x,
                            width: line.width,
                            baseline_rel: line.baseline,
                        }).collect();
                    }
                }
            }
            if let Some(pad) = self.padding_boxes[current] {
                node.has_padding = true;
                node.padding_rel = pad;
            }
            nodes.push(node);
            for &kid in self.nodes.children(current) { stack.push(kid); }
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
                    incomplete_out_of_flow, nodes,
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
}
