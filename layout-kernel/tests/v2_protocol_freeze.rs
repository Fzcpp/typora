//! B18 Step2a 协议冻结级测试：LK2 Full/Delta 对拍、ID 生命周期/墓碑、Reset、协议错误与 lines_rev。
//! 测试直接调用 layout_kernel::v2::step（wasm 入口 kernel_step 的纯字节内核），
//! Full 输出与 v1 layout::run_nodes 逐盒/逐行 bit 精确比较。

use layout_kernel::input::{FontMetrics, InlineEntry, LineBox, Node, TextMetrics, Viewport};
use layout_kernel::v2::{step, STYLE_SCHEMA_REV};
use layout_kernel::layout::{font_metrics_id_of_style_json, style_field_index_of};
use layout_kernel::{layout, style};
use serde_json::Value;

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
    w.u8(0);
    w.u8(0);
    w.u8(0);
    w.u32le(0);
    w.finish()
}

fn label_bundle(text: &str, width: f32, advances: &[f32]) -> Vec<u8> {
    let mut w = W::new();
    w.string(text);
    w.u8(1);
    w.varint(1);
    w.u8(0);
    w.f32(width);
    w.f32(10.0);
    w.f32(4.0);
    w.opt_f32(Some(20.0));
    w.opt_f32(Some(width));
    w.f32(10.0);
    w.opt_str(Some(text));
    w.opt_u32(Some(0));
    w.opt_advances(Some(advances));
    w.f32(10.0);
    w.f32(20.0);
    w.u8(0);
    w.opt_f32(Some(20.0));
    w.u8(0);
    w.u8(1);
    w.f32(width);
    w.f32(10.0);
    w.f32(4.0);
    w.opt_f32(Some(20.0));
    w.f32(7.0);
    w.f32(10.0);
    w.f32(10.0);
    w.f32(20.0);
    w.u8(1);
    w.f32(10.0);
    w.f32(4.0);
    w.f32(10.0);
    w.opt_f32(Some(20.0));
    w.f32(10.0);
    w.f32(20.0);
    w.opt_f32(Some(20.0));
    w.opt_f32(Some(12.0));
    w.u32le(0);
    w.finish()
}

#[derive(Clone)]
struct NodeSpec {
    id: u32,
    parent: Option<u32>,
    order: u32,
    style_id: u32,
    text_ref: u32,
    tag: &'static str,
    col_span: u32,
    row_span: u32,
    transform_cb: bool,
    intrinsic: Option<[f32; 2]>,
    first_line: Option<(u32, Option<Vec<u8>>)>,
}

impl NodeSpec {
    fn plain(id: u32, parent: Option<u32>, order: u32, style_id: u32, text_ref: u32) -> Self {
        Self { id, parent, order, style_id, text_ref, tag: "div", col_span: 1, row_span: 1, transform_cb: false, intrinsic: None, first_line: None }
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
        if self.first_line.is_some() { flags |= 2; }
        if self.transform_cb { flags |= 4; }
        w.u8(flags);
        if let Some(intrinsic) = self.intrinsic { w.f32(intrinsic[0]); w.f32(intrinsic[1]); }
        if let Some((style_id, font)) = &self.first_line {
            w.varint(*style_id);
            w.opt_bytes(font.clone());
        }
    }
}

fn header_with_flags(w: &mut W, kind: u8, flags: u8, frame_id: u32, viewport: (f32, f32), tree: &str) {
    w.buf.extend_from_slice(b"LK2\0");
    w.u16(2);
    w.u8(kind);
    w.u8(flags);
    w.u32le(frame_id);
    w.f32(viewport.0);
    w.f32(viewport.1);
    w.f32(1.0);
    w.string(tree);
}

fn header(w: &mut W, kind: u8, frame_id: u32, viewport: (f32, f32), tree: &str) {
    header_with_flags(w, kind, 0, frame_id, viewport, tree);
}

fn full_frame(tree: &str, frame_id: u32, viewport: (f32, f32), roots: &[u32], styles: &[(u32, Vec<u8>)], texts: &[(u32, Vec<u8>)], nodes: &[NodeSpec]) -> Vec<u8> {
    full_frame_flags(tree, frame_id, 0, viewport, roots, styles, texts, nodes)
}

fn full_frame_flags(tree: &str, frame_id: u32, flags: u8, viewport: (f32, f32), roots: &[u32], styles: &[(u32, Vec<u8>)], texts: &[(u32, Vec<u8>)], nodes: &[NodeSpec]) -> Vec<u8> {
    let mut w = W::new();
    header_with_flags(&mut w, 0, flags, frame_id, viewport, tree);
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
    delta_frame_flags(tree, frame_id, 0, viewport, ops)
}

fn delta_frame_flags(tree: &str, frame_id: u32, flags: u8, viewport: (f32, f32), ops: &[Vec<u8>]) -> Vec<u8> {
    let mut w = W::new();
    header_with_flags(&mut w, 1, flags, frame_id, viewport, tree);
    w.varint(ops.len() as u32);
    for op in ops { w.buf.extend_from_slice(op); }
    w.finish()
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq)]
struct BoxOut { id: u32, flags: u8, rect: [f32; 4], content: [f32; 4] }
#[derive(Debug, Clone, PartialEq)]
struct LineOut { id: u32, rev: u32, lines: Vec<(u32, u32, f32, f32, f32)> }
#[allow(dead_code)]
#[derive(Debug, Clone)]
struct Out { status: u8, frame_id: u32, flags: u8, boxes: Vec<BoxOut>, lines: Vec<LineOut>, removed_ids: Vec<u32> }

