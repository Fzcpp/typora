//! B18 Step2c C3：内核跨会话 TemplateCache（只缓存布局模板几何）。
//!
//! 边界（冻结）：
//!  - 只承接 boxesRel/linesRel/layoutMeta（相对模板根内容盒原点）；不缓存词/run/advance/探针/字形像素。
//!  - 容量 1536 条 / 50 MiB 硬顶 LRU（防病态大模板安全阀；当前完整303运营预期约 5.36MB/12MiB 量级）；TemplateKey = structureCanonicalBytes + constraintKey 逐字节比较（digest 仅索引）。
//!  - warm 帧（FLAG_WARM_TEMPLATE）只写不查；live 帧只查不写；disable（FLAG_DISABLE_TEMPLATE）不查不写。
//!  - 词典/适配在 layout/cache.rs：本模块只做规范字节、约束键、LRU 与快照结构。

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

use crate::input::{FontMetrics, InlineEntry, TextMetrics};
use crate::layout::{CompiledStyle, LayoutSource};

pub(crate) const TEMPLATE_ENGINE_REV: u32 = 2;
pub(crate) const TEMPLATE_STYLE_SCHEMA_REV: u32 = 2;
pub(crate) const TEMPLATE_CANONICAL_VERSION: u32 = 1;
pub(crate) const TEMPLATE_MAX_ENTRIES: usize = 1536;
pub(crate) const TEMPLATE_MAX_BYTES: usize = 50 * 1024 * 1024; // 52428800 硬顶安全阀（完整303实测约 5.36MB，非填充目标）
pub(crate) const TEMPLATE_MAX_NODES: usize = 4096;

/// W2：模板 live probe 前的结构快指纹预筛。true=先用轻量结构指纹检查
/// TemplateCache 是否存在同指纹候选，不存在则确定 miss 并跳过完整
/// canonicalize/constraint/probe；false=恢复旧行为（每次 live probe 前都
/// 完整 canonicalize + 构建 constraint + 精确探测）。快指纹是结构规范字节
/// 的必要条件：任何可能命中的模板其快指纹必在索引中，因此不会误跳命中。
pub(crate) const TEMPLATE_FAST_REJECT: bool = true;

#[derive(Clone, Copy, Debug)]
pub(crate) struct TemplateUnusable;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TemplateStats {
    pub hits: u64,
    pub misses: u64,
    pub entries: usize,
    pub bytes: usize,
}

#[derive(Clone)]
pub(crate) struct TemplateLine {
    pub start: u32,
    pub end: u32,
    pub x_rel: f32,
    pub width: f32,
    pub baseline_rel: f32,
}

#[derive(Clone)]
pub(crate) struct TemplateNode {
    pub rect_rel: [f32; 4],
    pub content_rel: [f32; 4],
    pub has_padding: bool,
    pub padding_rel: [f32; 4],
    pub effective_font: Option<f32>,
    pub has_out: bool,
    pub lines: Vec<TemplateLine>,
}

#[derive(Clone)]
pub(crate) struct TemplateRootMeta {
    pub origin_rel_x: f32,
    pub origin_rel_y: f32,
    pub laid_rect_rel: [f32; 4],
    pub laid_content_rel: [f32; 4],
    pub bottom_margin: f32,
    pub node_count: u32,
    pub line_count: u32,
    pub max_metrics_rev: u32,
}

#[derive(Clone)]
pub(crate) struct TemplateEntry {
    pub template_id: u32,
    pub digest: u64,
    pub structure: Vec<u8>,
    pub constraint: Vec<u8>,
    pub nodes: Vec<TemplateNode>,
    pub meta: TemplateRootMeta,
    /// W2：结构快指纹（canonicalize_subtree 与 fast_structure_key 同源计算），仅作预筛索引。
    pub quick_key: u64,
    last_used: Cell<u64>,
    accounted_bytes: usize,
}

impl TemplateEntry {
    pub(crate) fn new(
        template_id: u32,
        digest: u64,
        structure: Vec<u8>,
        constraint: Vec<u8>,
        nodes: Vec<TemplateNode>,
        meta: TemplateRootMeta,
        quick_key: u64,
    ) -> Self {
        let accounted = accounted_bytes(&structure, &constraint, &nodes);
        Self { template_id, digest, structure, constraint, nodes, meta, quick_key, last_used: Cell::new(0), accounted_bytes: accounted }
    }
    pub(crate) fn accounted_bytes(&self) -> usize { self.accounted_bytes }
}

pub(crate) fn accounted_bytes(structure: &[u8], constraint: &[u8], nodes: &[TemplateNode]) -> usize {
    let line_count: usize = nodes.iter().map(|node| node.lines.len()).sum();
    256usize
        .saturating_add(structure.len())
        .saturating_add(constraint.len())
        .saturating_add(nodes.len().saturating_mul(64))
        .saturating_add(line_count.saturating_mul(24))
}

#[cfg(test)]
#[derive(Clone)]
pub(crate) struct TemplateKey {
    pub structure: Vec<u8>,
    pub constraint: Vec<u8>,
    pub digest: u64,
}

#[cfg(test)]
impl TemplateKey {
    pub(crate) fn new(structure: Vec<u8>, constraint: Vec<u8>) -> Self {
        let digest = digest_of(structure.as_slice(), constraint.as_slice());
        Self { structure, constraint, digest }
    }
}

pub(crate) struct TemplateCache {
    entries: Vec<Rc<TemplateEntry>>,
    digest_index: HashMap<u64, Vec<usize>>,
    /// W2：结构快指纹 → 条目数（0 时移除键）；淘汰/重写时重建，用于 live probe 快拒。
    quick_index: HashMap<u64, u32>,
    bytes: usize,
    clock: u64,
    hits: u64,
    misses: u64,
}

