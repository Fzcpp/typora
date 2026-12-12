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

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Mutex;

static RESULT: Mutex<Vec<u8>> = Mutex::new(Vec::new());

thread_local! {
    /// tree 标识 → 已存节点（path 为键）。单线程 wasm，thread_local 足够。
    static SESSION: RefCell<HashMap<String, HashMap<String, input::Node>>> = RefCell::new(HashMap::new());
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

/// 按 parent/orderIndex 把 session 里的节点拼回 preorder 序列。
fn ordered_nodes(map: &HashMap<String, input::Node>) -> Vec<input::Node> {
    fn children_of<'a>(map: &'a HashMap<String, input::Node>, parent: &Option<String>, out: &mut Vec<input::Node>) {
        let mut kids: Vec<&input::Node> = map.values().filter(|n| &n.parent == parent).collect();
        kids.sort_by_key(|n| (n.order_index, n.path.clone()));
        for kid in kids {
            out.push(kid.clone());
            let key = Some(kid.path.clone());
            children_of(map, &key, out);
        }
    }
    let mut ordered: Vec<input::Node> = Vec::with_capacity(map.len());
    children_of(map, &None, &mut ordered);
    if ordered.len() < map.len() {
        // 父节点缺失的孤儿（增量中途态）：按 path 补在末尾，别丢节点。
        let placed: std::collections::HashSet<&str> = ordered.iter().map(|n| n.path.as_str()).collect();
        let mut rest: Vec<&input::Node> = map.values().filter(|n| !placed.contains(n.path.as_str())).collect();
        rest.sort_by(|a, b| a.path.cmp(&b.path));
        for node in rest {
            ordered.push(node.clone());
        }
    }
    ordered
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
    let parsed = serde_json::from_str::<input::Request>(&text);
    match &parsed {
        Ok(request) => {
            let tree = request.tree.clone();
            let stored: HashMap<String, input::Node> =
                request.nodes.iter().map(|n| (n.path.clone(), n.clone())).collect();
            SESSION.with(|slot| {
                slot.borrow_mut().insert(tree, stored);
            });
        }
        Err(_) => {}
    }
    finish(respond(&text, |t| serde_json::from_str::<input::Request>(t)))
}

/// 增量布局：合并 remove/upsert 到 session 后整树重排（算法不变，只是输入不再全量过线）。
#[no_mangle]
pub extern "C" fn layout_delta_len(pointer: *mut u8, len: usize) -> usize {
    let text = take_input(pointer, len);
    let parsed = serde_json::from_str::<input::DeltaRequest>(&text);
    let request = match &parsed {
        Ok(delta) => {
            let merged = SESSION.with(|slot| {
                let mut sessions = slot.borrow_mut();
                let entry = sessions.entry(delta.tree.clone()).or_default();
                if delta.reset {
                    entry.clear();
                }
                for path in &delta.remove {
                    entry.retain(|key, _| !(key == path || key.starts_with(&format!("{path}/")) || key.starts_with(&format!("{path}::"))));
                }
                for node in &delta.upsert {
                    entry.insert(node.path.clone(), node.clone());
                }
                ordered_nodes(entry)
            });
            Some(input::Request {
                viewport: delta.viewport.clone(),
                nodes: merged,
                tree: delta.tree.clone(),
            })
        }
        Err(_) => None,
    };
    let bytes = match request {
        Some(req) => {
            serde_json::to_string(&layout::run(&req)).unwrap_or_else(|error| format!("{{\"error\":\"{error}\"}}")).into_bytes()
        }
        None => match serde_json::from_str::<input::DeltaRequest>(&text) {
            Err(error) => format!("{{\"error\":\"{error}\"}}").into_bytes(),
            Ok(_) => b"{\"error\":\"delta\"}".to_vec(),
        },
    };
    finish(bytes)
}

#[no_mangle]
pub extern "C" fn result_ptr() -> *const u8 {
    match RESULT.lock() {
        Ok(slot) => slot.as_ptr(),
        Err(_) => std::ptr::null(),
    }
}
