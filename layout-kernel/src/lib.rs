//! 内核的库入口：原生二进制与 wasm 共用同一份实现。
//!
//! wasm 侧的 ABI（不用 wasm-bindgen，保持工具链干净）：
//! - `alloc(len)` 让宿主申请一块输入缓冲；
//! - `layout_len(ptr, len)` 跑一次布局，返回结果字节数；
//! - `result_ptr()` 给出结果缓冲的首地址，宿主自己拷出去。
//!
//! 持久布局树：`layout_session_len`（全量存树）/ `layout_delta_len`（只发变化的
//! 节点）让宿主跳过整树序列化——session 按 tree 标识存着节点，增量合并后
//! 按兄弟序重建请求再跑同一套布局算法。无 session 能力时宿主退回 layout_len。

pub mod input;
pub mod layout;
pub mod style;
pub mod v2;
pub mod v2_template;

#[cfg(test)]
mod v2_equiv;

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

static RESULT: Mutex<Vec<u8>> = Mutex::new(Vec::new());

thread_local! {
    /// tree 标识 → 已存节点（preorder Vec，按 path 合并）。
    static SESSION: RefCell<HashMap<String, Vec<input::Node>>> = RefCell::new(HashMap::new());
}

fn respond(text: &str, parse: impl Fn(&str) -> Result<input::Request, serde_json::Error>) -> Vec<u8> {
    let response = match parse(text) {
        Ok(request) => serde_json::to_string(&layout::run(&request)).unwrap_or_else(|error| format!("{{\"error\":\"{error}\"}}")),
        Err(error) => format!("{{\"error\":\"{error}\"}}"),
    };
    response.into_bytes()
}

fn finish(bytes: Vec<u8>) -> usize {
    let length = bytes.len();
    if let Ok(mut slot) = RESULT.lock() {
        *slot = bytes;
    }
    length
}

fn take_input(pointer: *mut u8, len: usize) -> String {
    let input = unsafe { Vec::from_raw_parts(pointer, len, len) };
    String::from_utf8_lossy(&input).to_string()
}

/// Deterministic preorder matching the original HashMap session ordering:
/// siblings sort by (orderIndex, path); nodes not reachable from parent=None are
/// appended sorted by path. Nodes are moved, never deep-cloned (style Values are big).
fn ordered_nodes_owned(map: HashMap<String, input::Node>) -> Vec<input::Node> {
    let mut order: Vec<String> = Vec::with_capacity(map.len());
    {
        let mut children: HashMap<Option<&str>, Vec<&input::Node>> = HashMap::new();
        for node in map.values() {
            children.entry(node.parent.as_deref()).or_default().push(node);
        }
        for kids in children.values_mut() {
            kids.sort_by(|a, b| a.order_index.cmp(&b.order_index).then_with(|| a.path.cmp(&b.path)));
        }
        fn walk<'a>(
            children: &HashMap<Option<&'a str>, Vec<&'a input::Node>>,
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

/// True when `nodes` is already the deterministic preorder that `ordered_nodes_owned`
/// would produce (the JS backend emits full requests in that order). Checking reuses
/// borrowed path/parent strings and lets reset adopt the parsed vector without moving
/// every node through a HashMap.
fn is_deterministic_preorder(nodes: &[input::Node]) -> bool {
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

/// Merge one delta into session nodes in place. Text/style-only upserts keep preorder
/// unchanged and replace nodes in place; structural changes rebuild the same preorder.
fn apply_delta(nodes: &mut Vec<input::Node>, reset: bool, remove: &[String], upsert: Vec<input::Node>) {
    if reset {
        nodes.clear();
        if upsert.is_empty() {
            return;
        }
        if is_deterministic_preorder(&upsert) {
            *nodes = upsert;
            return;
        }
        let mut map: HashMap<String, input::Node> = HashMap::with_capacity(upsert.len());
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
    let mut map: HashMap<String, input::Node> = nodes
        .drain(..)
        .map(|node| (node.path.clone(), node))
        .collect();
    for node in upsert {
        map.insert(node.path.clone(), node);
    }
    *nodes = ordered_nodes_owned(map);
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut buffer = Vec::<u8>::with_capacity(len);
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    pointer
}

#[no_mangle]
pub extern "C" fn layout_len(pointer: *mut u8, len: usize) -> usize {
    let text = take_input(pointer, len);
    finish(respond(&text, |t| serde_json::from_str::<input::Request>(t)))
}

/// 全量布局并存入 session（按 request.tree 分树）。
#[no_mangle]
pub extern "C" fn layout_session_len(pointer: *mut u8, len: usize) -> usize {
    let text = take_input(pointer, len);
    let request = match serde_json::from_str::<input::Request>(&text) {
        Ok(request) => request,
        Err(error) => return finish(format!("{{\"error\":\"{error}\"}}").into_bytes()),
    };
    let input::Request { viewport, nodes, tree } = request;
    let response = layout::run_nodes(&viewport, &nodes);
    let mut map: HashMap<String, input::Node> = HashMap::with_capacity(nodes.len());
    for node in nodes {
        map.insert(node.path.clone(), node);
    }
    let ordered = ordered_nodes_owned(map);
    SESSION.with(|slot| {
        slot.borrow_mut().insert(tree, ordered);
    });
    let bytes = serde_json::to_string(&response)
        .unwrap_or_else(|error| format!("{{\"error\":\"{error}\"}}"))
        .into_bytes();
    finish(bytes)
}

/// 增量布局：合并 remove/upsert 到 session 后整树重排（算法不变，只是输入不再全量过线）。
#[no_mangle]
pub extern "C" fn layout_delta_len(pointer: *mut u8, len: usize) -> usize {
    let text = take_input(pointer, len);
    let delta = match serde_json::from_str::<input::DeltaRequest>(&text) {
        Ok(delta) => delta,
        Err(error) => return finish(format!("{{\"error\":\"{error}\"}}").into_bytes()),
    };
    let input::DeltaRequest { viewport, tree, reset, remove, upsert } = delta;
    let response = SESSION.with(|slot| {
        let mut sessions = slot.borrow_mut();
        let nodes = sessions.entry(tree).or_default();
        apply_delta(nodes, reset, &remove, upsert);
        layout::run_nodes(&viewport, nodes)
    });
    let bytes = serde_json::to_string(&response)
        .unwrap_or_else(|error| format!("{{\"error\":\"{error}\"}}"))
        .into_bytes();
    finish(bytes)
}

/// B18 v2 Step2a：单一 LK2/LKO2 二进制 ABI 入口（旧 JSON ABI 保持不变）。
#[no_mangle]
pub extern "C" fn kernel_step(pointer: *mut u8, len: usize) -> usize {
    let input = unsafe { Vec::from_raw_parts(pointer, len, len) };
    finish(v2::step(&input))
}

#[no_mangle]
pub extern "C" fn result_ptr() -> *const u8 {
    match RESULT.lock() {
        Ok(slot) => slot.as_ptr(),
        Err(_) => std::ptr::null(),
    }
}