impl TemplateCache {
    fn new() -> Self {
        Self {
            entries: Vec::new(), digest_index: HashMap::new(), quick_index: HashMap::new(),
            bytes: 0, clock: 0, hits: 0, misses: 0,
        }
    }

    fn quick_count_add(&mut self, quick_key: u64) {
        let count = self.quick_index.entry(quick_key).or_insert(0);
        *count = count.saturating_add(1);
    }

    fn quick_count_remove(&mut self, quick_key: u64) {
        let remaining = match self.quick_index.get_mut(&quick_key) {
            Some(count) => { *count = count.saturating_sub(1); *count }
            None => return,
        };
        if remaining == 0 { self.quick_index.remove(&quick_key); }
    }

    fn rebuild_index(&mut self) {
        self.digest_index.clear();
        self.quick_index.clear();
        for (index, entry) in self.entries.iter().enumerate() {
            self.digest_index.entry(entry.digest).or_default().push(index);
            let count = self.quick_index.entry(entry.quick_key).or_insert(0);
            *count = count.saturating_add(1);
        }
    }

    fn find_index_parts(&self, structure: &[u8], constraint: &[u8], digest: u64) -> Option<usize> {
        let bucket = self.digest_index.get(&digest)?;
        for &index in bucket {
            let entry = &self.entries[index];
            if entry.structure.len() != structure.len() || entry.constraint.len() != constraint.len() { continue; }
            if entry.structure.as_slice() == structure && entry.constraint.as_slice() == constraint { return Some(index); }
        }
        None
    }

    fn lookup_parts(&mut self, structure: &[u8], constraint: &[u8], digest: u64) -> Option<Rc<TemplateEntry>> {
        let index = self.find_index_parts(structure, constraint, digest)?;
        self.clock = self.clock.wrapping_add(1);
        let entry = &self.entries[index];
        entry.last_used.set(self.clock);
        Some(Rc::clone(entry))
    }

    #[cfg(test)]
    fn lookup(&mut self, key: &TemplateKey) -> Option<Rc<TemplateEntry>> {
        self.lookup_parts(&key.structure, &key.constraint, key.digest)
    }

    fn insert(&mut self, mut entry: TemplateEntry) -> bool {
        if entry.nodes.len() > TEMPLATE_MAX_NODES { return false; }
        let accounted = accounted_bytes(&entry.structure, &entry.constraint, &entry.nodes);
        if accounted > TEMPLATE_MAX_BYTES { return false; }
        entry.accounted_bytes = accounted;
        self.clock = self.clock.wrapping_add(1);
        entry.last_used.set(self.clock);
        let existing_index = self.digest_index.get(&entry.digest).and_then(|bucket| {
            bucket.iter().copied().find(|&index| {
                let item = &self.entries[index];
                item.structure == entry.structure && item.constraint == entry.constraint
            })
        });
        if let Some(index) = existing_index {
            let previous = &self.entries[index];
            self.bytes = self.bytes.saturating_sub(previous.accounted_bytes);
            let old_quick = previous.quick_key;
            self.entries[index] = Rc::new(entry);
            self.bytes = self.bytes.saturating_add(accounted);
            let new_quick = self.entries[index].quick_key;
            if old_quick != new_quick {
                self.quick_count_remove(old_quick);
                self.quick_count_add(new_quick);
            }
        } else {
            let index = self.entries.len();
            let quick_key = entry.quick_key;
            self.digest_index.entry(entry.digest).or_default().push(index);
            self.entries.push(Rc::new(entry));
            self.quick_count_add(quick_key);
            self.bytes = self.bytes.saturating_add(accounted);
        }
        self.evict();
        self.entries.len() <= TEMPLATE_MAX_ENTRIES && self.bytes <= TEMPLATE_MAX_BYTES
    }

    fn evict(&mut self) {
        let mut removed_any = false;
        while self.entries.len() > TEMPLATE_MAX_ENTRIES || self.bytes > TEMPLATE_MAX_BYTES {
            let Some((oldest_index, _)) = self.entries.iter().enumerate()
                .min_by_key(|(_, item)| item.last_used.get()) else { break; };
            let removed = self.entries.remove(oldest_index);
            self.bytes = self.bytes.saturating_sub(removed.accounted_bytes);
            removed_any = true;
        }
        if removed_any { self.rebuild_index(); }
    }

    fn stats(&self) -> TemplateStats {
        TemplateStats { hits: self.hits, misses: self.misses, entries: self.entries.len(), bytes: self.bytes }
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.digest_index.clear();
        self.quick_index.clear();
        self.bytes = 0;
        self.clock = 0;
        self.hits = 0;
        self.misses = 0;
    }
}

#[derive(Default)]
struct ViewportState {
    last: Option<(u32, u32, u32)>,
    gen: u32,
}

thread_local! {
    static TEMPLATE_CACHE: RefCell<TemplateCache> = RefCell::new(TemplateCache::new());
    static VIEWPORT_STATE: RefCell<ViewportState> = RefCell::new(ViewportState::default());
}

pub(crate) fn note_viewport(width: f32, height: f32, dpr: f32) -> u32 {
    VIEWPORT_STATE.with(|state| {
        let mut state = state.borrow_mut();
        let bits = (width.to_bits(), height.to_bits(), dpr.to_bits());
        if let Some(previous) = state.last {
            if previous != bits { state.gen = state.gen.wrapping_add(1); }
        }
        state.last = Some(bits);
        state.gen
    })
}

pub(crate) fn current_viewport_gen() -> u32 {
    VIEWPORT_STATE.with(|state| state.borrow().gen)
}