struct R<'a> { data: &'a [u8], pos: usize }
impl<'a> R<'a> {
    fn new(data: &'a [u8]) -> Self { Self { data, pos: 0 } }
    fn take(&mut self, n: usize) -> &'a [u8] {
        assert!(self.pos + n <= self.data.len(), "truncated output at {}", self.pos);
        let s = &self.data[self.pos..self.pos + n];
        self.pos += n;
        s
    }
    fn u8(&mut self) -> u8 { self.take(1)[0] }
    fn u16(&mut self) -> u16 { let b = self.take(2); u16::from_le_bytes([b[0], b[1]]) }
    fn u32le(&mut self) -> u32 { let b = self.take(4); u32::from_le_bytes([b[0], b[1], b[2], b[3]]) }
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

fn read_box_list(r: &mut R, full: bool) -> Vec<BoxOut> {
    let box_count = r.varint() as usize;
    let mut boxes = Vec::with_capacity(box_count);
    for _ in 0..box_count {
        let id = r.varint();
        let bflags = r.u8();
        assert!(bflags & !3 == 0, "BoxDelta flags 保留位必须为 0");
        if full {
            assert_eq!(bflags, 3, "Full 条目 BoxDelta flags 必须为 0x03");
        } else {
            assert!(bflags != 0, "Delta changed_boxes flags 必须非零");
        }
        let rect = [r.f32(), r.f32(), r.f32(), r.f32()];
        let content = [r.f32(), r.f32(), r.f32(), r.f32()];
        boxes.push(BoxOut { id, flags: bflags, rect, content });
    }
    boxes
}

fn read_line_list(r: &mut R) -> Vec<LineOut> {
    let line_entries = r.varint() as usize;
    let mut lines = Vec::with_capacity(line_entries);
    for _ in 0..line_entries {
        let id = r.varint();
        let rev = r.u32le();
        let count = r.varint() as usize;
        let mut items = Vec::with_capacity(count);
        for _ in 0..count {
            let start = r.varint();
            let end = r.varint();
            let x = r.f32();
            let width = r.f32();
            let baseline = r.f32();
            items.push((start, end, x, width, baseline));
        }
        lines.push(LineOut { id, rev, lines: items });
    }
    lines
}

fn decode(out: &[u8]) -> Out {
    let mut r = R::new(out);
    assert_eq!(r.take(4), b"LKO2");
    assert_eq!(r.u16(), 2);
    let status = r.u8();
    let frame_id = r.u32le();
    let flags = r.u8();
    assert!(flags & !1 == 0, "输出 flags 保留位必须为 0");
    for _ in 0..8 { r.varint(); }
    let full = flags & 1 == 1;
    let (removed_ids, boxes, lines) = if full {
        (Vec::new(), read_box_list(&mut r, true), read_line_list(&mut r))
    } else {
        let removed_count = r.varint() as usize;
        let mut removed_ids = Vec::with_capacity(removed_count);
        for _ in 0..removed_count { removed_ids.push(r.varint()); }
        (removed_ids, read_box_list(&mut r, false), read_line_list(&mut r))
    };
    assert_eq!(r.pos, out.len(), "输出不应有尾随字节");
    if status != 0 {
        assert!(boxes.is_empty() && lines.is_empty() && removed_ids.is_empty(), "status!=0 时 sections 必须全空");
    }
    Out { status, frame_id, flags, boxes, lines, removed_ids }
}

fn merge_out(prev: &Out, next: &Out) -> Out {
    if next.status != 0 {
        return Out { status: next.status, frame_id: next.frame_id, flags: next.flags, boxes: Vec::new(), lines: Vec::new(), removed_ids: Vec::new() };
    }
    if next.flags & 1 == 1 {
        return Out { status: 0, frame_id: next.frame_id, flags: 1, boxes: next.boxes.clone(), lines: next.lines.clone(), removed_ids: Vec::new() };
    }
    let removed = &next.removed_ids;
    let mut boxes: Vec<BoxOut> = prev.boxes.iter().filter(|b| !removed.contains(&b.id)).cloned().collect();
    let mut lines: Vec<LineOut> = prev.lines.iter().filter(|l| !removed.contains(&l.id)).cloned().collect();
    for item in &next.boxes {
        if let Some(slot) = boxes.iter_mut().find(|b| b.id == item.id) { *slot = item.clone(); } else { boxes.push(item.clone()); }
    }
    boxes.sort_by_key(|b| b.id);
    for item in &next.lines {
        if let Some(slot) = lines.iter_mut().find(|l| l.id == item.id) { *slot = item.clone(); } else { lines.push(item.clone()); }
    }
    lines.sort_by_key(|l| l.id);
    Out { status: 0, frame_id: next.frame_id, flags: 1, boxes, lines, removed_ids: Vec::new() }
}

fn style_pairs(key: &str) -> Vec<(&'static str, &'static str)> {
    let mut map: std::collections::BTreeMap<&'static str, &'static str> = std::collections::BTreeMap::new();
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
        "box" => vec![
            ("boxSizing", "border-box"), ("width", "240px"),
            ("marginTop", "4px"), ("marginRight", "4px"), ("marginBottom", "4px"), ("marginLeft", "4px"),
            ("paddingTop", "4px"), ("paddingRight", "4px"), ("paddingBottom", "4px"), ("paddingLeft", "4px"),
            ("borderTopWidth", "1px"), ("borderRightWidth", "1px"), ("borderBottomWidth", "1px"), ("borderLeftWidth", "1px"),
        ],
        "leaf" => vec![("width", "100px"), ("height", "30px"), ("marginTop", "2px"), ("marginBottom", "2px")],
        "label" => vec![],
        "flex" => vec![("display", "flex"), ("flexDirection", "row"), ("columnGap", "8px")],
        "label_large" => vec![("fontSize", "18px"), ("lineHeight", "24px")],
        other => panic!("unknown style {other}"),
    };
    for (k, v) in overrides { map.insert(k, v); }
    map.into_iter().collect()
}

fn style_json(pairs: &[(&str, &str)]) -> Value {
    let mut map = serde_json::Map::new();
    for (k, v) in pairs { map.insert((*k).to_string(), Value::String((*v).to_string())); }
    Value::Object(map)
}

fn base_styles() -> Vec<(u32, Vec<u8>)> {
    vec![
        (1, style_record(&style_pairs("body"))),
        (2, style_record(&style_pairs("box"))),
        (3, style_record(&style_pairs("leaf"))),
        (4, style_record(&style_pairs("label"))),
    ]
}

