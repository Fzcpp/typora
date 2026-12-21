//! B18 Step2c C3 内核 TemplateCache 集成测试：warm/live 跨会话命中、平移 bit-exact、版本/开关/协议错误与预算。
use std::collections::BTreeMap;

use layout_kernel::v2::step;
use layout_kernel::v2_template;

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
    fn finish(self) -> Vec<u8> { self.buf }
}

fn style_record(pairs: &[(&str, &str)]) -> Vec<u8> {
    let mut w = W::new();
    w.varint(pairs.len() as u32);
    for (key, value) in pairs { w.string(key); w.u8(1); w.string(value); }
    w.finish()
}

fn empty_bundle() -> Vec<u8> {
    let mut w = W::new();
    w.string(""); w.u8(0); w.u8(0); w.u8(0); w.u32le(0);
    w.finish()
}

fn label_bundle(text: &str, width: f32, advances: &[f32], metrics_rev: u32) -> Vec<u8> {
    let mut w = W::new();
    w.string(text);
    w.u8(1);
    w.varint(1);
    w.u8(0);
    w.f32(width); w.f32(10.0); w.f32(4.0);
    w.u8(1); w.f32(20.0);
    w.u8(1); w.f32(width);
    w.f32(10.0);
    w.u8(1); w.string(text);
    w.u8(1); w.varint(0);
    w.u8(1); w.varint(advances.len() as u32); for v in advances { w.f32(*v); }
    w.f32(10.0); w.f32(20.0); w.u8(0);
    w.u8(1); w.f32(20.0);
    w.u8(0);
    w.u8(1);
    w.f32(width); w.f32(10.0); w.f32(4.0);
    w.u8(1); w.f32(20.0);
    w.f32(7.0); w.f32(10.0); w.f32(10.0); w.f32(20.0);
    w.u8(1);
    w.f32(10.0); w.f32(4.0); w.f32(10.0);
    w.u8(1); w.f32(20.0);
    w.f32(10.0); w.f32(20.0);
    w.u8(1); w.f32(20.0);
    w.u8(1); w.f32(12.0);
    w.u32le(metrics_rev);
    w.finish()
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
        "label" => vec![],
        "card_center" => vec![
            ("overflow", "hidden"), ("boxSizing", "border-box"), ("width", "120px"),
            ("marginTop", "4px"), ("marginRight", "auto"), ("marginBottom", "4px"), ("marginLeft", "auto"),
            ("paddingTop", "4px"), ("paddingRight", "4px"), ("paddingBottom", "4px"), ("paddingLeft", "4px"),
            ("borderTopWidth", "1px"), ("borderRightWidth", "1px"), ("borderBottomWidth", "1px"), ("borderLeftWidth", "1px"),
        ],
        "abs_child" => vec![("position", "absolute"), ("left", "0px"), ("top", "0px"), ("width", "10px"), ("height", "10px")],
        "fixed_child" => vec![
            ("position", "fixed"), ("right", "6px"), ("bottom", "4px"), ("width", "30px"), ("height", "18px"), ("overflow", "hidden"),
        ],
        "bottom_abs" => vec![
            ("position", "absolute"), ("left", "4px"), ("bottom", "6px"), ("width", "60px"), ("height", "auto"), ("overflow", "hidden"),
        ],
        "flex_body" => vec![
            ("display", "flex"), ("flexDirection", "column"), ("width", "480px"), ("height", "auto"),
        ],
        "grid" => vec![("display", "grid")],
        "extra" => vec![("width", "50px"), ("height", "10px")],
        other => panic!("unknown style {other}"),
    };
    for (k, v) in overrides { map.insert(k, v); }
    map.into_iter().collect()
}

fn styles() -> Vec<(u32, Vec<u8>)> {
    vec![
        (1, style_record(&style_pairs("body"))),
        (2, style_record(&style_pairs("card"))),
        (3, style_record(&style_pairs("label"))),
        (4, style_record(&style_pairs("abs_child"))),
        (5, style_record(&style_pairs("grid"))),
        (6, style_record(&style_pairs("extra"))),
        (7, style_record(&style_pairs("card_center"))),
    ]
}

#[derive(Clone)]
struct NodeSpec {
    id: u32, parent: Option<u32>, order: u32, style_id: u32, text_ref: u32,
    tag: &'static str, col_span: u32, row_span: u32, transform_cb: bool, intrinsic: Option<[f32; 2]>,
}
impl NodeSpec {
    fn new(id: u32, parent: Option<u32>, order: u32, style_id: u32, text_ref: u32) -> Self {
        Self { id, parent, order, style_id, text_ref, tag: "div", col_span: 1, row_span: 1, transform_cb: false, intrinsic: None }
    }
    fn write(&self, w: &mut W) {
        w.varint(self.id);
        w.varint(self.parent.unwrap_or(0xFFFF_FFFF));
        w.varint(self.order);
        w.varint(self.style_id);
        w.varint(self.text_ref);
        w.string(self.tag);
        w.varint(self.col_span);
        w.varint(self.row_span);
        let mut flags = 0u8;
        if self.intrinsic.is_some() { flags |= 1; }
        if self.transform_cb { flags |= 4; }
        w.u8(flags);
        if let Some([a, b]) = self.intrinsic { w.f32(a); w.f32(b); }
    }
}

fn header(w: &mut W, kind: u8, flags: u8, frame_id: u32, viewport: (f32, f32), tree: &str) {
    w.buf.extend_from_slice(b"LK2\0");
    w.u16(2); w.u8(kind); w.u8(flags);
    w.u32le(frame_id);
    w.f32(viewport.0); w.f32(viewport.1); w.f32(1.0);
    w.string(tree);
}