pub fn reset_for_tests() {
    TEMPLATE_CACHE.with(|cache| cache.borrow_mut().clear());
    VIEWPORT_STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.last = None;
        state.gen = 0;
    });
}

pub fn stats() -> TemplateStats {
    TEMPLATE_CACHE.with(|cache| cache.borrow().stats())
}

pub(crate) fn has_entries() -> bool {
    TEMPLATE_CACHE.with(|cache| !cache.borrow().entries.is_empty())
}

/// W2：快指纹预筛——缓存中是否存在该结构快指纹的条目（O(1) 哈希查询）。
pub(crate) fn has_structure_quick(quick_key: u64) -> bool {
    TEMPLATE_CACHE.with(|cache| cache.borrow().quick_index.contains_key(&quick_key))
}

const DIGEST_SEED: u64 = 0xcbf29ce484222325;
const DIGEST_MUL: u64 = 0x9E3779B97F4A7C15;

#[inline]
fn mix64(mut value: u64) -> u64 {
    value ^= value >> 30;
    value = value.wrapping_mul(0xbf58476d1ce4e5b9);
    value ^= value >> 27;
    value = value.wrapping_mul(0x94d049bb133111eb);
    value ^ (value >> 31)
}

#[inline]
fn hash_part(bytes: &[u8]) -> u64 {
    let mut hash = DIGEST_SEED ^ (bytes.len() as u64).wrapping_mul(DIGEST_MUL);
    let mut chunks = bytes.chunks_exact(8);
    for chunk in chunks.by_ref() {
        let word = u64::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7]]);
        hash = (hash ^ word).wrapping_mul(DIGEST_MUL).rotate_left(29);
    }
    let rem = chunks.remainder();
    if !rem.is_empty() {
        let mut tail = 0u64;
        for (index, byte) in rem.iter().enumerate() {
            tail |= (*byte as u64) << (index * 8);
        }
        hash = (hash ^ tail).wrapping_mul(DIGEST_MUL);
    }
    mix64(hash)
}

#[inline]
fn combine_digest(structure_digest: u64, constraint_hash: u64) -> u64 {
    mix64(structure_digest ^ constraint_hash.rotate_left(31) ^ DIGEST_MUL)
}

#[inline]
fn hash_structure(bytes: &[u8]) -> u64 {
    combine_digest(DIGEST_SEED, hash_part(bytes))
}

const QUICK_SEED: u64 = 0x243F6A8885A308D3;

#[inline]
fn quick_mix_u64(hash: &mut u64, value: u64) {
    *hash ^= value.wrapping_add(0x9E3779B97F4A7C15).wrapping_add(*hash << 6).wrapping_add(*hash >> 2);
    *hash = hash.wrapping_mul(0x100000001B3);
}

#[inline]
fn quick_mix_bytes(hash: &mut u64, bytes: &[u8]) {
    quick_mix_u64(hash, bytes.len() as u64);
    for &byte in bytes {
        *hash ^= byte as u64;
        *hash = hash.wrapping_mul(0x100000001B3);
    }
}

/// W2 快指纹字段序（canonicalize_subtree 与 fast_structure_key 共用）：
/// tag / text / metrics_rev / flags / spans / intrinsic / child_count。
/// 有意不含 style/bundle 数值大字段以压低预筛成本；遗漏字段只会增加假阳性
/// （继续走完整精确探测），不会造成假阴性。
#[allow(clippy::too_many_arguments)]
#[inline]
fn quick_mix_node_fields(
    hash: &mut u64,
    tag: &str,
    text: &str,
    metrics_rev: u32,
    flags: u8,
    col_span: usize,
    row_span: usize,
    intrinsic: Option<[f32; 2]>,
    child_count: usize,
) {
    quick_mix_u64(hash, 0xA5);
    quick_mix_bytes(hash, tag.as_bytes());
    quick_mix_bytes(hash, text.as_bytes());
    quick_mix_u64(hash, metrics_rev as u64);
    quick_mix_u64(hash, flags as u64);
    quick_mix_u64(hash, col_span as u64);
    quick_mix_u64(hash, row_span as u64);
    match intrinsic {
        Some([width, height]) => {
            quick_mix_u64(hash, 1);
            quick_mix_u64(hash, width.to_bits() as u64);
            quick_mix_u64(hash, height.to_bits() as u64);
        }
        None => quick_mix_u64(hash, 0),
    }
    quick_mix_u64(hash, child_count as u64);
}

#[cfg(test)]
pub(crate) fn digest_of(structure: &[u8], constraint: &[u8]) -> u64 {
    combine_digest(hash_structure(structure), hash_part(constraint))
}

/// 结构摘要续算约束摘要：digest_of(structure, constraint) == digest_with_structure(hash_structure(structure), constraint)
pub(crate) fn digest_with_structure(structure_digest: u64, constraint: &[u8]) -> u64 {
    combine_digest(structure_digest, hash_part(constraint))
}

pub(crate) fn probe_live_parts(structure: &[u8], constraint: &[u8], digest: u64) -> Option<Rc<TemplateEntry>> {
    TEMPLATE_CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        if let Some(entry) = cache.lookup_parts(structure, constraint, digest) {
            cache.hits = cache.hits.saturating_add(1);
            Some(entry)
        } else {
            cache.misses = cache.misses.saturating_add(1);
            None
        }
    })
}

pub(crate) fn note_miss_only() {
    TEMPLATE_CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        cache.misses = cache.misses.saturating_add(1);
    });
}

pub(crate) fn insert_entry(entry: TemplateEntry) -> bool {
    TEMPLATE_CACHE.with(|cache| cache.borrow_mut().insert(entry))
}

