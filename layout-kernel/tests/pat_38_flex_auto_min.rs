use layout_kernel::input::{Request, Response};
use serde_json::{json, Value};
use std::collections::HashMap;

fn base_style(extra: Value) -> Value {
    let mut style = json!({
        "display": "block",
        "position": "static",
        "boxSizing": "border-box",
        "overflow": "visible",
        "visibility": "visible",
        "opacity": "1",
        "width": "auto",
        "height": "auto",
        "minWidth": "auto",
        "maxWidth": "none",
        "minHeight": "auto",
        "maxHeight": "none",
        "marginTop": "0px",
        "marginRight": "0px",
        "marginBottom": "0px",
        "marginLeft": "0px",
        "paddingTop": "0px",
        "paddingRight": "0px",
        "paddingBottom": "0px",
        "paddingLeft": "0px",
        "borderTopWidth": "0px",
        "borderRightWidth": "0px",
        "borderBottomWidth": "0px",
        "borderLeftWidth": "0px",
        "flexDirection": "row",
        "flexWrap": "nowrap",
        "alignItems": "normal",
        "alignSelf": "auto",
        "justifyContent": "normal",
        "flexGrow": "0",
        "flexShrink": "1",
        "flexBasis": "auto",
        "fontSize": "16px",
        "lineHeight": "normal",
        "whiteSpace": "normal",
    });
    for (key, value) in extra.as_object().expect("style object") {
        style[key] = value.clone();
    }
    style
}

fn node(path: &str, parent: Option<&str>, tag: &str, order: usize, style: Value) -> Value {
    let mut value = json!({
        "path": path,
        "tag": tag,
        "style": style,
        "orderIndex": order,
    });
    if let Some(parent) = parent { value["parent"] = json!(parent); }
    value
}

fn text_node(
    path: &str,
    parent: &str,
    order: usize,
    text: &str,
    font: f32,
    line_height: f32,
    width: f32,
    advances: Vec<f32>,
    extra_style: Value,
) -> Value {
    let ascent = font * 0.8;
    let descent = font * 0.2;
    let line_ascent = line_height * 0.8;
    let style = base_style(extra_style);
    json!({
        "path": path,
        "parent": parent,
        "tag": "div",
        "orderIndex": order,
        "text": text,
        "inline": [{
            "type": "text",
            "width": width,
            "ascent": ascent,
            "descent": descent,
            "normalLineHeight": line_height,
            "trimWidth": width,
            "strutAscent": ascent,
            "text": text,
            "textOffset": 0,
            "advances": advances,
            "lineAscent": line_ascent,
            "lineBoxHeight": line_height,
            "naturalLineHeight": line_height,
        }],
        "textMetrics": {
            "width": width,
            "ascent": ascent,
            "descent": descent,
            "normalLineHeight": line_height,
            "strutAscent": ascent,
            "lineAscent": line_ascent,
            "lineBoxHeight": line_height,
        },
        "fontMetrics": {
            "ascent": ascent,
            "descent": descent,
            "strutAscent": ascent,
            "normalLineHeight": line_height,
            "lineAscent": line_ascent,
            "lineBoxHeight": line_height,
        },
        "style": style,
    })
}

fn run(body_width: f32, body_height: f32, nodes: Vec<Value>) -> Response {
    let mut child_entries: HashMap<String, Vec<(usize, String)>> = HashMap::new();
    for value in &nodes {
        if let Some(parent) = value.get("parent").and_then(|p| p.as_str()) {
            let order = value.get("orderIndex").and_then(|o| o.as_u64()).unwrap_or(0) as usize;
            let path = value.get("path").and_then(|p| p.as_str()).unwrap_or("").to_string();
            child_entries.entry(parent.to_string()).or_default().push((order, path));
        }
    }
    let mut nodes = nodes;
    for value in &mut nodes {
        let display = value["style"]["display"].as_str().unwrap_or("").to_string();
        if !display.contains("flex") { continue; }
        let path = value["path"].as_str().unwrap_or("").to_string();
        if let Some(entries) = child_entries.get(&path) {
            let mut sorted = entries.clone();
            sorted.sort_by_key(|(order, _)| *order);
            value["inline"] = Value::Array(sorted.into_iter().map(|(_, child)| json!({"type": "element", "path": child})).collect());
        }
    }
    let mut all = vec![node("body", None, "body", 0, base_style(json!({
        "display": "block",
        "width": format!("{}px", body_width),
        "height": format!("{}px", body_height),
    })))];
    all.extend(nodes);
    let request: Request = serde_json::from_value(json!({
        "viewport": { "width": body_width, "height": body_height },
        "nodes": all,
    })).unwrap();
    layout_kernel::layout::run(&request)
}

fn rect(response: &Response, path: &str) -> [f32; 4] {
    response.nodes.iter().find(|n| n.path == path).expect("box").rect
}

fn line_count(response: &Response, path: &str) -> usize {
    response.nodes.iter().find(|n| n.path == path).expect("box").lines.len()
}

