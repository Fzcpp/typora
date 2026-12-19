//! Step2b 内核层测试：v2 子树缓存 + 失效传播（脏位请求）与 Full oracle 逐 bit 等价。
use layout_kernel::layout::MEASURE_ABS_SKIP_MODE;
use layout_kernel::v2::step;
use std::collections::BTreeMap;

struct W { buf: Vec<u8> }
impl W {
    fn new() -> Self { Self { buf: Vec::new() } }
    fn u8(&mut self, v: u8) { self.buf.push(v); }
    fn u16(&mut self, v: u16) { self.buf.extend_from_slice(&v.to_le_bytes()); }
    fn u32le(&mut self, v: u32) { self.buf.extend_from_slice(&v.to_le_bytes()); }
    fn f32(&mut self, v: f32) { self.u32le(v.to_bits()); }
    fn varint(&mut self, mut v: u32) {
        loop {
            let mut b = (v & 0x7F) as u8;
            v >>= 7;
            if v != 0 { b |= 0x80; }
            self.buf.push(b);
            if v == 0 { break; }
        }
    }
    fn string(&mut self, s: &str) { self.varint(s.len() as u32); self.buf.extend_from_slice(s.as_bytes()); }
    fn opt_f32(&mut self, v: Option<f32>) { match v { Some(x) => { self.u8(1); self.f32(x); } None => self.u8(0) } }
    fn opt_str(&mut self, v: Option<&str>) { match v { Some(s) => { self.u8(1); self.string(s); } None => self.u8(0) } }
    fn opt_u32(&mut self, v: Option<u32>) { match v { Some(x) => { self.u8(1); self.varint(x); } None => self.u8(0) } }
    fn opt_advances(&mut self, v: Option<&[f32]>) {
        match v {
            Some(values) => { self.u8(1); self.varint(values.len() as u32); for x in values { self.f32(*x); } }
            None => self.u8(0),
        }
    }
    fn opt_bytes(&mut self, v: Option<Vec<u8>>) {
        match v { Some(bytes) => { self.u8(1); self.buf.extend_from_slice(&bytes); } None => self.u8(0) }
    }
    fn finish(self) -> Vec<u8> { self.buf }
}

fn style_record(pairs: &[(&str, &str)]) -> Vec<u8> {
    let mut w = W::new();
    w.varint(pairs.len() as u32);
    for (key, value) in pairs {
        w.string(key);
        w.u8(1);
        w.string(value);
    }
    w.finish()
}

fn empty_bundle() -> Vec<u8> {
    let mut w = W::new();
    w.string("");
    w.u8(0); w.u8(0); w.u8(0);
    w.u32le(0);
    w.finish()
}

fn label_bundle(text: &str, width: f32, advances: &[f32]) -> Vec<u8> {
    let mut w = W::new();
    w.string(text);
    w.u8(1);
    w.varint(1);
    w.u8(0);
    w.f32(width); w.f32(10.0); w.f32(4.0);
    w.opt_f32(Some(20.0)); w.opt_f32(Some(width));
    w.f32(10.0);
    w.opt_str(Some(text));
    w.opt_u32(Some(0));
    w.opt_advances(Some(advances));
    w.f32(10.0); w.f32(20.0);
    w.u8(0);
    w.opt_f32(Some(20.0));
    w.u8(0);
    w.u8(1);
    w.f32(width); w.f32(10.0); w.f32(4.0);
    w.opt_f32(Some(20.0));
    w.f32(7.0); w.f32(10.0); w.f32(10.0); w.f32(20.0);
    w.u8(1);
    w.f32(10.0); w.f32(4.0); w.f32(10.0);
    w.opt_f32(Some(20.0));
    w.f32(10.0); w.f32(20.0);
    w.opt_f32(Some(20.0)); w.opt_f32(Some(12.0));
    w.u32le(0);
    w.finish()
}

#[derive(Clone)]
struct NodeSpec { id: u32, parent: Option<u32>, order: u32, style_id: u32, text_ref: u32, tag: &'static str }
impl NodeSpec {
    fn plain(id: u32, parent: Option<u32>, order: u32, style_id: u32, text_ref: u32) -> Self {
        Self { id, parent, order, style_id, text_ref, tag: "div" }
    }
    fn write(&self, w: &mut W) {
        w.varint(self.id);
        w.varint(self.parent.unwrap_or(0xFFFF_FFFF));
        w.varint(self.order);
        w.varint(self.style_id);
        w.varint(self.text_ref);
        w.string(self.tag);
        w.varint(1); w.varint(1);
        w.u8(0);
    }
}

fn header(w: &mut W, kind: u8, frame_id: u32, viewport: (f32, f32), tree: &str) {
    w.buf.extend_from_slice(b"LK2\0");
    w.u16(2); w.u8(kind); w.u8(0);
    w.u32le(frame_id);
    w.f32(viewport.0); w.f32(viewport.1); w.f32(1.0);
    w.string(tree);
}

fn full_frame(tree: &str, frame_id: u32, viewport: (f32, f32), roots: &[u32], styles: &[(u32, Vec<u8>)], texts: &[(u32, Vec<u8>)], nodes: &[NodeSpec]) -> Vec<u8> {
    let mut w = W::new();
    header(&mut w, 0, frame_id, viewport, tree);
    w.varint(roots.len() as u32);
    for id in roots { w.varint(*id); }
    w.varint(styles.len() as u32);
    for (id, record) in styles { w.varint(*id); w.buf.extend_from_slice(record); }
    w.varint(texts.len() as u32);
    for (id, bundle) in texts { w.varint(*id); w.buf.extend_from_slice(bundle); }
    w.varint(nodes.len() as u32);
    for node in nodes { node.write(&mut w); }
    w.finish()
}

fn delta_frame(tree: &str, frame_id: u32, viewport: (f32, f32), ops: &[Vec<u8>]) -> Vec<u8> {
    let mut w = W::new();
    header(&mut w, 1, frame_id, viewport, tree);
    w.varint(ops.len() as u32);
    for op in ops { w.buf.extend_from_slice(op); }
    w.finish()
}

fn delta_op(opcode: u8, payload: impl FnOnce(&mut W)) -> Vec<u8> {
    let mut w = W::new();
    w.u8(opcode);
    payload(&mut w);
    w.finish()
}

#[derive(Debug, Clone, PartialEq)]
struct BoxOut { id: u32, rect: [u32; 4], content: [u32; 4] }
#[derive(Debug, Clone, PartialEq)]
struct LineOut { id: u32, rev: u32, lines: Vec<(u32, u32, u32, u32, u32)> }

#[derive(Debug, Clone, Default)]
struct Stats { cache_hits: u32, cache_misses: u32, invalidated: u32, reflow: u32 }

struct R<'a> { data: &'a [u8], pos: usize }
impl<'a> R<'a> {
    fn new(data: &'a [u8]) -> Self { Self { data, pos: 0 } }
    fn take(&mut self, n: usize) -> &'a [u8] {
        let out = &self.data[self.pos..self.pos + n];
        self.pos += n;
        out
    }
    fn u8(&mut self) -> u8 { self.take(1)[0] }
    fn u16(&mut self) -> u16 { u16::from_le_bytes(self.take(2).try_into().unwrap()) }
    fn u32le(&mut self) -> u32 { u32::from_le_bytes(self.take(4).try_into().unwrap()) }
    fn f32(&mut self) -> f32 { f32::from_bits(self.u32le()) }
    fn varint(&mut self) -> u32 {
        let mut value = 0u32;
        for index in 0..5 {
            let b = self.u8();
            value |= ((b & 0x7F) as u32) << (index * 7);
            if b & 0x80 == 0 { return value; }
        }
        panic!("bad varint");
    }
}

struct Out { status: u8, frame_id: u32, flags: u8, stats: Stats, boxes: Vec<BoxOut>, lines: Vec<LineOut>, removed: Vec<u32> }

fn decode(out: &[u8]) -> Out {
    let mut r = R::new(out);
    assert_eq!(r.take(4), b"LKO2");
    assert_eq!(r.u16(), 2);
    let status = r.u8();
    let frame_id = r.u32le();
    let flags = r.u8();
    let mut stats = Stats::default();
    for slot in 0..8 {
        let value = r.varint();
        match slot { 0 => stats.cache_hits = value, 1 => stats.cache_misses = value, 2 => stats.invalidated = value, 3 => stats.reflow = value, _ => {} }
    }
    let full = flags & 1 == 1;
    let mut removed = Vec::new();
    let boxes;
    let lines;
    if full {
        boxes = read_boxes(&mut r, true);
        lines = read_lines(&mut r);
    } else {
        let count = r.varint() as usize;
        for _ in 0..count { removed.push(r.varint()); }
        boxes = read_boxes(&mut r, false);
        lines = read_lines(&mut r);
    }
    assert_eq!(r.pos, out.len(), "trailing bytes");
    Out { status, frame_id, flags, stats, boxes, lines, removed }
}