fn full_frame(
    tree: &str, frame_id: u32, viewport: (f32, f32), flags: u8,
    roots: &[u32], styles: &[(u32, Vec<u8>)], texts: &[(u32, Vec<u8>)],
    nodes: &[NodeSpec], marks: &[(u32, u32)],
) -> Vec<u8> {
    let mut w = W::new();
    header(&mut w, 0, flags, frame_id, viewport, tree);
    w.varint(roots.len() as u32);
    for id in roots { w.varint(*id); }
    w.varint(styles.len() as u32);
    for (id, record) in styles { w.varint(*id); w.buf.extend_from_slice(record); }
    w.varint(texts.len() as u32);
    for (id, bundle) in texts { w.varint(*id); w.buf.extend_from_slice(bundle); }
    w.varint(nodes.len() as u32);
    for node in nodes { node.write(&mut w); }
    if flags & 0x01 != 0 {
        w.varint(marks.len() as u32);
        for (node_id, template_id) in marks { w.varint(*node_id); w.varint(*template_id); }
    }
    w.finish()
}

fn delta_frame(tree: &str, frame_id: u32, viewport: (f32, f32), flags: u8, ops: &[Vec<u8>]) -> Vec<u8> {
    let mut w = W::new();
    header(&mut w, 1, flags, frame_id, viewport, tree);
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

fn insert_node(spec: &NodeSpec) -> Vec<u8> { delta_op(0x02, |w| spec.write(w)) }
fn reset_op() -> Vec<u8> { delta_op(0x0B, |_| {}) }
fn template_mark_op(node_id: u32, template_id: u32) -> Vec<u8> {
    delta_op(0x0D, |w| { w.varint(node_id); w.varint(template_id); })
}
fn set_viewport(wd: f32, ht: f32) -> Vec<u8> {
    delta_op(0x01, |w| { w.f32(wd); w.f32(ht); w.f32(1.0); })
}
fn set_text_op(node_id: u32, text_ref: u32) -> Vec<u8> {
    delta_op(0x06, |w| { w.varint(node_id); w.varint(text_ref); })
}
fn unknown_op() -> Vec<u8> { delta_op(0x0E, |_| {}) }

#[derive(Debug, Clone, PartialEq)]
struct BoxOut { id: u32, rect: [u32; 4], content: [u32; 4] }
#[derive(Debug, Clone, PartialEq)]
struct LineOut { id: u32, rev: u32, lines: Vec<(u32, u32, u32, u32, u32)> }
#[derive(Debug, Clone, Default)]
struct Stats {
    cache_hits: u32, cache_misses: u32, invalidated: u32, reflow: u32,
    template_hits: u32, template_misses: u32, template_entries: u32, template_bytes: u32,
}

struct R<'a> { data: &'a [u8], pos: usize }
impl<'a> R<'a> {
    fn new(data: &'a [u8]) -> Self { Self { data, pos: 0 } }
    fn take(&mut self, n: usize) -> &'a [u8] {
        if self.pos + n > self.data.len() { panic!("truncated output"); }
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
    let count = r.varint() as usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let id = r.varint();
        let rev = r.u32le();
        let n = r.varint() as usize;
        let mut lines = Vec::with_capacity(n);
        for _ in 0..n {
            let start = r.varint(); let end = r.varint();
            let x = r.f32().to_bits(); let width = r.f32().to_bits(); let baseline = r.f32().to_bits();
            lines.push((start, end, x, width, baseline));
        }
        out.push(LineOut { id, rev, lines });
    }
    out
}
fn decode(out: &[u8]) -> Out {
    let mut r = R::new(out);
    assert_eq!(r.take(4), b"LKO2");
    assert_eq!(r.u16(), 2);
    let status = r.u8();
    let frame_id = r.u32le();
    let flags = r.u8();
    let stats = Stats {
        cache_hits: r.varint(), cache_misses: r.varint(), invalidated: r.varint(), reflow: r.varint(),
        template_hits: r.varint(), template_misses: r.varint(), template_entries: r.varint(), template_bytes: r.varint(),
    };
    let full = flags & 1 == 1;
    let mut removed = Vec::new();
    let (boxes, lines) = if full {
        (read_boxes(&mut r, true), read_lines(&mut r))
    } else {
        let count = r.varint() as usize;
        for _ in 0..count { removed.push(r.varint()); }
        (read_boxes(&mut r, false), read_lines(&mut r))
    };
    assert_eq!(r.pos, out.len(), "trailing output bytes");
    Out { status, frame_id, flags, stats, boxes, lines, removed }
}

fn snapshot_apply(map: &mut BTreeMap<u32, BoxOut>, lines: &mut BTreeMap<u32, LineOut>, out: &Out) {
    for id in &out.removed { map.remove(id); lines.remove(id); }
    for item in &out.boxes { map.insert(item.id, item.clone()); }
    for item in &out.lines { lines.insert(item.id, item.clone()); }
}

fn scene_texts(metrics_rev: u32) -> Vec<(u32, Vec<u8>)> {
    vec![
        (1, empty_bundle()),
        (2, label_bundle("AB", 20.0, &[10.0, 10.0], metrics_rev)),
    ]
}
fn scene_nodes() -> Vec<NodeSpec> {
    vec![
        NodeSpec::new(1, None, 0, 1, 1),
        NodeSpec::new(2, Some(1), 0, 2, 1),
        NodeSpec::new(3, Some(2), 0, 3, 2),
    ]
}

