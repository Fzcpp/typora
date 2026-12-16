use layout_kernel::input::Request;
use serde_json::json;

fn request() -> Request {
    let zero = |side: &str| format!("{side}")
        ;
    let _ = zero;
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
                "path": "body/grid", "parent": "body", "tag": "div", "orderIndex": 0,
                "style": {
                    "display": "grid",
                    "width": "422px", "height": "auto",
                    "gridTemplateColumns": "none", "gridTemplateRows": "none",
                    "rowGap": "10px", "columnGap": "10px",
                    "justifyContent": "normal", "alignContent": "normal", "alignItems": "normal", "justifyItems": "normal",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            },
            {
                "path": "body/grid/row", "parent": "body/grid", "tag": "div", "orderIndex": 0,
                "inline": [
                    { "type": "element", "path": "body/grid/row/a" },
                    { "type": "element", "path": "body/grid/row/b" },
                    { "type": "element", "path": "body/grid/row/c" }
                ],
                "style": {
                    "display": "flex", "flexDirection": "row", "flexWrap": "wrap",
                    "rowGap": "8px", "columnGap": "8px",
                    "boxSizing": "border-box", "width": "auto", "height": "auto",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px",
                    "paddingTop": "0px", "paddingRight": "0px", "paddingBottom": "0px", "paddingLeft": "0px",
                    "borderTopWidth": "0px", "borderRightWidth": "0px", "borderBottomWidth": "0px", "borderLeftWidth": "0px"
                }
            },
            {
                "path": "body/grid/row/a", "parent": "body/grid/row", "tag": "div", "orderIndex": 0,
                "style": {
                    "display": "block", "boxSizing": "border-box", "width": "90px", "height": "auto",
                    "flexGrow": "1", "flexShrink": "1", "flexBasis": "130px", "minHeight": "52px",
                    "paddingTop": "0px", "paddingRight": "10px", "paddingBottom": "0px", "paddingLeft": "10px",
                    "borderTopWidth": "3px", "borderRightWidth": "3px", "borderBottomWidth": "3px", "borderLeftWidth": "3px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px"
                }
            },
            {
                "path": "body/grid/row/b", "parent": "body/grid/row", "tag": "div", "orderIndex": 1,
                "style": {
                    "display": "block", "boxSizing": "border-box", "width": "90px", "height": "auto",
                    "flexGrow": "1", "flexShrink": "1", "flexBasis": "130px", "minHeight": "52px",
                    "paddingTop": "0px", "paddingRight": "10px", "paddingBottom": "0px", "paddingLeft": "10px",
                    "borderTopWidth": "3px", "borderRightWidth": "3px", "borderBottomWidth": "3px", "borderLeftWidth": "3px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px"
                }
            },
            {
                "path": "body/grid/row/c", "parent": "body/grid/row", "tag": "div", "orderIndex": 2,
                "style": {
                    "display": "block", "boxSizing": "border-box", "width": "90px", "height": "auto",
                    "flexGrow": "1", "flexShrink": "1", "flexBasis": "130px", "minHeight": "52px",
                    "paddingTop": "0px", "paddingRight": "10px", "paddingBottom": "0px", "paddingLeft": "10px",
                    "borderTopWidth": "3px", "borderRightWidth": "3px", "borderBottomWidth": "3px", "borderLeftWidth": "3px",
                    "marginTop": "0px", "marginRight": "0px", "marginBottom": "0px", "marginLeft": "0px"
                }
            }
        ]
    })).unwrap()
}

#[test]
fn grid_auto_column_stretches_before_auto_row_height_is_measured() {
    let response = layout_kernel::layout::run(&request());
    let row = response.nodes.iter().find(|n| n.path == "body/grid/row").expect("row box");
    // 单 auto 列最终宽 422；3 个 flex-basis 130 + 2×8 gap = 406 应排成一行、行高 52。
    // 旧实现按 max-content 窄列（约 94/287）先量行高，会在列拉伸后留下 112/172 的幻影行高。
    assert!((row.rect[3] - 52.0).abs() < 0.01, "grid row height expected 52, got {}", row.rect[3]);
    assert!((row.rect[2] - 422.0).abs() < 0.01, "row width expected 422, got {}", row.rect[2]);
    for (path, index) in [("body/grid/row/a", 0), ("body/grid/row/b", 1), ("body/grid/row/c", 2)] {
        let cell = response.nodes.iter().find(|n| n.path == path).expect("cell box");
        assert!((cell.rect[1] - row.rect[1]).abs() < 0.01, "cell {index} should stay on row 0: y={} rowY={}", cell.rect[1], row.rect[1]);
        assert!(cell.rect[2] > 130.0, "cell {index} should grow past basis, got {}", cell.rect[2]);
    }
}