fn read_boxes(r: &mut R, full: bool) -> Vec<BoxOut> {
    let count = r.varint() as usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let id = r.varint();
        let bflags = r.u8();
        if full { assert_eq!(bflags, 3); } else { assert!(bflags != 0); }
        let rect = [r.f32().to_bits(), r.f32().to_bits(), r.f32().to_bits(), r.f32().to_bits()];
        let content = [r.f32().to_bits(), r.f32().to_bits(), r.f32().to_bits(), r.f32().to_bits()];
        out.push(BoxOut { id, rect, content });
    }
    out
}

fn read_lines(r: &mut R) -> Vec<LineOut> {
    let entries = r.varint() as usize;
    let mut out = Vec::with_capacity(entries);
    for _ in 0..entries {
        let id = r.varint();
        let rev = r.u32le();
        let count = r.varint() as usize;
        let mut lines = Vec::with_capacity(count);
        for _ in 0..count {
            let start = r.varint();
            let end = r.varint();
            let x = r.f32().to_bits();
            let width = r.f32().to_bits();
            let baseline = r.f32().to_bits();
            lines.push((start, end, x, width, baseline));
        }
        out.push(LineOut { id, rev, lines });
    }
    out
}

#[derive(Default)]
struct Snapshot { boxes: BTreeMap<u32, BoxOut>, lines: BTreeMap<u32, LineOut> }
impl Snapshot {
    fn from_full(out: &Out) -> Self {
        let mut snap = Snapshot::default();
        for item in &out.boxes { snap.boxes.insert(item.id, item.clone()); }
        for item in &out.lines { snap.lines.insert(item.id, item.clone()); }
        snap
    }
    fn apply(&mut self, out: &Out) {
        for id in &out.removed { self.boxes.remove(id); self.lines.remove(id); }
        for item in &out.boxes { self.boxes.insert(item.id, item.clone()); }
        for item in &out.lines {
            let entry = self.lines.entry(item.id).or_insert(LineOut { id: item.id, rev: 0, lines: Vec::new() });
            if item.rev >= entry.rev { *entry = item.clone(); }
        }
    }
}

fn style_pairs(key: &str) -> Vec<(&'static str, &'static str)> {
    let mut map: BTreeMap<&'static str, &'static str> = BTreeMap::new();
    let base: Vec<(&'static str, &'static str)> = vec![
        ("display", "block"), ("position", "static"), ("boxSizing", "content-box"),
        ("width", "auto"), ("height", "auto"), ("minWidth", "auto"), ("minHeight", "auto"),
        ("maxWidth", "none"), ("maxHeight", "none"),
        ("marginTop", "0px"), ("marginRight", "0px"), ("marginBottom", "0px"), ("marginLeft", "0px"),
        ("paddingTop", "0px"), ("paddingRight", "0px"), ("paddingBottom", "0px"), ("paddingLeft", "0px"),
        ("borderTopWidth", "0px"), ("borderRightWidth", "0px"), ("borderBottomWidth", "0px"), ("borderLeftWidth", "0px"),
        ("top", "auto"), ("right", "auto"), ("bottom", "auto"), ("left", "auto"),
        ("fontSize", "15px"), ("lineHeight", "20px"), ("whiteSpace", "normal"), ("textAlign", "start"),
        ("textIndent", "0px"), ("float", "none"), ("clear", "none"), ("overflow", "visible"),
        ("flexDirection", "row"), ("flexWrap", "nowrap"), ("flexGrow", "0"), ("flexShrink", "1"), ("flexBasis", "auto"),
        ("justifyContent", "normal"), ("alignItems", "normal"), ("alignSelf", "auto"), ("alignContent", "normal"),
    ];
    for (k, v) in base { map.insert(k, v); }
    let overrides: Vec<(&'static str, &'static str)> = match key {
        "body" => vec![("width", "480px")],
        "card" => vec![
            ("overflow", "hidden"), ("boxSizing", "border-box"), ("width", "240px"),
            ("marginTop", "4px"), ("marginRight", "4px"), ("marginBottom", "4px"), ("marginLeft", "4px"),
            ("paddingTop", "4px"), ("paddingRight", "4px"), ("paddingBottom", "4px"), ("paddingLeft", "4px"),
            ("borderTopWidth", "1px"), ("borderRightWidth", "1px"), ("borderBottomWidth", "1px"), ("borderLeftWidth", "1px"),
        ],
        "leaf" => vec![("overflow", "hidden"), ("width", "100px"), ("height", "30px"), ("marginTop", "2px"), ("marginBottom", "2px")],
        "leaf_wide" => vec![("overflow", "hidden"), ("width", "140px"), ("height", "30px"), ("marginTop", "2px"), ("marginBottom", "2px")],
        "leaf_paint" => vec![("overflow", "hidden"), ("opacity", "0.5"), ("width", "100px"), ("height", "30px"), ("marginTop", "2px"), ("marginBottom", "2px")],
        "label" => vec![],
        other => panic!("unknown style {other}"),
    };
    for (k, v) in overrides { map.insert(k, v); }
    map.into_iter().collect()
}

fn scene_styles() -> Vec<(u32, Vec<u8>)> {
    vec![
        (1, style_record(&style_pairs("body"))),
        (2, style_record(&style_pairs("card"))),
        (3, style_record(&style_pairs("leaf"))),
        (4, style_record(&style_pairs("label"))),
    ]
}

fn scene_texts() -> Vec<(u32, Vec<u8>)> {
    vec![(1, empty_bundle()), (2, label_bundle("AB", 20.0, &[10.0, 10.0]))]
}

fn scene_nodes() -> Vec<NodeSpec> {
    vec![
        NodeSpec { tag: "body", ..NodeSpec::plain(1, None, 0, 1, 1) },
        NodeSpec::plain(2, Some(1), 0, 2, 1),
        NodeSpec::plain(3, Some(2), 0, 3, 1),
        NodeSpec::plain(4, Some(2), 1, 3, 1),
        NodeSpec::plain(5, Some(2), 2, 4, 2),
    ]
}

fn bootstrap(tree: &str) -> Out {
    let frame = full_frame(tree, 1, (640.0, 480.0), &[1], &scene_styles(), &scene_texts(), &scene_nodes());
    decode(&step(&frame))
}

fn oracle_snapshot(tree: &str, viewport: (f32, f32), styles: &[(u32, Vec<u8>)], texts: &[(u32, Vec<u8>)], nodes: &[NodeSpec]) -> Snapshot {
    let frame = full_frame(tree, 900, viewport, &[1], styles, texts, nodes);
    let out = decode(&step(&frame));
    assert_eq!(out.status, 0, "oracle full");
    Snapshot::from_full(&out)
}

fn assert_stats(out: &Out, label: &str, hits: u32, misses: u32, invalidated: u32, reflow: u32) {
    assert_eq!(out.stats.cache_hits, hits, "{label}: cache_hits");
    assert_eq!(out.stats.cache_misses, misses, "{label}: cache_misses");
    assert_eq!(out.stats.invalidated, invalidated, "{label}: invalidated_nodes");
    assert_eq!(out.stats.reflow, reflow, "{label}: reflow_nodes");
}

#[test]
fn clean_boundary_hits_and_ancestors_invalidate_on_style_change() {
    let tree = "cache_style";
    let full = bootstrap(tree);
    assert_eq!(full.status, 0);
    assert_eq!(full.stats.cache_hits, 0, "Full 帧不复用旧缓存");
    assert!(full.stats.cache_misses >= 3, "card + leafA + leafB 三个 BFC 根应 miss，got {}", full.stats.cache_misses);
    let mut snap = Snapshot::from_full(&full);

    // leaf(3) 改宽：脏集合 = leaf + card + body（3 节点），leafB(4) 边界输入未变应命中。
    let ops = vec![
        delta_op(0x09, |w| { w.varint(5); w.buf.extend_from_slice(&style_record(&style_pairs("leaf_wide"))); }),
        delta_op(0x05, |w| { w.varint(3); w.varint(5); }),
    ];
    let out = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &ops)));
    assert_eq!(out.status, 0);
    assert_stats(&out, "clean style", 1, 2, 3, 4);
    let changed: Vec<u32> = out.boxes.iter().map(|b| b.id).collect();
    assert_eq!(changed, vec![3], "只有 leaf3 几何变化");
    snap.apply(&out);

    let mut styles = scene_styles();
    styles.push((5, style_record(&style_pairs("leaf_wide"))));
    let mut nodes = scene_nodes();
    nodes[2].style_id = 5;
    let oracle = oracle_snapshot("cache_style_oracle", (640.0, 480.0), &styles, &scene_texts(), &nodes);
    assert_eq!(snap.boxes, oracle.boxes, "缓存增量 rect/content 必须与 Full oracle bit 相等");
    for (id, left) in &snap.lines {
        let right = oracle.lines.get(id).expect("oracle lines");
        assert_eq!(left.lines, right.lines, "缓存增量行盒必须与 Full oracle bit 相等 id {id}");
    }
}

