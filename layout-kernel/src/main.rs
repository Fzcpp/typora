//! 原生入口：stdin 读请求，stdout 写结果。实现全在 lib.rs 里，wasm 与它同源。

use std::io::{Read, Write};

use layout_kernel::{input, layout};

fn main() {
    let mut buffer = String::new();
    // 有参数就读文件：PowerShell 的管道会把 UTF-8 中文转码弄坏，调试时按文件读更稳。
    match std::env::args().nth(1) {
        Some(path) => buffer = std::fs::read_to_string(&path).expect("read request file"),
        None => {
            std::io::stdin()
                .read_to_string(&mut buffer)
                .expect("read stdin");
        }
    }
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