fn warm_scene(tree: &str, frame_id: u32, viewport: (f32, f32), flags: u8, metrics_rev: u32, marks: &[(u32, u32)]) -> Vec<u8> {
    full_frame(tree, frame_id, viewport, flags, &[1], &styles(), &scene_texts(metrics_rev), &scene_nodes(), marks)
}

#[test]
fn warm_live_template_hit_bit_exact_with_oracle() {
    v2_template::reset_for_tests();
    let vp = (480.0, 600.0);
    let warm = decode(&step(&warm_scene("warm:t1", 1, vp, 0x01, 0, &[(2, 1)])));
    assert_eq!(warm.status, 0);
    assert_eq!(warm.stats.template_hits, 0);
    assert_eq!(warm.stats.template_misses, 0);
    assert_eq!(warm.stats.template_entries, 1, "warm 标记的 BFC 根应写入模板");
    assert!(warm.stats.template_bytes > 0);
    assert!(warm.stats.template_bytes as usize <= 12 * 1024 * 1024);

    // live 会话先只有 body（不触发模板 probe），随后 Delta 插入同结构子树（NodeId 全新）
    let full_texts = scene_texts(0);
    let live_full = decode(&step(&full_frame(
        "live:t1", 1, vp, 0, &[10], &styles(), &full_texts,
        &[NodeSpec::new(10, None, 0, 1, 1)], &[],
    )));
    assert_eq!(live_full.status, 0);
    assert_eq!(live_full.stats.template_hits, 0, "body 非 BFC 根不查模板");

    let card = NodeSpec::new(11, Some(10), 0, 2, 1);
    let label = NodeSpec::new(12, Some(11), 0, 3, 2);
    let live_delta = decode(&step(&delta_frame("live:t1", 2, vp, 0, &[insert_node(&card), insert_node(&label)])));
    assert_eq!(live_delta.status, 0);
    assert_eq!(live_delta.stats.template_hits, 1, "live 插入同结构子树应命中模板");
    assert_eq!(live_delta.stats.template_misses, 0);
    assert_eq!(live_delta.stats.template_entries, 1);
    assert!(live_delta.stats.template_bytes > 0);

    // 全量 oracle（disable template）：同 NodeId 树，完整重排逐 bit 对比
    let oracle = decode(&step(&full_frame(
        "oracle:t1", 1, vp, 0x02, &[10], &styles(), &full_texts,
        &[NodeSpec::new(10, None, 0, 1, 1), card, label], &[],
    )));
    assert_eq!(oracle.status, 0);
    assert_eq!(oracle.stats.template_hits, 0, "disable 帧不查模板");
    assert_eq!(oracle.stats.template_entries, 1, "disable 不删已有条目");

    let mut live_boxes = BTreeMap::new();
    let mut live_lines = BTreeMap::new();
    snapshot_apply(&mut live_boxes, &mut live_lines, &live_full);
    snapshot_apply(&mut live_boxes, &mut live_lines, &live_delta);
    for box_ in &oracle.boxes {
        let got = live_boxes.get(&box_.id).unwrap_or_else(|| panic!("live missing box {}", box_.id));
        assert_eq!(got, box_, "模板命中后 box 必须与 Full oracle 逐 bit 相等 id={}", box_.id);
        let want_lines = oracle.lines.iter().find(|item| item.id == box_.id).unwrap();
        if !want_lines.lines.is_empty() {
            let got_lines = live_lines.get(&box_.id).unwrap_or_else(|| panic!("live missing lines {}", box_.id));
            assert_eq!(got_lines.lines, want_lines.lines, "lines bit-exact id={}", box_.id);
        } else {
            assert!(live_lines.get(&box_.id).map(|item| item.lines.is_empty()).unwrap_or(true));
        }
    }
    // 后续帧：局部修改子树文本 → 结构键变化必 miss，结果仍与 oracle bit-exact
    let label_changed = label_bundle("ABCDE", 50.0, &[10.0, 10.0, 10.0, 10.0, 10.0], 0);
    let upsert = delta_op(0x0A, |w| { w.varint(3); w.buf.extend_from_slice(&label_changed); });
    let set_text = delta_op(0x06, |w| { w.varint(12); w.varint(3); });
    let live_delta2 = decode(&step(&delta_frame("live:t1", 3, vp, 0, &[upsert, set_text])));
    assert_eq!(live_delta2.status, 0);
    assert!(live_delta2.stats.template_misses >= 1, "文本变化后结构键失配必 miss");
    let oracle2 = decode(&step(&full_frame(
        "oracle:t2", 1, vp, 0x02, &[10], &styles(),
        &[(1, empty_bundle()), (2, label_bundle("AB", 20.0, &[10.0, 10.0], 0)), (3, label_changed)],
        &[NodeSpec::new(10, None, 0, 1, 1), NodeSpec::new(11, Some(10), 0, 2, 1), NodeSpec::new(12, Some(11), 0, 3, 3)], &[],
    )));
    assert_eq!(oracle2.status, 0);
    let mut live_boxes2 = live_boxes.clone();
    let mut live_lines2 = live_lines.clone();
    snapshot_apply(&mut live_boxes2, &mut live_lines2, &live_delta2);
    for id in [11u32, 12u32] {
        let want = oracle2.boxes.iter().find(|item| item.id == id).unwrap();
        assert_eq!(live_boxes2.get(&id).unwrap(), want, "结构变化重排后 box bit-exact id={id}");
        let want_lines = oracle2.lines.iter().find(|item| item.id == id).unwrap();
        if !want_lines.lines.is_empty() {
            assert_eq!(live_lines2.get(&id).unwrap().lines, want_lines.lines, "结构变化后 lines bit-exact id={id}");
        } else {
            assert!(live_lines2.get(&id).map(|item| item.lines.is_empty()).unwrap_or(true));
        }
    }
}