#[test]
fn text_change_hits_two_clean_boundaries_and_matches_oracle() {
    let tree = "cache_text";
    let full = bootstrap(tree);
    let mut snap = Snapshot::from_full(&full);
    let text3 = label_bundle("ABCDE", 50.0, &[10.0, 10.0, 10.0, 10.0, 10.0]);
    let ops = vec![
        delta_op(0x0A, |w| { w.varint(3); w.buf.extend_from_slice(&text3); }),
        delta_op(0x06, |w| { w.varint(5); w.varint(3); }),
    ];
    let out = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &ops)));
    assert_eq!(out.status, 0);
    assert_stats(&out, "text change", 2, 1, 3, 3);
    snap.apply(&out);
    let mut texts = scene_texts();
    texts.push((3, text3));
    let mut nodes = scene_nodes();
    nodes[4].text_ref = 3;
    let oracle = oracle_snapshot("cache_text_oracle", (640.0, 480.0), &scene_styles(), &texts, &nodes);
    assert_eq!(snap.boxes, oracle.boxes, "text delta 缓存增量与 oracle 一致");
    for (id, left) in &snap.lines {
        let right = oracle.lines.get(id).expect("oracle lines");
        assert_eq!(left.lines, right.lines, "text delta 行盒一致 id {id}");
    }
}

#[test]
fn paint_only_style_change_keeps_cache_and_emits_no_boxes() {
    let tree = "cache_paint";
    let full = bootstrap(tree);
    let mut snap = Snapshot::from_full(&full);
    let ops = vec![
        delta_op(0x09, |w| { w.varint(6); w.buf.extend_from_slice(&style_record(&style_pairs("leaf_paint"))); }),
        delta_op(0x05, |w| { w.varint(3); w.varint(6); }),
    ];
    let out = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &ops)));
    assert_eq!(out.status, 0);
    assert_stats(&out, "paint only", 1, 0, 0, 1);
    assert!(out.boxes.is_empty(), "paint-only 不改几何，delta 无 changed_boxes");
    assert!(out.lines.is_empty(), "paint-only 不改行盒");
    snap.apply(&out);
    let oracle = oracle_snapshot("cache_paint_oracle", (640.0, 480.0), &scene_styles(), &scene_texts(), &scene_nodes());
    assert_eq!(snap.boxes, oracle.boxes);
}

#[test]
fn viewport_change_clears_cache_and_matches_oracle() {
    let tree = "cache_viewport";
    let full = bootstrap(tree);
    let mut snap = Snapshot::from_full(&full);
    let out = decode(&step(&delta_frame(tree, 2, (600.0, 500.0), &[delta_op(0x01, |w| { w.f32(600.0); w.f32(500.0); w.f32(1.0); })])));
    assert_eq!(out.status, 0);
    assert_stats(&out, "viewport change", 0, 3, 5, 5);
    snap.apply(&out);
    let oracle = oracle_snapshot("cache_viewport_oracle", (600.0, 500.0), &scene_styles(), &scene_texts(), &scene_nodes());
    assert_eq!(snap.boxes, oracle.boxes);
}

#[test]
fn translated_subtree_hits_ordinary_cache_relative_key_and_matches_oracle() {
    let tree = "cache_translate";
    let full = bootstrap(tree);
    let mut snap = Snapshot::from_full(&full);
    assert!(full.stats.cache_misses >= 3, "initial full builds card/leaf boundaries");
    let style = style_record(&style_variant("body", &[("paddingTop", "10px")]));
    let ops = vec![
        delta_op(0x09, |w| { w.varint(10); w.buf.extend_from_slice(&style); }),
        delta_op(0x05, |w| { w.varint(1); w.varint(10); }),
    ];
    let out = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &ops)));
    assert_eq!(out.status, 0);
    assert!(out.stats.cache_hits >= 1, "平移后的子树应命中普通相对缓存，got {:?}", out.stats);
    snap.apply(&out);
    let mut styles = scene_styles();
    styles.push((10, style));
    let mut nodes = scene_nodes();
    nodes[0].style_id = 10;
    let oracle = oracle_snapshot("cache_translate_oracle", (640.0, 480.0), &styles, &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle, "relative translation cache");
}

#[test]
fn structural_remove_and_insert_matches_oracle_with_cache() {
    let tree = "cache_struct";
    let full = bootstrap(tree);
    let mut snap = Snapshot::from_full(&full);
    // 删除 leafB(4)，再在 card 下插新边界节点 6。
    let ops = vec![
        delta_op(0x03, |w| { w.varint(4); }),
        delta_op(0x02, |w| NodeSpec::plain(6, Some(2), 1, 3, 1).write(w)),
    ];
    let out = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &ops)));
    assert_eq!(out.status, 0);
    assert_eq!(out.removed, vec![4]);
    assert_stats(&out, "structural", 1, 2, 3, 4);
    snap.apply(&out);
    let mut nodes = scene_nodes();
    nodes.remove(3);
    nodes.push(NodeSpec::plain(6, Some(2), 1, 3, 1));
    let oracle = oracle_snapshot("cache_struct_oracle", (640.0, 480.0), &scene_styles(), &scene_texts(), &nodes);
    assert_eq!(snap.boxes, oracle.boxes);
    for (id, left) in &snap.lines {
        let right = oracle.lines.get(id).expect("oracle lines");
        assert_eq!(left.lines, right.lines, "structural lines id {id}");
    }
}

fn style_variant(key: &str, overrides: &[(&'static str, &'static str)]) -> Vec<(&'static str, &'static str)> {
    let mut map: BTreeMap<&'static str, &'static str> = style_pairs(key).into_iter().collect();
    for (k, v) in overrides { map.insert(k, v); }
    map.into_iter().collect()
}

fn assert_snapshot_matches_oracle(snap: &Snapshot, oracle: &Snapshot, label: &str) {
    assert_eq!(snap.boxes, oracle.boxes, "{label}: boxes mismatch");
    for id in snap.boxes.keys() {
        let left = snap.lines.get(id).map(|item| item.lines.as_slice()).unwrap_or(&[]);
        let right = oracle.lines.get(id).map(|item| item.lines.as_slice()).unwrap_or(&[]);
        assert_eq!(left, right, "{label}: lines mismatch id {id}");
    }
}