fn base_texts() -> Vec<(u32, Vec<u8>)> {
    vec![
        (1, empty_bundle()),
        (2, label_bundle("AB", 20.0, &[10.0, 10.0])),
    ]
}

fn base_nodes() -> Vec<NodeSpec> {
    vec![
        NodeSpec { tag: "body", ..NodeSpec::plain(1, None, 0, 1, 1) },
        NodeSpec::plain(2, Some(1), 0, 2, 1),
        NodeSpec::plain(3, Some(2), 0, 3, 1),
        NodeSpec::plain(4, Some(2), 1, 4, 2),
    ]
}

fn base_v1_nodes() -> Vec<Node> {
    let style_of = |key: &str| style_json(&style_pairs(key));
    vec![
        Node {
            path: "body".into(), parent: None, tag: "body".into(), text: String::new(),
            style: style_of("body"), text_metrics: None, inline: None, font_metrics: None,
            first_line: None, intrinsic: None, col_span: 1, row_span: 1, order_index: 0,
            transform_containing_block: false,
        },
        Node {
            path: "body/box".into(), parent: Some("body".into()), tag: "div".into(), text: String::new(),
            style: style_of("box"), text_metrics: None, inline: None, font_metrics: None,
            first_line: None, intrinsic: None, col_span: 1, row_span: 1, order_index: 0,
            transform_containing_block: false,
        },
        Node {
            path: "body/box/leaf".into(), parent: Some("body/box".into()), tag: "div".into(), text: String::new(),
            style: style_of("leaf"), text_metrics: None, inline: None, font_metrics: None,
            first_line: None, intrinsic: None, col_span: 1, row_span: 1, order_index: 0,
            transform_containing_block: false,
        },
        Node {
            path: "body/box/label".into(), parent: Some("body/box".into()), tag: "div".into(),
            text: "AB".into(), style: style_of("label"),
            text_metrics: Some(TextMetrics {
                width: 20.0, ascent: 10.0, descent: 4.0, normal_line_height: Some(20.0),
                x_height: 7.0, strut_ascent: 10.0, line_ascent: 10.0, line_box_height: 20.0,
            }),
            inline: Some(vec![InlineEntry::Text {
                width: 20.0, ascent: 10.0, descent: 4.0, normal_line_height: Some(20.0),
                trim_width: Some(20.0), strut_ascent: 10.0, text: Some("AB".into()), text_offset: Some(0),
                advances: Some(vec![10.0, 10.0]), line_ascent: 10.0, line_box_height: 20.0,
                advance_only: false, natural_line_height: Some(20.0), first_line: None,
            }]),
            font_metrics: Some(FontMetrics {
                ascent: 10.0, descent: 4.0, strut_ascent: 10.0, normal_line_height: Some(20.0),
                line_ascent: 10.0, line_box_height: 20.0,
                primary_normal_line_height: Some(20.0), primary_line_ascent: Some(12.0),
            }),
            first_line: None, intrinsic: None, col_span: 1, row_span: 1, order_index: 1,
            transform_containing_block: false,
        },
    ]
}

fn box_eq(a: &[f32; 4], b: &[f32; 4]) -> bool {
    a.iter().zip(b.iter()).all(|(x, y)| x.to_bits() == y.to_bits())
}

fn line_eq(a: &LineBox, b: &(u32, u32, f32, f32, f32)) -> bool {
    a.start == b.0 as usize && a.end == b.1 as usize
        && a.x.to_bits() == b.2.to_bits() && a.width.to_bits() == b.3.to_bits() && a.baseline.to_bits() == b.4.to_bits()
}

fn assert_out_matches_v1(out: &Out, v1: &layout_kernel::input::Response, ids: &[u32], label: &str) {
    assert_eq!(out.status, 0, "{label}: status");
    assert_eq!(out.boxes.len(), v1.nodes.len(), "{label}: box count");
    assert_eq!(out.lines.len(), v1.nodes.len(), "{label}: line entry count");
    for (index, id) in ids.iter().enumerate() {
        let want = &v1.nodes[index];
        let got_box = out.boxes.iter().find(|b| b.id == *id).unwrap_or_else(|| panic!("{label}: missing box id {id}"));
        assert!(box_eq(&got_box.rect, &want.rect), "{label}: rect bits differ id {id}: {:?} vs {:?}", got_box.rect, want.rect);
        assert!(box_eq(&got_box.content, &want.content), "{label}: content bits differ id {id}: {:?} vs {:?}", got_box.content, want.content);
        let got_lines = out.lines.iter().find(|l| l.id == *id).unwrap();
        assert_eq!(got_lines.lines.len(), want.lines.len(), "{label}: lines count id {id}");
        for (i, line) in want.lines.iter().enumerate() {
            assert!(line_eq(line, &got_lines.lines[i]), "{label}: line[{i}] bits differ id {id}");
        }
    }
    let box_ids: Vec<u32> = out.boxes.iter().map(|b| b.id).collect();
    let mut sorted = box_ids.clone();
    sorted.sort_unstable();
    assert_eq!(box_ids, sorted, "{label}: boxes 必须 NodeId 升序");
    let mut expected_ids = ids.to_vec();
    expected_ids.sort_unstable();
    assert_eq!(sorted, expected_ids, "{label}: box id set");
    let line_ids: Vec<u32> = out.lines.iter().map(|l| l.id).collect();
    let mut sorted_lines = line_ids.clone();
    sorted_lines.sort_unstable();
    assert_eq!(line_ids, sorted_lines, "{label}: line entries 必须 NodeId 升序");
}

#[test]
fn full_frame_matches_v1_oracle_bit_exact() {
    let viewport = Viewport { width: 640.0, height: 480.0 };
    let v1 = layout::run_nodes(&viewport, &base_v1_nodes());
    let frame = full_frame("full_oracle", 1, (640.0, 480.0), &[1], &base_styles(), &base_texts(), &base_nodes());
    let out = decode(&step(&frame));
    assert_eq!(out.frame_id, 1);
    assert_out_matches_v1(&out, &v1, &[1, 2, 3, 4], "base Full");
    assert!(out.lines.iter().find(|l| l.id == 4).unwrap().lines.len() >= 1);
    assert!(out.lines.iter().find(|l| l.id == 1).unwrap().lines.is_empty());
}

