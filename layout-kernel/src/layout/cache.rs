use super::*;
use std::collections::{HashMap, HashSet};

use crate::v2_template::{
    self, build_constraint_key, canonicalize_subtree, collect_preorder, TemplateEntry, TemplateKey,
    TemplateLine, TemplateNode, TemplateRootMeta,
};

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
    subgrid_origin: Option<(usize, usize, usize, usize)>,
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
    touched: HashSet<usize>,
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
            dirty, touched: HashSet::new(), entries, hits: 0, misses: 0, reflow_nodes: 0,
            template_mode: TemplateMode::Off, template_disable: false,
        }
    }

    pub(crate) fn configure_template(&mut self, mode: TemplateMode, disable: bool) {
        self.template_mode = mode;
        self.template_disable = disable;
    }

    pub(super) fn mark_touched(&mut self, index: usize) {
        self.touched.insert(index);
    }

    pub fn into_parts(self) -> (HashMap<usize, CachedSubtree>, u32, u32, u32, HashSet<usize>) {
        (self.entries, self.hits, self.misses, self.reflow_nodes, self.touched)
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
    absolute: bool,
    origin_rel_x: f32,
    origin_rel_y: f32,
    template: Option<PendingTemplate>,
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {
    /// 相对坐标缓存只服务纯流式子树：含 absolute/fixed（依赖外部 base）的子树
    /// 仍用绝对键，避免平移恢复把外部锚定的绝对盒一起搬走。
    pub(super) fn subtree_has_out_of_flow(&mut self, index: usize) -> bool {
        if let Some(cached) = self.out_of_flow_cache.get(&index) {
            return *cached;
        }
        if self.style_of(index).is_out_of_flow() {
            self.out_of_flow_cache.insert(index, true);
            return true;
        }
        let mut found = false;
        for kid in self.kids_of(index) {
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
        if !self.is_bfc_root(index) { return CacheLookup::None; }
        let relative = !self.subtree_has_out_of_flow(index);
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

        // 普通 LayoutCache 优先于模板查找。
        let ordinary_hit = match self.cache.as_ref() {
            Some(cache) => !cache.dirty.contains(&index)
                && cache.entries.get(&index).map(|entry| entry.key == key).unwrap_or(false),
            None => false,
        };
        if ordinary_hit {
            let mut entry = match self.cache.as_mut().and_then(|cache| cache.entries.remove(&index)) {
                Some(entry) => entry,
                None => return CacheLookup::None,
            };
            let (target_x, target_y) = if entry.absolute {
                (entry.origin_abs_x, entry.origin_abs_y)
            } else {
                (border_x + entry.origin_rel_x, border_y + entry.origin_rel_y)
            };
            let shifted = entry.last_target_x.to_bits() != target_x.to_bits()
                || entry.last_target_y.to_bits() != target_y.to_bits();
            let laid = self.restore_cached(&entry, target_x, target_y, shifted);
            entry.last_target_x = target_x;
            entry.last_target_y = target_y;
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
                        if let Some(laid) = self.restore_template(&indices, entry.as_ref(), target_x, target_y) {
                            // 模板命中后写入普通 LayoutCache，后续帧直接普通相对缓存命中。
                            let ticket = CacheTicket { index, key, absolute, origin_rel_x, origin_rel_y, template: None };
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
                        let digest = v2_template::digest_of(&canon.bytes, &constraint);
                        pending_template = Some(PendingTemplate {
                            template_id,
                            structure: canon.bytes,
                            constraint,
                            digest,
                            max_metrics_rev: canon.max_metrics_rev,
                            origin_rel_x,
                            origin_rel_y,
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

    fn restore_cached(&mut self, entry: &CachedSubtree, target_x: f32, target_y: f32, touch: bool) -> Laid {
        for node in &entry.nodes {
            let index = node.index;
            if touch { self.mark_touched(index); }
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
                let lines: Vec<LineBox> = node.out_lines.iter().map(|line| LineBox {
                    start: line.start,
                    end: line.end,
                    x: line.x_rel + target_x,
                    width: line.width,
                    baseline: line.baseline_rel + target_y,
                }).collect();
                self.out[index] = Some(BoxRecord { rect, content, lines });
            } else {
                self.out[index] = None;
            }
            if node.has_lines_map {
                let lines: Vec<LineBox> = node.lines_map.iter().map(|line| LineBox {
                    start: line.start,
                    end: line.end,
                    x: line.x_rel + target_x,
                    width: line.width,
                    baseline: line.baseline_rel + target_y,
                }).collect();
                self.lines_of.insert(index, lines);
            } else {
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
            match node.subgrid_origin {
                Some(origin) => { self.subgrid_origins.insert(index, origin); }
                None => { self.subgrid_origins.remove(&index); }
            }
        }
        Laid {
            rect: [
                entry.laid_rect_rel[0] + target_x,
                entry.laid_rect_rel[1] + target_y,
                entry.laid_rect_rel[2],
                entry.laid_rect_rel[3],
            ],
            content: [
                entry.laid_content_rel[0] + target_x,
                entry.laid_content_rel[1] + target_y,
                entry.laid_content_rel[2],
                entry.laid_content_rel[3],
            ],
            bottom_margin: entry.bottom_margin,
        }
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
        let CacheTicket { index, key, absolute, origin_rel_x, origin_rel_y, template } = ticket;
        let Some(root_record) = self.out.get(index).and_then(|entry| entry.as_ref()) else { return; };
        let origin_x = root_record.content[0];
        let origin_y = root_record.content[1];
        let mut stack = vec![index];
        let mut nodes: Vec<CachedNode> = Vec::new();
        while let Some(current) = stack.pop() {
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
                subgrid_origin: self.subgrid_origins.get(&current).copied(),
            };
            if let Some(record) = self.out[current].as_ref() {
                node.has_out = true;
                node.rect_rel = [record.rect[0] - origin_x, record.rect[1] - origin_y, record.rect[2], record.rect[3]];
                node.content_rel = [record.content[0] - origin_x, record.content[1] - origin_y, record.content[2], record.content[3]];
                node.out_lines = record.lines.iter().map(|line| CachedLine {
                    start: line.start,
                    end: line.end,
                    x_rel: line.x - origin_x,
                    width: line.width,
                    baseline_rel: line.baseline - origin_y,
                }).collect();
            }
            if let Some(lines) = self.lines_of.get(&current) {
                node.has_lines_map = true;
                node.lines_map = lines.iter().map(|line| CachedLine {
                    start: line.start,
                    end: line.end,
                    x_rel: line.x - origin_x,
                    width: line.width,
                    baseline_rel: line.baseline - origin_y,
                }).collect();
            }
            if let Some(pad) = self.padding_boxes[current] {
                node.has_padding = true;
                node.padding_rel = [pad[0] - origin_x, pad[1] - origin_y, pad[2], pad[3]];
            }
            nodes.push(node);
            for kid in self.kids_of(current) { stack.push(kid); }
        }
        let laid_rect_rel = [laid.rect[0] - origin_x, laid.rect[1] - origin_y, laid.rect[2], laid.rect[3]];
        let laid_content_rel = [laid.content[0] - origin_x, laid.content[1] - origin_y, laid.content[2], laid.content[3]];
        if let Some(cache) = self.cache.as_mut() {
            cache.entries.insert(index, CachedSubtree {
                key, absolute, origin_abs_x: origin_x, origin_abs_y: origin_y,
                origin_rel_x, origin_rel_y,
                last_target_x: origin_x, last_target_y: origin_y,
                laid_rect_rel, laid_content_rel,
                bottom_margin: laid.bottom_margin, nodes,
            });
        }
        if let Some(pending) = template {
            self.capture_template(index, pending, laid);
        }
    }
}