#[test]
fn template_fast_reject_still_hits_when_text_returns_to_warm_structure() {
    v2_template::reset_for_tests();
    let vp = (480.0, 600.0);
    let warm = decode(&step(&warm_scene("warm:fr", 1, vp, 0x01, 0, &[(2, 1)])));
    assert_eq!(warm.status, 0);
    assert_eq!(warm.stats.template_entries, 1);

    let full_texts = scene_texts(0);
    let live_full = decode(&step(&full_frame(
        "live:fr", 1, vp, 0, &[10], &styles(), &full_texts,
        &[NodeSpec::new(10, None, 0, 1, 1)], &[],
    )));
    assert_eq!(live_full.status, 0);
    let card = NodeSpec::new(11, Some(10), 0, 2, 1);
    let label = NodeSpec::new(12, Some(11), 0, 3, 2);
    let inserted = decode(&step(&delta_frame("live:fr", 2, vp, 0, &[
        insert_node(&card), insert_node(&label),
    ])));
    assert_eq!(inserted.status, 0);
    assert_eq!(inserted.stats.template_hits, 1, "同结构首次插入应命中 warm 模板");
    assert_eq!(inserted.stats.template_misses, 0);

    // 文本变化（AB -> ABCDE）：结构快指纹变化必 miss（W2 快拒路径，但 miss 计数保持）
    let changed_text = label_bundle("ABCDE", 50.0, &[10.0, 10.0, 10.0, 10.0, 10.0], 0);
    let upsert = delta_op(0x0A, |w| { w.varint(3); w.buf.extend_from_slice(&changed_text); });
    let delta2 = decode(&step(&delta_frame("live:fr", 3, vp, 0, &[upsert, set_text_op(12, 3)])));
    assert_eq!(delta2.status, 0);
    assert_eq!(delta2.stats.template_hits, 0, "文本变化后不得误命中旧模板");
    assert!(delta2.stats.template_misses >= 1, "W2 快拒仍按旧探测口径计 template miss");

    // 文本改回 warm 同结构（AB）：快指纹回到模板索引候选集，必须重新完整探测并命中，
    // 证明快拒不会误跳“文本变化后回到参数化/已缓存文本”的可命中场景。
    let delta3 = decode(&step(&delta_frame("live:fr", 4, vp, 0, &[set_text_op(12, 2)])));
    assert_eq!(delta3.status, 0);
    assert_eq!(delta3.stats.template_hits, 1, "文本改回已缓存模板内容必须命中");
    assert_eq!(delta3.stats.template_misses, 0, "命中帧不得产生额外 template miss");

    let oracle = decode(&step(&full_frame(
        "oracle:fr", 1, vp, 0x02, &[10], &styles(), &full_texts,
        &[NodeSpec::new(10, None, 0, 1, 1), card.clone(), label.clone()], &[],
    )));
    assert_eq!(oracle.status, 0);
    let mut boxes = BTreeMap::new();
    let mut lines = BTreeMap::new();
    for out in [&live_full, &inserted, &delta2, &delta3] {
        snapshot_apply(&mut boxes, &mut lines, out);
    }
    for id in [11u32, 12u32] {
        let want = oracle.boxes.iter().find(|item| item.id == id).unwrap();
        assert_eq!(boxes.get(&id).unwrap(), want, "快拒/回退命中后 box bit-exact id={id}");
        let want_lines = oracle.lines.iter().find(|item| item.id == id).unwrap();
        if !want_lines.lines.is_empty() {
            assert_eq!(lines.get(&id).unwrap().lines, want_lines.lines, "lines bit-exact id={id}");
        }
    }
}

#[test]
fn template_mismatch_on_metrics_rev_and_viewport_and_containing_width() {
    v2_template::reset_for_tests();
    let vp = (480.0, 600.0);
    let warm = decode(&step(&warm_scene("warm:mm", 1, vp, 0x01, 0, &[(2, 1)])));
    assert_eq!(warm.status, 0);
    assert_eq!(warm.stats.template_entries, 1);

    // metrics_rev 失配：live 插入同结构但 TextBundle metrics_rev=1
    let full_texts = scene_texts(1);
    let live_full = decode(&step(&full_frame(
        "live:mm", 1, vp, 0, &[20], &styles(), &full_texts,
        &[NodeSpec::new(20, None, 0, 1, 1)], &[],
    )));
    assert_eq!(live_full.status, 0);
    let inserted = decode(&step(&delta_frame("live:mm", 2, vp, 0, &[
        insert_node(&NodeSpec::new(21, Some(20), 0, 2, 1)),
        insert_node(&NodeSpec::new(22, Some(21), 0, 3, 2)),
    ])));
    assert_eq!(inserted.status, 0);
    assert_eq!(inserted.stats.template_hits, 0);
    assert!(inserted.stats.template_misses >= 1);
    let oracle = decode(&step(&full_frame(
        "oracle:mm", 1, vp, 0x02, &[20], &styles(), &full_texts,
        &[NodeSpec::new(20, None, 0, 1, 1), NodeSpec::new(21, Some(20), 0, 2, 1), NodeSpec::new(22, Some(21), 0, 3, 2)], &[],
    )));
    let mut boxes = BTreeMap::new();
    let mut lines = BTreeMap::new();
    snapshot_apply(&mut boxes, &mut lines, &live_full);
    snapshot_apply(&mut boxes, &mut lines, &inserted);
    for id in [21u32, 22u32] {
        assert_eq!(boxes.get(&id).unwrap(), oracle.boxes.iter().find(|b| b.id == id).unwrap());
    }

    // viewport_gen 失配：live 切换 viewport 后插入同结构子树必须 miss（新视口）
    let vp2 = (360.0, 600.0);
    let live_vp_full = decode(&step(&full_frame(
        "live:vp", 1, vp, 0, &[30], &styles(), &scene_texts(0),
        &[NodeSpec::new(30, None, 0, 1, 1)], &[],
    )));
    assert_eq!(live_vp_full.status, 0);
    let moved = decode(&step(&delta_frame("live:vp", 2, vp, 0, &[set_viewport(vp2.0, vp2.1), insert_node(&NodeSpec::new(31, Some(30), 0, 2, 1))])));
    assert_eq!(moved.status, 0);
    // 仅 viewportGen 变化也要 miss（NodeId 31 的子节点随后插入）
    let inserted_vp = decode(&step(&delta_frame("live:vp", 3, vp2, 0, &[insert_node(&NodeSpec::new(32, Some(31), 0, 3, 2))])));
    assert_eq!(inserted_vp.status, 0);
    assert!(inserted_vp.stats.template_misses >= 1, "新 viewport_gen 下模板必 miss");
    assert_eq!(inserted_vp.stats.template_hits, 0);
}

