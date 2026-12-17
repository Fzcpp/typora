use layout_kernel::input::{Request, Response};
use serde_json::{json, Value};

fn base_style(extra: Value) -> Value {
    let mut style = json!({
        "display": "block",
        "position": "static",
        "boxSizing": "content-box",
        "overflow": "visible",
        "visibility": "visible",
        "opacity": "1",
        "width": "auto",
        "height": "auto",
        "minWidth": "auto",
        "maxWidth": "none",
        "minHeight": "auto",
        "maxHeight": "none",
        "marginTop": "0px",
        "marginRight": "0px",
        "marginBottom": "0px",
        "marginLeft": "0px",
        "paddingTop": "0px",
        "paddingRight": "0px",
        "paddingBottom": "0px",
        "paddingLeft": "0px",
        "borderTopWidth": "0px",
        "borderRightWidth": "0px",
        "borderBottomWidth": "0px",
        "borderLeftWidth": "0px",
        "flexDirection": "row",
        "flexWrap": "nowrap",
        "alignItems": "normal",
        "alignSelf": "auto",
        "justifyContent": "normal",
        "flexGrow": "0",
        "flexShrink": "1",
        "flexBasis": "auto",
        "fontSize": "16px",
        "lineHeight": "normal",
        "whiteSpace": "normal",
    });
    for (key, value) in extra.as_object().expect("style object") {
        style[key] = value.clone();
    }
    style
}

fn node(path: &str, parent: Option<&str>, tag: &str, order: usize, style: Value) -> Value {
    let mut value = json!({
        "path": path,
        "tag": tag,
        "style": style,
        "orderIndex": order,
    });
    if let Some(parent) = parent { value["parent"] = json!(parent); }
    value
}

fn body_node() -> Value {
    node("body", None, "body", 0, base_style(json!({
        "display": "block",
        "width": "400px",
        "height": "300px",
    })))
}

fn run(nodes: Vec<Value>) -> Response {
    let mut all = vec![body_node()];
    all.extend(nodes);
    let request: Request = serde_json::from_value(json!({
        "viewport": { "width": 400.0, "height": 300.0 },
        "nodes": all,
    })).unwrap();
    layout_kernel::layout::run(&request)
}

fn rect(response: &Response, path: &str) -> [f32; 4] {
    response.nodes.iter().find(|n| n.path == path).expect("box").rect
}

fn lines(response: &Response, path: &str) -> Vec<(usize, usize, f32, f32, f32)> {
    response.nodes.iter().find(|n| n.path == path).expect("box").lines.iter()
        .map(|line| (line.start, line.end, line.x, line.width, line.baseline))
        .collect()
}

fn close(actual: f32, expected: f32, label: &str) {
    assert!((actual - expected).abs() < 0.08, "{}: expected {}, got {}", label, expected, actual);
}

fn anon_text_entry(text: &str, char_width: f32, line_height: f32) -> Value {
    let count = text.chars().count();
    let advances: Vec<f32> = (0..count).map(|_| char_width).collect();
    let width = char_width * count as f32;
    json!({
        "type": "text",
        "width": width,
        "ascent": line_height * 0.8,
        "descent": line_height * 0.2,
        "normalLineHeight": line_height,
        "trimWidth": width,
        "strutAscent": line_height * 0.8,
        "text": text,
        "textOffset": 0,
        "advances": advances,
        "lineAscent": line_height * 0.8,
        "lineBoxHeight": line_height,
        "naturalLineHeight": line_height,
    })
}

