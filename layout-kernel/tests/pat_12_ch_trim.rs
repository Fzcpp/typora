use layout_kernel::input::Request;
use serde_json::json;

fn node(path: &str, parent: Option<&str>, tag: &str, order: usize, style: serde_json::Value) -> serde_json::Value {
    let mut value = json!({ "path": path, "tag": tag, "style": style, "orderIndex": order });
    if let Some(parent) = parent {
        value["parent"] = json!(parent);
    }
    value
}

fn box_style(extra: serde_json::Value) -> serde_json::Value {
    let mut style = json!({
        "display": "block",
        "boxSizing": "content-box",
        "width": "auto",
        "height": "auto",
        "minWidth": "auto",
        "maxWidth": "none",
        "minHeight": "auto",
        "maxHeight": "none",
        "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
        "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
        "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px",
    });
    for (key, value) in extra.as_object().unwrap() {
        style[key] = value.clone();
    }
    style
}

fn body(width: f32, height: f32) -> serde_json::Value {
    node("body", None, "body", 0, box_style(json!({
        "display": "block",
        "width": format!("{}px", width),
        "height": format!("{}px", height),
        "position": "relative"
    })))
}

fn parse_request(nodes: Vec<serde_json::Value>) -> Request {
    serde_json::from_value(json!({
        "viewport": { "width": 1000.0, "height": 900.0 },
        "nodes": nodes
    })).unwrap()
}

fn rect_of(req: &Request, path: &str) -> [f32; 4] {
    let response = layout_kernel::layout::run(req);
    response.nodes.iter().find(|n| n.path == path).expect("box").rect
}

fn ch_lead_request(max_width: &str, ch_width: Option<&str>) -> Request {
    let mut style = box_style(json!({
        "display": "block",
        "width": "auto",
        "height": "auto",
        "maxWidth": max_width
    }));
    if let Some(ch) = ch_width {
        style["chWidth"] = json!(ch);
    }
    parse_request(vec![
        body(1000.0, 900.0),
        node("body/lead", Some("body"), "div", 0, style),
        node("body/lead/inner", Some("body/lead"), "div", 0, box_style(json!({ "display": "block", "width": "530px", "height": "10px" }))),
    ])
}

#[test]
fn ch_length_resolves_against_injected_ch_width() {
    // PAT-12 A：max-width:46ch 用 JS 注入的 chWidth（当前 computed font 的 "0" advance）解析。
    let lead = rect_of(&ch_lead_request("46ch", Some("7.546875px")), "body/lead");
    assert!((lead[2] - 347.15625).abs() < 0.01, "46ch should resolve to 347.15625, got {}", lead[2]);
    let calc = rect_of(&ch_lead_request("calc(50% - 2ch)", Some("7.546875px")), "body/lead");
    assert!((calc[2] - 484.90625).abs() < 0.01, "calc(50% - 2ch) should resolve to 484.90625, got {}", calc[2]);
    let min = rect_of(&ch_lead_request("min(46ch, 100%)", Some("7.546875px")), "body/lead");
    assert!((min[2] - 347.15625).abs() < 0.01, "min(46ch, 100%) should resolve to 347.15625, got {}", min[2]);
}

#[test]
fn ch_length_stays_unresolved_without_ch_width() {
    // 回退开关/旧管线不注入 chWidth 时保持旧语义：max-width 不解析（不误算成 0）。
    let missing = rect_of(&ch_lead_request("46ch", None), "body/lead");
    assert!((missing[2] - 1000.0).abs() < 0.01, "no chWidth: 46ch must stay unresolved, got {}", missing[2]);
    let zero = rect_of(&ch_lead_request("46ch", Some("0px")), "body/lead");
    assert!((zero[2] - 1000.0).abs() < 0.01, "chWidth 0: 46ch must stay unresolved, got {}", zero[2]);
}

fn text_entry(text: &str, width: f32, trim: f32) -> serde_json::Value {
    let count = text.chars().count().max(1) as f32;
    let step = width / count;
    let advances: Vec<f32> = (0..text.chars().count().max(1)).map(|_| step).collect();
    json!({
        "type": "text", "width": width, "ascent": 14.0, "descent": 4.0,
        "normalLineHeight": 20.0, "strutAscent": 14.0, "trimWidth": trim,
        "text": text, "textOffset": 0, "advances": advances,
        "lineAscent": 14.0, "lineBoxHeight": 20.0
    })
}

#[test]
fn flex_anonymous_text_uses_trim_width_but_inline_flow_keeps_spaces() {
    // PAT-12 B：flex 匿名项内在宽用 trimWidth（52），普通行内流仍按完整宽度（55.611816）排。
    let req = parse_request(vec![
        body(800.0, 600.0),
        {
            let mut item = node("body/btn", Some("body"), "button", 0, box_style(json!({
                "display": "flex", "alignItems": "center", "justifyContent": "center",
                "position": "absolute", "left": "0px", "top": "0px", "width": "auto", "height": "46px",
                "fontSize": "14px", "lineHeight": "20px"
            })));
            item["text"] = json!("开始奔跑 ");
            item["inline"] = json!([text_entry("开始奔跑 ", 55.611816, 52.0)]);
            item
        },
        {
            let mut para = node("body/para", Some("body"), "p", 1, box_style(json!({
                "display": "block", "width": "800px", "height": "auto", "fontSize": "14px", "lineHeight": "20px"
            })));
            para["text"] = json!("开 始奔跑");
            para["inline"] = json!([text_entry("开 始奔跑", 60.0, 52.0)]);
            para["textMetrics"] = json!({
                "width": 60.0, "ascent": 14.0, "descent": 4.0, "normalLineHeight": 20.0,
                "strutAscent": 14.0, "trimWidth": 52.0, "spaceWidth": 5.0,
                "lineAscent": 14.0, "lineBoxHeight": 20.0
            });
            para["fontMetrics"] = json!({
                "ascent": 14.0, "descent": 4.0, "strutAscent": 14.0,
                "normalLineHeight": 20.0, "lineAscent": 14.0, "lineBoxHeight": 20.0
            });
            para
        },
    ]);
    let btn = rect_of(&req, "body/btn");
    assert!((btn[2] - 52.0).abs() < 0.01, "flex anonymous item must use trimWidth 52, got {}", btn[2]);
    let response = layout_kernel::layout::run(&req);
    let para = response.nodes.iter().find(|n| n.path == "body/para").expect("para");
    let line = para.lines.first().expect("line");
    assert!((line.width - 60.0).abs() < 0.01, "inline flow must use full width (not trimWidth), got {}", line.width);
}

