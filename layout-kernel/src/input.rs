//! 请求与结果的数据形状。缺字段就报错，宁可炸也不要静默用默认值把差异藏起来。

use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
pub struct Viewport {
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Node {
    pub path: String,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub tag: String,
    #[serde(default)]
    pub text: String,
    /// 计算样式的原始字符串（"12px" / "auto" / "50%"），由内核自己解析。
    #[serde(default)]
    pub style: serde_json::Value,
}

#[derive(Debug, Deserialize)]
pub struct Request {
    pub viewport: Viewport,
    pub nodes: Vec<Node>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Box0 {
    pub path: String,
    /// border box [x, y, w, h]
    pub rect: [f32; 4],
    /// content box [x, y, w, h]
    pub content: [f32; 4],
}

#[derive(Debug, Serialize)]
pub struct Response {
    pub version: u32,
    pub engine: String,
    pub nodes: Vec<Box0>,
}
