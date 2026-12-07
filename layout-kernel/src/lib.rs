//! 内核的库入口：原生二进制与 wasm 共用同一份实现。
//!
//! wasm 侧的 ABI（不用 wasm-bindgen，保持工具链干净）：
//! - `alloc(len)` 让宿主申请一块输入缓冲；
//! - `layout_len(ptr, len)` 跑一次布局，返回结果字节数；
//! - `result_ptr()` 给出结果缓冲的首地址，宿主自己拷出去。

pub mod input;
pub mod layout;
pub mod style;

use std::sync::Mutex;

static RESULT: Mutex<Vec<u8>> = Mutex::new(Vec::new());

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut buffer = Vec::<u8>::with_capacity(len);
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    pointer
}

#[no_mangle]
pub extern "C" fn layout_len(pointer: *mut u8, len: usize) -> usize {
    let input = unsafe { Vec::from_raw_parts(pointer, len, len) };
    let text = String::from_utf8_lossy(&input).to_string();
    let response = match serde_json::from_str::<input::Request>(&text) {
        Ok(request) => serde_json::to_string(&layout::run(&request)).unwrap_or_else(|error| format!("{{\"error\":\"{error}\"}}")),
        Err(error) => format!("{{\"error\":\"{error}\"}}"),
    };
    let bytes = response.into_bytes();
    let length = bytes.len();
    if let Ok(mut slot) = RESULT.lock() {
        *slot = bytes;
    }
    length
}

#[no_mangle]
pub extern "C" fn result_ptr() -> *const u8 {
    match RESULT.lock() {
        Ok(slot) => slot.as_ptr(),
        Err(_) => std::ptr::null(),
    }
}
