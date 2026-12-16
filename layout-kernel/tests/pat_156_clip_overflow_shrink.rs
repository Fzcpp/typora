use layout_kernel::input::Request;
use serde_json::json;

fn frame_style(overflow: &str) -> serde_json::Value {
    json!({
        "display": "block", "boxSizing": "border-box", "width": "320px", "height": "220px",
        "overflow": overflow, "overflowX": overflow, "overflowY": overflow,
        "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
        "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
        "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
    })
}

fn kid_style() -> serde_json::Value {
    json!({
        "display": "block", "width": "360px", "height": "240px",
        "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
        "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
        "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
    })
}

fn note_style() -> serde_json::Value {
    json!({
        "display": "block", "fontSize": "28px", "fontWeight": "700", "width": "auto", "height": "auto",
        "marginTop": "-120px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
        "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "16px",
        "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
    })
}

fn request() -> Request {
    let mut nodes = vec![
        json!({
            "path": "body", "tag": "body",
            "style": {
                "display": "block", "width": "800px", "height": "600px",
                "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
            }
        }),
        json!({
            "path": "body/row", "parent": "body", "tag": "div", "orderIndex": 0,
            "style": {
                "display": "flex", "flexDirection": "row", "flexWrap": "nowrap",
                "boxSizing": "content-box", "width": "auto", "height": "auto",
                "rowGap": "16px", "columnGap": "16px",
                "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                "paddingTop": "16px", "paddingRight": "16px", "paddingBottom": "16px", "paddingLeft": "16px",
                "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
            }
        }),
    ];
    for (path, order, overflow) in [
        ("body/row/both", 0, "hidden"),
        ("body/row/cliponly", 1, "visible"),
        ("body/row/radiusonly", 2, "hidden"),
    ] {
        nodes.push(json!({
            "path": path, "parent": "body/row", "tag": "div", "orderIndex": order,
            "style": frame_style(overflow)
        }));
        nodes.push(json!({
            "path": format!("{path}/kid"), "parent": path, "tag": "div", "orderIndex": 0,
            "style": kid_style()
        }));
    }
    // .both 内还有一行文字（对 frame 的 min-content 不应超过 360 的 .kid）
    nodes.push(json!({
        "path": "body/row/both/note", "parent": "body/row/both", "tag": "p", "orderIndex": 1,
        "text": "文字",
        "inline": [
            { "type": "text", "width": 56.0, "ascent": 22.0, "descent": 6.0,
              "normalLineHeight": 33.6, "strutAscent": 28.0, "trimWidth": 56.0,
              "text": "文字" }
        ],
        "textMetrics": { "width": 56.0, "ascent": 22.0, "descent": 6.0, "normalLineHeight": 33.6, "strutAscent": 28.0 },
        "style": note_style()
    }));
    serde_json::from_value(json!({
        "viewport": { "width": 800.0, "height": 600.0 },
        "nodes": nodes
    })).unwrap()
}

#[test]
fn flex_shrink_respects_overflow_min_content_and_redistributes() {
    let response = layout_kernel::layout::run(&request());
    let rect = |path: &str| {
        let node = response.nodes.iter().find(|n| n.path == path).unwrap_or_else(|| panic!("missing {path}"));
        node.rect
    };
    let both = rect("body/row/both");
    let cliponly = rect("body/row/cliponly");
    let radiusonly = rect("body/row/radiusonly");
    assert!((both[0] - 16.0).abs() < 0.05 && (both[2] - 208.0).abs() < 0.05, "both expected [16,*,208,*], got {both:?}");
    assert!((cliponly[0] - 240.0).abs() < 0.05 && (cliponly[2] - 320.0).abs() < 0.05, "cliponly expected [240,*,320,*], got {cliponly:?}");
    assert!((radiusonly[0] - 576.0).abs() < 0.05 && (radiusonly[2] - 208.0).abs() < 0.05, "radiusonly expected [576,*,208,*], got {radiusonly:?}");
    assert!((both[1] - 16.0).abs() < 0.05 && (both[3] - 220.0).abs() < 0.05, "both expected y16 h220, got {both:?}");
    assert!((cliponly[3] - 220.0).abs() < 0.05 && (radiusonly[3] - 220.0).abs() < 0.05, "frames expected h220, got {cliponly:?} / {radiusonly:?}");
}