fn close(actual: f32, expected: f32, label: &str) {
    assert!((actual - expected).abs() < 0.08, "{}: expected {}, got {}", label, expected, actual);
}

fn stat_node(path: &str, parent: &str, order: usize, small_text: &str, strong_text: &str, strong_advances: Vec<f32>, strong_width: f32) -> Vec<Value> {
    vec![
        node(path, Some(parent), "div", order, base_style(json!({
            "display": "flex",
            "flexDirection": "row",
            "flexWrap": "nowrap",
            "alignItems": "center",
            "justifyContent": "center",
            "columnGap": "9px",
            "rowGap": "9px",
            "paddingTop": "5px",
            "paddingRight": "8px",
            "paddingBottom": "5px",
            "paddingLeft": "8px",
            "borderTopWidth": "1px",
            "borderRightWidth": "1px",
            "borderBottomWidth": "1px",
            "borderLeftWidth": "1px",
            "minWidth": "50px",
        }))),
        text_node(&(path.to_string() + "/small"), path, 0, small_text, 9.0, 12.6, 18.0, vec![9.0, 9.0], json!({"textAlign": "center"})),
        text_node(&(path.to_string() + "/strong"), path, 1, strong_text, 12.0, 16.8, strong_width, strong_advances, json!({"textAlign": "center"})),
    ]
}

fn hud_fixture() -> Response {
    let mut nodes = Vec::new();
    nodes.push(node("body/hud", Some("body"), "header", 0, base_style(json!({
        "display": "flex",
        "flexDirection": "row",
        "flexWrap": "nowrap",
        "alignItems": "center",
        "justifyContent": "space-between",
        "columnGap": "12px",
        "rowGap": "12px",
        "paddingTop": "8px",
        "paddingRight": "10px",
        "paddingBottom": "8px",
        "paddingLeft": "10px",
        "width": "390px",
    }))));
    nodes.push(node("body/hud/left", Some("body/hud"), "div", 0, base_style(json!({
        "display": "flex",
        "flexDirection": "row",
        "flexWrap": "nowrap",
        "alignItems": "center",
        "columnGap": "8px",
        "rowGap": "8px",
    }))));
    nodes.push(node("body/hud/left/chip", Some("body/hud/left"), "div", 0, base_style(json!({
        "display": "flex",
        "flexDirection": "row",
        "flexWrap": "nowrap",
        "alignItems": "center",
        "columnGap": "9px",
        "rowGap": "9px",
        "paddingTop": "5px",
        "paddingRight": "8px",
        "paddingBottom": "5px",
        "paddingLeft": "8px",
        "borderTopWidth": "1px",
        "borderRightWidth": "1px",
        "borderBottomWidth": "1px",
        "borderLeftWidth": "1px",
    }))));
    nodes.push(node("body/hud/left/chip/dot", Some("body/hud/left/chip"), "span", 0, base_style(json!({
        "display": "block",
        "width": "9px",
        "height": "9px",
    }))));
    nodes.push(node("body/hud/left/chip/inner", Some("body/hud/left/chip"), "div", 1, base_style(json!({
        "display": "block",
    }))));
    nodes.push(text_node("body/hud/left/chip/inner/small", "body/hud/left/chip/inner", 0, "当前关卡", 9.0, 12.6, 36.0, vec![9.0, 9.0, 9.0, 9.0], json!({})));
    nodes.push(text_node("body/hud/left/chip/inner/strong", "body/hud/left/chip/inner", 1, "新手草原", 12.0, 16.8, 48.0, vec![12.0, 12.0, 12.0, 12.0], json!({})));
    nodes.extend(stat_node("body/hud/left/stat1", "body/hud/left", 1, "剩余", "36", vec![7.390625, 7.421875], 14.8125));
    nodes.extend(stat_node("body/hud/left/stat2", "body/hud/left", 2, "步数", "0", vec![7.40625], 7.40625));
    nodes.push(node("body/hud/right", Some("body/hud"), "div", 1, base_style(json!({
        "display": "flex",
        "flexDirection": "row",
        "flexWrap": "nowrap",
        "alignItems": "center",
        "columnGap": "8px",
        "rowGap": "8px",
    }))));
    nodes.push(node("body/hud/right/view", Some("body/hud/right"), "button", 0, base_style(json!({
        "display": "block",
        "minWidth": "52px",
        "height": "34px",
    }))));
    for (index, name) in ["sound", "pause", "exit"].iter().enumerate() {
        nodes.push(node(&format!("body/hud/right/{}", name), Some("body/hud/right"), "button", index + 1, base_style(json!({
            "display": "block",
            "width": "34px",
            "height": "34px",
        }))));
    }
    run(390.0, 844.0, nodes)
}

