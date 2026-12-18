//! B18 Step2b L2b S1：字体签名规范化跨语言向量测试。
//! 与 JS test/font-signature.test.mjs 共用 test/font-signature-vectors.json，
//! 逐向量断言 CompiledStyle 的规范 key 字节与 JS FontSignature.key 完全一致。

use layout_kernel::layout::{font_metrics_id_of_key, font_metrics_id_of_style_json, font_signature_key_of_style_json};
use layout_kernel::style;
use layout_kernel::v2::{self, STYLE_ALL, STYLE_FONT, STYLE_TEXT};
use serde_json::Value;

const VECTORS_JSON: &str = include_str!("../../test/font-signature-vectors.json");

#[test]
fn font_signature_vectors_match_js_key_bytes() {
    let doc: Value = serde_json::from_str(VECTORS_JSON).expect("vectors json");
    assert_eq!(doc["schema"], 1);
    assert_eq!(doc["version"], "L2FS1");
    let vectors = doc["vectors"].as_array().expect("vectors array");
    assert!(vectors.len() >= 40, "expected >=40 vectors, got {}", vectors.len());
    let mut names = std::collections::HashSet::new();
    for vector in vectors {
        let name = vector["name"].as_str().expect("vector name");
        assert!(names.insert(name.to_string()), "duplicate vector name: {}", name);
        let style_json = serde_json::to_string(&vector["style"]).expect("style json");
        let bytes = font_signature_key_of_style_json(&style_json)
            .unwrap_or_else(|| panic!("debug key failed for {}", name));
        let expected = vector["key"].as_str().expect("vector key").as_bytes();
        assert_eq!(
            String::from_utf8_lossy(&bytes),
            String::from_utf8_lossy(expected),
            "font signature key mismatch for vector {}",
            name
        );
        assert_eq!(bytes, expected, "raw key bytes mismatch for vector {}", name);
        assert!(!bytes.contains(&b'|'), "canonical key must not use pipe concat ({})", name);
        let expected_hash = vector["hash32"].as_u64().expect("vector hash32") as u32;
        assert_eq!(font_metrics_id_of_key(&bytes), expected_hash, "font_metrics_id mismatch for vector {}", name);
        assert_eq!(
            font_metrics_id_of_style_json(&style_json),
            Some(expected_hash),
            "compiled style font_metrics_id mismatch for vector {}",
            name
        );
    }
    assert_eq!(font_metrics_id_of_key(&[]), 0, "empty canonical key hash reserved as 0");
}

#[test]
fn font_signature_equivalence_groups_share_key_bytes() {
    let doc: Value = serde_json::from_str(VECTORS_JSON).expect("vectors json");
    let vectors = doc["vectors"].as_array().expect("vectors array");
    let key_of = |name: &str| -> Vec<u8> {
        let vector = vectors.iter().find(|item| item["name"] == name)
            .unwrap_or_else(|| panic!("missing vector {}", name));
        let style_json = serde_json::to_string(&vector["style"]).expect("style json");
        font_signature_key_of_style_json(&style_json).expect("debug key")
    };
    assert_eq!(key_of("float-noise-a"), key_of("float-noise-b"));
    assert_eq!(key_of("letter-spacing-noise"), key_of("letter-spacing-clean"));
    assert_eq!(key_of("defaults-empty"), key_of("weight-normal"));
    assert_eq!(key_of("defaults-empty"), key_of("spacing-normal"));
    assert_eq!(key_of("defaults-empty"), key_of("spacing-zero-px"));
    assert_eq!(key_of("defaults-empty"), key_of("extra-defaults-omitted"));
    assert_ne!(key_of("float-noise-a"), key_of("size-rem-unresolved"));
    assert_ne!(key_of("weight-bold"), key_of("weight-unresolved"));
    assert_ne!(key_of("variant-tabular"), key_of("variant-unknown"));
    assert_ne!(key_of("features-order-dupe"), key_of("features-unparsed"));
}

#[test]
fn font_field_changed_mask_is_font_and_preserves_10_bit_policy() {
    let base = serde_json::json!({
        "display": "block",
        "width": "100px",
        "fontFamily": "sans-serif",
        "fontSize": "12px",
        "fontWeight": "400",
        "fontStyle": "normal",
        "fontStretch": "normal",
        "letterSpacing": "0px",
        "wordSpacing": "0px",
        "textTransform": "none",
        "direction": "ltr",
        "fontVariantNumeric": "normal",
        "fontFeatureSettings": "normal",
        "fontKerning": "auto"
    });
    let changed = [
        ("fontFamily", serde_json::json!("serif")),
        ("fontSize", serde_json::json!("14px")),
        ("fontWeight", serde_json::json!("700")),
        ("fontStyle", serde_json::json!("italic")),
        ("fontStretch", serde_json::json!("condensed")),
        ("letterSpacing", serde_json::json!("1px")),
        ("wordSpacing", serde_json::json!("2px")),
        ("textTransform", serde_json::json!("uppercase")),
        ("direction", serde_json::json!("rtl")),
        ("fontVariantNumeric", serde_json::json!("tabular-nums")),
        ("fontFeatureSettings", serde_json::json!("\"tnum\" 1")),
        ("fontKerning", serde_json::json!("none")),
    ];
    for (key, value) in changed {
        let mut next = base.clone();
        next[key] = value;
        assert_eq!(v2::style_changed_mask(&base, &next), STYLE_FONT, "v2 style_changed_mask {}", key);
        let mask = style::key_mask(key).expect("known key");
        assert_eq!(mask, style::MASK_FONT, "v1 key_mask {}", key);
    }
    for (key, expected) in [("whiteSpace", STYLE_TEXT), ("textAlign", STYLE_TEXT), ("textIndent", STYLE_TEXT)] {
        assert_eq!(style::key_mask(key), Some(expected), "text key {}", key);
    }
    let mut text_changed = base.clone();
    text_changed["textAlign"] = serde_json::json!("center");
    assert_eq!(v2::style_changed_mask(&base, &text_changed), STYLE_TEXT);
    let mut unknown = base.clone();
    unknown["someFutureFontKey"] = serde_json::json!("x");
    assert_eq!(v2::style_changed_mask(&base, &unknown), STYLE_ALL);
    assert_eq!(style::key_mask("someFutureFontKey"), None);
    let mut fm = base.clone();
    fm["font_metrics_id"] = serde_json::json!(123u32);
    assert_eq!(v2::style_changed_mask(&base, &fm), STYLE_FONT, "font_metrics_id 变化按 STYLE_FONT");
    assert_eq!(style::key_mask("font_metrics_id"), Some(style::MASK_FONT));
    assert_eq!(STYLE_ALL, 0x03FF);
    assert_eq!(STYLE_ALL & !0x03FF, 0);
    assert_eq!(font_signature_key_of_style_json("not json"), None);
}
