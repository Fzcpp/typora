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

fn zero_edges(style: &mut serde_json::Value) {
    for key in [
        "marginTop", "marginRight", "marginBottom", "marginLeft",
        "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
        "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
    ] {
        style[key] = json!("0px");
    }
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
    });
    zero_edges(&mut style);
    for (key, value) in extra.as_object().unwrap() {
        style[key] = value.clone();
    }
    style
}

fn body_node() -> serde_json::Value {
    node("body", None, "body", 0, box_style(json!({
        "display": "block", "width": "1000px", "height": "900px", "position": "relative"
    })))
}

fn run(req: &Request, path: &str) -> [f32; 4] {
    let response = layout_kernel::layout::run(req);
    response.nodes.iter().find(|n| n.path == path).expect("box").rect
}

#[test]
fn percent_width_child_does_not_inflate_shrink_to_fit_absolute_box() {
    // 盒子头 .hud-bl/.hpbar i{width:100%}：百分比宽度对 max-content 是 indefinite，
    // 不能把 .hud-bl 的 shrink-to-fit 宽度撑到可用宽；min-width:19.5rem 的 .pl 决定宽度。
    let req: Request = serde_json::from_value(json!({
        "viewport": { "width": 1000.0, "height": 900.0 },
        "nodes": [
            body_node(),
            {
                "path": "body/abs", "parent": "body", "tag": "div", "orderIndex": 0,
                "inline": [{ "type": "element", "path": "body/abs/p1" }],
                "style": box_style(json!({
                    "display": "flex", "flexDirection": "column-reverse",
                    "position": "absolute", "left": "20px", "bottom": "10px",
                    "width": "auto", "height": "auto"
                }))
            },
            {
                "path": "body/abs/p1", "parent": "body/abs", "tag": "div", "orderIndex": 0,
                "inline": [{ "type": "element", "path": "body/abs/p1/main" }],
                "style": box_style(json!({
                    "display": "flex", "flexDirection": "row", "width": "auto",
                    "minWidth": "280px", "height": "auto"
                }))
            },
            node("body/abs/p1/main", Some("body/abs/p1"), "div", 0, box_style(json!({
                "display": "block", "width": "auto", "height": "auto"
            }))),
            node("body/abs/p1/main/hpbar", Some("body/abs/p1/main"), "div", 0, box_style(json!({
                "display": "block", "width": "auto", "height": "10px"
            }))),
            node("body/abs/p1/main/hpbar/bar", Some("body/abs/p1/main/hpbar"), "i", 0, box_style(json!({
                "display": "block", "width": "100%", "height": "100%"
            }))),
        ]
    })).unwrap();
    let abs = run(&req, "body/abs");
    assert!((abs[2] - 280.0).abs() < 0.01, "abs width should be 280 (min-width of .pl), got {}", abs[2]);
    assert!((abs[0] - 20.0).abs() < 0.01, "abs x should be left:20, got {}", abs[0]);
}

#[test]
fn percent_min_width_is_indefinite_in_intrinsic_width() {
    // flex row 子项 min-width:100% 在 intrinsic sizing 阶段按 auto/内容处理，不得按包含块 1000 定值。
    let req: Request = serde_json::from_value(json!({
        "viewport": { "width": 1000.0, "height": 900.0 },
        "nodes": [
            body_node(),
            {
                "path": "body/abs", "parent": "body", "tag": "div", "orderIndex": 0,
                "inline": [{ "type": "element", "path": "body/abs/pct" }],
                "style": box_style(json!({
                    "display": "flex", "flexDirection": "row",
                    "position": "absolute", "left": "10px", "top": "10px",
                    "width": "auto", "height": "auto"
                }))
            },
            {
                "path": "body/abs/pct", "parent": "body/abs", "tag": "div", "orderIndex": 0,
                "text": "x",
                "textMetrics": { "width": 50.0 },
                "style": box_style(json!({
                    "display": "block", "width": "auto", "height": "auto", "minWidth": "100%"
                }))
            }
        ]
    })).unwrap();
    let abs = run(&req, "body/abs");
    assert!((abs[2] - 50.0).abs() < 0.01, "percentage min-width must not inflate intrinsic width; got {}", abs[2]);
}

#[test]
fn absolute_right_anchor_clamps_min_width_before_positioning() {
    // 盒子头 .hud-tr：right:1.2rem + min-width:7rem + width:auto。位置计算必须使用夹取后的宽，
    // 右缘贴 right inset（1000-12），而不是先按未夹取内容宽定位再把盒向右撑出界。
    let req: Request = serde_json::from_value(json!({
        "viewport": { "width": 1000.0, "height": 900.0 },
        "nodes": [
            body_node(),
            {
                "path": "body/tr", "parent": "body", "tag": "div", "orderIndex": 0,
                "text": "1",
                "textMetrics": { "width": 20.0 },
                "style": box_style(json!({
                    "display": "block", "position": "absolute", "right": "12px",
                    "width": "auto", "height": "auto", "minWidth": "100px",
                    "boxSizing": "border-box",
                    "paddingLeft": "10px", "paddingRight": "10px",
                    "borderLeftWidth": "1px", "borderRightWidth": "1px"
                }))
            }
        ]
    })).unwrap();
    let tr = run(&req, "body/tr");
    assert!((tr[2] - 100.0).abs() < 0.01, "border-box width should be min-width 100, got {}", tr[2]);
    assert!((tr[0] - 888.0).abs() < 0.01, "left should be 1000-12-100=888, got {}", tr[0]);
    assert!((tr[0] + tr[2] - 988.0).abs() < 0.01, "right edge should be 1000-12=988, got {}", tr[0] + tr[2]);
}

