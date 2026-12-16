use layout_kernel::input::Request;
use serde_json::json;

fn request(panel_extra: serde_json::Value) -> Request {
    let mut panel_style = json!({
        "display": "block",
        "boxSizing": "border-box",
        "width": "960px",
        "paddingTop": "30px", "paddingRight": "30px", "paddingBottom": "30px", "paddingLeft": "30px",
        "borderTopWidth": "4px", "borderRightWidth": "4px", "borderBottomWidth": "4px", "borderLeftWidth": "4px",
        "borderStyle": "solid",
        "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px"
    });
    for (key, value) in panel_extra.as_object().unwrap() {
        panel_style[key] = value.clone();
    }
    serde_json::from_value(json!({
        "viewport": { "width": 1000.0, "height": 600.0 },
        "nodes": [
            {
                "path": "body", "tag": "body",
                "style": {
                    "display": "flex",
                    "boxSizing": "border-box",
                    "width": "1000px", "height": "600px",
                    "paddingTop": "40px", "paddingRight": "40px", "paddingBottom": "40px", "paddingLeft": "40px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "alignItems": "center", "justifyContent": "center"
                }
            },
            {
                "path": "body/panel", "parent": "body", "tag": "div", "orderIndex": 0,
                "style": panel_style
            }
        ]
    })).unwrap()
}

fn panel_width(req: &Request) -> f32 {
    let response = layout_kernel::layout::run(req);
    response.nodes.iter().find(|n| n.path == "body/panel").expect("panel box").rect[2]
}

#[test]
fn omitted_flex_shrink_defaults_to_one_and_shrinks_width_to_container_content_box() {
    // 1000 - 2*40 = 920：960 宽的 flex 子项按 CSS 初值 flex-shrink:1 收缩到 920。
    let width = panel_width(&request(json!({})));
    assert!((width - 920.0).abs() < 0.01, "expected 920, got {width}");
}

#[test]
fn explicit_flex_shrink_zero_still_opts_out_of_shrinking() {
    let width = panel_width(&request(json!({ "flexShrink": "0" })));
    assert!((width - 960.0).abs() < 0.01, "expected 960, got {width}");
}