#[test]
fn long_deterministic_sequence_keeps_cache_bit_exact() {
    let tree = "cache_long";
    let full = bootstrap(tree);
    let mut snap = Snapshot::from_full(&full);
    let mut styles = scene_styles();
    let mut texts = scene_texts();
    let mut nodes = scene_nodes();
    let mut next_style = 10u32;
    let mut next_text = 10u32;
    let mut next_node = 10u32;
    let mut next_order = 3u32;
    let mut viewport = (640.0f32, 480.0f32);
    let mut frame_id = 2u32;
    let mut inserted: Vec<u32> = Vec::new();
    let mut total_hits = 0u32;
    let mut total_invalidations = 0u32;
    let mut total_misses = 0u32;
    let mut total_reflow = 0u32;
    for tick in 0..120u32 {
        let mut ops: Vec<Vec<u8>> = Vec::new();
        match tick % 6 {
            0 => {
                // leafA(3) 宽度循环变化（非继承样式，仅祖先失效）。
                let width: &'static str = if (tick / 6) % 2 == 0 { "140px" } else { "100px" };
                let pairs = style_variant("leaf", &[("width", width)]);
                let style_id = next_style; next_style += 1;
                styles.push((style_id, style_record(&pairs)));
                nodes[2].style_id = style_id;
                ops.push(delta_op(0x09, |w| { w.varint(style_id); w.buf.extend_from_slice(&style_record(&pairs)); }));
                ops.push(delta_op(0x05, |w| { w.varint(3); w.varint(style_id); }));
            }
            1 => {
                // label(5) 文本与度量变化。
                let text: &'static str = if (tick / 6) % 2 == 0 { "ABCDE" } else { "AB" };
                let width = text.len() as f32 * 10.0;
                let advances = vec![10.0; text.len()];
                let bundle = label_bundle(text, width, &advances);
                let text_id = next_text; next_text += 1;
                texts.push((text_id, bundle.clone()));
                nodes[4].text_ref = text_id;
                ops.push(delta_op(0x0A, |w| { w.varint(text_id); w.buf.extend_from_slice(&bundle); }));
                ops.push(delta_op(0x06, |w| { w.varint(5); w.varint(text_id); }));
            }
            2 => {
                // paint-only：opacity 变化不应标脏或改几何。
                let opacity: &'static str = if (tick / 6) % 2 == 0 { "0.5" } else { "1" };
                let pairs = style_variant("leaf", &[("opacity", opacity)]);
                let style_id = next_style; next_style += 1;
                styles.push((style_id, style_record(&pairs)));
                nodes[3].style_id = style_id;
                ops.push(delta_op(0x09, |w| { w.varint(style_id); w.buf.extend_from_slice(&style_record(&pairs)); }));
                ops.push(delta_op(0x05, |w| { w.varint(4); w.varint(style_id); }));
            }
            3 => {
                // leafB(4) display 显隐切换。
                let display: &'static str = if (tick / 6) % 2 == 0 { "none" } else { "block" };
                let pairs = style_variant("leaf", &[("display", display)]);
                let style_id = next_style; next_style += 1;
                styles.push((style_id, style_record(&pairs)));
                nodes[3].style_id = style_id;
                ops.push(delta_op(0x09, |w| { w.varint(style_id); w.buf.extend_from_slice(&style_record(&pairs)); }));
                ops.push(delta_op(0x05, |w| { w.varint(4); w.varint(style_id); }));
            }
            4 => {
                if tick % 12 == 4 && !inserted.is_empty() {
                    let id = inserted.pop().unwrap();
                    nodes.retain(|node| node.id != id);
                    ops.push(delta_op(0x03, |w| { w.varint(id); }));
                } else {
                    let id = next_node; next_node += 1;
                    let spec = NodeSpec::plain(id, Some(2), next_order, 3, 1);
                    next_order += 1;
                    ops.push(delta_op(0x02, |w| spec.write(w)));
                    nodes.push(spec);
                    inserted.push(id);
                }
            }
            _ => {
                viewport = if viewport.0 == 640.0 { (660.0, 520.0) } else { (640.0, 480.0) };
                ops.push(delta_op(0x01, |w| { w.f32(viewport.0); w.f32(viewport.1); w.f32(1.0); }));
            }
        }
        let out = decode(&step(&delta_frame(tree, frame_id, viewport, &ops)));
        frame_id += 1;
        assert_eq!(out.status, 0, "tick {tick}: status");
        total_hits += out.stats.cache_hits;
        total_misses += out.stats.cache_misses;
        total_invalidations += out.stats.invalidated;
        total_reflow += out.stats.reflow;
        snap.apply(&out);
        let oracle = oracle_snapshot("cache_long_oracle", viewport, &styles, &texts, &nodes);
        assert_snapshot_matches_oracle(&snap, &oracle, &format!("tick {tick}"));
    }
    // R2：相对坐标 CallKey 让纯平移子树命中普通缓存，命中数较绝对键基线（185）提高；
    // boxes/lines 仍逐步与 Full oracle 逐 bit 对比。
    assert_eq!(total_hits, 213, "120 步累计 cache_hits");
    assert_eq!(total_misses, 201, "120 步累计 cache_misses");
    assert_eq!(total_invalidations, 361, "120 步累计 invalidated_nodes");
    assert_eq!(total_reflow, 421, "120 步累计 reflow_nodes");
}

#[test]
fn full_replay_same_payload_reuses_subtree_cache_without_changing_output() {
    let tree = "cache_full_replay";
    let full = bootstrap(tree);
    assert_eq!(full.status, 0);
    assert_eq!(full.stats.cache_hits, 0, "首次 Full 冷缓存");
    assert!(full.stats.cache_misses >= 3, "首次 Full 建立边界缓存");
    let replay = decode(&step(&full_frame(tree, 2, (640.0, 480.0), &[1], &scene_styles(), &scene_texts(), &scene_nodes())));
    assert_eq!(replay.status, 0, "同 payload Full replay");
    assert!(replay.stats.cache_hits > 0, "同 payload Full 应复用旧子树缓存，got {:?}", replay.stats);
    assert!(replay.stats.cache_misses < full.stats.cache_misses, "misses 应少于冷启动");
    assert_eq!(replay.boxes, full.boxes, "Full replay boxes 逐 bit 相等");
    assert_eq!(replay.lines, full.lines, "Full replay lines 逐 bit 相等且 rev 延续");
    let snap = Snapshot::from_full(&replay);
    let oracle = oracle_snapshot("cache_full_replay_oracle", (640.0, 480.0), &scene_styles(), &scene_texts(), &scene_nodes());
    assert_snapshot_matches_oracle(&snap, &oracle, "full replay cache");

    // 输入变化（新样式/节点引用变化）→ 保守丢弃旧缓存，结果仍与 oracle 一致。
    let mut styles = scene_styles();
    styles.push((5, style_record(&style_pairs("leaf_wide"))));
    let mut nodes = scene_nodes();
    nodes[2].style_id = 5;
    let changed = decode(&step(&full_frame(tree, 3, (640.0, 480.0), &[1], &styles, &scene_texts(), &nodes)));
    assert_eq!(changed.status, 0, "变化 payload Full");
    assert_eq!(changed.stats.cache_hits, 0, "输入不兼容时不得复用旧缓存");
    let snap_changed = Snapshot::from_full(&changed);
    let oracle_changed = oracle_snapshot("cache_full_replay_oracle2", (640.0, 480.0), &styles, &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap_changed, &oracle_changed, "full changed cache");
}

#[test]
fn delta_transaction_rolls_back_partial_mutations_and_keeps_full_self_heal_exact() {
    let tree = "cache_rollback";
    let full = bootstrap(tree);
    assert_eq!(full.status, 0);
    let text3 = label_bundle("ABCDE", 50.0, &[10.0, 10.0, 10.0, 10.0, 10.0]);
    let out_text = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &[
        delta_op(0x0A, |w| { w.varint(3); w.buf.extend_from_slice(&text3); }),
        delta_op(0x06, |w| { w.varint(5); w.varint(3); }),
    ])));
    assert_eq!(out_text.status, 0, "准备文本变更");
    assert_eq!(out_text.lines.iter().find(|l| l.id == 5).unwrap().rev, 1, "label rev=1");

    // 失败帧：部分操作先成功（删整棵 card 子树、UpsertStyle、插新节点、改根样式），
    // 最后一个 SetText 引用已删除节点失败 → 全部按撤销日志回滚。
    let wide = style_record(&style_variant("leaf_wide", &[]));
    let failed = decode(&step(&delta_frame(tree, 3, (640.0, 480.0), &[
        delta_op(0x03, |w| { w.varint(2); }),
        delta_op(0x09, |w| { w.varint(5); w.buf.extend_from_slice(&wide); }),
        delta_op(0x02, |w| NodeSpec::plain(6, Some(1), 1, 1, 1).write(w)),
        delta_op(0x05, |w| { w.varint(1); w.varint(5); }),
        delta_op(0x06, |w| { w.varint(5); w.varint(3); }),
    ])));
    assert_eq!(failed.status, 2, "失败帧 protocol_error");
    assert!(failed.boxes.is_empty() && failed.lines.is_empty(), "失败帧 sections 为空");
    let after_error = decode(&step(&delta_frame(tree, 4, (640.0, 480.0), &[])));
    assert_eq!(after_error.status, 2, "协议错误后 awaiting_full");

    // 同 tree_key Full 自愈：payload 为失败前最后一帧的逻辑状态（文本 3 + node5.text_ref=3）。
    // 回滚若丢了 high_water/id_to_slot/line_states，这里会拒绝原 NodeId 或 rev 归零。
    let mut texts = scene_texts();
    texts.push((3, text3.clone()));
    let mut nodes = scene_nodes();
    nodes[4].text_ref = 3;
    let healed = decode(&step(&full_frame(tree, 5, (640.0, 480.0), &[1], &scene_styles(), &texts, &nodes)));
    assert_eq!(healed.status, 0, "Full 自愈成功（NodeId 未误记墓碑）");
    assert_eq!(healed.lines.iter().find(|l| l.id == 5).unwrap().rev, 1, "回滚恢复 line_states，rev 延续");
    let healed_snap = Snapshot::from_full(&healed);
    let oracle = oracle_snapshot("cache_rollback_oracle", (640.0, 480.0), &scene_styles(), &texts, &nodes);
    assert_snapshot_matches_oracle(&healed_snap, &oracle, "rollback heal");
}