#[test]
fn template_disable_flags_reset_and_warm_isolation() {
    v2_template::reset_for_tests();
    let vp = (480.0, 600.0);
    // warm+disable：不写缓存
    let disabled_warm = decode(&step(&warm_scene("warm:dis", 1, vp, 0x01 | 0x02, 0, &[(2, 1)])));
    assert_eq!(disabled_warm.status, 0);
    assert_eq!(disabled_warm.stats.template_hits, 0);
    assert_eq!(disabled_warm.stats.template_misses, 0);
    assert_eq!(disabled_warm.stats.template_entries, 0, "warm+disable 不写模板");
    assert_eq!(disabled_warm.stats.template_bytes, 0);

    // 正常 warm 写入
    let warm = decode(&step(&warm_scene("warm:ok", 1, vp, 0x01, 0, &[(2, 1)])));
    assert_eq!(warm.status, 0);
    assert_eq!(warm.stats.template_entries, 1);

    // 第二次 warm（已有条目）仍只写不查，hits/misses=0
    let warm2 = decode(&step(&warm_scene("warm:ok2", 1, vp, 0x01, 0, &[(2, 1)])));
    assert_eq!(warm2.status, 0);
    assert_eq!(warm2.stats.template_hits, 0);
    assert_eq!(warm2.stats.template_misses, 0);
    assert_eq!(warm2.stats.template_entries, 1, "同 key 更新替换不增条目");

    // live disable：不查模板，hits=0，条目保留
    let live_disabled = decode(&step(&full_frame(
        "live:dis", 1, vp, 0x02, &[40], &styles(), &scene_texts(0),
        &[NodeSpec::new(40, None, 0, 1, 1), NodeSpec::new(41, Some(40), 0, 2, 1), NodeSpec::new(42, Some(41), 0, 3, 2)], &[],
    )));
    assert_eq!(live_disabled.status, 0);
    assert_eq!(live_disabled.stats.template_hits, 0);
    assert_eq!(live_disabled.stats.template_misses, 0);
    assert_eq!(live_disabled.stats.template_entries, 1, "disable 不删除已有条目");

    // Reset 保留全局 TemplateCache
    let reset = decode(&step(&delta_frame("warm:ok", 2, vp, 0x01, &[reset_op()])));
    assert_eq!(reset.status, 0);
    assert_eq!(reset.stats.template_entries, 1, "Reset 保留模板条目");
    assert!(reset.stats.template_bytes > 0);
    let reset_live = decode(&step(&delta_frame("live:dis", 2, vp, 0, &[reset_op()])));
    assert_eq!(reset_live.status, 0);
    assert_eq!(reset_live.stats.template_entries, 1);

    // warm/live 同 tree_key 混用 → status=2
    let warm_key = decode(&step(&warm_scene("mixed", 1, vp, 0x01, 0, &[(2, 1)])));
    assert_eq!(warm_key.status, 0);
    let mixed = decode(&step(&full_frame(
        "mixed", 2, vp, 0, &[50], &styles(), &scene_texts(0),
        &[NodeSpec::new(50, None, 0, 1, 1)], &[],
    )));
    assert_eq!(mixed.status, 2, "warm/live 同 tree_key 混用应 protocol_error");
}