#[test]
fn column_auto_min_keeps_auto_height_header_and_footer() {
    // 列向 flex 定高：header/footer 高度 auto，body flex:0 1 auto + min-height:0 + overflow:auto。
    // header/footer 自动最小主轴尺寸 = 内容高，不能参与收缩；负空间全部由 body 吸收。
    let mut container = node("body/sheet", Some("body"), "div", 0, base_style(json!({
        "display": "flex",
        "flexDirection": "column",
        "flexWrap": "nowrap",
        "width": "200px",
        "height": "200px",
    })));
    container["inline"] = json!([
        { "type": "element", "path": "body/sheet/head" },
        { "type": "element", "path": "body/sheet/body" },
        { "type": "element", "path": "body/sheet/foot" },
    ]);
    let response = run(vec![
        container,
        node("body/sheet/head", Some("body/sheet"), "header", 0, base_style(json!({
            "display": "block",
        }))),
        node("body/sheet/head/inner", Some("body/sheet/head"), "div", 0, base_style(json!({
            "display": "block", "width": "10px", "height": "50px",
        }))),
        node("body/sheet/body", Some("body/sheet"), "div", 1, base_style(json!({
            "display": "block",
            "flexGrow": "0",
            "flexShrink": "1",
            "flexBasis": "auto",
            "minHeight": "0px",
            "overflow": "auto",
            "paddingTop": "5px",
            "paddingBottom": "5px",
        }))),
        node("body/sheet/body/tall", Some("body/sheet/body"), "div", 0, base_style(json!({
            "display": "block", "width": "10px", "height": "300px",
        }))),
        node("body/sheet/foot", Some("body/sheet"), "footer", 2, base_style(json!({
            "display": "block",
        }))),
        node("body/sheet/foot/inner", Some("body/sheet/foot"), "div", 0, base_style(json!({
            "display": "block", "width": "10px", "height": "30px",
        }))),
    ]);
    let head = rect(&response, "body/sheet/head");
    let sheet_body = rect(&response, "body/sheet/body");
    let foot = rect(&response, "body/sheet/foot");
    close(head[3], 50.0, "header keeps content min height");
    close(foot[3], 30.0, "footer keeps content min height");
    // body 内容高 110 + 上下 padding 10 = border-box 120。
    close(sheet_body[3], 120.0, "body absorbs remaining height");
    close(head[1] + head[3], sheet_body[1], "body follows header");
    close(sheet_body[1] + sheet_body[3], foot[1], "footer follows body");
}

#[test]
fn column_auto_min_explicit_height_is_clamped_to_content_min() {
    // 显式 height 100、内容高 20：auto_min = min(specified 100, content 20) = 20。
    // 定高 60 时能缩到 60；定高 10 时冻结在内容最小 20（允许溢出）。
    fn case(container_height: &str) -> Response {
        let mut container = node("body/col", Some("body"), "div", 0, base_style(json!({
            "display": "flex",
            "flexDirection": "column",
            "flexWrap": "nowrap",
            "width": "100px",
            "height": container_height,
        })));
        container["inline"] = json!([{ "type": "element", "path": "body/col/item" }]);
        run(vec![
            container,
            node("body/col/item", Some("body/col"), "div", 0, base_style(json!({
                "display": "block", "height": "100px",
            }))),
            node("body/col/item/content", Some("body/col/item"), "div", 0, base_style(json!({
                "display": "block", "width": "10px", "height": "20px",
            }))),
        ])
    }
    let shrink_to_fit = case("60px");
    close(rect(&shrink_to_fit, "body/col/item")[3], 60.0, "explicit height shrinks to container");
    let freeze_at_content = case("10px");
    close(rect(&freeze_at_content, "body/col/item")[3], 20.0, "explicit height freezes at content min");
}

#[test]
fn anonymous_text_item_shrinks_wraps_and_respects_min_content() {
    // 行向 flex 容器宽 60，匿名文本 4 个 CJK 字各 20 宽（trim 80）：收缩到 60 后折成 3+1 两行。
    fn case(width: &str) -> Response {
        let text = "快速开始";
        let mut container = node("body/row", Some("body"), "div", 0, base_style(json!({
            "display": "flex",
            "flexDirection": "row",
            "flexWrap": "nowrap",
            "alignItems": "center",
            "width": width,
            "height": "auto",
            "fontSize": "16px",
            "lineHeight": "20px",
            "whiteSpace": "normal",
        })));
        container["text"] = json!(text);
        container["inline"] = json!([anon_text_entry(text, 20.0, 20.0)]);
        run(vec![container])
    }
    let wrapped = case("60px");
    let row = rect(&wrapped, "body/row");
    close(row[2], 60.0, "row width");
    close(row[3], 40.0, "anonymous item wrapped height = 2 lines");
    let row_lines = lines(&wrapped, "body/row");
    assert_eq!(row_lines.len(), 2, "expected 2 wrapped line boxes, got {:?}", row_lines);
    assert_eq!((row_lines[0].0, row_lines[0].1), (0, 3), "line1 3 chars");
    assert_eq!((row_lines[1].0, row_lines[1].1), (3, 4), "line2 last char");
    close(row_lines[0].2, 0.0, "line1 x");
    close(row_lines[0].3, 60.0, "line1 width");
    close(row_lines[1].2, 0.0, "line2 x");
    close(row_lines[1].3, 20.0, "line2 width");
    close(row_lines[0].4, 16.0, "line1 baseline");
    close(row_lines[1].4, 36.0, "line2 baseline");

    // 容器宽 10：匿名 item 冻结在 min-content（单字 20），4 字各占一行，不塌成 0。
    let clamped = case("10px");
    let clamped_row = rect(&clamped, "body/row");
    close(clamped_row[2], 10.0, "narrow row width");
    close(clamped_row[3], 80.0, "min-content floor keeps 4 lines");
    let clamped_lines = lines(&clamped, "body/row");
    assert_eq!(clamped_lines.len(), 4, "expected 4 single-char lines, got {:?}", clamped_lines);
    for (index, line) in clamped_lines.iter().enumerate() {
        assert_eq!((line.0, line.1), (index, index + 1), "char range line {}", index);
        close(line.3, 20.0, "min-content line width");
    }
}

