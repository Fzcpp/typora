use layout_kernel::input::{Request, Response};
use serde_json::{json, Value};

fn node(path: &str, parent: Option<&str>, tag: &str, order: usize, style: Value) -> Value {
    let mut value = json!({
        "path": path,
        "tag": tag,
        "style": style,
        "orderIndex": order,
    });
    if let Some(parent) = parent {
        value["parent"] = json!(parent);
    }
    value
}

fn box_style(extra: Value) -> Value {
    let mut style = json!({
        "display": "block",
        "boxSizing": "content-box",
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
    });
    for (key, value) in extra.as_object().expect("style object") {
        style[key] = value.clone();
    }
    style
}

fn body_node() -> Value {
    node("body", None, "body", 0, box_style(json!({
        "display": "block",
        "width": "400px",
        "height": "300px",
    })))
}

fn text_item(path: &str, parent: &str, order: usize, width: f32, height: f32, baseline: f32) -> Value {
    json!({
        "path": path,
        "parent": parent,
        "tag": "div",
        "orderIndex": order,
        "text": "A",
        "inline": [{
            "type": "text",
            "width": width,
            "ascent": baseline,
            "descent": height - baseline,
            "normalLineHeight": height,
            "trimWidth": width,
            "strutAscent": baseline,
            "text": "A",
            "textOffset": 0,
            "advances": [width],
            "lineAscent": baseline,
            "lineBoxHeight": height,
        }],
        "textMetrics": {
            "width": width,
            "ascent": baseline,
            "descent": height - baseline,
            "normalLineHeight": height,
            "strutAscent": baseline,
            "lineAscent": baseline,
            "lineBoxHeight": height,
        },
        "fontMetrics": {
            "ascent": baseline,
            "descent": height - baseline,
            "strutAscent": baseline,
            "normalLineHeight": height,
            "lineAscent": baseline,
            "lineBoxHeight": height,
        },
        "style": box_style(json!({
            "display": "block",
            "width": format!("{}px", width),
            "height": "auto",
            "fontSize": "16px",
            "lineHeight": format!("{}px", height),
        })),
    })
}

fn empty_item(path: &str, parent: &str, order: usize, width: f32, height: f32, margin_top: f32, margin_bottom: f32) -> Value {
    node(path, Some(parent), "div", order, box_style(json!({
        "display": "block",
        "width": format!("{}px", width),
        "height": format!("{}px", height),
        "marginTop": format!("{}px", margin_top),
        "marginBottom": format!("{}px", margin_bottom),
    })))
}

fn flex_row(path: &str, width: f32, wrap: &str, align: &str) -> Value {
    node(path, Some("body"), "div", 0, box_style(json!({
        "display": "flex",
        "flexDirection": "row",
        "flexWrap": wrap,
        "alignItems": align,
        "width": format!("{}px", width),
        "height": "auto",
    })))
}

fn run(nodes: Vec<Value>) -> Response {
    let mut all = vec![body_node()];
    all.extend(nodes);
    let request: Request = serde_json::from_value(json!({
        "viewport": { "width": 400.0, "height": 300.0 },
        "nodes": all,
    })).unwrap();
    layout_kernel::layout::run(&request)
}

fn rect(response: &Response, path: &str) -> [f32; 4] {
    response.nodes.iter().find(|n| n.path == path).expect("box").rect
}

fn first_baseline(response: &Response, path: &str) -> f32 {
    let box0 = response.nodes.iter().find(|n| n.path == path).expect("box");
    box0.lines.first().expect("line box").baseline
}

fn close(actual: f32, expected: f32, label: &str) {
    assert!((actual - expected).abs() < 0.01, "{}: expected {}, got {}", label, expected, actual);
}

#[test]
fn single_line_baseline_group_aligns_ascent_descent_across_items() {
    let response = run(vec![
        flex_row("body/row", 200.0, "nowrap", "baseline"),
        text_item("body/row/a", "body/row", 0, 20.0, 14.0, 10.0),
        text_item("body/row/b", "body/row", 1, 25.0, 18.0, 14.0),
        text_item("body/row/c", "body/row", 2, 30.0, 18.0, 16.0),
    ]);
    let row = rect(&response, "body/row");
    let a = rect(&response, "body/row/a");
    let b = rect(&response, "body/row/b");
    let c = rect(&response, "body/row/c");
    // 基线组：max ascent=16，max descent=4（a/b 各 4，c 2）→ 行高 20，基线 y=16。
    close(row[3], 20.0, "row height");
    close(a[1], 6.0, "a top (16-10)");
    close(b[1], 2.0, "b top (16-14)");
    close(c[1], 0.0, "c top (16-16)");
    close(first_baseline(&response, "body/row/a"), 16.0, "a baseline");
    close(first_baseline(&response, "body/row/b"), 16.0, "b baseline");
    close(first_baseline(&response, "body/row/c"), 16.0, "c baseline");
}

