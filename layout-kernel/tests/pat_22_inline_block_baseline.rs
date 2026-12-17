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

#[test]
fn inline_ifc_inline_block_margin_top_offsets_border_box_and_grows_line() {
    // PAT-35 #173：块容器里仅含 inline 子盒时走 IFC；inline-block 的 margin-top 属于外边距盒行高，
    // 必须计入基线对齐并把边框盒顶下移 margin-top（Chrome：两 span 同排 y=10、行高 44.4）。
    let request: Request = serde_json::from_value(json!({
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
                "path": "body/btns", "parent": "body", "tag": "div", "orderIndex": 0,
                "style": {
                    "display": "block", "width": "auto", "height": "auto", "fontSize": "16px", "lineHeight": "22.4px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            },
            {
                "path": "body/btns/span[1]", "parent": "body/btns", "tag": "span", "orderIndex": 0,
                "text": "A",
                "inline": [
                    { "type": "text", "width": 10.0, "ascent": 17.0, "descent": 4.0, "normalLineHeight": 21.0, "strutAscent": 10.0, "trimWidth": 10.0, "text": "A", "lineAscent": 17.0, "lineBoxHeight": 22.4 }
                ],
                "textMetrics": {
                    "width": 10.0, "ascent": 17.0, "descent": 4.0, "normalLineHeight": 21.0, "strutAscent": 10.0, "lineAscent": 17.0, "lineBoxHeight": 22.4
                },
                "style": {
                    "display": "inline-block", "boxSizing": "content-box", "width": "auto", "height": "auto", "fontSize": "16px", "lineHeight": "22.4px",
                    "paddingTop": "6px", "paddingRight": "12px", "paddingBottom": "6px", "paddingLeft": "12px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px",
                    "marginTop": "10px", "marginRight": "8px", "marginBottom": "0px", "marginLeft": "0px"
                }
            },
            {
                "path": "body/btns/span[2]", "parent": "body/btns", "tag": "span", "orderIndex": 1,
                "text": "B",
                "inline": [
                    { "type": "text", "width": 20.0, "ascent": 17.0, "descent": 4.0, "normalLineHeight": 21.0, "strutAscent": 10.0, "trimWidth": 20.0, "text": "B", "lineAscent": 17.0, "lineBoxHeight": 22.4 }
                ],
                "textMetrics": {
                    "width": 20.0, "ascent": 17.0, "descent": 4.0, "normalLineHeight": 21.0, "strutAscent": 10.0, "lineAscent": 17.0, "lineBoxHeight": 22.4
                },
                "style": {
                    "display": "inline-block", "boxSizing": "content-box", "width": "auto", "height": "auto", "fontSize": "16px", "lineHeight": "22.4px",
                    "paddingTop": "6px", "paddingRight": "12px", "paddingBottom": "6px", "paddingLeft": "12px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px",
                    "marginTop": "10px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px"
                }
            }
        ]
    })).unwrap();
    let response = layout_kernel::layout::run(&request);
    let btns = response.nodes.iter().find(|n| n.path == "body/btns").expect("btns box");
    let first = response.nodes.iter().find(|n| n.path == "body/btns/span[1]").expect("first span");
    let second = response.nodes.iter().find(|n| n.path == "body/btns/span[2]").expect("second span");
    // span 边框盒顶被 margin-top 下移 10px，行盒高 = span 边框盒高 + margin-top 10。
    assert!((first.rect[1] - 10.0).abs() < 0.05, "first span border top should include margin-top 10, got {}", first.rect[1]);
    assert!((second.rect[1] - 10.0).abs() < 0.05, "second span border top should include margin-top 10, got {}", second.rect[1]);
    assert!((btns.rect[3] - first.rect[3] - 10.0).abs() < 0.05, "line box height should equal span border-box height + margin-top 10, got span {} line {}", first.rect[3], btns.rect[3]);
}