#[test]
fn delta_transaction_rolls_back_move_order_text_invalidate_and_restores_cache() {
    let tree = "cache_rollback_moves";
    let full = bootstrap(tree);
    assert_eq!(full.status, 0);
    assert!(full.stats.cache_misses >= 3);
    let text3 = label_bundle("ABCDE", 50.0, &[10.0, 10.0, 10.0, 10.0, 10.0]);
    // 失败帧：MoveNode 3→root；SetChildrenOrder card=[5,4]；UpsertText 3 + SetText 5；
    // Invalidate(8) 清缓存；最后未知样式 SetStyle 失败。
    let failed = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &[
        delta_op(0x04, |w| { w.varint(3); w.varint(0xFFFF_FFFF); w.varint(5); }),
        delta_op(0x07, |w| { w.varint(2); w.varint(2); w.varint(5); w.varint(4); }),
        delta_op(0x0A, |w| { w.varint(3); w.buf.extend_from_slice(&text3); }),
        delta_op(0x06, |w| { w.varint(5); w.varint(3); }),
        delta_op(0x08, |w| { w.u8(8); w.u8(0); }),
        delta_op(0x05, |w| { w.varint(2); w.varint(99); }),
    ])));
    assert_eq!(failed.status, 2, "失败帧 protocol_error");
    assert_eq!(decode(&step(&delta_frame(tree, 3, (640.0, 480.0), &[]))).status, 2, "错误后 awaiting_full");
    // 原 payload Full 自愈：move/order/text 全部回滚且 Invalidate 清掉的缓存恢复（hits>0）。
    let healed = decode(&step(&full_frame(tree, 4, (640.0, 480.0), &[1], &scene_styles(), &scene_texts(), &scene_nodes())));
    assert_eq!(healed.status, 0, "Full 自愈");
    assert!(healed.stats.cache_hits > 0, "回滚恢复 Invalidate 清掉的 subtree_cache，got {:?}", healed.stats);
    let healed_snap = Snapshot::from_full(&healed);
    let oracle = oracle_snapshot("cache_rollback_moves_oracle", (640.0, 480.0), &scene_styles(), &scene_texts(), &scene_nodes());
    assert_snapshot_matches_oracle(&healed_snap, &oracle, "rollback moves heal");
    assert_eq!(healed.boxes, full.boxes, "回滚后 Full 输出与初始 Full bit 相等");
    assert_eq!(healed.lines, full.lines, "回滚后 Full 行盒与初始相同");
    // 自愈后的 delta 正常（使用恢复的 line_states/缓存）。
    let wide = style_record(&style_variant("leaf_wide", &[]));
    let after = decode(&step(&delta_frame(tree, 5, (640.0, 480.0), &[
        delta_op(0x09, |w| { w.varint(5); w.buf.extend_from_slice(&wide); }),
        delta_op(0x05, |w| { w.varint(3); w.varint(5); }),
    ])));
    assert_eq!(after.status, 0, "自愈后 delta 正常");
    assert_eq!(after.stats.cache_hits, 1, "clean boundary still hits after heal");
    let mut styles = scene_styles();
    styles.push((5, wide));
    let mut nodes = scene_nodes();
    nodes[2].style_id = 5;
    let oracle2 = oracle_snapshot("cache_rollback_moves_oracle2", (640.0, 480.0), &styles, &scene_texts(), &nodes);
    let mut snap_after = Snapshot::from_full(&healed);
    snap_after.apply(&after);
    assert_snapshot_matches_oracle(&snap_after, &oracle2, "post-heal delta");
}

#[test]
fn display_none_toggle_emits_zero_and_restored_changed_boxes_for_descendants() {
    let tree = "cache_display_toggle";
    let full = bootstrap(tree);
    assert_eq!(full.status, 0);
    let mut snap = Snapshot::from_full(&full);
    let hidden = style_record(&style_variant("card", &[("display", "none")]));
    let hid = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &[
        delta_op(0x09, |w| { w.varint(5); w.buf.extend_from_slice(&hidden); }),
        delta_op(0x05, |w| { w.varint(2); w.varint(5); }),
    ])));
    assert_eq!(hid.status, 0, "隐藏子树 delta");
    let mut hidden_ids: Vec<u32> = hid.boxes.iter().map(|b| b.id).collect();
    hidden_ids.sort_unstable();
    assert_eq!(hidden_ids, vec![1, 2, 3, 4, 5], "隐藏后 card 及后代发零盒，祖先 body 高度变化");
    assert!(hid.boxes.iter().filter(|b| (2..=5).contains(&b.id)).all(|b| b.rect == [0; 4] && b.content == [0; 4]));
    let label_lines = hid.lines.iter().find(|l| l.id == 5).expect("label 行盒需清空");
    assert!(label_lines.lines.is_empty() && label_lines.rev == 1, "隐藏清空行盒 rev+1");
    snap.apply(&hid);
    let mut styles = scene_styles();
    styles.push((5, hidden));
    let mut nodes = scene_nodes();
    nodes[1].style_id = 5;
    let oracle_hidden = oracle_snapshot("cache_display_hidden_oracle", (640.0, 480.0), &styles, &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle_hidden, "display none hide");

    let shown = style_record(&style_variant("card", &[("display", "block")]));
    let show = decode(&step(&delta_frame(tree, 3, (640.0, 480.0), &[
        delta_op(0x09, |w| { w.varint(6); w.buf.extend_from_slice(&shown); }),
        delta_op(0x05, |w| { w.varint(2); w.varint(6); }),
    ])));
    assert_eq!(show.status, 0, "显示子树 delta");
    let mut shown_ids: Vec<u32> = show.boxes.iter().map(|b| b.id).collect();
    shown_ids.sort_unstable();
    assert_eq!(shown_ids, vec![1, 2, 3, 4, 5], "恢复显示后 card 及后代发 changed boxes，祖先 body 恢复");
    assert!(show.lines.iter().any(|l| l.id == 5 && l.rev == 2 && !l.lines.is_empty()), "恢复行盒 rev 再+1");
    snap.apply(&show);
    styles.push((6, shown));
    nodes[1].style_id = 6;
    let oracle_shown = oracle_snapshot("cache_display_shown_oracle", (640.0, 480.0), &styles, &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle_shown, "display none show");
}

#[test]
fn large_dirty_subtree_keeps_oracle_exact_after_skipped_store() {
    let tree = "cache_large_dirty";
    let mut styles = scene_styles();
    styles.push((5, style_record(&style_pairs("leaf_wide"))));
    let mut nodes = vec![
        NodeSpec { tag: "body", ..NodeSpec::plain(1, None, 0, 1, 1) },
        NodeSpec::plain(2, Some(1), 0, 2, 1),
    ];
    for order in 0..300u32 {
        nodes.push(NodeSpec::plain(10 + order, Some(2), order, 3, 1));
    }
    let full = decode(&step(&full_frame(tree, 1, (640.0, 480.0), &[1], &styles, &scene_texts(), &nodes)));
    assert_eq!(full.status, 0, "large full");
    let mut snap = Snapshot::from_full(&full);

    // card(2) 子树 >256 节点：Delta 使其 dirty 后跳过普通缓存快照，结果仍必须与 Full oracle 逐 bit 一致。
    let ops = vec![
        delta_op(0x09, |w| { w.varint(5); w.buf.extend_from_slice(&style_record(&style_pairs("leaf_wide"))); }),
        delta_op(0x05, |w| { w.varint(12); w.varint(5); }),
    ];
    let out = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &ops)));
    assert_eq!(out.status, 0, "large delta 1");
    assert!(out.stats.cache_misses >= 1, "dirty card/leaf 至少一次 miss");
    snap.apply(&out);
    nodes[4].style_id = 5; // node_id 12
    let oracle = oracle_snapshot("cache_large_dirty_oracle1", (640.0, 480.0), &styles, &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle, "large dirty delta 1");

    // 后续帧继续改动另一个 leaf：上一帧被跳过的圈 card 快照不得留下陈旧变体。
    let ops2 = vec![delta_op(0x05, |w| { w.varint(13); w.varint(5); })];
    let out2 = decode(&step(&delta_frame(tree, 3, (640.0, 480.0), &ops2)));
    assert_eq!(out2.status, 0, "large delta 2");
    snap.apply(&out2);
    nodes[5].style_id = 5; // node_id 13
    let oracle2 = oracle_snapshot("cache_large_dirty_oracle2", (640.0, 480.0), &styles, &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle2, "large dirty delta 2");
}