#[test]
fn align_self_baseline_opts_item_into_baseline_group() {
    let mut item = text_item("body/row/a", "body/row", 0, 20.0, 14.0, 10.0);
    item["style"]["alignSelf"] = json!("baseline");
    let mut item_b = text_item("body/row/b", "body/row", 1, 25.0, 18.0, 14.0);
    item_b["style"]["alignSelf"] = json!("baseline");
    let response = run(vec![
        flex_row("body/row", 200.0, "nowrap", "flex-start"),
        item,
        item_b,
    ]);
    let row = rect(&response, "body/row");
    let a = rect(&response, "body/row/a");
    let b = rect(&response, "body/row/b");
    close(row[3], 18.0, "row height");
    close(a[1], 4.0, "a top (14-10)");
    close(b[1], 0.0, "b top (14-14)");
    close(first_baseline(&response, "body/row/a"), 14.0, "a baseline");
    close(first_baseline(&response, "body/row/b"), 14.0, "b baseline");
}

#[test]
fn wrapped_flex_lines_baseline_align_independently_per_line() {
    let response = run(vec![
        flex_row("body/row", 100.0, "wrap", "baseline"),
        text_item("body/row/a", "body/row", 0, 40.0, 14.0, 10.0),
        text_item("body/row/b", "body/row", 1, 50.0, 18.0, 14.0),
        text_item("body/row/c", "body/row", 2, 70.0, 18.0, 16.0),
        text_item("body/row/d", "body/row", 3, 30.0, 14.0, 10.0),
    ]);
    let row = rect(&response, "body/row");
    let a = rect(&response, "body/row/a");
    let b = rect(&response, "body/row/b");
    let c = rect(&response, "body/row/c");
    let d = rect(&response, "body/row/d");
    // 第一行 a+b：max ascent=14, max descent=4 → 18，基线 y=14。
    // 第二行 c+d：max ascent=16, max descent=4 → 20，基线 y=18+16=34。
    close(row[3], 38.0, "wrapped row height");
    close(a[1], 4.0, "line1 a top");
    close(b[1], 0.0, "line1 b top");
    close(c[1], 18.0, "line2 c top");
    close(d[1], 24.0, "line2 d top");
    close(first_baseline(&response, "body/row/a"), 14.0, "line1 a baseline");
    close(first_baseline(&response, "body/row/b"), 14.0, "line1 b baseline");
    close(first_baseline(&response, "body/row/c"), 34.0, "line2 c baseline");
    close(first_baseline(&response, "body/row/d"), 34.0, "line2 d baseline");
}

#[test]
fn empty_item_synthesizes_baseline_from_border_bottom_with_margins() {
    let response = run(vec![
        flex_row("body/row", 300.0, "nowrap", "baseline"),
        text_item("body/row/a", "body/row", 0, 20.0, 14.0, 10.0),
        empty_item("body/row/empty", "body/row", 1, 10.0, 12.0, 3.0, 7.0),
    ]);
    let row = rect(&response, "body/row");
    let a = rect(&response, "body/row/a");
    let empty = rect(&response, "body/row/empty");
    // 空项基线 = 边框中点底（不含 margin-top/bottom）：上移 3、基线 3+12=15，margin-bottom 7 进 descent。
    // 文本 a ascent=10/descent=4；组 max ascent=15, max descent=7 → 行高 22，基线 y=15。
    close(row[3], 22.0, "row height");
    close(a[1], 5.0, "a top");
    close(empty[1], 3.0, "empty border top");
    close(empty[1] + empty[3], 15.0, "empty border bottom = synthesized baseline");
    close(first_baseline(&response, "body/row/a"), 15.0, "a baseline");
}

#[test]
fn wrapper_with_only_empty_children_synthesizes_its_own_border_bottom() {
    let wrapper = node("body/row/wrap", Some("body/row"), "div", 1, box_style(json!({
        "display": "block",
        "width": "40px",
        "height": "auto",
        "paddingTop": "2px",
        "paddingBottom": "5px",
        "borderTopWidth": "1px",
        "borderBottomWidth": "1px",
    })));
    let inner = empty_item("body/row/wrap/inner", "body/row/wrap", 0, 30.0, 10.0, 4.0, 9.0);
    let response = run(vec![
        flex_row("body/row", 300.0, "nowrap", "baseline"),
        text_item("body/row/a", "body/row", 0, 20.0, 14.0, 10.0),
        wrapper,
        inner,
    ]);
    let row = rect(&response, "body/row");
    let a = rect(&response, "body/row/a");
    let wrap = rect(&response, "body/row/wrap");
    // wrap 无任何行盒：不能取空子项底边，按自身边框盒底合成：1+2+4+10+9+5+1 = 32。
    // a ascent=10/descent=4；组 max ascent=32, max descent=4 → 高 36，基线 y=32。
    close(row[3], 36.0, "row height");
    close(wrap[1], 0.0, "wrap top");
    close(wrap[3], 32.0, "wrap border-box height");
    close(a[1], 22.0, "a top");
    close(first_baseline(&response, "body/row/a"), 32.0, "a baseline");
}

