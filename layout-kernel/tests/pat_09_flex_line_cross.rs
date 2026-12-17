use layout_kernel::input::Request;
use serde_json::json;

fn column_request() -> Request {
    serde_json::from_value(json!({
        "viewport": { "width": 1000.0, "height": 900.0 },
        "nodes": [
            {
                "path": "body", "tag": "body",
                "style": {
                    "display": "block",
                    "width": "1000px", "height": "900px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            },
            {
                "path": "body/card", "parent": "body", "tag": "div", "orderIndex": 0,
                "style": {
                    "display": "flex", "flexDirection": "column", "flexWrap": "nowrap",
                    "alignItems": "normal",
                    "boxSizing": "border-box",
                    "width": "300px", "height": "auto",
                    "paddingTop": "10px", "paddingRight": "10px", "paddingBottom": "10px", "paddingLeft": "10px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            },
            {
                "path": "body/card/wide", "parent": "body/card", "tag": "p", "orderIndex": 0,
                "style": {
                    "display": "block", "boxSizing": "content-box",
                    "width": "auto", "height": "40px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            },
            {
                "path": "body/card/wide/inner", "parent": "body/card/wide", "tag": "span", "orderIndex": 0,
                "style": {
                    "display": "block", "boxSizing": "content-box",
                    "width": "400px", "height": "20px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            },
            {
                "path": "body/card/btn", "parent": "body/card", "tag": "div", "orderIndex": 1,
                "style": {
                    "display": "block", "boxSizing": "content-box",
                    "width": "auto", "height": "20px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            }
        ]
    })).unwrap()
}

#[test]
fn single_line_column_flex_stretches_items_to_container_inner_width_not_max_content() {
    let response = layout_kernel::layout::run(&column_request());
    let card = response.nodes.iter().find(|n| n.path == "body/card").expect("card box");
    let wide = response.nodes.iter().find(|n| n.path == "body/card/wide").expect("wide box");
    let btn = response.nodes.iter().find(|n| n.path == "body/card/btn").expect("btn box");
    // card border-box 300 - padding 10*2 = 内容宽 280；单行 flex line 的交叉尺寸应为 280，
    // 不能被子项 max-content 自然宽（inner 400）顶成 400（PAT-09）。
    assert!((card.rect[2] - 300.0).abs() < 0.01, "card width {}", card.rect[2]);
    assert!((wide.rect[2] - 280.0).abs() < 0.01, "wide item should stretch to 280, got {}", wide.rect[2]);
    assert!((btn.rect[2] - 280.0).abs() < 0.01, "button item should stretch to 280, got {}", btn.rect[2]);
}
