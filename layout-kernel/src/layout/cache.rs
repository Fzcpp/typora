use super::*;
use std::collections::{HashMap, HashSet};

use crate::v2_template::{
    self, build_constraint_key, canonicalize_subtree, collect_preorder, TemplateEntry, TemplateKey,
    TemplateLine, TemplateNode, TemplateRootMeta,
};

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
    index: usize,
    out: Option<BoxRecord>,
    lines: Option<Vec<LineBox>>,
    padding_box: Option<[f32; 4]>,
    effective_font: Option<f32>,
    subgrid_origin: Option<(usize, usize, usize, usize)>,
}

/// 一个缓存边界（BFC/flex/grid item/绝对定位盒）的整棵结果快照。
/// 稳定 slot 下标 + 键逐 bit 相等且脏集合未命中时，绝对坐标原样写回，与全量重排 bit 等价。
#[derive(Clone)]
pub struct CachedSubtree {
    key: CallKey,
    laid: Laid,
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
}

/// 每帧交给内核的失效集合 + 跨帧复用的子树缓存（键 = 稳定 slot 下标）。
pub struct LayoutCache {
    pub(super) dirty: HashSet<usize>,
    entries: HashMap<usize, CachedSubtree>,
    hits: u32,
    misses: u32,
    reflow_nodes: u32,
    template_mode: TemplateMode,
    template_disable: bool,
}

impl LayoutCache {
    pub fn new(dirty: HashSet<usize>, entries: HashMap<usize, CachedSubtree>) -> Self {
        Self {
            dirty, entries, hits: 0, misses: 0, reflow_nodes: 0,
            template_mode: TemplateMode::Off, template_disable: false,
        }
    }

    pub(crate) fn configure_template(&mut self, mode: TemplateMode, disable: bool) {
        self.template_mode = mode;
        self.template_disable = disable;
    }

    pub fn into_parts(self) -> (HashMap<usize, CachedSubtree>, u32, u32, u32) {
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
    key: CallKey,
    template: Option<PendingTemplate>,
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {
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
        if !self.is_bfc_root(index) { return CacheLookup::None; }
        let key = CallKey::new(border_x, border_y, containing_width, containing_height, font, base, forced, floats);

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

        // 普通 LayoutCache 优先于模板查找。
        let ordinary_hit = match self.cache.as_ref() {
            Some(cache) => !cache.dirty.contains(&index)
                && cache.entries.get(&index).map(|entry| entry.key == key).unwrap_or(false),
            None => false,
        };
        if ordinary_hit {
            let entry = match self.cache.as_mut().and_then(|cache| cache.entries.remove(&index)) {
                Some(entry) => entry,
                None => return CacheLookup::None,
            };
            self.restore_cached(&entry);
            let laid = entry.laid;
            if let Some(cache) = self.cache.as_mut() {
                cache.hits = cache.hits.saturating_add(1);
                cache.entries.insert(index, entry);
            }
            return CacheLookup::Hit(laid);
        }
        if let Some(cache) = self.cache.as_mut() {
            cache.misses = cache.misses.saturating_add(1);
        }

        let mut pending_template: Option<PendingTemplate> = None;
        if is_live && !disabled && v2_template::has_entries() {
            if let Ok(canon) = canonicalize_subtree(&self.nodes, self.styles, index) {
                let floats_parts: Vec<(u8, f32, f32, f32, f32)> = floats.iter().map(|item| item.template_parts()).collect();
                if let Ok(constraint) = build_constraint_key(
                    containing_width, containing_height, forced, font, 16.0,
                    &floats_parts, origin_x, origin_y,
                    v2_template::current_viewport_gen(), canon.max_metrics_rev,
                ) {
                    let template_key = TemplateKey::new(canon.bytes, constraint);
                    if let Some(entry) = v2_template::probe_live(&template_key) {
                        let indices = collect_preorder(&self.nodes, index);
                        let target_x = border_x + entry.meta.origin_rel_x;
                        let target_y = border_y + entry.meta.origin_rel_y;
                        if let Some(laid) = self.restore_template(&indices, &entry, target_x, target_y) {
                            // 模板命中后写入普通 LayoutCache，后续帧直接 cache_hit。
                            let ticket = CacheTicket { index, key, template: None };
                            self.cache_store(ticket, laid);
                            return CacheLookup::Hit(laid);
                        }
                    }
                }
            }
        } else if is_warm && !disabled {
            if let Some(template_id) = warm_mark {
                if let Ok(canon) = canonicalize_subtree(&self.nodes, self.styles, index) {
                    let floats_parts: Vec<(u8, f32, f32, f32, f32)> = floats.iter().map(|item| item.template_parts()).collect();
                    if let Ok(constraint) = build_constraint_key(
                        containing_width, containing_height, forced, font, 16.0,
                        &floats_parts, origin_x, origin_y,
                        v2_template::current_viewport_gen(), canon.max_metrics_rev,
                    ) {
                        let digest = TemplateKey::new(canon.bytes.clone(), constraint.clone()).digest;
                        pending_template = Some(PendingTemplate {
                            template_id,
                            structure: canon.bytes,
                            constraint,
                            digest,
                            max_metrics_rev: canon.max_metrics_rev,
                            origin_rel_x: origin_x - border_x,
                            origin_rel_y: origin_y - border_y,
                        });
                    }
                }
            }
        }

        if let Some(cache) = self.cache.as_mut() {
            cache.reflow_nodes = cache.reflow_nodes.saturating_add(1);
        }
        CacheLookup::Store(CacheTicket { index, key, template: pending_template })
    }

    fn restore_cached(&mut self, entry: &CachedSubtree) {
        for node in &entry.nodes {
            let index = node.index;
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

    fn restore_template(&mut self, indices: &[usize], entry: &TemplateEntry, target_x: f32, target_y: f32) -> Option<Laid> {
        if indices.len() != entry.nodes.len() { return None; }
        for (position, index) in indices.iter().copied().enumerate() {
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
                let lines: Vec<LineBox> = node.lines.iter().map(|line| LineBox {
                    start: line.start as usize,
                    end: line.end as usize,
                    x: line.x_rel + target_x,
                    width: line.width,
                    baseline: line.baseline_rel + target_y,
                }).collect();
                self.out[index] = Some(BoxRecord { rect, content, lines });
                self.lines_of.remove(&index);
            } else {
                self.out[index] = None;
                self.lines_of.remove(&index);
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
            self.subgrid_origins.remove(&index);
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
            pending.template_id, pending.digest, pending.structure, pending.constraint, nodes, meta,
        );
        v2_template::insert_entry(entry);
    }

    pub(super) fn cache_store(&mut self, ticket: CacheTicket, laid: Laid) {
        if self.cache.is_none() { return; }
        let CacheTicket { index, key, template } = ticket;
        let mut stack = vec![index];
        let mut nodes: Vec<CachedNode> = Vec::new();
        while let Some(current) = stack.pop() {
            nodes.push(CachedNode {
                index: current,
                out: self.out[current].clone(),
                lines: self.lines_of.get(&current).cloned(),
                padding_box: self.padding_boxes[current],
                effective_font: self.effective_fonts[current],
                subgrid_origin: self.subgrid_origins.get(&current).copied(),
            });
            for kid in self.kids_of(current) { stack.push(kid); }
        }
        if let Some(cache) = self.cache.as_mut() {
            cache.entries.insert(index, CachedSubtree { key, laid, nodes });
        }
        if let Some(pending) = template {
            self.capture_template(index, pending, laid);
        }
    }
}