#[test]
fn measure_pass_skips_out_of_flow_but_final_oracle_stays_bit_exact() {
    let tree = "measure_abs_oracle";
    let vp = (640.0, 480.0);
    let zero_margin = [
        ("marginTop", "0px"), ("marginRight", "0px"), ("marginBottom", "0px"), ("marginLeft", "0px"),
    ];
    let relwrap_pairs = {
        let mut pairs = vec![("position", "relative"), ("width", "120px"), ("height", "auto")];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let abs_pairs = {
        let mut pairs = vec![
            ("position", "absolute"), ("left", "7px"), ("top", "5px"),
            ("width", "60px"), ("height", "auto"), ("boxSizing", "content-box"),
        ];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let wide_abs_pairs = {
        let mut pairs = vec![
            ("position", "absolute"), ("left", "9px"), ("top", "3px"),
            ("width", "96px"), ("height", "auto"), ("boxSizing", "content-box"),
        ];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let fixed_pairs = {
        let mut pairs = vec![
            ("position", "fixed"), ("right", "8px"), ("bottom", "9px"),
            ("width", "44px"), ("height", "22px"), ("boxSizing", "content-box"),
        ];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let bottom_pairs = {
        let mut pairs = vec![
            ("position", "absolute"), ("bottom", "5px"), ("left", "6px"),
            ("width", "72px"), ("height", "auto"), ("boxSizing", "content-box"),
        ];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let flexcol_pairs = {
        let mut pairs = vec![
            ("display", "flex"), ("flexDirection", "column"), ("width", "240px"), ("height", "auto"),
        ];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let flexrow_pairs = {
        let mut pairs = vec![
            ("display", "flex"), ("flexDirection", "row"), ("width", "240px"), ("height", "auto"),
        ];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let grid_pairs = {
        let mut pairs = vec![("display", "grid"), ("width", "240px"), ("height", "auto")];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let mut styles = scene_styles();
    styles.extend([
        (10, style_record(&flexcol_pairs)),
        (11, style_record(&flexrow_pairs)),
        (12, style_record(&grid_pairs)),
        (13, style_record(&relwrap_pairs)),
        (14, style_record(&abs_pairs)),
        (15, style_record(&fixed_pairs)),
        (16, style_record(&bottom_pairs)),
    ]);
    let texts = scene_texts();
    let nodes = vec![
        NodeSpec::plain(1, None, 0, 1, 1),
        // column flex：主轴 auto 测量（flex.rs:573）包住含 abs/fixed/bottom-probe 的子项
        NodeSpec::plain(2, Some(1), 0, 10, 1),
        NodeSpec::plain(3, Some(2), 0, 13, 1),
        NodeSpec::plain(4, Some(3), 0, 14, 1),
        NodeSpec::plain(5, Some(4), 0, 4, 2),
        NodeSpec::plain(6, Some(4), 1, 14, 1),
        NodeSpec::plain(7, Some(6), 0, 4, 2),
        NodeSpec::plain(8, Some(3), 1, 15, 1),
        NodeSpec::plain(9, Some(8), 0, 4, 2),
        NodeSpec::plain(10, Some(3), 2, 16, 1),
        NodeSpec::plain(11, Some(10), 0, 4, 2),
        NodeSpec::plain(12, Some(10), 1, 14, 1),
        NodeSpec::plain(13, Some(12), 0, 4, 2),
        // row flex：交叉轴自然尺寸测量（flex.rs:795）包住 abs/fixed
        NodeSpec::plain(15, Some(1), 1, 11, 1),
        NodeSpec::plain(16, Some(15), 0, 13, 1),
        NodeSpec::plain(17, Some(16), 0, 14, 1),
        NodeSpec::plain(18, Some(17), 0, 4, 2),
        NodeSpec::plain(19, Some(16), 1, 15, 1),
        NodeSpec::plain(20, Some(19), 0, 4, 2),
        NodeSpec::plain(21, Some(15), 1, 13, 1),
        NodeSpec::plain(22, Some(21), 0, 4, 2),
        // grid：auto 行高测量（grid.rs:894）包住 abs/bottom-probe/fixed
        NodeSpec::plain(23, Some(1), 2, 12, 1),
        NodeSpec::plain(24, Some(23), 0, 13, 1),
        NodeSpec::plain(25, Some(24), 0, 14, 1),
        NodeSpec::plain(26, Some(25), 0, 4, 2),
        NodeSpec::plain(27, Some(24), 1, 16, 1),
        NodeSpec::plain(28, Some(27), 0, 4, 2),
        NodeSpec::plain(29, Some(24), 2, 15, 1),
        NodeSpec::plain(30, Some(29), 0, 4, 2),
        NodeSpec::plain(31, Some(23), 1, 13, 1),
        NodeSpec::plain(32, Some(31), 0, 4, 2),
    ];
    let full = decode(&step(&full_frame(tree, 1, vp, &[1], &styles, &texts, &nodes)));
    assert_eq!(full.status, 0, "measure abs full");
    let mut snap = Snapshot::from_full(&full);
    // 最终 pass 必须仍把 abs / fixed / bottom-probe / 嵌套 abs 子盒与行盒写完整。
    for id in [4u32, 8, 10, 12, 17, 19, 25, 27, 29] {
        let b = snap.boxes.get(&id).unwrap_or_else(|| panic!("missing out-of-flow box {id}"));
        assert!(f32::from_bits(b.rect[2]) > 0.0 && f32::from_bits(b.rect[3]) > 0.0, "box {id} has zero size: {:?}", b);
    }
    for id in [5u32, 7, 9, 11, 13, 18, 20, 26, 28, 30] {
        let l = snap.lines.get(&id).unwrap_or_else(|| panic!("missing lines inside out-of-flow child {id}"));
        assert!(!l.lines.is_empty(), "out-of-flow label {id} must have line boxes");
    }
    let oracle = oracle_snapshot("measure_abs_oracle_full", vp, &styles, &texts, &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle, "measure abs full oracle");

    // Delta：改 abs 子树样式宽度 + bottom-probe/fixed 内文本，并验证缓存往返后的最终盒仍逐 bit 等于 Full oracle。
    let text3 = label_bundle("ABCDE", 50.0, &[10.0, 10.0, 10.0, 10.0, 10.0]);
    let ops = vec![
        delta_op(0x09, |w| { w.varint(18); w.buf.extend_from_slice(&style_record(&wide_abs_pairs)); }),
        delta_op(0x05, |w| { w.varint(4); w.varint(18); }),
        delta_op(0x0A, |w| { w.varint(3); w.buf.extend_from_slice(&text3); }),
        delta_op(0x06, |w| { w.varint(11); w.varint(3); }),
        delta_op(0x06, |w| { w.varint(20); w.varint(3); }),
        delta_op(0x06, |w| { w.varint(30); w.varint(3); }),
    ];
    let out = decode(&step(&delta_frame(tree, 2, vp, &ops)));
    assert_eq!(out.status, 0, "measure abs delta");
    snap.apply(&out);
    let mut styles2 = styles.clone();
    styles2.push((18, style_record(&wide_abs_pairs)));
    let mut texts2 = texts.clone();
    texts2.push((3, text3));
    let mut nodes2 = nodes.clone();
    nodes2.iter_mut().find(|n| n.id == 4).unwrap().style_id = 18;
    for id in [11u32, 20, 30] { nodes2.iter_mut().find(|n| n.id == id).unwrap().text_ref = 3; }
    let oracle2 = oracle_snapshot("measure_abs_oracle_delta", vp, &styles2, &texts2, &nodes2);
    assert_snapshot_matches_oracle(&snap, &oracle2, "measure abs delta oracle");
}

#[test]
fn batch_insert_same_parent_matches_oracle() {
    let tree = "d2_batch_same_parent";
    let full = bootstrap(tree);
    assert_eq!(full.status, 0);
    let mut snap = Snapshot::from_full(&full);
    // 同帧向 card(2) 插入 3 个 leaf，order 乱序 2,0,1；既有子盒 order 0,1,2 并列时按 node_id 稳定排序。
    let n10 = NodeSpec::plain(10, Some(2), 2, 3, 1);
    let n11 = NodeSpec::plain(11, Some(2), 0, 3, 1);
    let n12 = NodeSpec::plain(12, Some(2), 1, 3, 1);
    let ops = vec![
        delta_op(0x02, |w| n10.write(w)),
        delta_op(0x02, |w| n11.write(w)),
        delta_op(0x02, |w| n12.write(w)),
    ];
    let out = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &ops)));
    assert_eq!(out.status, 0);
    assert_eq!(out.stats.invalidated, 5, "脏集 = card/body 祖先链 ∪ 3 个新子盒");
    assert!(out.removed.is_empty());
    let y = |id: u32| f32::from_bits(out.boxes.iter().find(|b| b.id == id).unwrap().rect[1]);
    assert!(y(11) < y(12) && y(12) < y(10), "乱序插入后三子应按 order 排列: y11={} y12={} y10={}", y(11), y(12), y(10));
    snap.apply(&out);
    let mut nodes = scene_nodes();
    nodes.extend([n10, n11, n12]);
    let oracle = oracle_snapshot("d2_batch_same_parent_oracle", (640.0, 480.0), &scene_styles(), &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle, "batch same parent");
}

#[test]
fn batch_insert_two_leaves_shared_ancestor_early_stop() {
    let tree = "d2_batch_two_leaves";
    let full = bootstrap(tree);
    assert_eq!(full.status, 0);
    let mut snap = Snapshot::from_full(&full);
    let n10 = NodeSpec::plain(10, Some(2), 3, 3, 1);
    let n11 = NodeSpec::plain(11, Some(2), 4, 3, 1);
    let ops = vec![
        delta_op(0x02, |w| n10.write(w)),
        delta_op(0x02, |w| n11.write(w)),
    ];
    let out = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &ops)));
    assert_eq!(out.status, 0);
    assert_eq!(out.stats.invalidated, 4, "两叶共享祖先只计一次: body/card/2 新叶");
    assert!(out.stats.cache_hits >= 2, "干净兄弟 leaf3/leaf4 边界应命中缓存: {:?}", out.stats);
    snap.apply(&out);
    let mut nodes = scene_nodes();
    nodes.push(n10);
    nodes.push(n11);
    let oracle = oracle_snapshot("d2_batch_two_leaves_oracle", (640.0, 480.0), &scene_styles(), &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle, "two leaves early stop");
}

#[test]
fn dirty_ancestor_invariant_survives_remove_move_reset() {
    let tree = "d2_dirty_invariant";
    let full = bootstrap(tree);
    assert_eq!(full.status, 0);
    let mut snap = Snapshot::from_full(&full);
    let mut nodes = scene_nodes();

    // 1) 删 leaf4：Remove 路径 dirty.remove 清理被删槽位。
    let removed = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &[delta_op(0x03, |w| { w.varint(4); })])));
    assert_eq!(removed.status, 0);
    assert_eq!(removed.removed, vec![4]);
    snap.apply(&removed);
    nodes.retain(|n| n.id != 4);
    let oracle1 = oracle_snapshot("d2_dirty_invariant_o1", (640.0, 480.0), &scene_styles(), &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle1, "after remove");

    // 2) Move leaf3 到 body：测试 move 后旧/新父级早停。
    let moved = decode(&step(&delta_frame(tree, 3, (640.0, 480.0), &[delta_op(0x04, |w| { w.varint(3); w.varint(1); w.varint(1); })])));
    assert_eq!(moved.status, 0);
    snap.apply(&moved);
    nodes.iter_mut().find(|n| n.id == 3).unwrap().parent = Some(1);
    nodes.iter_mut().find(|n| n.id == 3).unwrap().order = 1;
    let oracle2 = oracle_snapshot("d2_dirty_invariant_o2", (640.0, 480.0), &scene_styles(), &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle2, "after move");

    // 3) 插新叶到 card：验证删/移后祖先脏不变式下 invalidated 仍精确。
    let n10 = NodeSpec::plain(10, Some(2), 1, 3, 1);
    let ins = decode(&step(&delta_frame(tree, 4, (640.0, 480.0), &[delta_op(0x02, |w| n10.write(w))])));
    assert_eq!(ins.status, 0);
    assert_eq!(ins.stats.invalidated, 3, "插新叶: card/body + 新叶");
    snap.apply(&ins);
    nodes.push(n10);
    let oracle3 = oracle_snapshot("d2_dirty_invariant_o3", (640.0, 480.0), &scene_styles(), &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle3, "after insert");

    // 4) Reset 清空（dirty 清空）→ 空 Delta 被拒 → 同 key Full 重建 → 再插新叶。
    let reset = decode(&step(&delta_frame(tree, 5, (640.0, 480.0), &[delta_op(0x0B, |_| {})])));
    assert_eq!(reset.status, 0);
    assert!(reset.boxes.is_empty() && reset.lines.is_empty());
    assert_eq!(decode(&step(&delta_frame(tree, 6, (640.0, 480.0), &[]))).status, 2, "Reset 后下一帧必须 Full");
    let rebuilt = decode(&step(&full_frame(tree, 7, (640.0, 480.0), &[1], &scene_styles(), &scene_texts(), &nodes)));
    assert_eq!(rebuilt.status, 0);
    let mut snap2 = Snapshot::from_full(&rebuilt);
    let oracle4 = oracle_snapshot("d2_dirty_invariant_o4", (640.0, 480.0), &scene_styles(), &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap2, &oracle4, "rebuild after reset");
    let n11 = NodeSpec::plain(11, Some(2), 2, 3, 1);
    let ins2 = decode(&step(&delta_frame(tree, 8, (640.0, 480.0), &[delta_op(0x02, |w| n11.write(w))])));
    assert_eq!(ins2.status, 0);
    assert_eq!(ins2.stats.invalidated, 3, "Reset 后插叶: card/body + 新叶");
    snap2.apply(&ins2);
    let mut nodes2 = nodes.clone();
    nodes2.push(n11);
    let oracle5 = oracle_snapshot("d2_dirty_invariant_o5", (640.0, 480.0), &scene_styles(), &scene_texts(), &nodes2);
    assert_snapshot_matches_oracle(&snap2, &oracle5, "post reset insert");
}

