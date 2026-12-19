//! B18 Step 1：布局内核 v2 等价校验 harness 骨架（仅测试编译，不进入 wasm 产物）。
//!
//! 目标接口见 `layout-kernel/docs/v2-protocol.md` §9：
//! - FullOracle：累计完整树 → `layout::run_nodes` 全量结果；
//! - DeltaDriver：初始全量 + 增量操作（本地测试 helper 复现旧会话合并语义 +
//!   `layout::run_nodes`，保留 native oracle 10 例回归；不进入 wasm cdylib）；
//! - ExactComparator：路径集合、rect/content、lines 全部按 f32 bit 与整数精确比较。
//!
//! 10 例确定性变异覆盖：宽/高、盒模型边、flex row/column、grid 三列、隐藏子项、
//! 文本度量变化、插入子项、删除子项+兄弟重排。

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

use crate::input::{InlineEntry, Node, Response, Viewport};

type Scene = HashMap<String, Node>;

fn base_scene() -> Scene {
    let nodes: Vec<Node> = serde_json::from_value(json!([
        {
            "path": "body", "tag": "body",
            "style": {
                "display": "block", "width": "480px", "height": "auto",
                "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
            }
        },
        {
            "path": "body/box", "parent": "body", "tag": "div", "orderIndex": 0,
            "style": {
                "display": "block", "boxSizing": "border-box", "width": "240px", "height": "auto",
                "marginTop": "4px", "marginRight": "4px", "marginBottom": "4px", "marginLeft": "4px",
                "paddingTop": "4px", "paddingRight": "4px", "paddingBottom": "4px", "paddingLeft": "4px",
                "borderTopWidth": "1px", "borderRightWidth": "1px", "borderBottomWidth": "1px", "borderLeftWidth": "1px"
            }
        },
        {
            "path": "body/box/leaf1", "parent": "body/box", "tag": "div", "orderIndex": 0,
            "style": { "display": "block", "width": "100px", "height": "30px", "marginTop": "2px", "marginBottom": "2px" }
        },
        {
            "path": "body/box/leaf2", "parent": "body/box", "tag": "div", "orderIndex": 1,
            "style": { "display": "block", "width": "120px", "height": "30px", "marginTop": "2px", "marginBottom": "2px" }
        },
        {
            "path": "body/box/leaf3", "parent": "body/box", "tag": "div", "orderIndex": 2,
            "style": { "display": "block", "width": "60px", "height": "30px", "marginTop": "2px", "marginBottom": "2px" }
        },
        {
            "path": "body/aside", "parent": "body", "tag": "div", "orderIndex": 1,
            "style": { "display": "block", "width": "120px", "height": "50px", "marginTop": "4px", "marginBottom": "4px" }
        },
        {
            "path": "body/label", "parent": "body", "tag": "div", "orderIndex": 2,
            "text": "ABC",
            "style": { "display": "block", "width": "auto", "height": "auto", "fontSize": "15px", "lineHeight": "20px" },
            "inline": [{
                "type": "text", "width": 36.0, "ascent": 12.0, "descent": 4.0,
                "trimWidth": 36.0, "text": "ABC", "advances": [12.0, 12.0, 12.0],
                "normalLineHeight": 20.0, "lineAscent": 12.0, "lineBoxHeight": 20.0
            }],
            "fontMetrics": {
                "ascent": 12.0, "descent": 4.0, "normalLineHeight": 20.0,
                "lineAscent": 12.0, "lineBoxHeight": 20.0,
                "primaryNormalLineHeight": 20.0, "primaryLineAscent": 14.0
            }
        }
    ])).expect("base scene nodes");
    let mut scene = HashMap::new();
    for node in nodes { scene.insert(node.path.clone(), node); }
    scene
}

fn style_mut(scene: &mut Scene, path: &str, updates: &[(&str, &str)]) {
    let node = scene.get_mut(path).unwrap_or_else(|| panic!("missing node {path}"));
    let obj = node.style.as_object_mut().expect("style object");
    for (key, value) in updates { obj.insert((*key).to_string(), json!(value)); }
}

fn spawned_leaf() -> Node {
    serde_json::from_value(json!({
        "path": "body/box/leaf4", "parent": "body/box", "tag": "div", "orderIndex": 3,
        "style": { "display": "block", "width": "80px", "height": "24px", "marginTop": "2px", "marginBottom": "2px" }
    })).expect("spawned leaf")
}