fn digest_parts(parts: &[&[u8]]) -> u64 {
    let mut state = DIGEST_SEED;
    for part in parts {
        state = combine_digest(state, hash_part(part));
    }
    state
}

fn key_bits(value: f32) -> Result<u32, TemplateUnusable> {
    if !value.is_finite() { return Err(TemplateUnusable); }
    Ok(if value == 0.0 { 0 } else { value.to_bits() })
}

fn push_u32(out: &mut Vec<u8>, value: u32) { out.extend_from_slice(&value.to_le_bytes()); }
fn push_str(out: &mut Vec<u8>, text: &str) {
    push_u32(out, text.len() as u32);
    out.extend_from_slice(text.as_bytes());
}
fn push_f32_raw(out: &mut Vec<u8>, value: f32) { push_u32(out, value.to_bits()); }
fn push_opt_f32_raw(out: &mut Vec<u8>, value: Option<f32>) {
    match value {
        Some(item) => { out.push(1); push_f32_raw(out, item); }
        None => out.push(0),
    }
}
fn push_varint(out: &mut Vec<u8>, mut value: u32) {
    loop {
        let mut byte = (value & 0x7F) as u8;
        value >>= 7;
        if value != 0 { byte |= 0x80; }
        out.push(byte);
        if value == 0 { break; }
    }
}

fn encode_opt_advances(out: &mut Vec<u8>, advances: &Option<Vec<f32>>) {
    match advances {
        Some(values) => {
            out.push(1);
            push_varint(out, values.len() as u32);
            for value in values { push_f32_raw(out, *value); }
        }
        None => out.push(0),
    }
}

fn encode_text_metrics(out: &mut Vec<u8>, metrics: &TextMetrics) {
    push_f32_raw(out, metrics.width);
    push_f32_raw(out, metrics.ascent);
    push_f32_raw(out, metrics.descent);
    push_opt_f32_raw(out, metrics.normal_line_height);
    push_f32_raw(out, metrics.x_height);
    push_f32_raw(out, metrics.strut_ascent);
    push_f32_raw(out, metrics.line_ascent);
    push_f32_raw(out, metrics.line_box_height);
}

fn encode_font_metrics(out: &mut Vec<u8>, metrics: &FontMetrics) {
    push_f32_raw(out, metrics.ascent);
    push_f32_raw(out, metrics.descent);
    push_f32_raw(out, metrics.strut_ascent);
    push_opt_f32_raw(out, metrics.normal_line_height);
    push_f32_raw(out, metrics.line_ascent);
    push_f32_raw(out, metrics.line_box_height);
    push_opt_f32_raw(out, metrics.primary_normal_line_height);
    push_opt_f32_raw(out, metrics.primary_line_ascent);
}

fn encode_first_line(out: &mut Vec<u8>, first: &crate::input::FirstLineText) {
    push_f32_raw(out, first.width);
    push_f32_raw(out, first.ascent);
    push_f32_raw(out, first.descent);
    push_opt_f32_raw(out, first.normal_line_height);
    push_opt_f32_raw(out, first.trim_width);
    push_f32_raw(out, first.strut_ascent);
    push_opt_f32_raw(out, first.natural_line_height);
    push_f32_raw(out, first.line_ascent);
    push_f32_raw(out, first.line_box_height);
    encode_opt_advances(out, &first.advances);
}

fn encode_canonical_bundle<'a, S: LayoutSource<'a>>(source: &S, index: usize, out: &mut Vec<u8>) -> Result<(), TemplateUnusable> {
    push_str(out, source.text(index));
    push_u32(out, source.metrics_rev(index));
    let children = source.children(index);
    match source.inline(index) {
        None => out.push(0),
        Some(entries) => {
            out.push(1);
            push_varint(out, entries.len() as u32);
            for entry in entries {
                match entry {
                    InlineEntry::Element { path } => {
                        let slot = source.lookup_path(path.as_str()).ok_or(TemplateUnusable)?;
                        let ordinal = children.iter().position(|kid| *kid == slot).ok_or(TemplateUnusable)?;
                        out.push(1);
                        push_u32(out, ordinal as u32);
                    }
                    InlineEntry::Text {
                        width, ascent, descent, normal_line_height, trim_width, strut_ascent,
                        text, text_offset, advances, line_ascent, line_box_height, advance_only,
                        natural_line_height, first_line,
                    } => {
                        out.push(0);
                        push_f32_raw(out, *width);
                        push_f32_raw(out, *ascent);
                        push_f32_raw(out, *descent);
                        push_opt_f32_raw(out, *normal_line_height);
                        push_opt_f32_raw(out, *trim_width);
                        push_f32_raw(out, *strut_ascent);
                        match text {
                            Some(value) => { out.push(1); push_str(out, value.as_str()); }
                            None => out.push(0),
                        }
                        match text_offset {
                            Some(value) => { out.push(1); push_varint(out, *value as u32); }
                            None => out.push(0),
                        }
                        encode_opt_advances(out, advances);
                        push_f32_raw(out, *line_ascent);
                        push_f32_raw(out, *line_box_height);
                        out.push(if *advance_only { 1 } else { 0 });
                        push_opt_f32_raw(out, *natural_line_height);
                        match first_line {
                            Some(value) => { out.push(1); encode_first_line(out, value); }
                            None => out.push(0),
                        }
                    }
                }
            }
        }
    }
    match source.text_metrics(index) {
        Some(metrics) => { out.push(1); encode_text_metrics(out, metrics); }
        None => out.push(0),
    }
    match source.font_metrics(index) {
        Some(metrics) => { out.push(1); encode_font_metrics(out, metrics); }
        None => out.push(0),
    }
    Ok(())
}

