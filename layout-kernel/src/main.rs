//! typora 布局内核（Rust）。
//!
//! 契约：stdin 读一份请求 JSON，stdout 写一份结果 JSON。
//! 请求只带「文档里有什么」：节点树、计算样式的原始字符串、视口大小。
//! 结果只带「盒子落在哪」：每个节点的 border box 与 content box。
//!
//! 判定不在内核里做：tools/layout-rust.mjs 拿结果去和黄金比。
//! 这样内核只有一种职责，出问题能立刻归因到「盒 / 行 / 字形」中的「盒」。

mod input;
mod layout;
mod style;

use std::io::{Read, Write};

fn main() {
    let mut buffer = String::new();
    std::io::stdin()
        .read_to_string(&mut buffer)
        .expect("read stdin");
    let request: input::Request = match serde_json::from_str(&buffer) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("[kernel] bad request json: {error}");
            std::process::exit(2);
        }
    };
    let response = layout::run(&request);
    let text = serde_json::to_string(&response).expect("serialize");
    let mut stdout = std::io::stdout();
    stdout.write_all(text.as_bytes()).expect("write stdout");
}