fn ordered_nodes_owned(map: HashMap<String, Node>) -> Vec<Node> {
    let mut order: Vec<String> = Vec::with_capacity(map.len());
    {
        let mut children: HashMap<Option<&str>, Vec<&Node>> = HashMap::new();
        for node in map.values() {
            children.entry(node.parent.as_deref()).or_default().push(node);
        }
        for kids in children.values_mut() {
            kids.sort_by(|a, b| a.order_index.cmp(&b.order_index).then_with(|| a.path.cmp(&b.path)));
        }
        fn walk<'a>(
            children: &HashMap<Option<&'a str>, Vec<&'a Node>>,
            parent: Option<&'a str>,
            out: &mut Vec<String>,
        ) {
            if let Some(kids) = children.get(&parent) {
                for kid in kids {
                    out.push(kid.path.clone());
                    walk(children, Some(kid.path.as_str()), out);
                }
            }
        }
        walk(&children, None, &mut order);
        if order.len() < map.len() {
            let placed: HashSet<&str> = order.iter().map(|path| path.as_str()).collect();
            let mut rest: Vec<&str> = map
                .values()
                .filter(|node| !placed.contains(node.path.as_str()))
                .map(|node| node.path.as_str())
                .collect();
            rest.sort_unstable();
            for path in rest {
                order.push(path.to_string());
            }
        }
    }
    let mut map = map;
    let mut ordered = Vec::with_capacity(order.len());
    for path in order {
        if let Some(node) = map.remove(&path) {
            ordered.push(node);
        }
    }
    ordered
}

fn is_deterministic_preorder(nodes: &[Node]) -> bool {
    if nodes.is_empty() {
        return true;
    }
    let mut path_index: HashMap<&str, usize> = HashMap::with_capacity(nodes.len());
    for (index, node) in nodes.iter().enumerate() {
        if path_index.insert(node.path.as_str(), index).is_some() {
            return false;
        }
    }
    let mut children: HashMap<Option<&str>, Vec<usize>> = HashMap::new();
    for (index, node) in nodes.iter().enumerate() {
        children.entry(node.parent.as_deref()).or_default().push(index);
    }
    for kids in children.values_mut() {
        kids.sort_by(|a, b| {
            nodes[*a].order_index.cmp(&nodes[*b].order_index)
                .then_with(|| nodes[*a].path.cmp(&nodes[*b].path))
        });
    }
    let mut stack: Vec<usize> = Vec::new();
    if let Some(roots) = children.get(&None) {
        stack.extend(roots.iter().rev().copied());
    }
    let mut cursor = 0usize;
    while let Some(index) = stack.pop() {
        if index != cursor {
            return false;
        }
        cursor += 1;
        if let Some(kids) = children.get(&Some(nodes[index].path.as_str())) {
            stack.extend(kids.iter().rev().copied());
        }
    }
    cursor == nodes.len()
}

fn apply_delta(nodes: &mut Vec<Node>, reset: bool, remove: &[String], upsert: Vec<Node>) {
    if reset {
        nodes.clear();
        if upsert.is_empty() {
            return;
        }
        if is_deterministic_preorder(&upsert) {
            *nodes = upsert;
            return;
        }
        let mut map: HashMap<String, Node> = HashMap::with_capacity(upsert.len());
        for node in upsert {
            map.insert(node.path.clone(), node);
        }
        *nodes = ordered_nodes_owned(map);
        return;
    }
    if !remove.is_empty() {
        let specs: Vec<(String, String, String)> = remove
            .iter()
            .map(|path| (path.clone(), format!("{path}/"), format!("{path}::")))
            .collect();
        nodes.retain(|node| !specs.iter().any(|(exact, slash, colon)| {
            node.path == *exact || node.path.starts_with(slash) || node.path.starts_with(colon)
        }));
    }
    if upsert.is_empty() {
        return;
    }
    let mut indices = Vec::with_capacity(upsert.len());
    let mut in_place = true;
    for node in &upsert {
        match nodes.iter().position(|existing| existing.path == node.path) {
            Some(index) if nodes[index].parent == node.parent && nodes[index].order_index == node.order_index => indices.push(index),
            _ => { in_place = false; break; }
        }
    }
    if in_place {
        for (node, index) in upsert.into_iter().zip(indices) {
            nodes[index] = node;
        }
        return;
    }
    let mut map: HashMap<String, Node> = nodes
        .drain(..)
        .map(|node| (node.path.clone(), node))
        .collect();
    for node in upsert {
        map.insert(node.path.clone(), node);
    }
    *nodes = ordered_nodes_owned(map);
}

