use layout_kernel::input::Request;
use serde_json::json;

fn node(path: &str, parent: Option<&str>, tag: &str, order: usize, style: serde_json::Value) -> serde_json::Value {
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

fn zero_box() -> serde_json::Value {
    json!({
        "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
        "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
        "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
    })
}

#[test]
fn wrap_flex_container_intrinsic_width_respects_item_min_width() {
    // #169 PAT-34：.hud > .hud-stats（flex-wrap:wrap，gap 8）两卡 min-width 122/88，content-box
    // 加 padding 13*2 + border 1*2 => 外宽 150/116，整行 274。旧实现按子项内容 max-content
    // 求和得到 64（未计 min-width），把 274 的 row 量窄后两卡被迫换行纵叠。
    let mut main_style = json!({
        "display": "block", "boxSizing": "content-box",
        "width": "auto", "height": "92px", "minWidth": "122px", "maxWidth": "none",
        "paddingTop": "9px", "paddingRight": "13px", "paddingBottom": "10px", "paddingLeft": "13px",
        "borderTopWidth": "1px", "borderRightWidth": "1px", "borderBottomWidth": "1px", "borderLeftWidth": "1px"
    });
    for (key, value) in zero_box().as_object().unwrap() {
        if !key.starts_with("padding") && !key.starts_with("border") { main_style[key] = value.clone(); }
    }
    let mut coins_style = json!({
        "display": "block", "boxSizing": "content-box",
        "width": "auto", "height": "60px", "minWidth": "88px", "maxWidth": "none",
        "paddingTop": "9px", "paddingRight": "13px", "paddingBottom": "10px", "paddingLeft": "13px",
        "borderTopWidth": "1px", "borderRightWidth": "1px", "borderBottomWidth": "1px", "borderLeftWidth": "1px"
    });
    for (key, value) in zero_box().as_object().unwrap() {
        if !key.starts_with("padding") && !key.starts_with("border") { coins_style[key] = value.clone(); }
    }
    let req: Request = serde_json::from_value(json!({
        "viewport": { "width": 800.0, "height": 600.0 },
        "nodes": [
            node("body", None, "body", 0, json!({
                "display": "block", "boxSizing": "content-box", "width": "800px", "height": "600px",
                "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
            })),
            node("body/hud", Some("body"), "div", 0, json!({
                "display": "flex", "flexDirection": "row", "flexWrap": "nowrap",
                "justifyContent": "flex-start", "alignItems": "flex-start",
                "boxSizing": "content-box", "width": "800px", "height": "auto",
                "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
            })),
            {
                "path": "body/hud/stats", "parent": "body/hud", "tag": "div", "orderIndex": 0,
                "inline": [
                    { "type": "element", "path": "body/hud/stats/main" },
                    { "type": "element", "path": "body/hud/stats/coins" }
                ],
                "style": {
                "display": "flex", "flexDirection": "row", "flexWrap": "wrap", "alignItems": "stretch",
                "gap": "8px", "columnGap": "8px", "rowGap": "8px",
                "boxSizing": "content-box", "width": "auto", "height": "auto",
                "minWidth": "auto", "maxWidth": "none",
                "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            },
            node("body/hud/stats/main", Some("body/hud/stats"), "div", 0, main_style),
            node("body/hud/stats/coins", Some("body/hud/stats"), "div", 1, coins_style),
        ]
    })).unwrap();
    let response = layout_kernel::layout::run(&req);
    let rect = |path: &str| response.nodes.iter().find(|n| n.path == path).expect("box").rect;
    let stats = rect("body/hud/stats");
    let main = rect("body/hud/stats/main");
    let coins = rect("body/hud/stats/coins");
    assert!((stats[2] - 274.0).abs() < 0.01, "stats width should be 274, got {}", stats[2]);
    assert!((main[2] - 150.0).abs() < 0.01, "main card width should be 150, got {}", main[2]);
    assert!((coins[2] - 116.0).abs() < 0.01, "coins card width should be 116, got {}", coins[2]);
    assert!((coins[0] - 158.0).abs() < 0.01, "coins x should be 158, got {}", coins[0]);
    assert!((coins[1] - main[1]).abs() < 0.01, "cards must share one row: main y {} coins y {}", main[1], coins[1]);
}

#[test]
fn bare_inline_child_aligns_baseline_to_parent_strut() {
    // #169 主卡内 .stat-main（块容器混有 block span/strong 与 inline small）：
    // small 必须按基线对齐父 strut，Chrome 报盒 = 字体自然行高 14（旧实现报 ascent+descent 12），
    // 顶边由父基线反推为 52，文本基线 63。
    let small_inline = json!([{
        "type": "text",
        "width": 18.203125,
        "ascent": 11.0,
        "descent": 3.0,
        "strutAscent": 11.0,
        "normalLineHeight": 14.0,
        "naturalLineHeight": 14.0,
        "trimWidth": 18.203125,
        "lineAscent": 11.0,
        "lineBoxHeight": 14.0,
        "text": "0 m",
        "textOffset": 0,
        "advances": [5.859375, 2.953125, 9.390625]
    }]);
    let req: Request = serde_json::from_value(json!({
        "viewport": { "width": 800.0, "height": 600.0 },
        "nodes": [
            node("body", None, "body", 0, json!({
                "display": "block", "boxSizing": "content-box", "width": "800px", "height": "600px",
                "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
            })),
            {
                "path": "body/card", "parent": "body", "tag": "div", "orderIndex": 0,
                "fontMetrics": {
                    "ascent": 17.0, "descent": 4.0, "strutAscent": 17.0,
                    "normalLineHeight": 21.0, "lineAscent": 17.0, "lineBoxHeight": 22.40625
                },
                "style": {
                    "display": "block", "boxSizing": "content-box",
                    "width": "122px", "height": "auto", "minWidth": "122px", "maxWidth": "none",
                    "fontSize": "16px", "lineHeight": "22.4px",
                    "paddingTop": "9px", "paddingRight": "13px", "paddingBottom": "10px", "paddingLeft": "13px",
                    "borderTopWidth": "1px", "borderRightWidth": "1px", "borderBottomWidth": "1px", "borderLeftWidth": "1px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px"
                }
            },
            node("body/card/title", Some("body/card"), "span", 0, json!({
                "display": "block", "boxSizing": "content-box",
                "width": "auto", "height": "34px",
                "marginTop": "2px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
            })),
            {
                "path": "body/card/small", "parent": "body/card", "tag": "small", "orderIndex": 1,
                "text": "0 m",
                "inline": small_inline,
                "textMetrics": {
                    "width": 18.203125, "ascent": 11.0, "descent": 3.0,
                    "strutAscent": 11.0, "normalLineHeight": 14.0, "xHeight": 5.0,
                    "trimWidth": 18.203125, "spaceWidth": 2.96875,
                    "lineAscent": 11.0, "lineBoxHeight": 14.0
                },
                "fontMetrics": {
                    "ascent": 11.0, "descent": 3.0, "strutAscent": 11.0,
                    "normalLineHeight": 14.0, "lineAscent": 11.0, "lineBoxHeight": 14.0
                },
                "style": {
                    "display": "inline", "boxSizing": "content-box",
                    "width": "auto", "height": "auto", "minWidth": "auto", "maxWidth": "none",
                    "fontSize": "10px", "lineHeight": "14px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            }
        ]
    })).unwrap();
    let response = layout_kernel::layout::run(&req);
    let small = response.nodes.iter().find(|n| n.path == "body/card/small").expect("small box");
    assert!((small.rect[0] - 14.0).abs() < 0.01, "small x {}", small.rect[0]);
    assert!((small.rect[1] - 52.0).abs() < 0.01, "small y should be 52, got {}", small.rect[1]);
    assert!((small.rect[2] - 18.203125).abs() < 0.01, "small width {}", small.rect[2]);
    assert!((small.rect[3] - 14.0).abs() < 0.01, "small height should be 14 (font box), got {}", small.rect[3]);
    let line = small.lines.first().expect("small line");
    assert!((line.baseline - 63.0).abs() < 0.01, "baseline should align to parent strut at 63, got {}", line.baseline);
}