fn assert_geometry_matches(a: &Out, b: &Out, label: &str) {
    assert_eq!(a.status, 0, "{label}: a status");
    assert_eq!(b.status, 0, "{label}: b status");
    assert_eq!(a.boxes.len(), b.boxes.len(), "{label}: box count");
    for left in &a.boxes {
        let right = b.boxes.iter().find(|x| x.id == left.id).unwrap_or_else(|| panic!("{label}: missing oracle box {}", left.id));
        assert!(box_eq(&left.rect, &right.rect), "{label}: rect mismatch id {}: {:?} vs {:?}", left.id, left.rect, right.rect);
        assert!(box_eq(&left.content, &right.content), "{label}: content mismatch id {}: {:?} vs {:?}", left.id, left.content, right.content);
    }
    for left in &a.lines {
        let right = b.lines.iter().find(|x| x.id == left.id).unwrap();
        assert_eq!(left.lines, right.lines, "{label}: line geometry mismatch id {}", left.id);
    }
}

fn delta_op(opcode: u8, payload: impl FnOnce(&mut W)) -> Vec<u8> {
    let mut w = W::new();
    w.u8(opcode);
    payload(&mut w);
    w.finish()
}

fn upsert_style(style_id: u32, pairs: &[(&str, &str)]) -> Vec<u8> {
    delta_op(0x09, |w| { w.varint(style_id); w.buf.extend_from_slice(&style_record(pairs)); })
}
fn upsert_text(text_id: u32, bundle: Vec<u8>) -> Vec<u8> {
    delta_op(0x0A, |w| { w.varint(text_id); w.buf.extend_from_slice(&bundle); })
}
fn with_metrics_rev(mut bundle: Vec<u8>, rev: u32) -> Vec<u8> {
    let len = bundle.len();
    bundle[len - 4..].copy_from_slice(&rev.to_le_bytes());
    bundle
}
fn set_style(node_id: u32, style_id: u32) -> Vec<u8> {
    delta_op(0x05, |w| { w.varint(node_id); w.varint(style_id); })
}
fn set_text(node_id: u32, text_id: u32) -> Vec<u8> {
    delta_op(0x06, |w| { w.varint(node_id); w.varint(text_id); })
}
fn set_viewport(w: f32, h: f32) -> Vec<u8> {
    delta_op(0x01, |o| { o.f32(w); o.f32(h); o.f32(1.0); })
}
fn remove_subtree(node_id: u32) -> Vec<u8> {
    delta_op(0x03, |w| { w.varint(node_id); })
}
fn insert_node(spec: &NodeSpec) -> Vec<u8> {
    delta_op(0x02, |w| spec.write(w))
}
fn move_node(node_id: u32, parent: Option<u32>, order: u32) -> Vec<u8> {
    delta_op(0x04, |w| { w.varint(node_id); w.varint(parent.unwrap_or(0xFFFF_FFFF)); w.varint(order); })
}
fn set_children_order(parent: Option<u32>, children: &[u32]) -> Vec<u8> {
    delta_op(0x07, |w| {
        w.varint(parent.unwrap_or(0xFFFF_FFFF));
        w.varint(children.len() as u32);
        for id in children { w.varint(*id); }
    })
}

#[test]
fn delta_ops_match_full_oracle() {
    let vp480 = (640.0, 480.0);
    let vp640 = (720.0, 480.0);
    let base = full_frame("delta_ops", 1, vp480, &[1], &base_styles(), &base_texts(), &base_nodes());
    let base_out = decode(&step(&base));
    assert_eq!(base_out.status, 0);

    let mut styles = base_styles();
    styles.push((5, style_record(&style_pairs("flex"))));
    let delta1 = delta_frame("delta_ops", 2, vp640, &[
        set_viewport(vp640.0, vp640.1),
        upsert_style(5, &style_pairs("flex")),
        set_style(2, 5),
    ]);
    let out1 = merge_out(&base_out, &decode(&step(&delta1)));
    let mut nodes1 = base_nodes();
    nodes1[1].style_id = 5;
    let oracle1 = decode(&step(&full_frame("oracle_1", 1, vp640, &[1], &styles, &base_texts(), &nodes1)));
    assert_geometry_matches(&out1, &oracle1, "delta step1");

    let mut texts = base_texts();
    texts.push((3, label_bundle("CDE", 30.0, &[10.0, 10.0, 10.0])));
    styles.push((6, style_record(&style_pairs("label_large"))));
    let delta2 = delta_frame("delta_ops", 3, vp640, &[
        upsert_text(3, label_bundle("CDE", 30.0, &[10.0, 10.0, 10.0])),
        upsert_style(6, &style_pairs("label_large")),
        set_style(4, 6),
        set_text(4, 3),
    ]);
    let out2 = merge_out(&out1, &decode(&step(&delta2)));
    nodes1[3].style_id = 6;
    nodes1[3].text_ref = 3;
    let oracle2 = decode(&step(&full_frame("oracle_2", 1, vp640, &[1], &styles, &texts, &nodes1)));
    assert_geometry_matches(&out2, &oracle2, "delta step2");

    let spawn = NodeSpec::plain(5, Some(2), 2, 3, 1);
    let delta3 = delta_frame("delta_ops", 4, vp640, &[insert_node(&spawn)]);
    let out3 = merge_out(&out2, &decode(&step(&delta3)));
    let mut nodes2 = nodes1.clone();
    nodes2.push(spawn.clone());
    let oracle3 = decode(&step(&full_frame("oracle_3", 1, vp640, &[1], &styles, &texts, &nodes2)));
    assert_geometry_matches(&out3, &oracle3, "delta step3 insert");

    let delta4 = delta_frame("delta_ops", 5, vp640, &[move_node(3, Some(1), 1)]);
    let out4 = merge_out(&out3, &decode(&step(&delta4)));
    let mut nodes3 = nodes2.clone();
    nodes3.iter_mut().find(|n| n.id == 3).unwrap().parent = Some(1);
    nodes3.iter_mut().find(|n| n.id == 3).unwrap().order = 1;
    let oracle4 = decode(&step(&full_frame("oracle_4", 1, vp640, &[1], &styles, &texts, &nodes3)));
    assert_geometry_matches(&out4, &oracle4, "delta step4 move");

    let delta5 = delta_frame("delta_ops", 6, vp640, &[set_children_order(Some(1), &[3, 2])]);
    let out5 = merge_out(&out4, &decode(&step(&delta5)));
    let mut nodes4 = nodes3.clone();
    nodes4.iter_mut().find(|n| n.id == 3).unwrap().order = 0;
    nodes4.iter_mut().find(|n| n.id == 2).unwrap().order = 1;
    let oracle5 = decode(&step(&full_frame("oracle_5", 1, vp640, &[1], &styles, &texts, &nodes4)));
    assert_geometry_matches(&out5, &oracle5, "delta step5 order");

    let delta6 = delta_frame("delta_ops", 7, vp640, &[remove_subtree(5)]);
    let out6 = merge_out(&out5, &decode(&step(&delta6)));
    let mut nodes5 = nodes4.clone();
    nodes5.retain(|n| n.id != 5);
    let oracle6 = decode(&step(&full_frame("oracle_6", 1, vp640, &[1], &styles, &texts, &nodes5)));
    assert_geometry_matches(&out6, &oracle6, "delta step6 remove");

    let delta7 = delta_frame("delta_ops", 8, vp640, &[]);
    let out7 = merge_out(&out6, &decode(&step(&delta7)));
    assert_geometry_matches(&out7, &out6, "delta step7 noop");
}

