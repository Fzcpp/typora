use layout_kernel::input::Request;
use serde_json::json;

fn request() -> Request {
    serde_json::from_value(json!({
        "viewport": { "width": 500.0, "height": 400.0 },
        "nodes": [
            {
                "path": "body", "tag": "body",
                "style": {
                    "display": "block",
                    "width": "500px", "height": "400px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            },
            {
                "path": "body/btn", "parent": "body", "tag": "button", "orderIndex": 0,
                "style": {
                    "display": "flex", "flexDirection": "row", "flexWrap": "nowrap",
                    "alignItems": "center", "justifyContent": "center",
                    "boxSizing": "border-box",
                    "width": "258px", "height": "auto", "minHeight": "40px",
                    "paddingTop": "8px", "paddingRight": "16px", "paddingBottom": "8px", "paddingLeft": "16px",
                    "borderTopWidth": "1px", "borderRightWidth": "1px", "borderBottomWidth": "1px", "borderLeftWidth": "1px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px"
                }
            },
            {
                "path": "body/btn/label", "parent": "body/btn", "tag": "div", "orderIndex": 0,
                "style": {
                    "display": "block", "boxSizing": "content-box",
                    "width": "50px", "height": "22.5px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            }
        ]
    })).unwrap()
}

#[test]
fn auto_height_row_flex_with_min_height_keeps_tall_item_line_box() {
    let response = layout_kernel::layout::run(&request());
    let btn = response.nodes.iter().find(|n| n.path == "body/btn").expect("btn box");
    // height:auto + min-height:40(border-box) 只是下限；单行 row flex 的交叉尺寸不是确定高度，
    // 行盒 22.5 > 下限内容 22，按钮总高应为 22.5 + padding16 + border2 = 40.5（PAT-09-B）。
    assert!((btn.rect[3] - 40.5).abs() < 0.01, "button height expected 40.5, got {}", btn.rect[3]);
    assert!((btn.content[3] - 22.5).abs() < 0.01, "button content height expected 22.5, got {}", btn.content[3]);
}