pub(crate) fn collect_preorder<'a, S: LayoutSource<'a>>(source: &S, root: usize) -> Vec<usize> {
    let mut out = Vec::new();
    let mut stack = vec![root];
    while let Some(index) = stack.pop() {
        out.push(index);
        let kids = source.children(index);
        for kid in kids.iter().rev() { stack.push(*kid); }
    }
    out
}

#[derive(Clone)]
pub(crate) struct CanonicalStructure {
    pub bytes: Vec<u8>,
    pub max_metrics_rev: u32,
    pub node_count: u32,
    pub structure_digest: u64,
    /// W2：结构快指纹（TEMPLATE_FAST_REJECT=false 时为 0）。
    pub quick_key: u64,
}

fn subtree_is_grid<'a, S: LayoutSource<'a>>(source: &S, index: usize, styles: &[CompiledStyle]) -> bool {
    let Some(style) = styles.get(source.style_index(index)) else { return true; };
    if crate::layout::WASM_BODY4_FAST {
        if style.is_grid_container() { return true; }
        if let Some(parent) = source.parent(index) {
            if let Some(parent_style) = styles.get(source.style_index(parent)) {
                if parent_style.is_grid_container() { return true; }
            }
        }
        return false;
    }
    if style.display().contains("grid") { return true; }
    if let Some(parent) = source.parent(index) {
        if let Some(parent_style) = styles.get(source.style_index(parent)) {
            if parent_style.display().contains("grid") { return true; }
        }
    }
    false
}

pub(crate) fn canonicalize_subtree<'a, S: LayoutSource<'a>>(
    source: &S,
    styles: &[CompiledStyle],
    root: usize,
) -> Result<CanonicalStructure, TemplateUnusable> {
    let preorder = collect_preorder(source, root);
    if preorder.is_empty() || preorder.len() > TEMPLATE_MAX_NODES { return Err(TemplateUnusable); }
    let mut out: Vec<u8> = Vec::with_capacity(64 + preorder.len().min(8) * 1400);
    push_u32(&mut out, TEMPLATE_CANONICAL_VERSION);
    push_u32(&mut out, preorder.len() as u32);
    let mut max_metrics_rev = 0u32;
    let mut quick_key = QUICK_SEED;
    for index in preorder.iter().copied() {
        let style_idx = source.style_index(index);
        let style = styles.get(style_idx).ok_or(TemplateUnusable)?;
        let out_of_flow = if crate::layout::WASM_BODY4_FAST {
            style.is_out_of_flow()
        } else {
            matches!(style.position(), "absolute" | "fixed")
        };
        if out_of_flow { return Err(TemplateUnusable); }
        if subtree_is_grid(source, index, styles) { return Err(TemplateUnusable); }
        let intrinsic = source.intrinsic(index);
        let first_style_idx = source.first_line_style_index(index);
        let first_font = source.first_line_font_metrics(index);
        let inline = source.inline(index);
        let text_metrics = source.text_metrics(index);
        let font_metrics = source.font_metrics(index);
        let has_first_line = first_style_idx.is_some() || first_font.is_some();
        let mut flags = 0u8;
        if intrinsic.is_some() { flags |= 1; }
        if has_first_line { flags |= 2; }
        if source.transform_containing_block(index) { flags |= 4; }
        if inline.is_some() { flags |= 8; }
        if text_metrics.is_some() { flags |= 16; }
        if font_metrics.is_some() { flags |= 32; }
        let tag = source.tag(index);
        let col_span = source.col_span(index);
        let row_span = source.row_span(index);
        out.push(flags);
        push_str(&mut out, tag);
        push_u32(&mut out, col_span as u32);
        push_u32(&mut out, row_span as u32);
        if let Some([w, h]) = intrinsic {
            push_f32_raw(&mut out, w);
            push_f32_raw(&mut out, h);
        }
        let style_bytes = style.template_canonical_bytes();
        push_str_bytes(&mut out, style_bytes.as_slice());
        if has_first_line {
            let first_bytes = first_style_idx
                .and_then(|idx| styles.get(idx))
                .map(|first| first.template_canonical_bytes());
            if let Some(bytes) = first_bytes {
                push_str_bytes(&mut out, bytes.as_slice());
            } else {
                push_str_bytes(&mut out, &[]);
            }
            match first_font {
                Some(font) => { out.push(1); encode_font_metrics(&mut out, font); }
                None => out.push(0),
            }
        }
        let bundle_start = out.len();
        push_u32(&mut out, 0);
        encode_canonical_bundle(source, index, &mut out)?;
        let bundle_len = (out.len() - bundle_start - 4) as u32;
        out[bundle_start..bundle_start + 4].copy_from_slice(&bundle_len.to_le_bytes());
        let metrics_rev = source.metrics_rev(index);
        let children_len = source.children(index).len();
        if TEMPLATE_FAST_REJECT {
            quick_mix_node_fields(
                &mut quick_key,
                tag,
                source.text(index),
                metrics_rev,
                flags,
                col_span,
                row_span,
                intrinsic,
                children_len,
            );
        }
        max_metrics_rev = max_metrics_rev.max(metrics_rev);
        push_u32(&mut out, children_len as u32);
    }
    let structure_digest = hash_structure(out.as_slice());
    let quick_key = if TEMPLATE_FAST_REJECT { quick_key } else { 0 };
    Ok(CanonicalStructure { bytes: out, max_metrics_rev, node_count: preorder.len() as u32, structure_digest, quick_key })
}

