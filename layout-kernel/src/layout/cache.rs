use super::*;
use std::collections::HashSet;

fn bits(value: f32) -> u32 { value.to_bits() }

/// 子树缓存的精确输入键：layout_box 的几何/上下文参数逐 bit 入键。
#[derive(Clone, PartialEq, Eq)]
pub(super) struct CallKey {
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
    fn new(
        border_x: f32, border_y: f32,
        containing_width: f32, containing_height: f32,
        font: f32, base: Option<[f32; 4]>,
        forced: Forced, floats: &[block::FloatBox],
    ) -> Self {
        CallKey {
            border_x: bits(border_x),
            border_y: bits(border_y),
            containing_width: bits(containing_width),
            containing_height: bits(containing_height),
            font: bits(font),
            base: base.map(|b| [bits(b[0]), bits(b[1]), bits(b[2]), bits(b[3])]),
            forced: forced.map(|(w, h)| (bits(w), h.map(bits))),
            floats: floats.iter().map(|item| item.cache_bits()).collect(),
        }
    }
}

#[derive(Clone)]
struct CachedNode {
    path: String,
    out: Option<Box0>,
    lines: Option<Vec<LineBox>>,
    padding_box: Option<[f32; 4]>,
    effective_font: Option<f32>,
    subgrid_origin: Option<(usize, usize, usize, usize)>,
}

/// 一个缓存边界（BFC/flex/grid/item/绝对定位盒）的整棵结果快照。
/// 键逐 bit 相等且脏集合未命中时，绝对坐标原样写回（不做相对平移），与全量重排 bit 等价。
#[derive(Clone)]
pub struct CachedSubtree {
    key: CallKey,
    laid: Laid,
    nodes: Vec<CachedNode>,
}

/// 每帧交给内核的失效集合 + 跨帧复用的子树缓存。
pub struct LayoutCache {
    pub(super) dirty: HashSet<String>,
    entries: HashMap<String, CachedSubtree>,
    hits: u32,
    misses: u32,
    reflow_nodes: u32,
}

impl LayoutCache {
    pub fn new(dirty: HashSet<String>, entries: HashMap<String, CachedSubtree>) -> Self {
        Self { dirty, entries, hits: 0, misses: 0, reflow_nodes: 0 }
    }

    pub fn into_parts(self) -> (HashMap<String, CachedSubtree>, u32, u32, u32) {
        (self.entries, self.hits, self.misses, self.reflow_nodes)
    }

    pub fn entry_count(&self) -> usize { self.entries.len() }

    pub(super) fn note_reflow(&mut self) {
        self.reflow_nodes = self.reflow_nodes.saturating_add(1);
    }
}

pub(super) enum CacheLookup {
    Hit(Laid),
    Store(CacheTicket),
    None,
}

pub(super) struct CacheTicket {
    index: usize,
    path: String,
    key: CallKey,
}

impl<'a> Engine<'a> {
    pub(super) fn cache_lookup(
        &mut self,
        index: usize,
        border_x: f32, border_y: f32,
        containing_width: f32, containing_height: f32,
        font: f32, base: Option<[f32; 4]>, forced: Forced,
        floats: &[block::FloatBox],
    ) -> CacheLookup {
        if self.cache.is_none() { return CacheLookup::None; }
        // subgrid/网格子项依赖父轨约束，第一版保守不缓存。
        if !self.grid_parents.is_empty() { return CacheLookup::None; }
        if !self.is_bfc_root(index) { return CacheLookup::None; }
        let key = CallKey::new(border_x, border_y, containing_width, containing_height, font, base, forced, floats);
        let path = self.nodes[index].path.clone();
        let hit = {
            let cache = match self.cache.as_mut() { Some(cache) => cache, None => return CacheLookup::None };
            if cache.dirty.contains(&path) {
                cache.misses = cache.misses.saturating_add(1);
                cache.reflow_nodes = cache.reflow_nodes.saturating_add(1);
                false
            } else {
                match cache.entries.get(&path) {
                    Some(entry) if entry.key == key => true,
                    _ => {
                        cache.misses = cache.misses.saturating_add(1);
                        cache.reflow_nodes = cache.reflow_nodes.saturating_add(1);
                        false
                    }
                }
            }
        };
        if hit {
            let entry = match self.cache.as_mut().and_then(|cache| cache.entries.remove(&path)) {
                Some(entry) => entry,
                None => return CacheLookup::None,
            };
            self.restore_cached(&entry);
            let laid = entry.laid;
            if let Some(cache) = self.cache.as_mut() {
                cache.hits = cache.hits.saturating_add(1);
                cache.entries.insert(path, entry);
            }
            return CacheLookup::Hit(laid);
        }
        CacheLookup::Store(CacheTicket { index, path, key })
    }

    fn restore_cached(&mut self, entry: &CachedSubtree) {
        for node in &entry.nodes {
            let index = match self.path_index.get(node.path.as_str()) {
                Some(index) => *index,
                None => continue,
            };
            self.out[index] = node.out.clone();
            match &node.lines {
                Some(lines) => { self.lines_of.insert(index, lines.clone()); }
                None => { self.lines_of.remove(&index); }
            }
            self.padding_boxes[index] = node.padding_box;
            self.effective_fonts[index] = node.effective_font;
            match node.subgrid_origin {
                Some(origin) => { self.subgrid_origins.insert(index, origin); }
                None => { self.subgrid_origins.remove(&index); }
            }
        }
    }

    pub(super) fn cache_store(&mut self, ticket: CacheTicket, laid: Laid) {
        if self.cache.is_none() { return; }
        let mut stack = vec![ticket.index];
        let mut nodes: Vec<CachedNode> = Vec::new();
        while let Some(index) = stack.pop() {
            nodes.push(CachedNode {
                path: self.nodes[index].path.clone(),
                out: self.out[index].clone(),
                lines: self.lines_of.get(&index).cloned(),
                padding_box: self.padding_boxes[index],
                effective_font: self.effective_fonts[index],
                subgrid_origin: self.subgrid_origins.get(&index).copied(),
            });
            for kid in self.kids_of(index) { stack.push(kid); }
        }
        if let Some(cache) = self.cache.as_mut() {
            cache.entries.insert(ticket.path, CachedSubtree { key: ticket.key, laid, nodes });
        }
    }
}