#[test]
fn wrapper_skips_empty_child_and_uses_later_text_baseline() {
    let wrapper = node("body/row/wrap", Some("body/row"), "div", 1, box_style(json!({
        "display": "block",
        "width": "40px",
        "height": "auto",
        "paddingTop": "2px",
        "paddingBottom": "5px",
        "borderTopWidth": "1px",
        "borderBottomWidth": "1px",
    })));
    let empty = empty_item("body/row/wrap/empty", "body/row/wrap", 0, 30.0, 10.0, 4.0, 9.0);
    let text = text_item("body/row/wrap/text", "body/row/wrap", 1, 30.0, 12.0, 9.0);
    let response = run(vec![
        flex_row("body/row", 300.0, "nowrap", "baseline"),
        text_item("body/row/a", "body/row", 0, 20.0, 14.0, 10.0),
        wrapper,
        empty,
        text,
    ]);
    let row = rect(&response, "body/row");
    let a = rect(&response, "body/row/a");
    let wrap = rect(&response, "body/row/wrap");
    let text_box = rect(&response, "body/row/wrap/text");
    // wrap 高：1+2+4+10+9+12+5+1 = 44；空的 first child 被跳过，取后续文本首行基线 y=26+9=35。
    // 组 max ascent=35, max descent=44-35=9 → 高 44，基线 y=35。
    close(row[3], 44.0, "row height");
    close(wrap[3], 44.0, "wrap border-box height");
    close(text_box[1], 26.0, "text border top");
    close(first_baseline(&response, "body/row/wrap/text"), 35.0, "text baseline");
    close(a[1], 25.0, "a top");
    close(first_baseline(&response, "body/row/a"), 35.0, "a baseline");
}

#[test]
fn nested_flex_item_uses_its_first_line_baseline() {
    let inner = node("body/row/inner", Some("body/row"), "div", 1, box_style(json!({
        "display": "flex",
        "flexDirection": "row",
        "flexWrap": "nowrap",
        "alignItems": "baseline",
        "width": "60px",
        "height": "auto",
    })));
    let response = run(vec![
        flex_row("body/row", 300.0, "nowrap", "baseline"),
        text_item("body/row/c", "body/row", 0, 35.0, 18.0, 16.0),
        inner,
        text_item("body/row/inner/a", "body/row/inner", 0, 25.0, 14.0, 10.0),
        text_item("body/row/inner/b", "body/row/inner", 1, 30.0, 18.0, 14.0),
    ]);
    let row = rect(&response, "body/row");
    let c = rect(&response, "body/row/c");
    let inner_box = rect(&response, "body/row/inner");
    let a = rect(&response, "body/row/inner/a");
    let b = rect(&response, "body/row/inner/b");
    // 嵌套 flex 内部：line cross=18（ascent14+descent4），首基线距顶 14 → 自身高 18。
    // 外层 c ascent=16/descent=2；inner ascent=14/descent=4 → 行高 20，inner top=16-14=2。
    close(inner_box[3], 18.0, "inner height");
    close(inner_box[1], 2.0, "inner top");
    close(c[1], 0.0, "c top");
    close(row[3], 20.0, "outer height");
    close(a[1], 6.0, "inner a top");
    close(b[1], 2.0, "inner b top");
    close(first_baseline(&response, "body/row/inner/a"), 16.0, "inner a baseline");
    close(first_baseline(&response, "body/row/inner/b"), 16.0, "inner b baseline");
    close(first_baseline(&response, "body/row/c"), 16.0, "c baseline");
}

#[test]
fn column_flex_baseline_keeps_flex_start_semantics() {
    let column = node("body/col", Some("body"), "div", 0, box_style(json!({
        "display": "flex",
        "flexDirection": "column",
        "flexWrap": "nowrap",
        "alignItems": "baseline",
        "width": "300px",
        "height": "auto",
    })));
    let response = run(vec![
        column,
        text_item("body/col/a", "body/col", 0, 40.0, 14.0, 10.0),
        text_item("body/col/b", "body/col", 1, 25.0, 18.0, 14.0),
        text_item("body/col/c", "body/col", 2, 33.0, 18.0, 16.0),
    ]);
    let col = rect(&response, "body/col");
    let a = rect(&response, "body/col/a");
    let b = rect(&response, "body/col/b");
    let c = rect(&response, "body/col/c");
    // 交叉轴是水平方向：column 的 baseline 不参与基线对齐，等同 flex-start（x 全 0，不拉伸）。
    close(col[3], 50.0, "column height");
    close(a[0], 0.0, "a x");
    close(b[0], 0.0, "b x");
    close(c[0], 0.0, "c x");
    close(a[2], 40.0, "a width");
    close(b[2], 25.0, "b width");
    close(c[2], 33.0, "c width");
    close(a[1], 0.0, "a y");
    close(b[1], 14.0, "b y");
    close(c[1], 32.0, "c y");
}