#[test]
fn grow_item_uses_flex_base_for_free_space_before_auto_min_clamp() {
    // flex:1 1 0% 的两项（box-sizing:border-box + 不同 padding）：
    // 自由空间按内容基宽 0 分配，各得 (200-10-20-40)/2 = 65 内容宽；
    // 外宽 = 内容宽 + 各自 padding = 85 / 105（min-content 只有 20，不参与基宽）。
    let mut container = node("body/row", Some("body"), "div", 0, base_style(json!({
        "display": "flex",
        "flexDirection": "row",
        "flexWrap": "nowrap",
        "width": "200px",
        "height": "40px",
        "columnGap": "10px",
    })));
    container["inline"] = json!([
        { "type": "element", "path": "body/row/a" },
        { "type": "element", "path": "body/row/b" },
    ]);
    let response = run(vec![
        container,
        node("body/row/a", Some("body/row"), "button", 0, base_style(json!({
            "display": "inline-flex",
            "boxSizing": "border-box",
            "paddingLeft": "10px",
            "paddingRight": "10px",
            "flexGrow": "1",
            "flexShrink": "1",
            "flexBasis": "0%",
            "whiteSpace": "nowrap",
            "lineHeight": "20px",
        }))),
        {
            let mut text = node("body/row/a/text", Some("body/row/a"), "span", 0, base_style(json!({
                "display": "inline",
            })));
            text["text"] = json!("AAAA");
            text["inline"] = json!([{
                "type": "text", "width": 40.0, "trimWidth": 40.0,
                "text": "AAAA", "textOffset": 0, "advances": [10.0, 10.0, 10.0, 10.0],
                "lineAscent": 16.0, "lineBoxHeight": 20.0, "normalLineHeight": 20.0,
                "strutAscent": 16.0, "ascent": 16.0, "descent": 4.0
            }]);
            text
        },
        node("body/row/b", Some("body/row"), "button", 1, base_style(json!({
            "display": "inline-flex",
            "boxSizing": "border-box",
            "paddingLeft": "20px",
            "paddingRight": "20px",
            "flexGrow": "1",
            "flexShrink": "1",
            "flexBasis": "0%",
            "whiteSpace": "nowrap",
            "lineHeight": "20px",
        }))),
        {
            let mut text = node("body/row/b/text", Some("body/row/b"), "span", 0, base_style(json!({
                "display": "inline",
            })));
            text["text"] = json!("BBBB");
            text["inline"] = json!([{
                "type": "text", "width": 40.0, "trimWidth": 40.0,
                "text": "BBBB", "textOffset": 0, "advances": [10.0, 10.0, 10.0, 10.0],
                "lineAscent": 16.0, "lineBoxHeight": 20.0, "normalLineHeight": 20.0,
                "strutAscent": 16.0, "ascent": 16.0, "descent": 4.0
            }]);
            text
        },
    ]);
    let a = rect(&response, "body/row/a");
    let b = rect(&response, "body/row/b");
    close(a[2], 85.0, "a border-box width = 65 content + 20 padding");
    close(b[2], 105.0, "b border-box width = 65 content + 40 padding");
    close(a[0] + a[2] + 10.0, b[0], "gap between grown items");
}