#[derive(Debug, Clone, Copy)]
enum Mutation {
    Width,
    Height,
    BoxEdges,
    FlexRowGap,
    FlexColumn,
    GridThreeCols,
    HideChild,
    TextMetrics,
    InsertChild,
    RemoveAndReorder,
}

const ALL_MUTATIONS: [Mutation; 10] = [
    Mutation::Width,
    Mutation::Height,
    Mutation::BoxEdges,
    Mutation::FlexRowGap,
    Mutation::FlexColumn,
    Mutation::GridThreeCols,
    Mutation::HideChild,
    Mutation::TextMetrics,
    Mutation::InsertChild,
    Mutation::RemoveAndReorder,
];

fn mutation_name(m: Mutation) -> &'static str {
    match m {
        Mutation::Width => "style_width",
        Mutation::Height => "style_height",
        Mutation::BoxEdges => "box_edges",
        Mutation::FlexRowGap => "flex_row_gap",
        Mutation::FlexColumn => "flex_column",
        Mutation::GridThreeCols => "grid_three_col",
        Mutation::HideChild => "hide_child",
        Mutation::TextMetrics => "text_metrics_change",
        Mutation::InsertChild => "insert_child",
        Mutation::RemoveAndReorder => "remove_child_and_reorder",
    }
}

struct Effect { upsert: Vec<String>, remove: Vec<String> }

fn apply_mutation(scene: &mut Scene, m: Mutation) -> Effect {
    let mut effect = Effect { upsert: Vec::new(), remove: Vec::new() };
    match m {
        Mutation::Width => {
            style_mut(scene, "body", &[("width", "420px")]);
            effect.upsert.push("body".into());
        }
        Mutation::Height => {
            style_mut(scene, "body", &[("height", "280px")]);
            effect.upsert.push("body".into());
        }
        Mutation::BoxEdges => {
            style_mut(scene, "body/box", &[
                ("paddingTop", "10px"), ("paddingRight", "8px"), ("paddingBottom", "10px"), ("paddingLeft", "8px"),
                ("borderTopWidth", "3px"), ("borderRightWidth", "2px"), ("borderBottomWidth", "3px"), ("borderLeftWidth", "2px"),
                ("marginTop", "12px"), ("marginLeft", "6px"),
            ]);
            effect.upsert.push("body/box".into());
        }
        Mutation::FlexRowGap => {
            style_mut(scene, "body/box", &[
                ("display", "flex"), ("flexDirection", "row"), ("alignItems", "stretch"), ("columnGap", "12px"),
            ]);
            effect.upsert.push("body/box".into());
        }
        Mutation::FlexColumn => {
            style_mut(scene, "body/box", &[
                ("display", "flex"), ("flexDirection", "column"), ("rowGap", "8px"),
            ]);
            effect.upsert.push("body/box".into());
        }
        Mutation::GridThreeCols => {
            style_mut(scene, "body/box", &[
                ("display", "grid"), ("gridTemplateColumns", "repeat(3, 1fr)"), ("columnGap", "6px"),
            ]);
            effect.upsert.push("body/box".into());
        }
        Mutation::HideChild => {
            style_mut(scene, "body/box/leaf2", &[("display", "none")]);
            effect.upsert.push("body/box/leaf2".into());
        }
        Mutation::TextMetrics => {
            style_mut(scene, "body/label", &[("fontSize", "18px"), ("lineHeight", "24px")]);
            if let Some(node) = scene.get_mut("body/label") {
                node.text = "ABD".to_string();
                if let Some(inline) = node.inline.as_mut() {
                    for entry in inline.iter_mut() {
                        if let InlineEntry::Text { width, trim_width, advances, line_box_height, text, .. } = entry {
                            *width = 44.0;
                            *trim_width = Some(44.0);
                            *advances = Some(vec![14.0, 15.0, 15.0]);
                            *line_box_height = 24.0;
                            *text = Some("ABD".to_string());
                        }
                    }
                }
            }
            effect.upsert.push("body/label".into());
        }
        Mutation::InsertChild => {
            let node = spawned_leaf();
            scene.insert(node.path.clone(), node);
            effect.upsert.push("body/box/leaf4".into());
        }
        Mutation::RemoveAndReorder => {
            scene.remove("body/box/leaf3");
            effect.remove.push("body/box/leaf3".into());
            if let Some(a) = scene.get_mut("body/box/leaf1") { a.order_index = 2; }
            if let Some(b) = scene.get_mut("body/box/leaf2") { b.order_index = 0; }
            effect.upsert.push("body/box/leaf1".into());
            effect.upsert.push("body/box/leaf2".into());
        }
    }
    effect
}