fn assert_error_status(bytes: &[u8], expected: u8, label: &str) {
    let out = decode(bytes);
    assert_eq!(out.status, expected, "{label}: status");
}

#[test]
fn id_lifecycle_tombstones_and_full_self_heal() {
    let styles = base_styles();
    let texts = base_texts();
    let nodes = base_nodes();
    let full = full_frame("lifecycle", 1, (640.0, 480.0), &[1], &styles, &texts, &nodes);
    assert_eq!(decode(&step(&full)).status, 0);

    let bad = delta_frame("lifecycle", 2, (640.0, 480.0), &[set_style(2, 99)]);
    assert_error_status(&step(&bad), 2, "unknown style SetStyle");
    let valid_delta = delta_frame("lifecycle", 3, (640.0, 480.0), &[remove_subtree(3)]);
    assert_error_status(&step(&valid_delta), 2, "delta after protocol error");
    let healed = decode(&step(&full_frame("lifecycle", 4, (640.0, 480.0), &[1], &styles, &texts, &nodes)));
    assert_eq!(healed.status, 0);
    assert_eq!(healed.boxes.len(), 4);

    let removed = merge_out(&healed, &decode(&step(&delta_frame("lifecycle", 5, (640.0, 480.0), &[remove_subtree(3)]))));
    assert_eq!(removed.status, 0);
    assert_eq!(removed.boxes.len(), 3);
    let mut node_without3 = nodes.clone();
    node_without3.retain(|n| n.id != 3);
    assert_error_status(&step(&full_frame("lifecycle", 6, (640.0, 480.0), &[1], &styles, &texts, &nodes)), 2, "tombstoned id reused");
    let healed2 = decode(&step(&full_frame("lifecycle", 7, (640.0, 480.0), &[1], &styles, &texts, &node_without3)));
    assert_eq!(healed2.status, 0);
    assert_eq!(healed2.boxes.len(), 3);

    let spawn = NodeSpec::plain(5, Some(2), 2, 3, 1);
    assert_eq!(decode(&step(&delta_frame("lifecycle", 8, (640.0, 480.0), &[insert_node(&spawn)]))).status, 0);
    assert_eq!(decode(&step(&delta_frame("lifecycle", 9, (640.0, 480.0), &[remove_subtree(5)]))).status, 0);
    let mut with_low_unalloc = node_without3.clone();
    with_low_unalloc.push(NodeSpec::plain(4, Some(2), 2, 3, 1));
    assert_error_status(&step(&full_frame("lifecycle", 10, (640.0, 480.0), &[1], &styles, &texts, &with_low_unalloc)), 2, "unallocated <= high_water");
    let mut with_tombstone = node_without3.clone();
    with_tombstone.push(spawn.clone());
    assert_error_status(&step(&full_frame("lifecycle", 11, (640.0, 480.0), &[1], &styles, &texts, &with_tombstone)), 2, "removed id tombstone");
    let mut with_new = node_without3.clone();
    with_new.push(NodeSpec::plain(6, Some(2), 2, 3, 1));
    let out_new = decode(&step(&full_frame("lifecycle", 12, (640.0, 480.0), &[1], &styles, &texts, &with_new)));
    assert_eq!(out_new.status, 0);
    assert_eq!(out_new.boxes.len(), 4);

    assert_error_status(&step(&delta_frame("unknown_tree", 13, (640.0, 480.0), &[])), 1, "unknown tree delta");
}