#[test]
fn batch_insert_then_remove_same_frame_matches_oracle() {
    let tree = "d2_batch_insert_remove";
    let full = bootstrap(tree);
    assert_eq!(full.status, 0);
    let mut snap = Snapshot::from_full(&full);
    let n10 = NodeSpec::plain(10, Some(2), 3, 3, 1);
    let n11 = NodeSpec::plain(11, Some(10), 0, 3, 1);
    let n12 = NodeSpec::plain(12, Some(2), 1, 3, 1);
    let ops = vec![
        delta_op(0x02, |w| n10.write(w)),
        delta_op(0x02, |w| n11.write(w)),
        delta_op(0x03, |w| { w.varint(4); }),
        delta_op(0x02, |w| n12.write(w)),
        delta_op(0x03, |w| { w.varint(10); }),
    ];
    let out = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &ops)));
    assert_eq!(out.status, 0);
    assert_eq!(out.removed, vec![4, 10, 11], "同帧插删：被删兄弟 4 与被删插入子树 10/11");
    assert_eq!(out.stats.invalidated, 3, "被删插入槽从脏集清出，仅剩 body/card/新叶12");
    snap.apply(&out);
    let mut nodes = scene_nodes();
    nodes.retain(|n| n.id != 4);
    nodes.push(n12);
    let oracle = oracle_snapshot("d2_batch_insert_remove_oracle", (640.0, 480.0), &scene_styles(), &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle, "batch insert remove");
}

#[test]
fn batch_insert_midframe_error_rolls_back_exact() {
    let tree = "d2_batch_rollback";
    let full = bootstrap(tree);
    assert_eq!(full.status, 0);
    let n10 = NodeSpec::plain(10, Some(2), 3, 3, 1);
    let n11 = NodeSpec::plain(11, Some(10), 0, 3, 1);
    let n12 = NodeSpec::plain(12, None, 1, 3, 1);
    let bad = NodeSpec::plain(13, Some(2), 5, 99, 1);
    let ops = vec![
        delta_op(0x02, |w| n10.write(w)),
        delta_op(0x02, |w| n11.write(w)),
        delta_op(0x02, |w| n12.write(w)),
        delta_op(0x02, |w| bad.write(w)),
    ];
    let failed = decode(&step(&delta_frame(tree, 2, (640.0, 480.0), &ops)));
    assert_eq!(failed.status, 2, "第 4 插引用未知样式 -> protocol_error");
    assert!(failed.boxes.is_empty() && failed.lines.is_empty());
    assert_eq!(decode(&step(&delta_frame(tree, 3, (640.0, 480.0), &[]))).status, 2, "错误后 awaiting_full");
    // 原 payload Full 自愈：slots/children/roots/high_water/dirty 全量回滚，且 NodeId 10..13 未留下墓碑。
    let healed = decode(&step(&full_frame(tree, 4, (640.0, 480.0), &[1], &scene_styles(), &scene_texts(), &scene_nodes())));
    assert_eq!(healed.status, 0, "Full 自愈");
    assert_eq!(healed.boxes, full.boxes, "回滚后 Full 盒与初始 Full bit 相等");
    assert_eq!(healed.lines, full.lines, "回滚后 Full 行盒与初始相同");
    let snap = Snapshot::from_full(&healed);
    let oracle = oracle_snapshot("d2_batch_rollback_oracle", (640.0, 480.0), &scene_styles(), &scene_texts(), &scene_nodes());
    assert_snapshot_matches_oracle(&snap, &oracle, "batch rollback heal");
    // 回滚后仍可插入先前失败帧使用过的新 NodeId（high_water 已恢复）。
    let n10b = NodeSpec::plain(10, Some(2), 3, 3, 1);
    let after = decode(&step(&delta_frame(tree, 5, (640.0, 480.0), &[delta_op(0x02, |w| n10b.write(w))])));
    assert_eq!(after.status, 0, "回滚后新 NodeId 可再次插入");
    let mut snap2 = snap;
    snap2.apply(&after);
    let mut nodes = scene_nodes();
    nodes.push(n10b);
    let oracle2 = oracle_snapshot("d2_batch_rollback_oracle2", (640.0, 480.0), &scene_styles(), &scene_texts(), &nodes);
    assert_snapshot_matches_oracle(&snap2, &oracle2, "post rollback insert");
}

