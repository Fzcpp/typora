use layout_kernel::input::Request;
use serde_json::json;

fn request() -> Request {
    serde_json::from_value(json!({
        "viewport": { "width": 400.0, "height": 300.0 },
        "nodes": [
            {
                "path": "body", "tag": "body",
                "style": {
                    "display": "block", "width": "400px", "height": "300px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            },
            {
                "path": "body/card", "parent": "body", "tag": "div", "orderIndex": 0,
                "style": {
                    "display": "block", "boxSizing": "border-box", "width": "172px", "height": "auto",
                    "textAlign": "center", "fontSize": "16px", "lineHeight": "19.2px",
                    "paddingTop": "14px", "paddingRight": "10px", "paddingBottom": "14px", "paddingLeft": "10px",
                    "borderTopWidth": "1px", "borderRightWidth": "1px", "borderBottomWidth": "1px", "borderLeftWidth": "1px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px"
                }
            },
            {
                "path": "body/card/lead", "parent": "body/card", "tag": "div", "orderIndex": 0,
                "style": {
                    "display": "block", "width": "auto", "height": "20px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            },
            {
                "path": "body/card/tag", "parent": "body/card", "tag": "span", "orderIndex": 1,
                "text": "W",
                "inline": [
                    { "type": "text", "width": 40.0, "ascent": 8.0, "descent": 2.0,
                      "normalLineHeight": 12.0, "strutAscent": 9.0, "trimWidth": 40.0,
                      "text": "W", "lineAscent": 9.0, "lineBoxHeight": 12.0 }
                ],
                "textMetrics": {
                    "width": 40.0, "ascent": 8.0, "descent": 2.0,
                    "normalLineHeight": 12.0, "strutAscent": 9.0, "lineAscent": 9.0, "lineBoxHeight": 12.0
                },
                "style": {
                    "display": "inline-block", "boxSizing": "border-box",
                    "width": "auto", "height": "auto", "fontSize": "9px", "lineHeight": "normal",
                    "paddingTop": "2px", "paddingRight": "7px", "paddingBottom": "2px", "paddingLeft": "7px",
                    "borderTopWidth": "1px", "borderRightWidth": "1px", "borderBottomWidth": "1px", "borderLeftWidth": "1px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "8px", "marginLeft": "0px"
                }
            }
        ]
    })).unwrap()
}

#[test]
fn block_flow_inline_block_centers_and_aligns_to_text_baseline_with_strut() {
    let response = layout_kernel::layout::run(&request());
    let card = response.nodes.iter().find(|n| n.path == "body/card").expect("card box");
    let tag = response.nodes.iter().find(|n| n.path == "body/card/tag").expect("tag box");

    // 卡片内容盒 x=11..161（150 宽）；tag 边框盒宽 40+14+2=56，text-align:center → x=11+(150-56)/2=58。
    assert!((tag.rect[0] - 58.0).abs() < 0.05, "tag should be centered at x=58, got {}", tag.rect[0]);
    // 基线对齐：前面块级 lead 高 20；父 strut ascent=15.36，tag 文本基线距盒顶 1+2+9=12
    // → tag 顶=内容顶15+20+(15.36-12)=38.36。
    assert!((tag.rect[1] - 38.36).abs() < 0.05, "tag top should include baseline lead 3.36, got {}", tag.rect[1]);
    // 行盒高 = max(15.36, 12) + max(3.84, (18-12)+8=14) = 29.36；卡片高=15+20+29.36+15=79.36。
    assert!((card.rect[3] - 79.36).abs() < 0.05, "card height should include full line box 79.36, got {}", card.rect[3]);
}