#[test]
fn template_mark_and_reserved_op_protocol_errors() {
    v2_template::reset_for_tests();
    let vp = (480.0, 600.0);
    // 非 warm 帧 0x0D
    let non_warm_full = decode(&step(&full_frame(
        "bad:live", 1, vp, 0, &[1], &styles(), &scene_texts(0), &scene_nodes(), &[],
    )));
    assert_eq!(non_warm_full.status, 0);
    let non_warm_mark = decode(&step(&delta_frame("bad:live", 2, vp, 0, &[template_mark_op(2, 1)])));
    assert_eq!(non_warm_mark.status, 2);
    assert!(non_warm_mark.boxes.is_empty() && non_warm_mark.lines.is_empty());

    // 0x0E 保留 op
    let reserved = decode(&step(&delta_frame("bad:live", 3, vp, 0, &[unknown_op()])));
    assert_eq!(reserved.status, 2);

    // warm Full 重复 node / 重复 template_id / 未知 node / template_id=0
    let dup_node = decode(&step(&warm_scene("warm:dupnode", 1, vp, 0x01, 0, &[(2, 1), (2, 2)])));
    assert_eq!(dup_node.status, 2);
    let dup_tid = decode(&step(&warm_scene("warm:duptid", 1, vp, 0x01, 0, &[(2, 1), (3, 1)])));
    assert_eq!(dup_tid.status, 2);
    let unknown = decode(&step(&warm_scene("warm:unknown", 1, vp, 0x01, 0, &[(99, 1)])));
    assert_eq!(unknown.status, 2);
    let zero_tid = decode(&step(&warm_scene("warm:zero", 1, vp, 0x01, 0, &[(2, 0)])));
    assert_eq!(zero_tid.status, 2);

    // warm Delta 0x0D：合法 + 重复 node / 重复 template_id / 未知 node
    let wfull = decode(&step(&warm_scene("warm:delta", 1, vp, 0x01, 0, &[(2, 1)])));
    assert_eq!(wfull.status, 0);
    let ok_mark = decode(&step(&delta_frame("warm:delta", 2, vp, 0x01, &[template_mark_op(3, 2)])));
    assert_eq!(ok_mark.status, 0);
    let dup_delta = decode(&step(&delta_frame("warm:delta", 3, vp, 0x01, &[template_mark_op(3, 3), template_mark_op(3, 4)])));
    assert_eq!(dup_delta.status, 2);
    let dup_delta_tid = decode(&step(&delta_frame("warm:delta", 3, vp, 0x01, &[template_mark_op(2, 5), template_mark_op(3, 5)])));
    assert_eq!(dup_delta_tid.status, 2);
    let unknown_delta = decode(&step(&delta_frame("warm:delta", 3, vp, 0x01, &[template_mark_op(99, 6)])));
    assert_eq!(unknown_delta.status, 2);
}

#[test]
fn template_translation_bit_exact_with_shifted_origin_and_auto_margin() {
    v2_template::reset_for_tests();
    let vp = (480.0, 600.0);
    // warm：body → card_center(auto margin) → label；模板根 card_center
    let warm = decode(&step(&full_frame(
        "warm:shift", 1, vp, 0x01, &[1], &styles(), &scene_texts(0),
        &[
            NodeSpec::new(1, None, 0, 1, 1),
            NodeSpec::new(2, Some(1), 0, 7, 1),
            NodeSpec::new(3, Some(2), 0, 3, 2),
        ],
        &[(2, 1)],
    )));
    assert_eq!(warm.status, 0);
    assert_eq!(warm.stats.template_entries, 1);

    // live：body 先放一个 50x10 的 extra 兄弟，再插入同模板子树（不同 NodeId、不同 origin）
    let live_full = decode(&step(&full_frame(
        "live:shift", 1, vp, 0, &[60], &styles(), &scene_texts(0),
        &[
            NodeSpec::new(60, None, 0, 1, 1),
            NodeSpec::new(61, Some(60), 0, 6, 1),
        ],
        &[],
    )));
    assert_eq!(live_full.status, 0);
    let card = NodeSpec::new(62, Some(60), 1, 7, 1);
    let label = NodeSpec::new(63, Some(62), 0, 3, 2);
    let live_delta = decode(&step(&delta_frame("live:shift", 2, vp, 0, &[insert_node(&card), insert_node(&label)])));
    assert_eq!(live_delta.status, 0);
    assert_eq!(live_delta.stats.template_hits, 1, "平移/自动外边距下模板仍命中");
    assert_eq!(live_delta.stats.template_misses, 0);

    let oracle = decode(&step(&full_frame(
        "oracle:shift", 1, vp, 0x02, &[60], &styles(), &scene_texts(0),
        &[
            NodeSpec::new(60, None, 0, 1, 1),
            NodeSpec::new(61, Some(60), 0, 6, 1),
            card,
            label,
        ],
        &[],
    )));
    assert_eq!(oracle.status, 0);
    let mut boxes = BTreeMap::new();
    let mut lines = BTreeMap::new();
    snapshot_apply(&mut boxes, &mut lines, &live_full);
    snapshot_apply(&mut boxes, &mut lines, &live_delta);
    for id in [62u32, 63u32] {
        let want = oracle.boxes.iter().find(|item| item.id == id).unwrap();
        assert_eq!(boxes.get(&id).unwrap(), want, "平移/auto margin 后 box bit-exact id={id}");
        let want_lines = oracle.lines.iter().find(|item| item.id == id).unwrap();
        if !want_lines.lines.is_empty() {
            assert_eq!(lines.get(&id).unwrap().lines, want_lines.lines, "平移后 lines bit-exact id={id}");
        }
    }
}