fn ordered(scene: &Scene) -> Vec<Node> {
    let map: HashMap<String, Node> = scene.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    ordered_nodes_owned(map)
}

fn snapshot_key(resp: &Response, path: &str) -> Option<String> {
    resp.nodes.iter().find(|n| n.path == path).map(|n| {
        let bits = |vals: [f32; 4]| vals.iter().map(|v| v.to_bits()).collect::<Vec<_>>();
        let lines = n.lines.iter().map(|l| format!("{}:{}:{}:{}:{}", l.start, l.end, l.x.to_bits(), l.width.to_bits(), l.baseline.to_bits())).collect::<Vec<_>>();
        format!("r={:?} c={:?} l={:?}", bits(n.rect), bits(n.content), lines)
    })
}

fn assert_equivalent(full: &Response, delta: &Response, label: &str) {
    assert_eq!(full.version, delta.version, "{label}: version");
    assert_eq!(full.engine, delta.engine, "{label}: engine");
    let full_paths: Vec<&str> = full.nodes.iter().map(|n| n.path.as_str()).collect();
    let delta_paths: Vec<&str> = delta.nodes.iter().map(|n| n.path.as_str()).collect();
    assert_eq!(full_paths.len(), delta_paths.len(), "{label}: node count");
    let full_set: std::collections::BTreeSet<&str> = full_paths.iter().copied().collect();
    let delta_set: std::collections::BTreeSet<&str> = delta_paths.iter().copied().collect();
    assert_eq!(full_set, delta_set, "{label}: node path set");
    for path in full_set {
        let a = snapshot_key(full, path).unwrap();
        let b = snapshot_key(delta, path).unwrap();
        assert_eq!(a, b, "{label}: box/line bits differ at {path}");
    }
}

fn run_case(mutation: Mutation) {
    let viewport = Viewport { width: 640.0, height: 480.0 };
    let mut state = base_scene();
    let mut delta_nodes = ordered(&state);
    // 先验证初始全量帧等价。
    let base_full = crate::layout::run_nodes(&viewport, &ordered(&state));
    let base_delta = crate::layout::run_nodes(&viewport, &delta_nodes);
    assert_equivalent(&base_full, &base_delta, "bootstrap");

    let effect = apply_mutation(&mut state, mutation);
    let upsert: Vec<Node> = effect.upsert.iter().map(|p| state.get(p).unwrap_or_else(|| panic!("missing upsert {p}")).clone()).collect();
    apply_delta(&mut delta_nodes, false, &effect.remove, upsert);
    let full = crate::layout::run_nodes(&viewport, &ordered(&state));
    let delta = crate::layout::run_nodes(&viewport, &delta_nodes);
    assert_equivalent(&full, &delta, mutation_name(mutation));
}

#[test]
fn harness_interface_and_ten_mutations_match_full_oracle_exactly() {
    // 接口骨架：FullOracle = ordered(scene) → run_nodes；DeltaDriver = apply_delta + run_nodes；
    // ExactComparator = 逐路径 rect/content/lines 的 f32 bits 全等。
    assert_eq!(ALL_MUTATIONS.len(), 10, "10 例变异骨架");
    for mutation in ALL_MUTATIONS {
        run_case(mutation);
    }
}

#[test]
fn mutations_change_layout_so_comparison_is_not_vacuous() {
    let viewport = Viewport { width: 640.0, height: 480.0 };
    let base = crate::layout::run_nodes(&viewport, &ordered(&base_scene()));
    for mutation in ALL_MUTATIONS {
        let mut scene = base_scene();
        apply_mutation(&mut scene, mutation);
        let mutated = crate::layout::run_nodes(&viewport, &ordered(&scene));
        let base_dump: Vec<String> = base.nodes.iter().filter_map(|n| snapshot_key(&base, &n.path).map(|k| format!("{}:{k}", n.path))).collect();
        let mut_dump: Vec<String> = mutated.nodes.iter().filter_map(|n| snapshot_key(&mutated, &n.path).map(|k| format!("{}:{k}", n.path))).collect();
        assert_ne!(base_dump, mut_dump, "mutation {} must observable change boxes/lines", mutation_name(mutation));
    }
}