#[test]
fn malformed_frames_and_reset_rules() {
    let styles = base_styles();
    let texts = base_texts();
    let nodes = base_nodes();
    let mut bad_magic = full_frame("bad_magic", 1, (640.0, 480.0), &[1], &styles, &texts, &nodes);
    bad_magic[0] = b'X';
    assert_error_status(&step(&bad_magic), 2, "bad magic");
    let mut bad_version = full_frame("bad_version", 1, (640.0, 480.0), &[1], &styles, &texts, &nodes);
    bad_version[4] = 3;
    assert_error_status(&step(&bad_version), 2, "bad version");
    let full = full_frame("malformed", 1, (640.0, 480.0), &[1], &styles, &texts, &nodes);
    assert_error_status(&step(&full[..full.len() - 1]), 2, "truncated");
    let mut trailing = full.clone();
    trailing.push(0);
    assert_error_status(&step(&trailing), 2, "trailing bytes");
    let mut bad_flags = full.clone();
    bad_flags[7] = 0x80;
    assert_error_status(&step(&bad_flags), 2, "reserved flags");
    let op_tree = decode(&step(&full_frame("op_tree", 1, (640.0, 480.0), &[1], &styles, &texts, &nodes)));
    assert_eq!(op_tree.status, 0, "op_tree 准备帧");
    let bad_op = delta_frame("op_tree", 2, (640.0, 480.0), &[vec![0x0C]]);
    assert_error_status(&step(&bad_op), 2, "reserved op 0x0C");

    let mut dup_nodes = nodes.clone();
    dup_nodes.push(NodeSpec::plain(2, Some(1), 9, 2, 1));
    assert_error_status(&step(&full_frame("dup_id", 1, (640.0, 480.0), &[1], &styles, &texts, &dup_nodes)), 2, "duplicate node id");
    let mut orphan_nodes = nodes.clone();
    orphan_nodes.push(NodeSpec::plain(5, Some(99), 2, 2, 1));
    assert_error_status(&step(&full_frame("orphan", 1, (640.0, 480.0), &[1], &styles, &texts, &orphan_nodes)), 2, "orphan");
    let cycle_nodes = vec![
        NodeSpec::plain(1, None, 0, 1, 1),
        NodeSpec::plain(2, Some(5), 0, 2, 1),
        NodeSpec::plain(5, Some(2), 0, 2, 1),
    ];
    assert_error_status(&step(&full_frame("cycle", 1, (640.0, 480.0), &[1], &styles, &texts, &cycle_nodes)), 2, "cycle/orphan");
    assert_error_status(&step(&full_frame("roots_bad", 1, (640.0, 480.0), &[2], &styles, &texts, &nodes)), 2, "root list mismatch");
    let mut unknown_style_nodes = nodes.clone();
    unknown_style_nodes[0].style_id = 9;
    assert_error_status(&step(&full_frame("style_missing", 1, (640.0, 480.0), &[1], &styles, &texts, &unknown_style_nodes)), 2, "missing style ref");
    let mut unknown_text_nodes = nodes.clone();
    unknown_text_nodes[0].text_ref = 9;
    assert_error_status(&step(&full_frame("text_missing", 1, (640.0, 480.0), &[1], &styles, &texts, &unknown_text_nodes)), 2, "missing text ref");

    let styles2 = base_styles();
    let texts2 = base_texts();
    let nodes2 = vec![NodeSpec::plain(1, None, 0, 1, 1)];
    let mut w = W::new();
    header(&mut w, 1, 1, (640.0, 480.0), "reset_rules");
    w.varint(1);
    w.u8(0x0B);
    let reset = w.finish();
    assert_eq!(decode(&step(&full_frame("reset_rules", 0, (640.0, 480.0), &[1], &styles2, &texts2, &nodes2))).status, 0);
    let reset_out = decode(&step(&reset));
    assert_eq!(reset_out.status, 0);
    assert!(reset_out.boxes.is_empty() && reset_out.lines.is_empty());
    let delta_after_reset = delta_frame("reset_rules", 2, (640.0, 480.0), &[]);
    assert_error_status(&step(&delta_after_reset), 2, "delta after reset");
    assert_eq!(decode(&step(&full_frame("reset_rules", 3, (640.0, 480.0), &[1], &styles2, &texts2, &nodes2))).status, 0);

    let mut mixed = W::new();
    header(&mut mixed, 1, 4, (640.0, 480.0), "reset_rules");
    mixed.varint(2);
    mixed.u8(0x0B);
    mixed.u8(0x01);
    mixed.f32(1.0); mixed.f32(1.0); mixed.f32(1.0);
    assert_error_status(&step(&mixed.finish()), 2, "reset mixed with other op");
    let empty_full = full_frame("empty_tree", 1, (640.0, 480.0), &[], &[], &[], &[]);
    let empty_out = decode(&step(&empty_full));
    assert_eq!(empty_out.status, 0);
    assert!(empty_out.boxes.is_empty());
}

#[test]
fn lines_rev_monotonic_and_noop_stability() {
    let vp = (640.0, 480.0);
    let styles = base_styles();
    let texts = base_texts();
    let nodes = base_nodes();
    let out0 = decode(&step(&full_frame("lines_rev", 1, vp, &[1], &styles, &texts, &nodes)));
    assert_eq!(out0.status, 0);
    let label_rev0 = out0.lines.iter().find(|l| l.id == 4).unwrap().rev;
    assert_eq!(label_rev0, 0, "首帧 lines_rev 自 0 起");
    assert!(!out0.lines.iter().find(|l| l.id == 4).unwrap().lines.is_empty());

    let out1 = decode(&step(&delta_frame("lines_rev", 2, vp, &[])));
    assert_eq!(out1.status, 0);
    assert!(out1.boxes.is_empty() && out1.lines.is_empty(), "无变化 delta 不发 changed_boxes/changed_lines");

    let changed_bundle = label_bundle("ABCDE", 45.0, &[9.0, 9.0, 9.0, 9.0, 9.0]);
    let out2 = decode(&step(&delta_frame("lines_rev", 3, vp, &[
        upsert_text(3, changed_bundle),
        set_text(4, 3),
    ])));
    assert_eq!(out2.lines.iter().find(|l| l.id == 4).unwrap().rev, 1, "行盒变化 rev+1");
    assert!(out2.lines.iter().find(|l| l.id == 1).is_none(), "未变行盒节点不重复发 changed_lines");

    let out3 = decode(&step(&delta_frame("lines_rev", 4, vp, &[set_text(4, 3)])));
    assert_eq!(out3.status, 0);
    assert!(out3.lines.is_empty(), "送同一文本不递增 lines_rev 且不发 changed_lines");

    let wrap_bundle = label_bundle("ABCDEF", 300.0, &[50.0, 50.0, 50.0, 50.0, 50.0, 50.0]);
    let out4 = decode(&step(&delta_frame("lines_rev", 5, vp, &[
        upsert_text(4, wrap_bundle),
        set_text(4, 4),
    ])));
    assert_eq!(out4.status, 0);
    let label_rev2 = out4.lines.iter().find(|l| l.id == 4).unwrap().rev;
    assert!(label_rev2 >= 2, "文本宽度变化后 rev 应继续递增, got {label_rev2}");
}

