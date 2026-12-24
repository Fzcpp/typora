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


fn grid_min_cross_request(grid_extra: serde_json::Value) -> Request {
    let mut body_style = json!({
        "display": "flex", "flexDirection": "row", "flexWrap": "wrap",
        "width": "378px", "height": "auto", "boxSizing": "border-box",
        "paddingTop": "8px", "paddingRight": "8px", "paddingBottom": "8px", "paddingLeft": "8px",
        "rowGap": "6px", "columnGap": "6px"
    });
    let mut btn_style = json!({
        "display": "grid", "flexGrow": 1, "flexShrink": 1, "flexBasis": "0px",
        "gridTemplateColumns": "1fr", "gridTemplateRows": "auto auto",
        "height": "auto", "minHeight": "44px", "boxSizing": "border-box",
        "paddingTop": "6px", "paddingRight": "4px", "paddingBottom": "6px", "paddingLeft": "4px",
        "borderTopWidth": "1px", "borderRightWidth": "1px", "borderBottomWidth": "1px", "borderLeftWidth": "1px",
        "alignItems": "center", "justifyItems": "center"
    });
    if let Some(obj) = grid_extra.as_object() {
        for (k, v) in obj { btn_style[k] = v.clone(); }
    }
    body_style["minHeight"] = json!("0px");
    serde_json::from_value(json!({
        "viewport": { "width": 800.0, "height": 600.0 },
        "nodes": [
            {
                "path": "body", "tag": "body",
                "style": {
                    "display": "block", "width": "800px", "height": "600px", "boxSizing": "border-box",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px"
                }
            },
            { "path": "body/bb", "parent": "body", "tag": "div", "orderIndex": 0, "style": body_style },
            {
                "path": "body/bb/summon", "parent": "body/bb", "tag": "div", "orderIndex": 0,
                "style": { "display": "block", "height": "51.2px", "flexGrow": 1, "flexShrink": 1, "flexBasis": "0px", "boxSizing": "border-box" }
            },
            {
                "path": "body/bb/powers", "parent": "body/bb", "tag": "div", "orderIndex": 1,
                "style": { "display": "flex", "flexGrow": 1, "flexShrink": 1, "flexBasis": "100%", "alignItems": "flex-start", "columnGap": "5px", "boxSizing": "border-box" }
            },
            { "path": "body/bb/powers/p1", "parent": "body/bb/powers", "tag": "button", "orderIndex": 0, "style": btn_style },
            {
                "path": "body/bb/powers/p1/g", "parent": "body/bb/powers/p1", "tag": "div", "orderIndex": 0,
                "style": { "display": "block", "width": "28px", "height": "28px", "boxSizing": "border-box" }
            },
            {
                "path": "body/bb/powers/p1/c", "parent": "body/bb/powers/p1", "tag": "div", "orderIndex": 1,
                "style": { "display": "block", "width": "20px", "height": "21px", "boxSizing": "border-box" }
            },
            { "path": "body/bb/powers/p2", "parent": "body/bb/powers", "tag": "button", "orderIndex": 1, "style": btn_style },
            {
                "path": "body/bb/powers/p2/g", "parent": "body/bb/powers/p2", "tag": "div", "orderIndex": 0,
                "style": { "display": "block", "width": "28px", "height": "28px", "boxSizing": "border-box" }
            },
            {
                "path": "body/bb/powers/p2/c", "parent": "body/bb/powers/p2", "tag": "div", "orderIndex": 1,
                "style": { "display": "block", "width": "20px", "height": "21px", "boxSizing": "border-box" }
            }
        ]
    })).unwrap()
}

#[test]
fn auto_height_grid_min_height_does_not_truncate_intrinsic_content_height_220() {
    let response = layout_kernel::layout::run(&grid_min_cross_request(json!({})));
    let h = |p: &str| response.nodes.iter().find(|n| n.path == p).unwrap().rect[3];
    let y = |p: &str| response.nodes.iter().find(|n| n.path == p).unwrap().rect[1];
    assert!((h("body/bb/powers/p1") - 63.0).abs() < 0.01, "power height expected 63, got {}", h("body/bb/powers/p1"));
    assert!((h("body/bb/powers") - 63.0).abs() < 0.01, "powers cross line expected 63, got {}", h("body/bb/powers"));
    assert!(y("body/bb/powers/p1/c") + h("body/bb/powers/p1/c") <= y("body/bb/powers/p1") + h("body/bb/powers/p1") + 0.01);
    // min-height 下限小于内容不截断；大于内容仍作下限撑开容器
    let resp2 = layout_kernel::layout::run(&grid_min_cross_request(json!({ "minHeight": "100px" })));
    assert!((resp2.nodes.iter().find(|n| n.path == "body/bb/powers/p1").unwrap().rect[3] - 100.0).abs() < 0.01);
    // 显式定高（height 确定）仍按定高，不被 min-height 内容修复改动
    let resp3 = layout_kernel::layout::run(&grid_min_cross_request(json!({ "height": "50px" })));
    assert!((resp3.nodes.iter().find(|n| n.path == "body/bb/powers/p1").unwrap().rect[3] - 50.0).abs() < 0.01);
}

#[test]
fn grid_auto_min_height_switch_restores_prefixed_clamp_220() {
    let response = layout_kernel::layout::run(&grid_min_cross_request(json!({
        "__typoraDisableFlexWrapCrossIntrinsicFix": "1"
    })));
    let btn = response.nodes.iter().find(|n| n.path == "body/bb/powers/p1").unwrap();
    assert!((btn.rect[3] - 44.0).abs() < 0.01, "fallback power height expected 44, got {}", btn.rect[3]);
}