#[test]
fn template_eligibility_filters_non_bfc_absolute_grid() {
    v2_template::reset_for_tests();
    let vp = (480.0, 600.0);
    // 非 BFC 根（body overflow visible）标记：不写缓存
    let non_bfc = decode(&step(&full_frame(
        "warm:nonbfc", 1, vp, 0x01, &[1], &styles(), &scene_texts(0), &scene_nodes(), &[(1, 1)],
    )));
    assert_eq!(non_bfc.status, 0);
    assert_eq!(non_bfc.stats.template_entries, 0);

    // BFC 子树内含 absolute 节点：跳过
    let abs_nodes = vec![
        NodeSpec::new(1, None, 0, 1, 1),
        NodeSpec::new(2, Some(1), 0, 2, 1),
        NodeSpec::new(3, Some(2), 0, 4, 1),
    ];
    let abs = decode(&step(&full_frame(
        "warm:abs", 1, vp, 0x01, &[1], &styles(), &scene_texts(0), &abs_nodes, &[(2, 1)],
    )));
    assert_eq!(abs.status, 0);
    assert_eq!(abs.stats.template_entries, 0, "子树含 absolute 不写模板");

    // 子树含 grid：跳过
    let grid_nodes = vec![
        NodeSpec::new(1, None, 0, 1, 1),
        NodeSpec::new(2, Some(1), 0, 2, 1),
        NodeSpec::new(3, Some(2), 0, 5, 1),
    ];
    let grid = decode(&step(&full_frame(
        "warm:grid", 1, vp, 0x01, &[1], &styles(), &scene_texts(0), &grid_nodes, &[(2, 1)],
    )));
    assert_eq!(grid.status, 0);
    assert_eq!(grid.stats.template_entries, 0, "子树含 grid 不写模板");
}

#[test]
fn measure_pass_with_abs_fixed_and_template_hit_stays_bit_exact() {
    v2_template::reset_for_tests();
    let vp = (480.0, 600.0);
    let warm = decode(&step(&warm_scene("warm:d1measure", 1, vp, 0x01, 0, &[(2, 1)])));
    assert_eq!(warm.status, 0);
    assert_eq!(warm.stats.template_entries, 1, "warm 应写入 card 模板");

    let mut live_styles = styles();
    live_styles.extend([
        (8, style_record(&style_pairs("fixed_child"))),
        (9, style_record(&style_pairs("bottom_abs"))),
        (10, style_record(&style_pairs("flex_body"))),
    ]);
    let full_texts = scene_texts(0);
    let nodes = vec![
        NodeSpec::new(1, None, 0, 10, 1), // flex column 根：主轴 auto 量高经过 flex.rs:573
        NodeSpec::new(2, Some(1), 0, 2, 1), // 与 warm 同结构的 card 子树（模板命中）
        NodeSpec::new(3, Some(2), 0, 3, 2),
        NodeSpec::new(4, Some(1), 1, 2, 1), // 第二个 item：BFC 宿主，含 abs/fixed/bottom-probe
        NodeSpec::new(5, Some(4), 0, 3, 2),
        NodeSpec::new(6, Some(4), 1, 4, 1), // abs
        NodeSpec::new(7, Some(6), 0, 3, 2),
        NodeSpec::new(8, Some(4), 2, 8, 1), // fixed
        NodeSpec::new(9, Some(8), 0, 3, 2),
        NodeSpec::new(10, Some(4), 3, 9, 1), // bottom-anchored abs（measure probe 跳过嵌套 abs）
        NodeSpec::new(11, Some(10), 0, 3, 2),
        NodeSpec::new(12, Some(10), 1, 4, 1), // 嵌套 abs
        NodeSpec::new(13, Some(12), 0, 3, 2),
    ];
    let live_full = decode(&step(&full_frame(
        "live:d1measure", 1, vp, 0, &[1], &live_styles, &full_texts, &nodes, &[],
    )));
    assert_eq!(live_full.status, 0);
    assert!(live_full.stats.template_hits >= 1, "flex column 测量态应命中 warm card 模板，got {:?}", live_full.stats.template_hits);
    assert_eq!(live_full.stats.template_entries, 1);

    let mut live_boxes = BTreeMap::new();
    let mut live_lines = BTreeMap::new();
    snapshot_apply(&mut live_boxes, &mut live_lines, &live_full);
    for id in [6u32, 8, 10, 12] {
        let b = live_boxes.get(&id).unwrap_or_else(|| panic!("missing out-of-flow box {id}"));
        assert!(f32::from_bits(b.rect[2]) > 0.0 && f32::from_bits(b.rect[3]) > 0.0, "box {id} zero size: {:?}", b);
    }
    for id in [7u32, 9, 11, 13] {
        let l = live_lines.get(&id).unwrap_or_else(|| panic!("missing lines inside out-of-flow child {id}"));
        assert!(!l.lines.is_empty(), "out-of-flow label {id} lines empty");
    }

    let oracle = decode(&step(&full_frame(
        "oracle:d1measure", 1, vp, 0x02, &[1], &live_styles, &full_texts, &nodes, &[],
    )));
    assert_eq!(oracle.status, 0);
    for box_ in &oracle.boxes {
        let got = live_boxes.get(&box_.id).unwrap_or_else(|| panic!("live missing box {}", box_.id));
        assert_eq!(got, box_, "measure-mode template hit box bit-exact id={}", box_.id);
        let want_lines = oracle.lines.iter().find(|item| item.id == box_.id).unwrap();
        if !want_lines.lines.is_empty() {
            let got_lines = live_lines.get(&box_.id).unwrap_or_else(|| panic!("live missing lines {}", box_.id));
            assert_eq!(got_lines.lines, want_lines.lines, "measure-mode lines bit-exact id={}", box_.id);
        }
    }

    // Delta：改 bottom-probe / fixed / nested-abs 内文本，再与 Full oracle 逐 bit 对比。
    let text3 = label_bundle("ABCDE", 50.0, &[10.0, 10.0, 10.0, 10.0, 10.0], 0);
    let ops = vec![
        delta_op(0x0A, |w| { w.varint(3); w.buf.extend_from_slice(&text3); }),
        delta_op(0x06, |w| { w.varint(7); w.varint(3); }),
        delta_op(0x06, |w| { w.varint(9); w.varint(3); }),
        delta_op(0x06, |w| { w.varint(11); w.varint(3); }),
        delta_op(0x06, |w| { w.varint(13); w.varint(3); }),
    ];
    let delta = decode(&step(&delta_frame("live:d1measure", 2, vp, 0, &ops)));
    assert_eq!(delta.status, 0);
    snapshot_apply(&mut live_boxes, &mut live_lines, &delta);
    let mut texts2 = full_texts.clone();
    texts2.push((3, text3));
    let mut nodes2 = nodes.clone();
    for id in [7u32, 9, 11, 13] {
        nodes2.iter_mut().find(|n| n.id == id).unwrap().text_ref = 3;
    }
    let oracle2 = decode(&step(&full_frame(
        "oracle:d1measure2", 1, vp, 0x02, &[1], &live_styles, &texts2, &nodes2, &[],
    )));
    assert_eq!(oracle2.status, 0);
    for box_ in &oracle2.boxes {
        let got = live_boxes.get(&box_.id).unwrap_or_else(|| panic!("live delta missing box {}", box_.id));
        assert_eq!(got, box_, "measure-mode delta box bit-exact id={}", box_.id);
        let want_lines = oracle2.lines.iter().find(|item| item.id == box_.id).unwrap();
        if !want_lines.lines.is_empty() {
            let got_lines = live_lines.get(&box_.id).unwrap_or_else(|| panic!("live delta missing lines {}", box_.id));
            assert_eq!(got_lines.lines, want_lines.lines, "measure-mode delta lines bit-exact id={}", box_.id);
        }
    }
}