#[test]
fn text_bundle_metrics_rev_roundtrip_and_duplicate_payload_mismatch_rejected() {
    let vp = (640.0, 480.0);
    let mut texts = base_texts();
    texts[1] = (2, with_metrics_rev(label_bundle("AB", 20.0, &[10.0, 10.0]), 3));
    let full = full_frame("metrics_rev", 1, vp, &[1], &base_styles(), &texts, &base_nodes());
    let out = decode(&step(&full));
    assert_eq!(out.status, 0, "非零 metrics_rev 编解码应被接受");
    assert_eq!(out.boxes.len(), 4);

    // 同 text_id 异 payload/revision 必须 protocol_error=2 且 sections 为空。
    let mut mismatch = label_bundle("AB", 20.0, &[10.0, 10.0]);
    let len = mismatch.len();
    mismatch[len - 4..].copy_from_slice(&4u32.to_le_bytes());
    let bad = decode(&step(&delta_frame("metrics_rev", 2, vp, &[upsert_text(2, mismatch)])));
    assert_eq!(bad.status, 2);
    assert!(bad.boxes.is_empty() && bad.lines.is_empty());

    // 截断 metrics_rev（旧格式 bundle）也必须 protocol_error=2。
    let mut truncated = label_bundle("AB", 20.0, &[10.0, 10.0]);
    truncated.truncate(truncated.len() - 4);
    let bad2 = decode(&step(&delta_frame("metrics_rev", 3, vp, &[upsert_text(5, truncated)])));
    assert_eq!(bad2.status, 2);
}

#[test]
fn style_changed_mask_is_authoritative_and_paint_only_ignored() {
    let old = style_json(&style_pairs("box"));
    let mut new_pairs = style_pairs("box");
    new_pairs.push(("opacity", "0.5"));
    let paint_only = style_json(&new_pairs);
    assert_eq!(layout_kernel::v2::style_changed_mask(&old, &paint_only), 0, "paint 字段变化 changed_mask=0");
    let mut flex_pairs: Vec<(&str, &str)> = style_pairs("box").into_iter().filter(|(k, _)| *k != "display" && *k != "flexGrow").collect();
    flex_pairs.push(("display", "flex"));
    flex_pairs.push(("flexGrow", "1"));
    let flex = style_json(&flex_pairs);
    let mask = layout_kernel::v2::style_changed_mask(&old, &flex);
    assert_eq!(mask, layout_kernel::v2::STYLE_BOX | layout_kernel::v2::STYLE_FLEX);
    assert_eq!(layout_kernel::v2::style_changed_mask(&Value::Null, &old), layout_kernel::v2::STYLE_ALL);
    assert_eq!(style::text_of(&old, "display"), "block");
}

fn typed_style_record(pairs: &[(&str, &str)], override_font_id: Option<u32>, schema: u8, marker: u8) -> Vec<u8> {
    let mut map = serde_json::Map::new();
    for (key, value) in pairs { map.insert((*key).to_string(), Value::String((*value).to_string())); }
    let style_json = serde_json::to_string(&Value::Object(map)).expect("style json");
    let font_id = override_font_id.unwrap_or_else(|| font_metrics_id_of_style_json(&style_json).expect("font id"));
    let mut known: Vec<(usize, &str, &str)> = Vec::new();
    let mut extras: Vec<(&str, &str)> = Vec::new();
    for (key, value) in pairs {
        match style_field_index_of(key) {
            Some(index) => known.push((index, *key, *value)),
            None => extras.push((*key, *value)),
        }
    }
    known.sort_by_key(|item| item.0);
    extras.sort_by_key(|item| item.0);
    let mut w = W::new();
    w.u8(marker);
    w.u8(schema);
    w.u32le(font_id);
    w.varint(known.len() as u32);
    for (index, _, value) in &known { w.varint(*index as u32); w.u8(1); w.string(value); }
    w.varint(extras.len() as u32);
    for (key, value) in &extras { w.string(key); w.u8(1); w.string(value); }
    w.finish()
}

fn typed_base_styles() -> Vec<(u32, Vec<u8>)> {
    vec![
        (1, typed_style_record(&style_pairs("body"), None, STYLE_SCHEMA_REV, 0xFF)),
        (2, typed_style_record(&style_pairs("box"), None, STYLE_SCHEMA_REV, 0xFF)),
        (3, typed_style_record(&style_pairs("leaf"), None, STYLE_SCHEMA_REV, 0xFF)),
        (4, typed_style_record(&style_pairs("label"), None, STYLE_SCHEMA_REV, 0xFF)),
    ]
}