/// W2：不分配规范字节的子树结构快指纹。资格判定与 canonicalize_subtree 对齐
/// （样式存在、非 absolute/fixed、非 grid、节点数上限、inline element 路径可解析），
/// 字段序列与 canonicalize_subtree 内的 quick_mix_node_fields 完全一致；
/// 仅用于判断“模板缓存中是否可能存在候选”，不参与命中判定。
pub(crate) fn fast_structure_key<'a, S: LayoutSource<'a>>(
    source: &S,
    styles: &[CompiledStyle],
    root: usize,
) -> Result<u64, TemplateUnusable> {
    let mut hash = QUICK_SEED;
    let mut stack: Vec<usize> = Vec::new();
    stack.push(root);
    let mut count = 0usize;
    while let Some(index) = stack.pop() {
        count += 1;
        if count > TEMPLATE_MAX_NODES { return Err(TemplateUnusable); }
        let style_idx = source.style_index(index);
        let style = styles.get(style_idx).ok_or(TemplateUnusable)?;
        let out_of_flow = if crate::layout::WASM_BODY4_FAST {
            style.is_out_of_flow()
        } else {
            matches!(style.position(), "absolute" | "fixed")
        };
        if out_of_flow { return Err(TemplateUnusable); }
        if subtree_is_grid(source, index, styles) { return Err(TemplateUnusable); }
        let intrinsic = source.intrinsic(index);
        let has_first_line = source.first_line_style_index(index).is_some()
            || source.first_line_font_metrics(index).is_some();
        let inline = source.inline(index);
        let text_metrics = source.text_metrics(index);
        let font_metrics = source.font_metrics(index);
        let mut flags = 0u8;
        if intrinsic.is_some() { flags |= 1; }
        if has_first_line { flags |= 2; }
        if source.transform_containing_block(index) { flags |= 4; }
        if inline.is_some() { flags |= 8; }
        if text_metrics.is_some() { flags |= 16; }
        if font_metrics.is_some() { flags |= 32; }
        let children = source.children(index);
        if let Some(entries) = inline {
            for entry in entries {
                if let InlineEntry::Element { path } = entry {
                    let slot = source.lookup_path(path.as_str()).ok_or(TemplateUnusable)?;
                    if !children.iter().any(|kid| *kid == slot) { return Err(TemplateUnusable); }
                }
            }
        }
        quick_mix_node_fields(
            &mut hash,
            source.tag(index),
            source.text(index),
            source.metrics_rev(index),
            flags,
            source.col_span(index),
            source.row_span(index),
            intrinsic,
            children.len(),
        );
        for kid in children.iter().rev() { stack.push(*kid); }
    }
    if count == 0 { return Err(TemplateUnusable); }
    Ok(hash)
}

fn push_str_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    push_u32(out, bytes.len() as u32);
    out.extend_from_slice(bytes);
}

/// W2：constraintKey 标量输入可用性（与 build_constraint_key 的 key_bits 检查一致），
/// 供 live probe 快拒路径在不分配 constraint 字节时保持一致 miss 计数口径。
#[inline]
pub(crate) fn constraint_scalars_usable(
    containing_width: f32,
    containing_height: f32,
    forced: Option<(f32, Option<f32>)>,
    font: f32,
    root_font: f32,
) -> bool {
    if !containing_width.is_finite() || !containing_height.is_finite() || !font.is_finite() || !root_font.is_finite() {
        return false;
    }
    match forced {
        Some((width, height)) => width.is_finite() && height.map_or(true, |value| value.is_finite()),
        None => true,
    }
}

/// W2：单个 float 环境项可用性（相对根原点后的有限性检查与 build_constraint_key 一致）。
#[inline]
pub(crate) fn constraint_float_values_usable(
    x: f32,
    top: f32,
    bottom: f32,
    width: f32,
    origin_x: f32,
    origin_y: f32,
) -> bool {
    if !x.is_finite() || !top.is_finite() || !bottom.is_finite() || !width.is_finite() { return false; }
    let x_rel = x - origin_x;
    let top_rel = top - origin_y;
    let bottom_rel = bottom - origin_y;
    if bottom_rel <= 0.0 { return true; }
    x_rel.is_finite() && top_rel.is_finite() && bottom_rel.is_finite() && width.is_finite()
}

/// constraintKey 规范字节（顺序冻结见 B18 Step2c 设计 §1.3）。
/// floats 入参为绝对 (side, x, top, bottom, w)；内部按根内容原点转相对坐标。
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_constraint_key(
    containing_width: f32,
    containing_height: f32,
    forced: Option<(f32, Option<f32>)>,
    font: f32,
    root_font: f32,
    floats: &[(u8, f32, f32, f32, f32)],
    origin_x: f32,
    origin_y: f32,
    viewport_gen: u32,
    font_metrics_rev: u32,
) -> Result<Vec<u8>, TemplateUnusable> {
    if floats.len() > 64 { return Err(TemplateUnusable); }
    if !constraint_scalars_usable(containing_width, containing_height, forced, font, root_font) {
        return Err(TemplateUnusable);
    }
    if !floats.iter().all(|&(_, x, top, bottom, width)| {
        constraint_float_values_usable(x, top, bottom, width, origin_x, origin_y)
    }) {
        return Err(TemplateUnusable);
    }
    let mut env: Vec<(u8, u32, u32, u32, u32)> = Vec::new();
    for &(side, x, top, bottom, width) in floats {
        let x_rel = x - origin_x;
        let top_rel = top - origin_y;
        let bottom_rel = bottom - origin_y;
        if bottom_rel <= 0.0 { continue; }
        env.push((side, key_bits(x_rel)?, key_bits(top_rel)?, key_bits(bottom_rel)?, key_bits(width)?));
    }
    env.sort_unstable();
    env.dedup();
    if env.len() > 64 { return Err(TemplateUnusable); }

    let cw_bits = key_bits(containing_width)?;
    let ch_bits = key_bits(containing_height)?;
    let font_bits = key_bits(font)?;
    let root_font_bits = key_bits(root_font)?;
    let mut opt_mask = 0u8;
    if forced.is_some() { opt_mask |= 1; }
    if forced.and_then(|(_, h)| h).is_some() { opt_mask |= 2; }

    let mut out: Vec<u8> = Vec::new();
    out.push(1); // version
    out.push(opt_mask);
    push_u32(&mut out, cw_bits);
    push_u32(&mut out, ch_bits);
    if let Some((w, _)) = forced { push_u32(&mut out, key_bits(w)?); }
    if let Some((_, Some(h))) = forced { push_u32(&mut out, key_bits(h)?); }
    push_u32(&mut out, font_bits);
    push_u32(&mut out, root_font_bits);
    push_u32(&mut out, viewport_gen);
    // container_size bit2: v1 模板不产；grid_track bit3: grid 子树已在结构阶段拒绝。
    push_varint(&mut out, env.len() as u32);
    for (side, xb, tb, bb, wb) in env {
        out.push(side);
        push_u32(&mut out, xb);
        push_u32(&mut out, tb);
        push_u32(&mut out, bb);
        push_u32(&mut out, wb);
    }
    push_u32(&mut out, TEMPLATE_ENGINE_REV);
    push_u32(&mut out, font_metrics_rev);
    push_u32(&mut out, TEMPLATE_STYLE_SCHEMA_REV);
    Ok(out)
}