fn text_metrics_json(width: f32, line_height: f32) -> Value {
    json!({
        "width": width,
        "ascent": line_height * 0.8,
        "descent": line_height * 0.2,
        "normalLineHeight": line_height,
        "strutAscent": line_height * 0.8,
        "trimWidth": width,
        "lineAscent": line_height * 0.8,
        "lineBoxHeight": line_height,
    })
}

fn font_metrics_json(line_height: f32) -> Value {
    json!({
        "ascent": line_height * 0.8,
        "descent": line_height * 0.2,
        "strutAscent": line_height * 0.8,
        "normalLineHeight": line_height,
        "lineAscent": line_height * 0.8,
        "lineBoxHeight": line_height,
    })
}

#[test]
fn block_container_own_text_and_block_child_create_anonymous_block() {
    // .meta span 结构：块容器自身文本 "击杀 " + 块级子盒 b。
    // 自身文本先形成匿名块（一行 20px），b 作为块级子盒排在其下（17px）。
    let mut span = node("body/meta/span", Some("body/meta"), "span", 0, base_style(json!({
        "display": "block",
        "width": "40px",
        "height": "auto",
        "fontSize": "16px",
        "lineHeight": "20px",
        "whiteSpace": "normal",
    })));
    span["text"] = json!("快速 ");
    span["inline"] = json!([
        {
            "type": "text",
            "width": 45.0,
            "trimWidth": 40.0,
            "ascent": 16.0,
            "descent": 4.0,
            "normalLineHeight": 20.0,
            "naturalLineHeight": 20.0,
            "strutAscent": 16.0,
            "lineAscent": 16.0,
            "lineBoxHeight": 20.0,
            "text": "快速 ",
            "textOffset": 0,
            "advances": [20.0, 20.0, 5.0],
        },
        { "type": "element", "path": "body/meta/span/b" },
    ]);
    span["textMetrics"] = json!({
        "width": 45.0, "trimWidth": 40.0, "ascent": 16.0, "descent": 4.0,
        "normalLineHeight": 20.0, "strutAscent": 16.0, "lineAscent": 16.0, "lineBoxHeight": 20.0,
    });
    span["fontMetrics"] = font_metrics_json(20.0);
    let response = run(vec![
        node("body/meta", Some("body"), "div", 0, base_style(json!({
            "display": "flex",
            "flexDirection": "row",
            "flexWrap": "nowrap",
            "width": "100px",
            "height": "auto",
        }))),
        span,
        {
            let mut b = node("body/meta/span/b", Some("body/meta/span"), "b", 0, base_style(json!({
                "display": "block",
                "width": "auto",
                "height": "auto",
                "fontSize": "12px",
                "lineHeight": "17px",
                "whiteSpace": "nowrap",
            })));
            b["text"] = json!("0");
            b["inline"] = json!([{
                "type": "text", "width": 8.0, "trimWidth": 8.0,
                "text": "0", "textOffset": 0, "advances": [8.0],
                "ascent": 9.6, "descent": 2.4, "normalLineHeight": 17.0, "naturalLineHeight": 17.0,
                "strutAscent": 9.6, "lineAscent": 13.6, "lineBoxHeight": 17.0
            }]);
            b["textMetrics"] = text_metrics_json(8.0, 17.0);
            b["fontMetrics"] = font_metrics_json(17.0);
            b
        },
    ]);
    let span_rect = rect(&response, "body/meta/span");
    let b_rect = rect(&response, "body/meta/span/b");
    close(span_rect[3], 37.0, "span height = anonymous text line 20 + b block 17");
    close(b_rect[1], span_rect[1] + 20.0, "b sits below the anonymous text block");
    close(b_rect[3], 17.0, "b block height");
    let span_lines = lines(&response, "body/meta/span");
    assert_eq!(span_lines.len(), 1, "own text laid out as one anonymous line: {:?}", span_lines);
    assert_eq!((span_lines[0].0, span_lines[0].1), (0, 2), "trailing space trimmed from line range");
    close(span_lines[0].3, 40.0, "anonymous line width");
    close(span_lines[0].4, 16.0, "anonymous line baseline");
}