#[test]
fn w1_measure_mode_matrix_geometry_bit_exact_and_per_mode_counts() {
    let tree = "w1_mode_matrix";
    let mut vp = (640.0f32, 480.0f32);
    let zero_margin = [
        ("marginTop", "0px"), ("marginRight", "0px"), ("marginBottom", "0px"), ("marginLeft", "0px"),
    ];
    let flexcol_pairs = {
        let mut pairs = vec![
            ("display", "flex"), ("flexDirection", "column"),
            ("width", "240px"), ("height", "auto"),
        ];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let relwrap_pairs = {
        let mut pairs = vec![
            ("position", "relative"), ("width", "120px"), ("height", "auto"), ("boxSizing", "content-box"),
        ];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let abs_pairs = {
        let mut pairs = vec![
            ("position", "absolute"), ("left", "7px"), ("top", "5px"),
            ("width", "60px"), ("height", "auto"), ("boxSizing", "content-box"),
        ];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let wide_abs_pairs = {
        let mut pairs = vec![
            ("position", "absolute"), ("left", "9px"), ("top", "3px"),
            ("width", "96px"), ("height", "auto"), ("boxSizing", "content-box"),
        ];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let fixed_pairs = {
        let mut pairs = vec![
            ("position", "fixed"), ("right", "8px"), ("bottom", "9px"),
            ("width", "44px"), ("height", "22px"), ("boxSizing", "content-box"),
        ];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let bottom_pairs = {
        let mut pairs = vec![
            ("position", "absolute"), ("bottom", "5px"), ("left", "6px"),
            ("width", "72px"), ("height", "auto"), ("boxSizing", "content-box"),
        ];
        pairs.extend_from_slice(&zero_margin);
        style_variant("card", &pairs)
    };
    let mut styles = scene_styles();
    styles.extend([
        (10, style_record(&flexcol_pairs)),
        (11, style_record(&relwrap_pairs)),
        (12, style_record(&abs_pairs)),
        (14, style_record(&fixed_pairs)),
        (15, style_record(&bottom_pairs)),
    ]);
    let mut texts = scene_texts();
    let mut nodes = vec![
        NodeSpec { tag: "body", ..NodeSpec::plain(1, None, 0, 1, 1) },
        NodeSpec::plain(2, Some(1), 0, 10, 1),
        NodeSpec::plain(3, Some(2), 0, 11, 1),
        NodeSpec::plain(4, Some(3), 0, 12, 1),
        NodeSpec::plain(5, Some(4), 0, 4, 2),
        NodeSpec::plain(6, Some(3), 1, 14, 1),
        NodeSpec::plain(7, Some(6), 0, 4, 2),
        NodeSpec::plain(8, Some(3), 2, 15, 1),
        NodeSpec::plain(9, Some(8), 0, 4, 2),
        NodeSpec::plain(10, Some(3), 3, 4, 2),
    ];

    let full = decode(&step(&full_frame(tree, 1, vp, &[1], &styles, &texts, &nodes)));
    assert_eq!(full.status, 0, "w1 matrix full status");
    let mut snap = Snapshot::from_full(&full);
    let oracle0 = oracle_snapshot("w1_matrix_oracle0", vp, &styles, &texts, &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle0, "w1 matrix full");
    let mut records: Vec<(u32, u32, u32, u32)> = vec![
        (full.stats.cache_hits, full.stats.cache_misses, full.stats.invalidated, full.stats.reflow),
    ];

    // 小 dirty 文本变化：存在旧变体时 mode 2 恢复测量缓存（skip=false），mode 1 仍跳过。
    let text3 = label_bundle("ABCDE", 50.0, &[10.0, 10.0, 10.0, 10.0, 10.0]);
    let ops2 = vec![
        delta_op(0x0A, |w| { w.varint(3); w.buf.extend_from_slice(&text3); }),
        delta_op(0x06, |w| { w.varint(10); w.varint(3); }),
    ];
    let out2 = decode(&step(&delta_frame(tree, 2, vp, &ops2)));
    assert_eq!(out2.status, 0, "w1 matrix delta2 status");
    snap.apply(&out2);
    texts.push((3, text3));
    nodes.iter_mut().find(|n| n.id == 10).unwrap().text_ref = 3;
    let oracle2 = oracle_snapshot("w1_matrix_oracle2", vp, &styles, &texts, &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle2, "w1 matrix delta2");
    records.push((out2.stats.cache_hits, out2.stats.cache_misses, out2.stats.invalidated, out2.stats.reflow));

    // 小 dirty 改 out-of-flow 子树样式宽度：与上帧同属条件分支；mode 0 全量测量缓存、mode 1 跳过、mode 2 条件。
    let ops3 = vec![
        delta_op(0x09, |w| { w.varint(16); w.buf.extend_from_slice(&style_record(&wide_abs_pairs)); }),
        delta_op(0x05, |w| { w.varint(4); w.varint(16); }),
    ];
    let out3 = decode(&step(&delta_frame(tree, 3, vp, &ops3)));
    assert_eq!(out3.status, 0, "w1 matrix delta3 status");
    snap.apply(&out3);
    styles.push((16, style_record(&wide_abs_pairs)));
    nodes.iter_mut().find(|n| n.id == 4).unwrap().style_id = 16;
    let oracle3 = oracle_snapshot("w1_matrix_oracle3", vp, &styles, &texts, &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle3, "w1 matrix delta3");
    records.push((out3.stats.cache_hits, out3.stats.cache_misses, out3.stats.invalidated, out3.stats.reflow));

    // 视口变化：整树失效且缓存清空（无旧变体）；mode 2 应回到 D1 跳过，与 mode 1 同构，几何仍逐 bit 等于 oracle。
    let ops4 = vec![delta_op(0x01, |w| { w.f32(720.0); w.f32(480.0); w.f32(1.0); })];
    let out4 = decode(&step(&delta_frame(tree, 4, (720.0, 480.0), &ops4)));
    assert_eq!(out4.status, 0, "w1 matrix delta4 status");
    vp = (720.0, 480.0);
    snap.apply(&out4);
    let oracle4 = oracle_snapshot("w1_matrix_oracle4", vp, &styles, &texts, &nodes);
    assert_snapshot_matches_oracle(&snap, &oracle4, "w1 matrix delta4");
    records.push((out4.stats.cache_hits, out4.stats.cache_misses, out4.stats.invalidated, out4.stats.reflow));

    let expected: &[(u32, u32, u32, u32)] = match MEASURE_ABS_SKIP_MODE {
        0 => &[(0, 10, 0, 20), (7, 3, 4, 6), (5, 5, 4, 10), (0, 10, 10, 20)],
        1 => &[(0, 7, 0, 14), (3, 4, 4, 8), (2, 5, 4, 10), (0, 7, 10, 14)],
        2 => &[(0, 7, 0, 14), (4, 6, 4, 12), (5, 5, 4, 10), (0, 7, 10, 14)],
        other => panic!("unexpected MEASURE_ABS_SKIP_MODE {other}; 三档计数需按新基线重定标"),
    };
    assert_eq!(
        records.as_slice(), expected,
        "W1 三档逐帧计数须按档位重定标；几何已逐帧与 Full oracle 逐 bit 对拍"
    );
}