#[test]
fn template_disabled_full_and_delta_frames_keep_zero_template_stats_and_bit_exact() {
    v2_template::reset_for_tests();
    let vp = (480.0, 600.0);
    let warm = decode(&step(&warm_scene("warm:disw1", 1, vp, 0x01, 0, &[(2, 1)])));
    assert_eq!(warm.status, 0);
    assert_eq!(warm.stats.template_entries, 1);
    let entries_before = warm.stats.template_entries;
    let bytes_before = warm.stats.template_bytes;
    assert!(bytes_before > 0);

    // 关模板 Flag 的 Full：不查不写、既有模板条目/字节预算保留、模板统计全 0。
    let full_texts = scene_texts(0);
    let disabled_full = decode(&step(&full_frame(
        "live:disw1", 1, vp, 0x02, &[10], &styles(), &full_texts,
        &[NodeSpec::new(10, None, 0, 1, 1)], &[],
    )));
    assert_eq!(disabled_full.status, 0);
    assert_eq!(disabled_full.stats.template_hits, 0);
    assert_eq!(disabled_full.stats.template_misses, 0);
    assert_eq!(disabled_full.stats.template_entries, entries_before, "disable 不删已有模板条目");
    assert_eq!(disabled_full.stats.template_bytes, bytes_before, "disable 不改模板字节预算");

    // 关模板 Flag 的 Delta 插入 + 文本变化：每帧模板 hits/misses 恒 0，条目保留，几何仍与 oracle 逐 bit 一致。
    let card = NodeSpec::new(11, Some(10), 0, 2, 1);
    let label = NodeSpec::new(12, Some(11), 0, 3, 2);
    let inserted = decode(&step(&delta_frame("live:disw1", 2, vp, 0x02, &[
        insert_node(&card), insert_node(&label),
    ])));
    assert_eq!(inserted.status, 0);
    assert_eq!(inserted.stats.template_hits, 0);
    assert_eq!(inserted.stats.template_misses, 0);
    assert_eq!(inserted.stats.template_entries, entries_before);
    assert_eq!(inserted.stats.template_bytes, bytes_before);

    let changed_text = label_bundle("ABCDE", 50.0, &[10.0, 10.0, 10.0, 10.0, 10.0], 0);
    let upsert = delta_op(0x0A, |w| { w.varint(3); w.buf.extend_from_slice(&changed_text); });
    let delta_text = decode(&step(&delta_frame("live:disw1", 3, vp, 0x02, &[upsert, set_text_op(12, 3)])));
    assert_eq!(delta_text.status, 0);
    assert_eq!(delta_text.stats.template_hits, 0);
    assert_eq!(delta_text.stats.template_misses, 0);
    assert_eq!(delta_text.stats.template_entries, entries_before);
    assert_eq!(delta_text.stats.template_bytes, bytes_before);

    let mut texts = full_texts.clone();
    texts.push((3, changed_text));
    let oracle = decode(&step(&full_frame(
        "oracle:disw1", 1, vp, 0x02, &[10], &styles(), &texts,
        &[
            NodeSpec::new(10, None, 0, 1, 1),
            card,
            NodeSpec::new(12, Some(11), 0, 3, 3),
        ], &[],
    )));
    assert_eq!(oracle.status, 0);
    assert_eq!(oracle.stats.template_hits, 0);
    assert_eq!(oracle.stats.template_misses, 0);
    let mut boxes = BTreeMap::new();
    let mut lines = BTreeMap::new();
    for out in [&disabled_full, &inserted, &delta_text] {
        snapshot_apply(&mut boxes, &mut lines, out);
    }
    for id in [10u32, 11, 12] {
        let want = oracle.boxes.iter().find(|item| item.id == id).unwrap();
        assert_eq!(boxes.get(&id).unwrap(), want, "disable frame box bit-exact id={id}");
        let want_lines = oracle.lines.iter().find(|item| item.id == id).unwrap();
        if !want_lines.lines.is_empty() {
            assert_eq!(lines.get(&id).unwrap().lines, want_lines.lines, "disable frame lines bit-exact id={id}");
        }
    }
}