/// 测试/调试辅助：读取内部摘要（分块 64-bit 混合，哈希仅作索引；保留旧函数名兼容）。
pub fn fnv1a64_of(parts: &[&[u8]]) -> u64 { digest_parts(parts) }

#[allow(dead_code)]
pub(crate) fn entry_map_for_tests() -> HashMap<u64, u32> {
    TEMPLATE_CACHE.with(|cache| cache.borrow().entries.iter().map(|entry| (entry.digest, entry.template_id)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_meta() -> TemplateRootMeta {
        TemplateRootMeta {
            origin_rel_x: 0.0, origin_rel_y: 0.0,
            laid_rect_rel: [0.0; 4], laid_content_rel: [0.0; 4],
            bottom_margin: 0.0, node_count: 0, line_count: 0, max_metrics_rev: 0,
        }
    }

    fn dummy_entry(id: u32, structure: Vec<u8>, constraint: Vec<u8>) -> TemplateEntry {
        let key = TemplateKey::new(structure.clone(), constraint.clone());
        TemplateEntry::new(id, key.digest, structure, constraint, Vec::new(), dummy_meta(), 0)
    }

    #[test]
    fn template_budget_constants_match_frozen_limits() {
        assert_eq!(TEMPLATE_MAX_ENTRIES, 1536);
        assert_eq!(TEMPLATE_MAX_BYTES, 50 * 1024 * 1024);
        assert_eq!(TEMPLATE_MAX_BYTES, 52_428_800);
        assert_eq!(TEMPLATE_MAX_NODES, 4096);
    }

    #[test]
    fn lru_evicts_over_max_entries_and_tracks_bytes() {
        let mut cache = TemplateCache::new();
        assert_eq!(cache.stats().entries, 0);
        let count = TEMPLATE_MAX_ENTRIES as u32 + 8;
        for index in 0..count {
            let structure = vec![(index & 0xFF) as u8, ((index >> 8) & 0xFF) as u8];
            let constraint = vec![index as u8];
            assert!(cache.insert(dummy_entry(index + 1, structure, constraint)));
        }
        let stats = cache.stats();
        assert_eq!(stats.entries, TEMPLATE_MAX_ENTRIES, "entries<=TEMPLATE_MAX_ENTRIES");
        assert!(stats.bytes <= TEMPLATE_MAX_BYTES, "bytes<=TEMPLATE_MAX_BYTES");
        // 最老的条目（structure 用 index=0）应已被淘汰
        let oldest = TemplateKey::new(vec![0, 0], vec![0]);
        assert!(cache.lookup(&oldest).is_none());
        let newest_index = count - 1;
        let newest = TemplateKey::new(
            vec![(newest_index & 0xFF) as u8, ((newest_index >> 8) & 0xFF) as u8],
            vec![newest_index as u8],
        );
        assert!(cache.lookup(&newest).is_some(), "最新条目保留");
    }

    #[test]
    fn lru_replaces_same_key_and_updates_order_on_hit() {
        let mut cache = TemplateCache::new();
        let key_a = TemplateKey::new(vec![1], vec![1]);
        assert!(cache.insert(dummy_entry(1, vec![1], vec![1])));
        // 填满到 TEMPLATE_MAX_ENTRIES：A 是最早写入（最老）
        for index in 0..(TEMPLATE_MAX_ENTRIES as u32 - 1) {
            let mut structure = vec![0u8; 16];
            structure[0] = (index & 0xFF) as u8;
            structure[1] = ((index >> 8) & 0xFF) as u8;
            let mut constraint = vec![1u8; 4];
            constraint[0] = (index & 0xFF) as u8;
            constraint[1] = ((index >> 8) & 0xFF) as u8;
            assert!(cache.insert(dummy_entry(100 + index, structure, constraint)));
        }
        assert_eq!(cache.stats().entries, TEMPLATE_MAX_ENTRIES);
        // 命中 A 刷新 last_used → 插入 C 时淘汰的是 filler 0 而不是 A
        assert!(cache.lookup(&key_a).is_some());
        assert!(cache.insert(dummy_entry(999, vec![9], vec![9])));
        assert!(cache.lookup(&key_a).is_some(), "命中刷新 LRU 后 A 不应被淘汰");
        let filler0 = TemplateKey::new({
            let mut s = vec![0u8; 16]; s[0] = 0; s[1] = 0; s
        }, {
            let mut c = vec![1u8; 4]; c[0] = 0; c[1] = 0; c
        });
        assert!(cache.lookup(&filler0).is_none(), "最老的 filler 应被淘汰");
        let stats = cache.stats();
        // TemplateCache::lookup 仅移动 LRU；hits/misses 计数由 probe_live 维护
        assert_eq!(stats.misses, 0);
        // 同 key 重写替换而不是重复条目
        assert!(cache.insert(dummy_entry(4, vec![1], vec![1])));
        assert_eq!(cache.stats().entries, TEMPLATE_MAX_ENTRIES);
        assert_eq!(cache.lookup(&key_a).unwrap().template_id, 4);
    }

    #[test]
    fn lru_byte_budget_and_oversized_entry_rejected() {
        let mut cache = TemplateCache::new();
        // 单条超过 TEMPLATE_MAX_BYTES 拒绝，不淘汰旧条目
        assert!(cache.insert(dummy_entry(1, vec![1], vec![1])));
        let huge = vec![0u8; TEMPLATE_MAX_BYTES];
        assert!(!cache.insert(dummy_entry(2, huge, vec![1])));
        assert_eq!(cache.stats().entries, 1);
        assert!(cache.lookup(&TemplateKey::new(vec![1], vec![1])).is_some());

        // 多条大结构 → 触发字节预算淘汰
        let mut cache = TemplateCache::new();
        let big = 64 * 1024;
        let count = (TEMPLATE_MAX_BYTES / big) as u32 + 8;
        for index in 0..count {
            let mut structure = vec![0u8; big];
            structure[0] = index as u8;
            structure[1] = (index >> 8) as u8;
            assert!(cache.insert(dummy_entry(index + 1, structure, vec![index as u8])));
            let stats = cache.stats();
            assert!(stats.bytes <= TEMPLATE_MAX_BYTES, "bytes 不超 TEMPLATE_MAX_BYTES at {index}");
            assert!(stats.entries <= TEMPLATE_MAX_ENTRIES);
        }
        assert!(cache.stats().entries < count as usize, "字节预算应触发淘汰");
    }

    #[test]
    fn digest_with_structure_matches_combined_digest() {
        let structure: &[u8] = b"canonical-structure-bytes";
        let constraint: &[u8] = b"constraint-key-bytes";
        let structure_digest = fnv1a64_of(&[structure]);
        assert_eq!(
            digest_with_structure(structure_digest, constraint),
            digest_of(structure, constraint),
        );
        assert_eq!(
            fnv1a64_of(&[structure, constraint]),
            digest_of(structure, constraint),
        );
        assert_eq!(
            digest_with_structure(fnv1a64_of(&[b""]), constraint),
            digest_of(b"", constraint),
        );
    }

    #[test]
    fn constraint_key_normalizes_zero_and_float_env_translation() {
        let empty = build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &[], 0.0, 0.0, 0, 0,
        ).unwrap();
        // -0.0 与 +0.0 在键中归一为同字节
        let zero_neg = build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &[], -0.0, -0.0, 0, 0,
        ).unwrap();
        let zero_pos = build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &[], 0.0, 0.0, 0, 0,
        ).unwrap();
        assert_eq!(zero_neg, zero_pos);
        assert_eq!(empty, zero_pos);

        // floats 相对根内容原点：整体平移 origin+floats 不改变 constraintKey
        let floats_a = [(0u8, 10.0f32, 0.0f32, 20.0f32, 30.0f32)];
        let floats_b = [(0u8, 110.0f32, 100.0f32, 120.0f32, 30.0f32)];
        let a = build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &floats_a, 0.0, 0.0, 0, 0,
        ).unwrap();
        let b = build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &floats_b, 100.0, 100.0, 0, 0,
        ).unwrap();
        assert_eq!(a, b, "float_env 平移等价");

        // bottom_rel<=0 丢弃
        let dropped = [(0u8, 10.0f32, 0.0f32, 10.0f32, 30.0f32)];
        let c = build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &dropped, 0.0, 10.0, 0, 0,
        ).unwrap();
        assert_eq!(a, build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &[(0u8, 10.0, 0.0, 20.0, 30.0)], 0.0, 0.0, 0, 0,
        ).unwrap());
        assert_eq!(build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &[(1u8, 0.0, 0.0, 0.0, 0.0)], 0.0, 0.0, 0, 0,
        ).unwrap(), empty, "空 float_env 为单字节 0");
        let _ = c;

        // NaN/±Inf/超 64 项 → Unusable
        assert!(build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &[(0u8, f32::NAN, 0.0, 20.0, 1.0)], 0.0, 0.0, 0, 0,
        ).is_err());
        assert!(build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &[(0u8, 0.0, 0.0, f32::INFINITY, 1.0)], 0.0, 0.0, 0, 0,
        ).is_err());
        let too_many: Vec<(u8, f32, f32, f32, f32)> = (0..65).map(|i| (0u8, i as f32, 0.0, 20.0, 1.0)).collect();
        assert!(build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &too_many, 0.0, 0.0, 0, 0,
        ).is_err());
        // metrics_rev / viewport_gen / forced 任一不同 → key 不同
        let rev1 = build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &[], 0.0, 0.0, 0, 1,
        ).unwrap();
        assert_ne!(empty, rev1);
        let vp1 = build_constraint_key(
            480.0, 600.0, None, 15.0, 16.0, &[], 0.0, 0.0, 1, 0,
        ).unwrap();
        assert_ne!(empty, vp1);
        let forced = build_constraint_key(
            480.0, 600.0, Some((100.0, None)), 15.0, 16.0, &[], 0.0, 0.0, 0, 0,
        ).unwrap();
        assert_ne!(empty, forced);
    }
}