#[test]
fn mixed_block_container_max_content_uses_trimmed_text_run_width() {
    // 两个混排块容器作 flex 行项：max-content = max(自身文本 trim 宽 33.12, 块级子盒宽)。
    // span1 子盒窄 -> 33.12；span2 子盒 37.56 -> 37.56。
    fn make_span(path: &str, order: usize, b_width: f32) -> Vec<Value> {
        let mut span = node(path, Some("body/meta"), "span", order, base_style(json!({
            "display": "block",
            "width": "auto",
            "height": "auto",
            "fontSize": "16px",
            "lineHeight": "20px",
            "whiteSpace": "normal",
        })));
        span["text"] = json!("击杀 ");
        span["inline"] = json!([
            {
                "type": "text", "width": 37.32, "trimWidth": 33.12,
                "ascent": 16.0, "descent": 4.0, "normalLineHeight": 20.0, "naturalLineHeight": 20.0,
                "strutAscent": 16.0, "lineAscent": 16.0, "lineBoxHeight": 20.0,
                "text": "击杀 ", "textOffset": 0, "advances": [16.56, 16.56, 4.2]
            },
            { "type": "element", "path": format!("{path}/b") },
        ]);
        span["textMetrics"] = json!({
            "width": 37.32, "trimWidth": 33.12, "ascent": 16.0, "descent": 4.0,
            "normalLineHeight": 20.0, "strutAscent": 16.0, "lineAscent": 16.0, "lineBoxHeight": 20.0,
        });
        span["fontMetrics"] = font_metrics_json(20.0);
        let mut b = node(&format!("{path}/b"), Some(path), "b", 0, base_style(json!({
            "display": "block",
            "width": "auto",
            "height": "auto",
            "fontSize": "12px",
            "lineHeight": "17px",
            "whiteSpace": "nowrap",
        })));
        b["text"] = json!("00:00");
        b["inline"] = json!([{
            "type": "text", "width": b_width, "trimWidth": b_width,
            "text": "00:00", "textOffset": 0, "advances": (0..5).map(|_| b_width / 5.0).collect::<Vec<_>>(),
            "ascent": 9.6, "descent": 2.4, "normalLineHeight": 17.0, "naturalLineHeight": 17.0,
            "strutAscent": 9.6, "lineAscent": 13.6, "lineBoxHeight": 17.0
        }]);
        b["textMetrics"] = text_metrics_json(b_width, 17.0);
        b["fontMetrics"] = font_metrics_json(17.0);
        vec![span, b]
    }
    let mut meta = node("body/meta", Some("body"), "div", 0, base_style(json!({
        "display": "flex",
        "flexDirection": "row",
        "flexWrap": "nowrap",
        "columnGap": "10px",
        "width": "130px",
        "height": "auto",
    })));
    meta["inline"] = json!([
        { "type": "element", "path": "body/meta/span1" },
        { "type": "element", "path": "body/meta/span2" },
    ]);
    let mut nodes = vec![meta];
    nodes.extend(make_span("body/meta/span1", 0, 8.0));
    nodes.extend(make_span("body/meta/span2", 1, 37.56));
    let response = run(nodes);
    let span1 = rect(&response, "body/meta/span1");
    let span2 = rect(&response, "body/meta/span2");
    close(span1[2], 33.12, "span1 max-content uses trimmed own text width");
    close(span2[2], 37.56, "span2 max-content takes wider block child");
    close(span1[3], 37.0, "span1 height = text line + b block");
    close(span2[3], 37.0, "span2 height = text line + b block");
    close(span1[0] + span1[2] + 10.0, span2[0], "gap between spans");
}

#[test]
fn block_container_own_text_fallback_without_inline_entries() {
    // 合成请求没有 inline 文本条目时，仍用 textMetrics 退路排自身文本（匿名块）。
    let mut container = node("body/card", Some("body"), "div", 0, base_style(json!({
        "display": "block",
        "width": "100px",
        "height": "auto",
        "fontSize": "16px",
        "lineHeight": "20px",
    })));
    container["text"] = json!("标题");
    container["textMetrics"] = text_metrics_json(32.0, 20.0);
    container["fontMetrics"] = font_metrics_json(20.0);
    let response = run(vec![
        container,
        node("body/card/child", Some("body/card"), "div", 0, base_style(json!({
            "display": "block", "height": "10px", "width": "20px",
        }))),
    ]);
    let card = rect(&response, "body/card");
    let child = rect(&response, "body/card/child");
    close(card[3], 30.0, "fallback own text line 20 + child 10");
    close(child[1], card[1] + 20.0, "child follows own-text anonymous block");
}
