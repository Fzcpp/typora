//! 内核的库入口：原生二进制与 wasm 共用同一份实现。
//!
//! wasm 侧唯一 ABI（Gate A Stage R 后；不用 wasm-bindgen，保持工具链干净）：
//! - `alloc(len)` 让宿主申请一块输入缓冲；
//! - `kernel_step(ptr, len)` 处理一帧 LK2 输入并返回 LKO2 结果字节数；
//! - `result_ptr()` 给出结果缓冲的首地址，宿主自己拷出去。
//!
//! native oracle（`layout::run/run_nodes`、`input::Request/Response`、`main.rs`）保留给
//! 原生测试与调试入口，不进入 wasm cdylib 导出面。

pub mod input;
pub mod layout;
pub mod style;
pub mod v2;
pub mod v2_template;

#[cfg(test)]
mod v2_equiv;

use std::sync::Mutex;

static RESULT: Mutex<Vec<u8>> = Mutex::new(Vec::new());

fn finish(bytes: Vec<u8>) -> usize {
    let length = bytes.len();
    if let Ok(mut slot) = RESULT.lock() {
        *slot = bytes;
    }
    length
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut buffer = Vec::<u8>::with_capacity(len);
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    pointer
}

/// B18 v2：唯一 LK2/LKO2 二进制 ABI 入口。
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