#[test]
fn absolute_bottom_anchor_clamps_explicit_height_with_min_and_max_height() {
    // bottom 锚点 + 显式高：min-height/max-height 先夹取再回算 top，底边保持在 bottom inset。
    let req: Request = serde_json::from_value(json!({
        "viewport": { "width": 1000.0, "height": 900.0 },
        "nodes": [
            body_node(),
            node("body/minbox", Some("body"), "div", 0, box_style(json!({
                "display": "block", "position": "absolute", "right": "10px", "bottom": "20px",
                "width": "50px", "height": "10px", "minHeight": "50px", "boxSizing": "border-box"
            }))),
            node("body/maxbox", Some("body"), "div", 1, box_style(json!({
                "display": "block", "position": "absolute", "left": "10px", "bottom": "20px",
                "width": "50px", "height": "100px", "maxHeight": "30px", "boxSizing": "border-box"
            }))),
        ]
    })).unwrap();
    let minbox = run(&req, "body/minbox");
    assert!((minbox[3] - 50.0).abs() < 0.01, "min-height should clamp height to 50, got {}", minbox[3]);
    assert!((minbox[1] - 830.0).abs() < 0.01, "minbox top should be 900-20-50=830, got {}", minbox[1]);
    assert!((minbox[1] + minbox[3] - 880.0).abs() < 0.01, "minbox bottom should stay 880, got {}", minbox[1] + minbox[3]);
    let maxbox = run(&req, "body/maxbox");
    assert!((maxbox[3] - 30.0).abs() < 0.01, "max-height should clamp height to 30, got {}", maxbox[3]);
    assert!((maxbox[1] - 850.0).abs() < 0.01, "maxbox top should be 900-20-30=850, got {}", maxbox[1]);
    assert!((maxbox[1] + maxbox[3] - 880.0).abs() < 0.01, "maxbox bottom should stay 880, got {}", maxbox[1] + maxbox[3]);
}

#[test]
fn inline_replaced_percent_width_resolves_against_definite_container() {
    // #162 inline-svg-container-size：容器宽 50px 的无属性 SVG 运行时注入 width:100%，
    // 行内替换元素的实际用宽仍应解析为 50px（按 50x50 排），不能退回 viewBox 64x64。
    let req: Request = serde_json::from_value(json!({
        "viewport": { "width": 800.0, "height": 600.0 },
        "nodes": [
            node("body", None, "body", 0, box_style(json!({
                "display": "block", "width": "800px", "height": "600px"
            }))),
            {
                "path": "body/crown", "parent": "body", "tag": "div", "orderIndex": 0,
                "inline": [{ "type": "element", "path": "body/crown/svg" }],
                "style": box_style(json!({
                    "display": "block", "width": "50px", "height": "auto"
                }))
            },
            {
                "path": "body/crown/svg", "parent": "body/crown", "tag": "svg", "orderIndex": 0,
                "intrinsic": [64.0, 64.0],
                "style": box_style(json!({
                    "display": "inline", "width": "100%", "height": "auto"
                }))
            }
        ]
    })).unwrap();
    let svg = run(&req, "body/crown/svg");
    assert!((svg[2] - 50.0).abs() < 0.01, "inline svg width:100% should resolve to container 50, got {}", svg[2]);
    assert!((svg[3] - 50.0).abs() < 0.01, "inline svg height should keep viewBox ratio 50x50, got {}", svg[3]);
    let crown = run(&req, "body/crown");
    assert!(crown[3] < 60.0, "container should not be inflated to viewBox 64, got h {}", crown[3]);
}

#[test]
fn mixed_percentage_width_is_not_indefinite_in_grid_item() {
    // 混算宽（min(620px, 100%) / calc(100% - 2px)）含确定项，不是纯百分比：
    // max-content 阶段仍按包含宽解析；否则 390 视口 .start-panel 会被按 max-content 撑出视口（PAT-12）。
    let req: Request = serde_json::from_value(json!({
        "viewport": { "width": 390.0, "height": 844.0 },
        "nodes": [
            node("body", None, "body", 0, box_style(json!({
                "display": "block", "width": "390px", "height": "844px", "position": "relative"
            }))),
            node("body/overlay", Some("body"), "div", 0, box_style(json!({
                "display": "grid", "width": "390px", "height": "844px",
                "paddingTop": "14px", "paddingRight": "14px", "paddingBottom": "14px", "paddingLeft": "14px",
                "boxSizing": "border-box", "justifyItems": "center", "alignItems": "center"
            }))),
            node("body/overlay/panel", Some("body/overlay"), "section", 0, box_style(json!({
                "display": "block", "width": "min(620px, 100%)",
                "paddingTop": "24px", "paddingRight": "20px", "paddingBottom": "24px", "paddingLeft": "20px",
                "borderTopWidth": "1px", "borderRightWidth": "1px", "borderBottomWidth": "1px", "borderLeftWidth": "1px",
                "boxSizing": "border-box"
            }))),
            node("body/overlay/panel/inner", Some("body/overlay/panel"), "div", 0, box_style(json!({
                "display": "block", "width": "480px", "height": "100px"
            }))),
        ]
    })).unwrap();
    let panel = run(&req, "body/overlay/panel");
    assert!((panel[2] - 362.0).abs() < 0.01, "min(620px, 100%) panel in 362px grid area should be 362, got {}", panel[2]);
    assert!(panel[2] < 390.0 - 1.0, "panel must not overflow viewport to max-content, got {}", panel[2]);
}