#[test]
fn typed_compiled_style_parity_and_protocol_errors() {
    let vp = (640.0, 480.0);
    let texts = base_texts();
    let nodes = base_nodes();
    let legacy = decode(&step(&full_frame("typed_legacy", 1, vp, &[1], &base_styles(), &texts, &nodes)));
    assert_eq!(legacy.status, 0);
    let typed = decode(&step(&full_frame_flags("typed_frame", 1, 0x04, vp, &[1], &typed_base_styles(), &texts, &nodes)));
    assert_eq!(typed.status, 0, "typed CompiledStyle frame 必须成功");
    assert_eq!(typed.boxes, legacy.boxes, "typed 与 legacy 输出盒逐 bit 一致");
    assert_eq!(typed.lines, legacy.lines, "typed 与 legacy 输出行盒逐 bit 一致");

    // typed delta：UpsertStyle 同帧全部为 typed；未知键（extra）保留并参与 font_metrics_id
    let mut full_extra_styles = typed_base_styles();
    let mut extra_pairs = style_pairs("leaf");
    extra_pairs.push(("writingMode", "vertical-rl"));
    full_extra_styles.push((5, typed_style_record(&extra_pairs, None, STYLE_SCHEMA_REV, 0xFF)));
    let setup_typed = decode(&step(&full_frame_flags("typed_delta", 1, 0x04, vp, &[1], &full_extra_styles, &texts, &nodes)));
    assert_eq!(setup_typed.status, 0);
    let mut upsert = W::new();
    upsert.u8(0x09);
    upsert.varint(6);
    upsert.buf.extend_from_slice(&typed_style_record(&style_pairs("label_large"), None, STYLE_SCHEMA_REV, 0xFF));
    let typed_delta = decode(&step(&delta_frame_flags("typed_delta", 2, 0x04, vp, &[upsert.finish()])));
    assert_eq!(typed_delta.status, 0, "typed delta UpsertStyle 成功");
    // legacy 与 typed 携带同一未知键样式输出一致
    let mut legacy_extra = base_styles();
    let mut extra_record = W::new();
    extra_record.varint(extra_pairs.len() as u32);
    for (key, value) in &extra_pairs { extra_record.string(key); extra_record.u8(1); extra_record.string(value); }
    legacy_extra.push((5, extra_record.finish()));
    let legacy_extra_out = decode(&step(&full_frame("legacy_extra", 1, vp, &[1], &legacy_extra, &texts, &nodes)));
    let typed_extra_out = decode(&step(&full_frame_flags("typed_extra", 1, 0x04, vp, &[1], &full_extra_styles, &texts, &nodes)));
    assert_eq!(legacy_extra_out.status, 0);
    assert_eq!(typed_extra_out.status, 0);
    assert_eq!(typed_extra_out.boxes, legacy_extra_out.boxes);

    // 空样式缺省 font_metrics_id=0 允许；非空样式 0 必须 protocol_error
    let mut empty_upsert = W::new();
    empty_upsert.u8(0x09);
    empty_upsert.varint(7);
    empty_upsert.buf.extend_from_slice(&typed_style_record(&[], Some(0), STYLE_SCHEMA_REV, 0xFF));
    assert_eq!(decode(&step(&delta_frame_flags("typed_delta", 3, 0x04, vp, &[empty_upsert.finish()]))).status, 0);
    let with_bad_style = |record: Vec<u8>| -> Vec<(u32, Vec<u8>)> {
        let mut styles = typed_base_styles();
        styles[0] = (1, record);
        styles
    };
    let bad_zero = typed_style_record(&style_pairs("leaf"), Some(0), STYLE_SCHEMA_REV, 0xFF);
    assert_error_status(&step(&full_frame_flags("bad_zero", 1, 0x04, vp, &[1], &with_bad_style(bad_zero), &texts, &nodes)), 2, "non-default font_metrics_id=0");
    // font_metrics_id 与重算不匹配
    let bad_id = typed_style_record(&style_pairs("leaf"), Some(12345), STYLE_SCHEMA_REV, 0xFF);
    assert_error_status(&step(&full_frame_flags("bad_id", 1, 0x04, vp, &[1], &with_bad_style(bad_id), &texts, &nodes)), 2, "font_metrics_id mismatch");
    // style schema / marker 不匹配
    let bad_schema = typed_style_record(&style_pairs("leaf"), None, 1, 0xFF);
    assert_error_status(&step(&full_frame_flags("bad_schema", 1, 0x04, vp, &[1], &with_bad_style(bad_schema), &texts, &nodes)), 2, "style schema mismatch");
    let bad_marker = typed_style_record(&style_pairs("leaf"), None, STYLE_SCHEMA_REV, 0xFE);
    assert_error_status(&step(&full_frame_flags("bad_marker", 1, 0x04, vp, &[1], &with_bad_style(bad_marker), &texts, &nodes)), 2, "typed marker mismatch");
    // 同帧混用两种 StyleRecord 格式必须 protocol_error
    assert_error_status(&step(&full_frame_flags("mix_typed", 1, 0x04, vp, &[1], &base_styles(), &texts, &nodes)), 2, "legacy record under typed flag");
    let mut mixed_styles = base_styles();
    mixed_styles[0] = (1, typed_style_record(&style_pairs("body"), None, STYLE_SCHEMA_REV, 0xFF));
    assert_error_status(&step(&full_frame("mix_legacy", 1, vp, &[1], &mixed_styles, &texts, &nodes)), 2, "typed record under legacy flag");
}

#[test]
fn batch_insert_move_and_order_same_frame_matches_oracle() {
    let vp = (640.0, 480.0);
    let base = decode(&step(&full_frame("d2_insert_move_order", 1, vp, &[1], &base_styles(), &base_texts(), &base_nodes())));
    assert_eq!(base.status, 0);
    let leaf5 = NodeSpec::plain(5, Some(2), 5, 3, 1);
    let leaf6 = NodeSpec::plain(6, Some(2), 4, 3, 1);
    let root7 = NodeSpec::plain(7, None, 1, 3, 1);
    let ops = vec![
        insert_node(&leaf5),
        insert_node(&leaf6),
        insert_node(&root7),
        move_node(4, Some(1), 2),
        set_children_order(Some(2), &[6, 5, 3]),
    ];
    let out = merge_out(&base, &decode(&step(&delta_frame("d2_insert_move_order", 2, vp, &ops))));
    let mut nodes = base_nodes();
    nodes.push(leaf5);
    nodes.push(leaf6);
    nodes.push(root7);
    nodes.iter_mut().find(|n| n.id == 4).unwrap().parent = Some(1);
    nodes.iter_mut().find(|n| n.id == 4).unwrap().order = 2;
    // SetChildrenOrder(Some(2), [6,5,3])：6→0、5→1、3→2。
    nodes.iter_mut().find(|n| n.id == 3).unwrap().order = 2;
    nodes.iter_mut().find(|n| n.id == 5).unwrap().order = 1;
    nodes.iter_mut().find(|n| n.id == 6).unwrap().order = 0;
    // 根排序：body1(order0)、root7(order1)、label4(order2)。
    let oracle = decode(&step(&full_frame("d2_insert_move_order_oracle", 1, vp, &[1, 7], &base_styles(), &base_texts(), &nodes)));
    assert_eq!(oracle.status, 0);
    assert_geometry_matches(&out, &oracle, "batch insert+move+order");
}