#[test]
fn row_auto_min_nested_flex_keeps_hud_right_floor_and_hud_left_width() {
    let response = hud_fixture();
    let hud = rect(&response, "body/hud");
    let left = rect(&response, "body/hud/left");
    let right = rect(&response, "body/hud/right");
    let chip = rect(&response, "body/hud/left/chip");
    let stat1 = rect(&response, "body/hud/left/stat1");
    let stat2 = rect(&response, "body/hud/left/stat2");
    close(hud[3], 86.8, "hud height");
    close(left[0], 10.0, "left x");
    close(left[1], 8.0, "left y");
    close(left[2], 180.0, "left width (content 370 - gap 12 - right 178)");
    close(left[3], 70.8, "left height");
    close(right[0], 202.0, "right x");
    close(right[1], 26.4, "right y");
    close(right[2], 178.0, "right min-content floor");
    close(right[3], 34.0, "right height");
    close(chip[2], 64.0, "level-chip shrunk width");
    close(chip[3], 70.8, "level-chip wrapped height");
    close(stat1[2], 50.0, "stat1 min-width");
    close(stat2[2], 50.0, "stat2 min-width");
    assert_eq!(line_count(&response, "body/hud/left/chip/inner/small"), 2, "small wraps 3+1");
    assert_eq!(line_count(&response, "body/hud/left/chip/inner/strong"), 2, "strong wraps 2+2");
}

#[test]
fn min_content_text_breaks_cjk_per_char_and_keeps_digit_runs_whole() {
    let response = run(400.0, 300.0, vec![
        node("body/row", Some("body"), "div", 0, base_style(json!({
            "display": "flex",
            "flexDirection": "row",
            "flexWrap": "nowrap",
            "width": "20px",
        }))),
        text_node("body/row/cjk", "body/row", 0, "当前关卡", 9.0, 12.6, 36.0, vec![9.0, 9.0, 9.0, 9.0], json!({})),
        text_node("body/row/digits", "body/row", 1, "36", 12.0, 16.8, 14.8125, vec![7.390625, 7.421875], json!({})),
    ]);
    close(rect(&response, "body/row/cjk")[2], 9.0, "CJK min-content is one char");
    close(rect(&response, "body/row/digits")[2], 14.8125, "digit token min-content stays whole");
}

#[test]
fn stat_children_freeze_at_min_content_widths() {
    let mut nodes = Vec::new();
    let mut stat1 = stat_node("body/stat1", "body", 0, "剩余", "36", vec![7.390625, 7.421875], 14.8125);
    stat1[0]["style"]["width"] = json!("50px");
    nodes.extend(stat1);
    let mut stat2 = stat_node("body/stat2", "body", 1, "步数", "0", vec![7.40625], 7.40625);
    stat2[0]["style"]["width"] = json!("50px");
    nodes.extend(stat2);
    let response = run(200.0, 300.0, nodes);
    close(rect(&response, "body/stat1/small")[2], 9.0, "stat1 small hits 9px min-content");
    close(rect(&response, "body/stat1/strong")[2], 14.8125, "stat1 strong freezes at whole 36 token");
    close(rect(&response, "body/stat2/small")[2], 15.59375, "stat2 small absorbs remaining shrink above 9");
    close(rect(&response, "body/stat2/strong")[2], 7.40625, "stat2 strong freezes at whole 0 token");
}

#[test]
fn level_chip_shrink_ratio_keeps_dot_and_inner_sum_to_content_width() {
    let response = run(200.0, 300.0, vec![
        node("body/chip", Some("body"), "div", 0, base_style(json!({
            "display": "flex",
            "flexDirection": "row",
            "flexWrap": "nowrap",
            "alignItems": "center",
            "columnGap": "9px",
            "rowGap": "9px",
            "paddingTop": "5px",
            "paddingRight": "8px",
            "paddingBottom": "5px",
            "paddingLeft": "8px",
            "borderTopWidth": "1px",
            "borderRightWidth": "1px",
            "borderBottomWidth": "1px",
            "borderLeftWidth": "1px",
            "width": "64px",
        }))),
        node("body/chip/dot", Some("body/chip"), "span", 0, base_style(json!({
            "display": "block",
            "width": "9px",
            "height": "9px",
        }))),
        node("body/chip/inner", Some("body/chip"), "div", 1, base_style(json!({
            "display": "block",
        }))),
        text_node("body/chip/inner/strong", "body/chip/inner", 0, "新手草原", 12.0, 16.8, 48.0, vec![12.0, 12.0, 12.0, 12.0], json!({})),
    ]);
    let chip = rect(&response, "body/chip");
    let dot = rect(&response, "body/chip/dot");
    let inner = rect(&response, "body/chip/inner");
    close(chip[2], 64.0, "chip outer width");
    close(dot[2] + inner[2] + 9.0, 46.0, "dot + gap + inner = content width");
    // 保留 max_content.min(main_extent) 预钳：inner 基宽 46，dot 9，按 9:46 比例分摊 18px 负空间。
    close(dot[2], 9.0 - 18.0 * 9.0 / 55.0, "dot shrunk width");
    close(inner[2], 46.0 - 18.0 * 46.0 / 55.0, "inner shrunk width");
}
