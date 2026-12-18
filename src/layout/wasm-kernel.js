/**
 * B18 Step2a：wasm 布局内核的唯一 ABI 边界（v1 JSON 回退 + v2 LK2/LKO2 二进制帧）。
 *
 * 过渡开关（§11.2 I11）：
 *   - 默认 v1：__typoraKernelV2 未置 true 时全部走旧 JSON ABI（layout_len/layout_delta_len），行为与主线一致。
 *   - A2 臂：globalThis.__typoraKernelV2 === true 且 api.kernel_step 存在时走 v2 二进制帧。
 *   - 回退优先级：globalThis.__typoraDisableKernelV2 === true 强制 v1（高于 __typoraKernelV2）。
 *   - 测试/工具显式 opt-in：createWasmKernel(api, { forceV2: true }) 实例级强制 v2 二进制帧（不读写上述全局开关）。
 *   - 状态 1(resync_needed)/2(protocol_error) 或输出不合法：同 tree_key/NodeId 自动发一次 Full 帧自愈；
 *     再次失败且 v1 可用则回退 v1 并记录（每实例经 console.warn 一次）。
 *
 * 探针（默认关，开启时每帧 O(1) 自增，目标开销 <2%）：
 *   globalThis.__typoraKernelV2Probe = true 或 {frames,full,delta,resync,protocol_error}
 *   frames=发出的 LK2 帧数（含重试 Full）；full/delta=按输入帧 kind 计数；
 *   resync=因错误/自愈/不支持增量触发的 Full 自愈次数；protocol_error=收到 status=2 或输出畸形次数。
 *
 * LK2 wire（小端，varint=无符号 LEB128，f32=IEEE-754 bits，str=varint 长+UTF-8，opt=u8 0/1+值）：
 *   Header: "LK2\0"(4) | version u16=2 | kind u8(0 Full,1 Delta) | flags u8 | frame_id u32 |
 *           viewport w,h,dpr f32 | tree_key str
 *   Full: root_count,root_ids[]; style_count,(style_id,StyleRecord)...;
 *         text_count,(text_id,TextBundle)...; node_count,NodeRecord...
 *   TextBundle 末尾含 bundle-level metrics_rev:u32（Step2c；空/无 metrics bundle 也写）。
 *   Delta: ops_count,op...; ops:
 *     0x01 SetViewport(w,h,dpr); 0x02 InsertNode(NodeRecord); 0x03 RemoveSubtree(node_id);
 *     0x04 MoveNode(node_id,new_parent,new_order); 0x05 SetStyle(node_id,style_id);
 *     0x06 SetText(node_id,text_ref); 0x07 SetChildrenOrder(parent_id,count,ids[]);
 *     0x08 Invalidate(kind,has_node,[node_id]); 0x09 UpsertStyle(style_id,StyleRecord);
 *     0x0A UpsertText(text_id,TextBundle); 0x0B Reset（仅可为唯一 op）
 * LKO2 wire：见 layout-kernel/src/v2.rs 顶部注释；Step2a 输出固定 full_snapshot。
 * Step2c C6：帧 flags bit2(0x04)=typed CompiledStyle；默认发 typed（含 font_metrics_id FNV-1a32），
 * __typoraDisableTypedCompiledStyle=true 回退 key/value StyleRecord；同一帧不混用两种格式。
 */
import { fontSignatureOf } from "../text/font-signature.js";

const ROOT_SENTINEL = 0xFFFFFFFF;
const MAX_NODE_ID = 0xFFFFFFFE;
const LK2_MAGIC = [0x4c, 0x4b, 0x32, 0x00];
const LKO2_MAGIC = [0x4c, 0x4b, 0x4f, 0x32];
const LK2_VERSION = 2;
const OP_SET_VIEWPORT = 0x01;
const OP_INSERT_NODE = 0x02;
const OP_REMOVE_SUBTREE = 0x03;
const OP_MOVE_NODE = 0x04;
const OP_SET_STYLE = 0x05;
const OP_SET_TEXT = 0x06;
const OP_SET_CHILDREN_ORDER = 0x07;
const OP_INVALIDATE = 0x08;
const OP_UPSERT_STYLE = 0x09;
const OP_UPSERT_TEXT = 0x0A;
const OP_RESET = 0x0B;
const FRAME_WARM_TEMPLATE = 0x01;
const FRAME_DISABLE_TEMPLATE = 0x02;
const FRAME_TYPED_STYLE = 0x04;
export const STYLE_SCHEMA_REV = 2;
const STYLE_TYPED_MARKER = 0xFF;
export const STYLE_FIELD_KEYS = Object.freeze(["display","position","boxSizing","width","height","minWidth","minHeight","maxWidth","maxHeight","marginTop","marginRight","marginBottom","marginLeft","paddingTop","paddingRight","paddingBottom","paddingLeft","borderTopWidth","borderRightWidth","borderBottomWidth","borderLeftWidth","top","right","bottom","left","float","clear","overflow","overflowX","flexDirection","flexWrap","flexGrow","flexShrink","flexBasis","justifyContent","justifyItems","alignItems","alignSelf","alignContent","justifySelf","order","rowGap","columnGap","gap","columnCount","columnWidth","columnFill","columns","gridTemplateColumns","gridTemplateRows","gridTemplateAreas","gridAutoFlow","gridAutoColumns","gridAutoRows","gridColumnStart","gridColumnEnd","gridRowStart","gridRowEnd","gridArea","gridColumn","gridRow","tableLayout","borderCollapse","borderSpacing","captionSide","containerType","containerName","aspectRatio","webkitLineClamp","fontSize","lineHeight","letterSpacing","wordSpacing","textTransform","textAlign","textIndent","whiteSpace","direction","fontFamily","fontWeight","fontStyle","fontStretch","fontVariantNumeric","fontFeatureSettings","fontKerning","verticalAlign","chWidth","opacity","visibility","zIndex"]);
const STYLE_FIELD_INDEX = new Map(STYLE_FIELD_KEYS.map((key, index) => [key, index]));
export function isTypedCompiledStyleEnabled() {
  return globalThis.__typoraDisableTypedCompiledStyle !== true;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const textDecoderFatal = new TextDecoder("utf-8", { fatal: true });
const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
const f64Scratch = new Float64Array(1);
const f64Bytes = new Uint8Array(f64Scratch.buffer);
const f32Bytes = new Uint8Array(f32Scratch.buffer);

function now() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

export function isKernelV2Enabled(scope = globalThis) {
  if (scope.__typoraDisableKernelV2 === true) return false;
  return scope.__typoraKernelV2 === true;
}

function probeForBump() {
  if (typeof globalThis === "undefined") return null;
  let probe = globalThis.__typoraKernelV2Probe;
  if (!probe) return null;
  if (probe === true) {
    probe = { frames: 0, full: 0, delta: 0, resync: 0, protocol_error: 0, sigVisits: 0, fallbackCount: 0, decodeErrors: 0 };
    globalThis.__typoraKernelV2Probe = probe;
    return probe;
  }
  if (typeof probe === "object") {
    if (!("frames" in probe) && !("full" in probe) && !("delta" in probe) && !("resync" in probe) && !("protocol_error" in probe)) {
      probe.frames = 0;
      probe.full = 0;
      probe.delta = 0;
      probe.resync = 0;
      probe.protocol_error = 0;
    }
    if (!("sigVisits" in probe)) probe.sigVisits = 0;
    if (!("fallbackCount" in probe)) probe.fallbackCount = 0;
    if (!("decodeErrors" in probe)) probe.decodeErrors = 0;
    return probe;
  }
  return null;
}

export function bumpKernelV2Probe(name, amount = 1) {
  const probe = probeForBump();
  if (!probe) return 0;
  const next = (Number(probe[name]) || 0) + amount;
  probe[name] = next;
  return next;
}

function probeBump(name) {
  bumpKernelV2Probe(name);
}

class ByteWriter {
  constructor() {
    this.buf = new Uint8Array(256);
    this.len = 0;
  }
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.len + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  u8(v) {
    this.ensure(1);
    this.buf[this.len++] = v & 0xFF;
  }
  bool(v) {
    this.u8(v ? 1 : 0);
  }
  u16le(v) {
    this.ensure(2);
    this.buf[this.len++] = v & 0xFF;
    this.buf[this.len++] = (v >>> 8) & 0xFF;
  }
  u32le(v) {
    this.ensure(4);
    const value = v >>> 0;
    this.buf[this.len++] = value & 0xFF;
    this.buf[this.len++] = (value >>> 8) & 0xFF;
    this.buf[this.len++] = (value >>> 16) & 0xFF;
    this.buf[this.len++] = (value >>> 24) & 0xFF;
  }
  f32(v) {
    f32Scratch[0] = Number(v);
    this.ensure(4);
    for (let i = 0; i < 4; i += 1) this.buf[this.len++] = f32Bytes[i];
  }
  f64(v) {
    f64Scratch[0] = Number(v);
    this.ensure(8);
    for (let i = 0; i < 8; i += 1) this.buf[this.len++] = f64Bytes[i];
  }
  varint(value) {
    let v = Number(value);
    if (!Number.isInteger(v) || v < 0 || v > 0xFFFFFFFF) {
      throw new Error("[typora-kernel-v2] varint out of range: " + String(value));
    }
    while (v >= 128) {
      this.u8((v % 128) | 0x80);
      v = Math.floor(v / 128);
    }
    this.u8(v);
  }
  str(value) {
    const bytes = textEncoder.encode(String(value));
    this.varint(bytes.length);
    this.ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }
  appendBytes(bytes) {
    if (!(bytes instanceof Uint8Array)) {
      throw new Error("[typora-kernel-v2] appendBytes expects Uint8Array");
    }
    if (bytes.length === 0) return;
    this.ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }
  optVarint(v) {
    if (v == null) {
      this.u8(0);
    } else {
      this.u8(1);
      this.varint(v);
    }
  }
  optF32(v) {
    if (v == null) {
      this.u8(0);
    } else {
      this.u8(1);
      this.f32(v);
    }
  }
  optStr(v) {
    if (v == null) {
      this.u8(0);
    } else {
      this.u8(1);
      this.str(v);
    }
  }
  optF32Array(values) {
    if (!Array.isArray(values)) {
      this.u8(0);
      return;
    }
    this.u8(1);
    this.varint(values.length);
    for (const v of values) this.f32(v);
  }
  finish() {
    return this.buf.slice(0, this.len);
  }
}

class ByteReader {
  constructor(bytes) {
    this.data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.pos = 0;
    this.view = new DataView(this.data.buffer, this.data.byteOffset, this.data.byteLength);
  }
  remaining() {
    return this.data.length - this.pos;
  }
  take(n) {
    if (n < 0 || n > this.remaining()) throw new Error("truncated");
    const out = this.data.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  u8() {
    if (this.pos >= this.data.length) throw new Error("truncated");
    return this.data[this.pos++];
  }
  bool() {
    const b = this.u8();
    if (b === 0) return false;
    if (b === 1) return true;
    throw new Error("bad bool");
  }
  u16le() {
    if (this.pos + 2 > this.data.length) throw new Error("truncated");
    const value = this.data[this.pos] | (this.data[this.pos + 1] << 8);
    this.pos += 2;
    return value;
  }
  u32le() {
    if (this.pos + 4 > this.data.length) throw new Error("truncated");
    const p = this.pos;
    const value = (this.data[p] | (this.data[p + 1] << 8) | (this.data[p + 2] << 16) | (this.data[p + 3] << 24)) >>> 0;
    this.pos += 4;
    return value;
  }
  f32() {
    if (this.pos + 4 > this.data.length) throw new Error("truncated");
    const value = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return value;
  }
  varint() {
    let value = 0;
    for (let index = 0; index < 5; index += 1) {
      const byte = this.u8();
      if (index === 4 && byte > 0x0F) throw new Error("varint too large");
      value += (byte & 0x7F) * (2 ** (index * 7));
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error("unterminated varint");
  }
}

function f32Of(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.fround(number) : 0;
}

function intOf(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.trunc(number);
}

function uintOf(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.trunc(number);
}

const STYLE_SIGNATURE_CACHE = new WeakMap();
const EMPTY_STYLE_SIGNATURE = "[]";
export function styleSignature(style, detail = null) {
  if (detail) detail.styleSigCalls = (detail.styleSigCalls || 0) + 1;
  const source = style && typeof style === "object" ? style : null;
  if (!source) return EMPTY_STYLE_SIGNATURE;
  const cached = STYLE_SIGNATURE_CACHE.get(source);
  if (cached !== undefined) {
    if (detail) detail.styleSigCacheHits = (detail.styleSigCacheHits || 0) + 1;
    return cached;
  }
  const keys = Object.keys(source).filter((key) => source[key] !== undefined).sort();
  if (keys.length === 0) {
    STYLE_SIGNATURE_CACHE.set(source, EMPTY_STYLE_SIGNATURE);
    if (detail) detail.styleSigBuilds = (detail.styleSigBuilds || 0) + 1;
    return EMPTY_STYLE_SIGNATURE;
  }
  const pairs = [];
  for (const key of keys) {
    const value = source[key];
    let encoded;
    if (value === null) encoded = "null";
    else if (typeof value === "string") encoded = "s:" + value;
    else if (typeof value === "number") encoded = "n:" + (Number.isFinite(value) ? String(value) : "null");
    else if (typeof value === "boolean") encoded = "b:" + (value ? "1" : "0");
    else encoded = "other:" + String(value);
    pairs.push([key, encoded]);
  }
  const signature = JSON.stringify(pairs);
  STYLE_SIGNATURE_CACHE.set(source, signature);
  if (detail) detail.styleSigBuilds = (detail.styleSigBuilds || 0) + 1;
  return signature;
}

function styleInputRefOf(style) {
  return style && typeof style === "object" ? style : null;
}

function normalizeFirstLineText(firstLine) {
  const source = firstLine || {};
  return {
    width: f32Of(source.width),
    ascent: f32Of(source.ascent),
    descent: f32Of(source.descent),
    normalLineHeight: source.normalLineHeight == null ? null : f32Of(source.normalLineHeight),
    trimWidth: source.trimWidth == null ? null : f32Of(source.trimWidth),
    strutAscent: f32Of(source.strutAscent),
    naturalLineHeight: source.naturalLineHeight == null ? null : f32Of(source.naturalLineHeight),
    lineAscent: f32Of(source.lineAscent),
    lineBoxHeight: f32Of(source.lineBoxHeight),
    advances: Array.isArray(source.advances) ? source.advances.map(f32Of) : null,
  };
}

function normalizeTextMetrics(metrics) {
  const source = metrics || {};
  return {
    width: f32Of(source.width),
    ascent: f32Of(source.ascent),
    descent: f32Of(source.descent),
    normalLineHeight: source.normalLineHeight == null ? null : f32Of(source.normalLineHeight),
    xHeight: f32Of(source.xHeight),
    strutAscent: f32Of(source.strutAscent),
    lineAscent: f32Of(source.lineAscent),
    lineBoxHeight: f32Of(source.lineBoxHeight),
  };
}

function normalizeFontMetrics(metrics) {
  const source = metrics || {};
  return {
    ascent: f32Of(source.ascent),
    descent: f32Of(source.descent),
    strutAscent: f32Of(source.strutAscent),
    normalLineHeight: source.normalLineHeight == null ? null : f32Of(source.normalLineHeight),
    lineAscent: f32Of(source.lineAscent),
    lineBoxHeight: f32Of(source.lineBoxHeight),
    primaryNormalLineHeight: source.primaryNormalLineHeight == null ? null : f32Of(source.primaryNormalLineHeight),
    primaryLineAscent: source.primaryLineAscent == null ? null : f32Of(source.primaryLineAscent),
  };
}

function encodeFontMetrics(w, metrics) {
  w.f32(metrics.ascent);
  w.f32(metrics.descent);
  w.f32(metrics.strutAscent);
  w.optF32(metrics.normalLineHeight);
  w.f32(metrics.lineAscent);
  w.f32(metrics.lineBoxHeight);
  w.optF32(metrics.primaryNormalLineHeight);
  w.optF32(metrics.primaryLineAscent);
}

function encodeTextMetrics(w, metrics) {
  w.f32(metrics.width);
  w.f32(metrics.ascent);
  w.f32(metrics.descent);
  w.optF32(metrics.normalLineHeight);
  w.f32(metrics.xHeight);
  w.f32(metrics.strutAscent);
  w.f32(metrics.lineAscent);
  w.f32(metrics.lineBoxHeight);
}

function encodeFirstLineText(w, firstLine) {
  w.f32(firstLine.width);
  w.f32(firstLine.ascent);
  w.f32(firstLine.descent);
  w.optF32(firstLine.normalLineHeight);
  w.optF32(firstLine.trimWidth);
  w.f32(firstLine.strutAscent);
  w.optF32(firstLine.naturalLineHeight);
  w.f32(firstLine.lineAscent);
  w.f32(firstLine.lineBoxHeight);
  w.optF32Array(firstLine.advances);
}

function encodeInlineEntry(w, entry) {
  if (entry.kind === "element") {
    w.u8(1);
    w.varint(entry.nodeId);
    return;
  }
  w.u8(0);
  w.f32(entry.width);
  w.f32(entry.ascent);
  w.f32(entry.descent);
  w.optF32(entry.normalLineHeight);
  w.optF32(entry.trimWidth);
  w.f32(entry.strutAscent);
  w.optStr(entry.text);
  w.optVarint(entry.textOffset);
  w.optF32Array(entry.advances);
  w.f32(entry.lineAscent);
  w.f32(entry.lineBoxHeight);
  w.bool(entry.advanceOnly);
  w.optF32(entry.naturalLineHeight);
  if (entry.firstLine == null) {
    w.u8(0);
  } else {
    w.u8(1);
    encodeFirstLineText(w, entry.firstLine);
  }
}

function encodeTextBundle(w, bundle) {
  w.str(bundle.text);
  if (bundle.inline == null) {
    w.u8(0);
  } else {
    w.u8(1);
    w.varint(bundle.inline.length);
    for (const entry of bundle.inline) encodeInlineEntry(w, entry);
  }
  if (bundle.textMetrics == null) {
    w.u8(0);
  } else {
    w.u8(1);
    encodeTextMetrics(w, bundle.textMetrics);
  }
  if (bundle.fontMetrics == null) {
    w.u8(0);
  } else {
    w.u8(1);
    encodeFontMetrics(w, bundle.fontMetrics);
  }
  w.u32le(uintOf(bundle.metricsRev != null ? bundle.metricsRev : 0) >>> 0);
}

function normalizeInlineTextEntry(entry) {
  const item = entry || {};
  return {
    kind: "text",
    width: f32Of(item.width),
    ascent: f32Of(item.ascent),
    descent: f32Of(item.descent),
    normalLineHeight: item.normalLineHeight == null ? null : f32Of(item.normalLineHeight),
    trimWidth: item.trimWidth == null ? null : f32Of(item.trimWidth),
    strutAscent: f32Of(item.strutAscent),
    text: item.text == null ? null : String(item.text),
    textOffset: item.textOffset == null ? null : uintOf(item.textOffset),
    advances: Array.isArray(item.advances) ? item.advances.map(f32Of) : null,
    lineAscent: f32Of(item.lineAscent),
    lineBoxHeight: f32Of(item.lineBoxHeight),
    advanceOnly: item.advanceOnly === true,
    naturalLineHeight: item.naturalLineHeight == null ? null : f32Of(item.naturalLineHeight),
    firstLine: item.firstLine == null ? null : normalizeFirstLineText(item.firstLine),
  };
}

function normalizeTextBundleForWire(bundle) {
  const source = bundle || {};
  let inline = null;
  if (Array.isArray(source.inline)) {
    inline = source.inline.map((entry) => {
      if (entry && (entry.kind === "element" || entry.type === "element")) {
        const id = uintOf(entry.nodeId != null ? entry.nodeId : entry.id);
        if (!Number.isInteger(id) || id <= 0 || id > MAX_NODE_ID) {
          throw new Error("[typora-kernel-v2] invalid inline element node id: " + String(entry.nodeId));
        }
        return { kind: "element", nodeId: id };
      }
      return normalizeInlineTextEntry(entry);
    });
  }
  const rawRev = source.metricsRev != null ? source.metricsRev : source.metrics_rev;
  return {
    text: source.text == null ? "" : String(source.text),
    inline,
    textMetrics: source.textMetrics ? normalizeTextMetrics(source.textMetrics) : null,
    fontMetrics: source.fontMetrics ? normalizeFontMetrics(source.fontMetrics) : null,
    metricsRev: uintOf(rawRev == null ? 0 : rawRev) >>> 0,
  };
}

/**
 * 确定性 TextBundle 字节编码（与 LK2 wire 字段顺序一致），供 TextRegistry 内容寻址复用。
 */
export function encodeTextBundleBytes(bundle) {
  const normalized = normalizeTextBundleForWire(bundle);
  const w = new ByteWriter();
  encodeTextBundle(w, normalized);
  return w.finish();
}

function textMetricsRevOf(node, defaultMetricsRev = 0) {
  const source = node || {};
  const rawRev = source.metricsRev != null
    ? source.metricsRev
    : (source.textMetricsRev != null ? source.textMetricsRev : defaultMetricsRev);
  return uintOf(rawRev == null ? 0 : rawRev) >>> 0;
}

function buildTextBundle(node, resolveNodeId, defaultMetricsRev = 0) {
  const source = node || {};
  let inline = null;
  if (Array.isArray(source.inline)) {
    inline = source.inline.map((entry) => {
      if (entry && entry.type === "element") {
        const id = resolveNodeId(entry.path);
        if (!Number.isInteger(id) || id <= 0 || id > MAX_NODE_ID) {
          throw new Error("[typora-kernel-v2] inline element path missing node id: " + String(entry.path));
        }
        return { kind: "element", nodeId: id };
      }
      return normalizeInlineTextEntry(entry);
    });
  }
  return {
    text: source.text == null ? "" : String(source.text),
    inline,
    textMetrics: source.textMetrics ? normalizeTextMetrics(source.textMetrics) : null,
    fontMetrics: source.fontMetrics ? normalizeFontMetrics(source.fontMetrics) : null,
    metricsRev: textMetricsRevOf(source, defaultMetricsRev),
  };
}

function sameF32As(source, key, expected) {
  return Object.is(f32Of(source[key]), expected);
}

function sameOptF32As(source, key, expected) {
  const value = source[key];
  if (value == null) return expected == null;
  return expected != null && Object.is(f32Of(value), expected);
}

function sameF32ArrayAs(values, expected) {
  if (!Array.isArray(values)) return expected == null;
  if (!Array.isArray(expected) || values.length !== expected.length) return false;
  for (let index = 0; index < values.length; index += 1) {
    const hasValue = Object.prototype.hasOwnProperty.call(values, index);
    const hasExpected = Object.prototype.hasOwnProperty.call(expected, index);
    if (hasValue !== hasExpected) return false;
    if (hasValue && !Object.is(f32Of(values[index]), expected[index])) return false;
  }
  return true;
}

function sameFirstLineAs(firstLine, expected) {
  if (firstLine == null) return expected == null;
  if (expected == null) return false;
  const source = firstLine || {};
  return sameF32As(source, "width", expected.width)
    && sameF32As(source, "ascent", expected.ascent)
    && sameF32As(source, "descent", expected.descent)
    && sameOptF32As(source, "normalLineHeight", expected.normalLineHeight)
    && sameOptF32As(source, "trimWidth", expected.trimWidth)
    && sameF32As(source, "strutAscent", expected.strutAscent)
    && sameOptF32As(source, "naturalLineHeight", expected.naturalLineHeight)
    && sameF32As(source, "lineAscent", expected.lineAscent)
    && sameF32As(source, "lineBoxHeight", expected.lineBoxHeight)
    && sameF32ArrayAs(source.advances, expected.advances);
}

function sameInlineTextEntry(entry, expected) {
  if (!expected || expected.kind !== "text") return false;
  const source = entry || {};
  if (!Object.is(f32Of(source.width), expected.width)) return false;
  if (!Object.is(f32Of(source.ascent), expected.ascent)) return false;
  if (!Object.is(f32Of(source.descent), expected.descent)) return false;
  if (!sameOptF32As(source, "normalLineHeight", expected.normalLineHeight)) return false;
  if (!sameOptF32As(source, "trimWidth", expected.trimWidth)) return false;
  if (!Object.is(f32Of(source.strutAscent), expected.strutAscent)) return false;
  if ((source.text == null ? null : String(source.text)) !== expected.text) return false;
  if ((source.textOffset == null ? null : uintOf(source.textOffset)) !== expected.textOffset) return false;
  if (!sameF32ArrayAs(source.advances, expected.advances)) return false;
  if (!Object.is(f32Of(source.lineAscent), expected.lineAscent)) return false;
  if (!Object.is(f32Of(source.lineBoxHeight), expected.lineBoxHeight)) return false;
  if ((source.advanceOnly === true) !== expected.advanceOnly) return false;
  if (!sameOptF32As(source, "naturalLineHeight", expected.naturalLineHeight)) return false;
  return sameFirstLineAs(source.firstLine, expected.firstLine);
}

function sameTextMetricsAs(raw, expected) {
  if (!raw) return expected == null;
  if (!expected) return false;
  const source = raw || {};
  return sameF32As(source, "width", expected.width)
    && sameF32As(source, "ascent", expected.ascent)
    && sameF32As(source, "descent", expected.descent)
    && sameOptF32As(source, "normalLineHeight", expected.normalLineHeight)
    && sameF32As(source, "xHeight", expected.xHeight)
    && sameF32As(source, "strutAscent", expected.strutAscent)
    && sameF32As(source, "lineAscent", expected.lineAscent)
    && sameF32As(source, "lineBoxHeight", expected.lineBoxHeight);
}

function sameFontMetricsAs(raw, expected) {
  if (!raw) return expected == null;
  if (!expected) return false;
  const source = raw || {};
  return sameF32As(source, "ascent", expected.ascent)
    && sameF32As(source, "descent", expected.descent)
    && sameF32As(source, "strutAscent", expected.strutAscent)
    && sameOptF32As(source, "normalLineHeight", expected.normalLineHeight)
    && sameF32As(source, "lineAscent", expected.lineAscent)
    && sameF32As(source, "lineBoxHeight", expected.lineBoxHeight)
    && sameOptF32As(source, "primaryNormalLineHeight", expected.primaryNormalLineHeight)
    && sameOptF32As(source, "primaryLineAscent", expected.primaryLineAscent);
}

// 轻量等价校验：直接按 buildTextBundle 的规范化规则逐字段比对新请求与旧 bundle，
// 命中即复用旧 bundleId/bundleKey，跳过 buildTextBundle 分配与递归 textBundleEquals。
// 返回 false 为保守结论（不确定时交回 build+registry canonical key 路径）。
function textSourceMatchesBundle(node, bundle, resolveNodeId, defaultMetricsRev = 0) {
  if (!bundle) return false;
  const source = node || {};
  const text = source.text == null ? "" : String(source.text);
  if (text !== bundle.text) return false;
  if (textMetricsRevOf(source, defaultMetricsRev) !== bundle.metricsRev) return false;
  if (!Array.isArray(source.inline)) {
    if (bundle.inline != null) return false;
  } else {
    if (!Array.isArray(bundle.inline) || source.inline.length !== bundle.inline.length) return false;
    for (let index = 0; index < source.inline.length; index += 1) {
      const entry = source.inline[index];
      const expected = bundle.inline[index];
      if (entry && entry.type === "element") {
        const id = resolveNodeId(entry.path);
        if (!Number.isInteger(id) || id <= 0 || id > MAX_NODE_ID) {
          throw new Error("[typora-kernel-v2] inline element path missing node id: " + String(entry.path));
        }
        if (!expected || expected.kind !== "element" || expected.nodeId !== id) return false;
      } else if (!sameInlineTextEntry(entry, expected)) {
        return false;
      }
    }
  }
  if (!sameTextMetricsAs(source.textMetrics, bundle.textMetrics)) return false;
  if (!sameFontMetricsAs(source.fontMetrics, bundle.fontMetrics)) return false;
  return true;
}

function cachedTextSourceMatches(meta, node, metricsRev, nodeIdEpoch) {
  if (!meta || meta.textCacheRev === undefined) return false;
  if (meta.textCacheRev !== metricsRev || meta.textCacheEpoch !== nodeIdEpoch) return false;
  if (node.text !== meta.textCacheText) {
    if (!(node.text == null && meta.textCacheText == null)) return false;
  }
  return node.inline === meta.textCacheInline
    && node.textMetrics === meta.textCacheTextMetrics
    && node.fontMetrics === meta.textCacheFontMetrics;
}

function encodeStyleTaggedValue(w, value, key) {
  if (value === null) {
    w.u8(0);
  } else if (typeof value === "string") {
    w.u8(1);
    w.str(value);
  } else if (typeof value === "number") {
    if (Number.isFinite(value)) {
      w.u8(2);
      w.f64(value);
    } else {
      w.u8(0);
    }
  } else if (typeof value === "boolean") {
    w.u8(3);
    w.bool(value);
  } else {
    throw new Error("[typora-kernel-v2] unsupported style value for " + key);
  }
}

/**
 * C6 typed CompiledStyle 的 font_metrics_id：按 Rust CompiledStyle 同语义仅取字符串值构造，
 * 由 fontSignatureOf(...).hash32（FNV-1a32 canonical key bytes）给出。
 */
const STYLE_FONT_METRICS_ID_CACHE = new WeakMap();
function styleFontMetricsIdOf(source, keys) {
  if (source && typeof source === "object") {
    const cached = STYLE_FONT_METRICS_ID_CACHE.get(source);
    if (cached !== undefined) return cached;
  }
  const fontStyle = {};
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string") fontStyle[key] = value;
  }
  const id = fontSignatureOf(fontStyle).hash32 >>> 0;
  if (source && typeof source === "object") STYLE_FONT_METRICS_ID_CACHE.set(source, id);
  return id;
}

function encodeStyleRecordTyped(w, style) {
  const source = style && typeof style === "object" ? style : {};
  const keys = Object.keys(source).filter((key) => source[key] !== undefined).sort();
  const known = [];
  const extras = [];
  for (const key of keys) {
    const index = STYLE_FIELD_INDEX.get(key);
    if (index !== undefined) known.push({ index, key, value: source[key] });
    else extras.push({ key, value: source[key] });
  }
  known.sort((a, b) => a.index - b.index);
  extras.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  w.u8(STYLE_TYPED_MARKER);
  w.u8(STYLE_SCHEMA_REV);
  w.u32le(styleFontMetricsIdOf(source, keys));
  w.varint(known.length);
  for (const entry of known) {
    w.varint(entry.index);
    encodeStyleTaggedValue(w, entry.value, entry.key);
  }
  w.varint(extras.length);
  for (const entry of extras) {
    w.str(entry.key);
    encodeStyleTaggedValue(w, entry.value, entry.key);
  }
}

function encodeStyleRecord(w, style, typedStyle = isTypedCompiledStyleEnabled()) {
  if (typedStyle) {
    encodeStyleRecordTyped(w, style);
    return;
  }
  const source = style && typeof style === "object" ? style : {};
  const keys = Object.keys(source).filter((key) => source[key] !== undefined).sort();
  w.varint(keys.length);
  for (const key of keys) {
    w.str(key);
    encodeStyleTaggedValue(w, source[key], key);
  }
}

function encodeNodeRecord(w, record) {
  w.varint(record.id);
  w.varint(record.parentId == null ? ROOT_SENTINEL : record.parentId);
  w.varint(record.order);
  w.varint(record.styleId);
  w.varint(record.textId);
  w.str(record.tag);
  w.varint(record.colSpan);
  w.varint(record.rowSpan);
  let flags = 0;
  if (record.intrinsic != null) flags |= 1;
  if (record.firstLine != null) flags |= 2;
  if (record.transformContainingBlock === true) flags |= 4;
  w.u8(flags);
  if (record.intrinsic != null) {
    w.f32(record.intrinsic[0]);
    w.f32(record.intrinsic[1]);
  }
  if (record.firstLine != null) {
    w.varint(record.firstLine.styleId);
    if (record.firstLine.fontMetrics == null) {
      w.u8(0);
    } else {
      w.u8(1);
      encodeFontMetrics(w, record.firstLine.fontMetrics);
    }
  }
}

function f32Key(value) {
  const n = f32Of(value);
  return n === 0 ? "0" : String(n);
}
// 收敛说明（R1）：firstLine / transformContainingBlock 没有对应 delta op，
// 变化只能通过 extraKey 差异强制 Full；内核 Full 只在布局输入逐字段兼容时
// 才接管旧 subtree_cache（v2.rs cache_compatible），否则丢弃重建。
function extraKeyStringOf(parts) {
  return parts.tag + "|" + parts.colSpan + "|" + parts.rowSpan + "|" + parts.tcb
    + "|" + parts.intrinsic + "|" + parts.first;
}

function f32KeyNumber(value) {
  const n = f32Of(value);
  return n === 0 ? 0 : n;
}

function sameExtraF32Key(value, expected) {
  return Object.is(f32KeyNumber(value), f32KeyNumber(expected));
}

function sameExtraOptF32Key(value, expected) {
  if (value == null) return expected == null;
  return expected != null && Object.is(f32KeyNumber(value), f32KeyNumber(expected));
}

function sameExtraFontMetricsAs(raw, expected) {
  if (!raw) return expected == null;
  if (!expected) return false;
  const source = raw || {};
  return sameExtraF32Key(source.ascent, expected.ascent)
    && sameExtraF32Key(source.descent, expected.descent)
    && sameExtraF32Key(source.strutAscent, expected.strutAscent)
    && sameExtraOptF32Key(source.normalLineHeight, expected.normalLineHeight)
    && sameExtraF32Key(source.lineAscent, expected.lineAscent)
    && sameExtraF32Key(source.lineBoxHeight, expected.lineBoxHeight)
    && sameExtraOptF32Key(source.primaryNormalLineHeight, expected.primaryNormalLineHeight)
    && sameExtraOptF32Key(source.primaryLineAscent, expected.primaryLineAscent);
}

function extraFirstLinePartsOf(firstLine, detail = null) {
  if (!firstLine) {
    return { present: false, first: "", styleRef: null, styleSig: undefined, fontMetrics: null };
  }
  const styleRef = styleInputRefOf(firstLine.style);
  const styleSig = styleRef ? styleSignature(styleRef, detail) : EMPTY_STYLE_SIGNATURE;
  const fm = firstLine.fontMetrics ? normalizeFontMetrics(firstLine.fontMetrics) : null;
  const first = styleSig + "/" + (fm ? [
    fm.ascent, fm.descent, fm.strutAscent, fm.normalLineHeight, fm.lineAscent,
    fm.lineBoxHeight, fm.primaryNormalLineHeight, fm.primaryLineAscent,
  ].map(f32Key).join(",") : "null");
  return { present: true, first, styleRef, styleSig, fontMetrics: fm };
}

export function extraKeyPartsOf(node, detail = null) {
  const source = node || {};
  const tag = String(source.tag == null ? "" : source.tag);
  const colSpan = intOf(source.colSpan == null ? 1 : source.colSpan);
  const rowSpan = intOf(source.rowSpan == null ? 1 : source.rowSpan);
  const tcb = source.transformContainingBlock === true ? 1 : 0;
  const hasIntrinsic = Array.isArray(source.intrinsic) && source.intrinsic.length >= 2;
  const intrinsic0 = hasIntrinsic ? f32KeyNumber(source.intrinsic[0]) : null;
  const intrinsic1 = hasIntrinsic ? f32KeyNumber(source.intrinsic[1]) : null;
  const intrinsic = hasIntrinsic ? String(intrinsic0) + "x" + String(intrinsic1) : "";
  const firstParts = extraFirstLinePartsOf(source.firstLine, detail);
  return {
    tag,
    colSpan,
    rowSpan,
    tcb,
    intrinsic,
    intrinsic0,
    intrinsic1,
    first: firstParts.present ? firstParts.first : "",
    firstPresent: firstParts.present,
    firstStyleRef: firstParts.styleRef,
    firstStyleSig: firstParts.styleSig,
    firstFontMetrics: firstParts.fontMetrics,
  };
}

export function extraKeyOf(node, detail = null) {
  return extraKeyStringOf(extraKeyPartsOf(node, detail));
}

function extraKeyMatchesMeta(node, meta, detail = null) {
  if (detail) detail.extraKeyChecks = (detail.extraKeyChecks || 0) + 1;
  const source = node || {};
  const tag = String(source.tag == null ? "" : source.tag);
  if (tag !== meta.extraTag) return false;
  if (intOf(source.colSpan == null ? 1 : source.colSpan) !== meta.extraColSpan) return false;
  if (intOf(source.rowSpan == null ? 1 : source.rowSpan) !== meta.extraRowSpan) return false;
  if ((source.transformContainingBlock === true ? 1 : 0) !== meta.extraTcb) return false;
  const hasIntrinsic = Array.isArray(source.intrinsic) && source.intrinsic.length >= 2;
  if (hasIntrinsic) {
    if (meta.extraIntrinsic0 === null || meta.extraIntrinsic1 === null) return false;
    if (!Object.is(f32KeyNumber(source.intrinsic[0]), meta.extraIntrinsic0)) return false;
    if (!Object.is(f32KeyNumber(source.intrinsic[1]), meta.extraIntrinsic1)) return false;
  } else if (meta.extraIntrinsic0 !== null) {
    return false;
  }
  const firstLine = source.firstLine || null;
  if (!firstLine) {
    if (meta.extraFirstPresent) return false;
    if (detail) detail.extraKeyReuseHits = (detail.extraKeyReuseHits || 0) + 1;
    return true;
  }
  if (!meta.extraFirstPresent) return false;
  const firstStyleRef = styleInputRefOf(firstLine.style);
  let firstStyleSig;
  if (meta.extraFirstStyleRef === firstStyleRef && meta.extraFirstStyleSig !== undefined) {
    firstStyleSig = meta.extraFirstStyleSig;
    if (detail) detail.styleSigReuseHits = (detail.styleSigReuseHits || 0) + 1;
  } else {
    firstStyleSig = firstStyleRef ? styleSignature(firstStyleRef, detail) : EMPTY_STYLE_SIGNATURE;
  }
  if (firstStyleSig !== meta.extraFirstStyleSig) return false;
  const fmRaw = firstLine.fontMetrics;
  if (!fmRaw) {
    if (meta.extraFirstFontMetrics != null) return false;
  } else {
    if (!meta.extraFirstFontMetrics) return false;
    if (!sameExtraFontMetricsAs(fmRaw, meta.extraFirstFontMetrics)) return false;
  }
  if (detail) detail.extraKeyReuseHits = (detail.extraKeyReuseHits || 0) + 1;
  return true;
}

function writeHeader(w, kind, flags, frameId, viewport, treeKey) {
  for (const byte of LK2_MAGIC) w.u8(byte);
  w.u16le(LK2_VERSION);
  w.u8(kind);
  w.u8(flags);
  w.u32le(frameId);
  w.f32(viewport.width);
  w.f32(viewport.height);
  w.f32(viewport.dpr == null ? 1 : viewport.dpr);
  w.str(treeKey);
}

function normalizeViewport(viewport) {
  const source = viewport || {};
  const width = f32Of(source.width);
  const height = f32Of(source.height);
  const dpr = source.dpr == null ? 1 : f32Of(source.dpr);
  return { width, height, dpr };
}

function sameViewport(a, b) {
  if (!a || !b) return false;
  return a.width === b.width && a.height === b.height;
}

function isInSubtree(path, root) {
  return path === root || path.startsWith(root + "/") || path.startsWith(root + "::");
}

function decodeOutputBoxes(r, full) {
  const boxCount = r.varint();
  if (boxCount > 1000000) throw new Error("box count too large");
  const boxes = [];
  for (let index = 0; index < boxCount; index += 1) {
    const id = r.varint();
    const boxFlags = r.u8();
    if (boxFlags & ~3) throw new Error("bad box flags");
    if (full ? boxFlags !== 3 : boxFlags === 0) throw new Error("bad box flags");
    const rect = [r.f32(), r.f32(), r.f32(), r.f32()];
    const content = [r.f32(), r.f32(), r.f32(), r.f32()];
    boxes.push({ id, flags: boxFlags, rect, content });
  }
  return boxes;
}

function decodeOutputLines(r) {
  const lineCount = r.varint();
  if (lineCount > 1000000) throw new Error("line entry count too large");
  const lines = [];
  for (let index = 0; index < lineCount; index += 1) {
    const id = r.varint();
    const rev = r.u32le();
    const count = r.varint();
    if (count > 1000000) throw new Error("line count too large");
    const items = [];
    for (let item = 0; item < count; item += 1) {
      const start = r.varint();
      const end = r.varint();
      const x = r.f32();
      const width = r.f32();
      const baseline = r.f32();
      items.push({ start, end, x, width, baseline });
    }
    lines.push({ id, rev, lines: items });
  }
  return lines;
}

function decodeOutputFrame(bytes) {
  const r = new ByteReader(bytes);
  const magic = r.take(4);
  if (magic[0] !== LKO2_MAGIC[0] || magic[1] !== LKO2_MAGIC[1] || magic[2] !== LKO2_MAGIC[2] || magic[3] !== LKO2_MAGIC[3]) {
    throw new Error("bad output magic");
  }
  const version = r.u16le();
  if (version !== LK2_VERSION) throw new Error("bad output version");
  const status = r.u8();
  const frameId = r.u32le();
  const flags = r.u8();
  if (flags & ~1) throw new Error("bad output flags");
  const stats = {
    cacheHits: r.varint(),
    cacheMisses: r.varint(),
    invalidatedNodes: r.varint(),
    reflowNodes: r.varint(),
    templateHits: r.varint(),
    templateMisses: r.varint(),
    templateEntries: r.varint(),
    templateBytes: r.varint(),
  };
  const full = (flags & 1) === 1;
  let removedIds = [];
  let boxes = [];
  let lines = [];
  if (full) {
    boxes = decodeOutputBoxes(r, true);
    lines = decodeOutputLines(r);
  } else {
    const removedCount = r.varint();
    if (removedCount > 1000000) throw new Error("removed count too large");
    for (let index = 0; index < removedCount; index += 1) removedIds.push(r.varint());
    boxes = decodeOutputBoxes(r, false);
    lines = decodeOutputLines(r);
  }
  if (r.remaining() !== 0) throw new Error("trailing output bytes");
  return { status, frameId, flags, stats, boxes, lines, removedIds };
}

export function createWasmKernel(api, options = {}) {
  if (!api || typeof api.alloc !== "function" || typeof api.result_ptr !== "function") {
    throw new Error("[typora-kernel-v2] 需要 wasm exports（alloc/result_ptr）");
  }
  const textRegistry = options && options.textRegistry && typeof options.textRegistry === "object" ? options.textRegistry : null;
  const forceV2 = !!(options && options.forceV2 === true);
  const trees = new Map();
  let frameCounter = 0;
  let warnedFallback = false;
  const lastTemplateStats = { hits: 0, misses: 0, entries: 0, bytes: 0 };
  const totalTemplateStats = { hits: 0, misses: 0, frames: 0 };
  function recordTemplateStats(decoded) {
    const stats = decoded && decoded.stats;
    if (!stats) return;
    const hits = Number(stats.templateHits) || 0;
    const misses = Number(stats.templateMisses) || 0;
    const entries = Number(stats.templateEntries) || 0;
    const bytes = Number(stats.templateBytes) || 0;
    lastTemplateStats.hits = hits;
    lastTemplateStats.misses = misses;
    lastTemplateStats.entries = entries;
    lastTemplateStats.bytes = bytes;
    totalTemplateStats.hits += hits;
    totalTemplateStats.misses += misses;
    totalTemplateStats.frames += 1;
    const probe = typeof globalThis !== "undefined" ? globalThis.__typoraKernelV2Probe : null;
    if (probe && typeof probe === "object" && (hits || misses || entries || bytes)) {
      probe.templateHits = (Number(probe.templateHits) || 0) + hits;
      probe.templateMisses = (Number(probe.templateMisses) || 0) + misses;
      probe.templateEntries = entries;
      probe.templateBytes = bytes;
    }
  }
  const currentMetricsRev = () => {
    try {
      if (options && typeof options.getMetricsRev === "function") return uintOf(options.getMetricsRev()) >>> 0;
      if (textRegistry && typeof textRegistry.getMetricsRev === "function") return uintOf(textRegistry.getMetricsRev()) >>> 0;
    } catch { /* 缺省回退 0 */ }
    return 0;
  };

  function nextFrameId() {
    frameCounter = (frameCounter + 1) >>> 0;
    if (frameCounter === 0) frameCounter = 1;
    return frameCounter;
  }

  function createTreeState(key) {
    return {
      key,
      highWater: 0,
      pathToId: new Map(),
      idToPath: new Map(),
      liveNodes: new Map(),
      styles: new Map(),
      nextStyleId: 1,
      styleById: new Map(),
      texts: new Map(),
      nextTextId: 1,
      textById: new Map(),
      sentStyles: new Set(),
      sentTexts: new Set(),
      meta: new Map(),
      nodeIdEpoch: 0,
      boxStates: new Map(),
      lastLineRevs: new Map(),
      lastLines: new Map(),
      initialized: false,
      v2Used: false,
      v1Synced: false,
      forceV1: false,
      needsV2Resync: false,
      lastViewport: null,
    };
  }

  function treeFor(key) {
    let tree = trees.get(key);
    if (!tree) {
      tree = createTreeState(key);
      trees.set(key, tree);
    }
    return tree;
  }

  function syncEntryNodeId(entry, id) {
    if (entry && entry.node && Number.isInteger(id)) entry.node._nodeId = id;
  }

  function allocateNodeId(tree, path, entry = null) {
    let id = tree.pathToId.get(path);
    if (id !== undefined) { syncEntryNodeId(entry, id); return id; }
    const next = tree.highWater + 1;
    if (next > MAX_NODE_ID) throw new Error("[typora-kernel-v2] NodeId exhausted");
    tree.highWater = next;
    tree.pathToId.set(path, next);
    tree.idToPath.set(next, path);
    syncEntryNodeId(entry, next);
    return next;
  }

  function clearPathState(tree, path) {
    const knownId = tree.pathToId.get(path);
    if (knownId !== undefined) {
      tree.boxStates.delete(knownId);
      tree.nodeIdEpoch = (tree.nodeIdEpoch || 0) + 1;
    }
    tree.pathToId.delete(path);
    tree.meta.delete(path);
    tree.lastLineRevs.delete(path);
    tree.lastLines.delete(path);
  }

  function isTreeSubtreePath(tree, candidatePath, rootPath) {
    if (candidatePath === rootPath || isInSubtree(candidatePath, rootPath)) return true;
    let cursor = tree.liveNodes.get(candidatePath) || tree.meta.get(candidatePath);
    let parent = cursor ? (cursor.parent != null ? cursor.parent : cursor.parentPath) : null;
    let guard = 0;
    while (parent != null && guard++ < 100000) {
      if (parent === rootPath) return true;
      const parentNode = tree.liveNodes.get(parent) || tree.meta.get(parent);
      parent = parentNode ? (parentNode.parent != null ? parentNode.parent : parentNode.parentPath) : null;
    }
    return false;
  }

  function collectSubtreePaths(tree, rootPath) {
    const doomed = new Set([rootPath]);
    if (rootPath == null) return doomed;
    // Legacy hierarchical paths can match by path prefix without parent links.
    for (const path of tree.pathToId.keys()) {
      if (isInSubtree(path, rootPath)) doomed.add(path);
    }
    // Snapshot parent→children before deleting anything. Deleting a parent used to
    // clear its live/meta entry first, so the ancestor walk for grandchildren broke
    // and left them live after their ancestor subtree was removed (691/k742 bug).
    const childrenByParent = new Map();
    const link = (path, node) => {
      if (typeof path !== "string" || !node) return;
      const parent = node.parent != null ? node.parent : node.parentPath;
      if (parent == null) return;
      let list = childrenByParent.get(parent);
      if (!list) { list = []; childrenByParent.set(parent, list); }
      list.push(path);
    };
    for (const [path, node] of tree.liveNodes) link(path, node);
    for (const [path, node] of tree.meta) link(path, node);
    const queue = [...doomed];
    while (queue.length) {
      const parent = queue.pop();
      const kids = childrenByParent.get(parent);
      if (!kids) continue;
      for (const kid of kids) {
        if (doomed.has(kid)) continue;
        doomed.add(kid);
        queue.push(kid);
      }
    }
    return doomed;
  }

  function deleteSubtreeState(tree, rootPath, removedKeyById = null) {
    if (rootPath == null) return;
    const doomed = collectSubtreePaths(tree, rootPath);
    for (const path of doomed) {
      const id = tree.pathToId.get(path);
      if (removedKeyById && id !== undefined) removedKeyById.set(id, path);
      tree.liveNodes.delete(path);
      if (id !== undefined) tree.idToPath.delete(id);
      clearPathState(tree, path);
    }
  }

  function removeLivePath(tree, path) {
    const id = tree.pathToId.get(path);
    if (id !== undefined) tree.idToPath.delete(id);
    tree.liveNodes.delete(path);
    clearPathState(tree, path);
  }

  function reconcileFullLiveNodes(tree, nodes) {
    const next = new Map();
    for (const node of nodes) {
      if (!node || typeof node.path !== "string") throw new Error("[typora-kernel-v2] invalid node path");
      next.set(node.path, node);
    }
    for (const node of nodes) {
      const existingId = tree.pathToId.get(node.path);
      if (existingId === undefined) allocateNodeId(tree, node.path, node);
      else syncEntryNodeId(node, existingId);
    }
    for (const oldPath of [...tree.liveNodes.keys()]) {
      if (!next.has(oldPath)) removeLivePath(tree, oldPath);
    }
    for (const oldPath of [...tree.pathToId.keys()]) {
      if (!next.has(oldPath)) removeLivePath(tree, oldPath);
    }
    tree.liveNodes = next;
  }

  function applyDeltaToLiveNodes(tree, delta) {
    const upserts = Array.isArray(delta.upsert) ? delta.upsert : [];
    if (delta.reset === true) {
      const next = new Map();
      for (const node of upserts) next.set(node.path, node);
      for (const oldPath of [...tree.liveNodes.keys()]) {
        if (!next.has(oldPath)) removeLivePath(tree, oldPath);
      }
      tree.liveNodes = next;
      return;
    }
    const removePaths = Array.isArray(delta.remove) ? delta.remove : [];
    for (const path of removePaths) {
      if (tree.liveNodes.has(path) || [...tree.liveNodes.keys()].some((livePath) => isTreeSubtreePath(tree, livePath, path))) {
        deleteSubtreeState(tree, path);
      } else {
        clearPathState(tree, path);
      }
    }
    for (const node of upserts) {
      if (!node || typeof node.path !== "string") continue;
      tree.liveNodes.set(node.path, node);
    }
  }

  function materializeLiveNodes(tree) {
    const nodes = tree.liveNodes;
    const roots = [];
    const children = new Map();
    for (const node of nodes.values()) {
      if (node.parent == null) {
        roots.push(node);
      } else {
        if (!children.has(node.parent)) children.set(node.parent, []);
        children.get(node.parent).push(node);
      }
    }
    const idOf = (node) => tree.pathToId.get(node.path);
    const compare = (a, b) => {
      const orderDiff = intOf(a.orderIndex == null ? 0 : a.orderIndex) - intOf(b.orderIndex == null ? 0 : b.orderIndex);
      if (orderDiff !== 0) return orderDiff;
      const ai = idOf(a);
      const bi = idOf(b);
      if (ai !== undefined && bi !== undefined && ai !== bi) return ai - bi;
      return String(a.path).localeCompare(String(b.path));
    };
    roots.sort(compare);
    for (const kids of children.values()) kids.sort(compare);
    const ordered = [];
    const stack = roots.slice().reverse();
    const seen = new Set();
    while (stack.length) {
      const node = stack.pop();
      if (seen.has(node.path)) continue;
      seen.add(node.path);
      ordered.push(node);
      const kids = children.get(node.path);
      if (kids) for (let index = kids.length - 1; index >= 0; index -= 1) stack.push(kids[index]);
    }
    if (ordered.length !== nodes.size) {
      const rest = [...nodes.values()].filter((node) => !seen.has(node.path)).sort((a, b) => String(a.path).localeCompare(String(b.path)));
      for (const node of rest) ordered.push(node);
    }
    return ordered;
  }

  function getOrCreateStyleId(tree, style, styleSig) {
    const key = styleSig !== undefined ? styleSig : styleSignature(style);
    let id = tree.styles.get(key);
    if (id === undefined) {
      id = tree.nextStyleId++;
      tree.styles.set(key, id);
      tree.styleById.set(id, style || {});
    }
    return id;
  }

  function getOrCreateTextId(tree, bundle) {
    if (textRegistry && typeof textRegistry.internBundle === "function") {
      const interned = textRegistry.internBundle(bundle);
      const id = interned && Number.isInteger(interned.textId) ? interned.textId : 0;
      if (id <= 0) throw new Error("[typora-kernel-v2] text registry returned invalid text id");
      const key = interned && interned.key != null ? interned.key : (interned && interned.canonicalBytes ? String(interned.canonicalBytes.length) : JSON.stringify(bundle));
      const bytes = interned && interned.canonicalBytes instanceof Uint8Array ? interned.canonicalBytes : null;
      tree.texts.set(key, id);
      tree.textById.set(id, bundle);
      return { textId: id, bundleKey: key, bytes };
    }
    const key = JSON.stringify(bundle);
    let id = tree.texts.get(key);
    if (id === undefined) {
      id = tree.nextTextId++;
      tree.texts.set(key, id);
      tree.textById.set(id, bundle);
    }
    return { textId: id, bundleKey: key, bytes: null };
  }

  function resolveInlineId(tree, path) {
    const id = tree.pathToId.get(path);
    if (id === undefined) throw invariantError("state_invariant", "missing node id for inline path " + String(path));
    return id;
  }

  function prepareNodePayload(tree, node) {
    const id = tree.pathToId.get(node.path);
    if (id === undefined) throw invariantError("state_invariant", "missing node id for " + String(node.path));
    const nodeStyle = node.style || {};
    const styleRef = styleInputRefOf(node.style);
    const styleSig = styleRef ? styleSignature(styleRef) : EMPTY_STYLE_SIGNATURE;
    const styleId = getOrCreateStyleId(tree, nodeStyle, styleSig);
    const extraParts = extraKeyPartsOf(node);
    let firstLine = null;
    if (node.firstLine) {
      const firstStyleId = getOrCreateStyleId(tree, node.firstLine.style || {}, extraParts.firstStyleSig);
      firstLine = {
        styleId: firstStyleId,
        fontMetrics: extraParts.firstFontMetrics,
      };
    }
    const bundle = buildTextBundle(node, (path) => resolveInlineId(tree, path), currentMetricsRev());
    const interned = getOrCreateTextId(tree, bundle);
    const textId = interned.textId;
    const bundleKey = interned.bundleKey;
    const parentId = node.parent == null ? ROOT_SENTINEL : tree.pathToId.get(node.parent);
    if (node.parent != null && parentId === undefined) {
      throw invariantError("state_invariant", "missing parent node id for " + String(node.parent));
    }
    const intrinsic = Array.isArray(node.intrinsic) && node.intrinsic.length >= 2
      ? [f32Of(node.intrinsic[0]), f32Of(node.intrinsic[1])]
      : null;
    const record = {
      id,
      parentId,
      order: intOf(node.orderIndex == null ? 0 : node.orderIndex),
      styleId,
      textId,
      tag: String(node.tag == null ? "" : node.tag),
      colSpan: intOf(node.colSpan == null ? 1 : node.colSpan),
      rowSpan: intOf(node.rowSpan == null ? 1 : node.rowSpan),
      intrinsic,
      transformContainingBlock: node.transformContainingBlock === true,
      firstLine,
    };
    const meta = {
      styleId,
      styleSig,
      styleRef,
      bundleId: textId,
      bundleKey,
      extraKey: extraKeyStringOf(extraParts),
      extraTag: extraParts.tag,
      extraColSpan: extraParts.colSpan,
      extraRowSpan: extraParts.rowSpan,
      extraTcb: extraParts.tcb,
      extraIntrinsic: extraParts.intrinsic,
      extraIntrinsic0: extraParts.intrinsic0,
      extraIntrinsic1: extraParts.intrinsic1,
      extraFirst: extraParts.first,
      extraFirstPresent: extraParts.firstPresent,
      extraFirstStyleRef: extraParts.firstStyleRef,
      extraFirstStyleSig: extraParts.firstStyleSig,
      extraFirstFontMetrics: extraParts.firstFontMetrics,
      order: record.order,
      parentPath: node.parent == null ? null : node.parent,
    };
    return { record, meta, bytes: interned.bytes };
  }

  function buildFullFrame(tree, viewport, detail, frameOptions = {}) {
    const started = detail ? now() : 0;
    const nodes = materializeLiveNodes(tree);
    const usedStyles = new Map();
    const usedTexts = new Map();
    const records = [];
    const meta = new Map();
    const roots = [];
    for (const node of nodes) {
      const prepared = prepareNodePayload(tree, node);
      records.push(prepared.record);
      meta.set(node.path, prepared.meta);
      const style = tree.styleById.get(prepared.record.styleId);
      if (style !== undefined) usedStyles.set(prepared.record.styleId, style);
      if (prepared.record.firstLine) {
        const firstStyle = tree.styleById.get(prepared.record.firstLine.styleId);
        if (firstStyle !== undefined) usedStyles.set(prepared.record.firstLine.styleId, firstStyle);
      }
      const bundle = tree.textById.get(prepared.record.textId);
      if (bundle !== undefined) usedTexts.set(prepared.record.textId, { bundle, bytes: prepared.bytes });
      if (node.parent == null) roots.push(prepared.record.id);
    }
    const frameId = nextFrameId();
    const w = new ByteWriter();
    const typedStyle = isTypedCompiledStyleEnabled();
    const headerFlags = (Number(frameOptions.flags) || 0)
      | (globalThis.__typoraDisableTemplateCache === true ? FRAME_DISABLE_TEMPLATE : 0)
      | (typedStyle ? FRAME_TYPED_STYLE : 0);
    writeHeader(w, 0, headerFlags, frameId, viewport, tree.key);
    w.varint(roots.length);
    for (const id of roots) w.varint(id);
    w.varint(usedStyles.size);
    for (const [styleId, style] of usedStyles) {
      w.varint(styleId);
      encodeStyleRecord(w, style, typedStyle);
    }
    w.varint(usedTexts.size);
    for (const [textId, item] of usedTexts) {
      w.varint(textId);
      if (item.bytes) w.appendBytes(item.bytes);
      else encodeTextBundle(w, item.bundle);
    }
    w.varint(records.length);
    for (const record of records) encodeNodeRecord(w, record);
    if ((headerFlags & FRAME_WARM_TEMPLATE) !== 0) {
      const marks = Array.isArray(frameOptions.templateMarks) ? frameOptions.templateMarks : [];
      w.varint(marks.length);
      for (const mark of marks) {
        w.varint(mark.nodeId);
        w.varint(mark.templateId);
      }
    }
    const bytes = w.finish();
    if (detail) detail.jsonEncodeMs = (detail.jsonEncodeMs || 0) + (now() - started);
    return {
      bytes,
      frameId,
      meta,
      sentStyles: new Set(usedStyles.keys()),
      sentTexts: new Set(usedTexts.keys()),
    };
  }

  function rawStep(frameBytes, kind, detail) {
    probeBump("frames");
    probeBump(kind === "full" ? "full" : "delta");
    const started = detail ? now() : 0;
    const pointer = api.alloc(frameBytes.length);
    new Uint8Array(api.memory.buffer, pointer, frameBytes.length).set(frameBytes);
    const length = api.kernel_step(pointer, frameBytes.length);
    const finished = detail ? now() : 0;
    const output = new Uint8Array(api.memory.buffer, api.result_ptr(), length).slice();
    if (detail) {
      detail.wasmCallMs = (detail.wasmCallMs || 0) + (finished - started);
      detail.responseBytes = (detail.responseBytes || 0) + length;
      detail.outputBytes = (detail.outputBytes || 0) + length;
      detail.inputBytes = (detail.inputBytes || 0) + frameBytes.length;
      detail.kernelCalls = (detail.kernelCalls || 0) + 1;
    }
    return output;
  }

  function runStep(build, kind, detail) {
    const built = build();
    const output = rawStep(built.bytes, kind, detail);
    const started = detail ? now() : 0;
    try {
      const decoded = decodeOutputFrame(output);
      if (decoded.frameId !== built.frameId) throw new Error("frame_id mismatch");
      if (detail) {
        const stats = decoded.stats || {};
        detail.jsonParseMs = (detail.jsonParseMs || 0) + (now() - started);
        detail.templateHits = Number(stats.templateHits) || 0;
        detail.templateMisses = Number(stats.templateMisses) || 0;
        detail.templateEntries = Number(stats.templateEntries) || 0;
        detail.templateBytes = Number(stats.templateBytes) || 0;
        detail.cacheHits = (detail.cacheHits || 0) + (Number(stats.cacheHits) || 0);
        detail.cacheMisses = (detail.cacheMisses || 0) + (Number(stats.cacheMisses) || 0);
        detail.invalidatedNodes = (detail.invalidatedNodes || 0) + (Number(stats.invalidatedNodes) || 0);
        detail.reflowNodes = (detail.reflowNodes || 0) + (Number(stats.reflowNodes) || 0);
        detail.changedBoxes = (detail.changedBoxes || 0) + (decoded.boxes ? decoded.boxes.length : 0);
        detail.responseNodes = (detail.responseNodes || 0) + (decoded.boxes ? decoded.boxes.length : 0);
        detail.changedLines = (detail.changedLines || 0) + (decoded.lines ? decoded.lines.length : 0);
        detail.kernelRemoved = (detail.kernelRemoved || 0) + (decoded.removedIds ? decoded.removedIds.length : 0);
      }
      recordTemplateStats(decoded);
      return { decoded, malformed: false };
    } catch (error) {
      if (detail) detail.jsonParseMs = (detail.jsonParseMs || 0) + (now() - started);
      return { decoded: null, malformed: true, error };
    }
  }

  function logFallback(error) {
    if (warnedFallback) return;
    warnedFallback = true;
    try {
      console.warn("[typora-kernel-v2] v2 内核连续协议错误，回退 v1: " + String(error && error.message ? error.message : error));
    } catch { /* ignore */ }
  }

  let warnedStepFailure = false;
  function logStepFailure(error) {
    if (warnedStepFailure) return;
    warnedStepFailure = true;
    try {
      console.warn("[typora-kernel-v2] encode/step failure, fallback v1: " + String(error && error.message ? error.message : error));
    } catch { /* ignore */ }
  }

  // R5 结构化错误契约：decode/state 不变量失败经 error.kind/code/needsFullRebuild 上抛，
  // 由调用方走 Full 重建恢复，不落入 v1 fallback。
  function invariantError(kind, message) {
    const error = new Error("[typora-kernel-v2] " + message);
    error.code = kind === "decode_invariant" ? "V2_DECODE_INVARIANT" : "V2_STATE_INVARIANT";
    error.kind = kind;
    error.needsFullRebuild = true;
    return error;
  }

  function sendV2(tree, options) {
    const { kind, buildInitial, buildFull, detail, fallback, initialResync } = options;
    if (initialResync) probeBump("resync");
    let built = null;
    const runInitial = () => runStep(() => {
      built = buildInitial();
      return built;
    }, kind, detail);
    let first = runInitial();
    if (!first.malformed && first.decoded.status === 0) {
      return { ok: true, frame: "initial", built, decoded: first.decoded };
    }
    if (first.malformed || (first.decoded && first.decoded.status === 2)) probeBump("protocol_error");
    probeBump("resync");
    const retry = runStep(() => {
      built = buildFull();
      return built;
    }, "full", detail);
    if (!retry.malformed && retry.decoded.status === 0) {
      return { ok: true, frame: "retry", built, decoded: retry.decoded };
    }
    if (retry.malformed || (retry.decoded && retry.decoded.status === 2)) probeBump("protocol_error");
    tree.forceV1 = true;
    probeBump("fallbackCount");
    if (detail) detail.fallbackCount = (detail.fallbackCount || 0) + 1;
    logFallback((retry.error || first.error || (retry.decoded && retry.decoded.status) || (first.decoded && first.decoded.status)));
    return { ok: false, frame: "fallback", built, response: fallback() };
  }

  function commitFull(tree, built, viewport) {
    tree.meta = built.meta;
    tree.sentStyles = built.sentStyles;
    tree.sentTexts = built.sentTexts;
    tree.lastViewport = { width: viewport.width, height: viewport.height };
    tree.initialized = true;
    tree.v2Used = true;
    tree.needsV2Resync = false;
    tree.v1Synced = false;
  }

  function linesCopy(entry) {
    if (!entry || !Array.isArray(entry.lines)) return [];
    return entry.lines.map((line) => ({
      start: line.start,
      end: line.end,
      x: line.x,
      width: line.width,
      baseline: line.baseline,
    }));
  }

  function decodedToResponse(tree, decoded) {
    const removedKeyById = tree.removedKeyById || null;
    if (decoded.status !== 0) throw invariantError("decode_invariant", "unexpected non-ok status in response conversion");
    const full = (decoded.flags & 1) === 1;
    if (full) {
      tree.removedKeyById = null;
      tree.boxStates.clear();
      tree.lastLineRevs.clear();
      tree.lastLines.clear();
      if (decoded.boxes.length !== tree.liveNodes.size) {
        throw invariantError("decode_invariant", "full_snapshot box count mismatch");
      }
      const seenIds = new Set();
      for (const box of decoded.boxes) {
        if (seenIds.has(box.id)) throw invariantError("decode_invariant", "duplicate box node id");
        seenIds.add(box.id);
        const path = tree.idToPath.get(box.id);
        if (path === undefined || !tree.liveNodes.has(path)) {
          throw invariantError("decode_invariant", "output box references unknown node id " + box.id);
        }
        tree.boxStates.set(box.id, {
          rect: [box.rect[0], box.rect[1], box.rect[2], box.rect[3]],
          content: [box.content[0], box.content[1], box.content[2], box.content[3]],
        });
      }
      if (decoded.lines.length !== tree.liveNodes.size) {
        throw invariantError("decode_invariant", "full_snapshot line entry count mismatch");
      }
      const seenLineIds = new Set();
      for (const entry of decoded.lines) {
        if (seenLineIds.has(entry.id)) throw invariantError("decode_invariant", "duplicate line entry node id");
        seenLineIds.add(entry.id);
        const path = tree.idToPath.get(entry.id);
        if (path === undefined || !tree.liveNodes.has(path)) {
          throw invariantError("decode_invariant", "line entry references unknown node id " + entry.id);
        }
        tree.lastLineRevs.set(path, entry.rev);
        tree.lastLines.set(path, linesCopy(entry));
      }
      const entries = [];
      for (const path of tree.liveNodes.keys()) {
        const id = tree.pathToId.get(path);
        if (id === undefined) throw invariantError("state_invariant", "live node missing id for " + path);
        const live = tree.liveNodes.get(path);
        entries.push({ path: live && typeof live.applyPath === "string" ? live.applyPath : path, key: path, id });
      }
      entries.sort((a, b) => a.id - b.id);
      const nodes = [];
      for (const { path, key, id } of entries) {
        const box = tree.boxStates.get(id);
        if (!box) throw invariantError("decode_invariant", "missing box state for live node id " + id);
        const lines = tree.lastLines.get(key) || [];
        nodes.push({
          path,
          rect: [box.rect[0], box.rect[1], box.rect[2], box.rect[3]],
          content: [box.content[0], box.content[1], box.content[2], box.content[3]],
          lines: lines.map((line) => ({ ...line })),
        });
      }
      return { version: 0, engine: "typora-layout-rust", nodes };
    }

    // R3：Delta 只物化本帧 dirty（changed boxes/lines）与 removed 键，不再遍历全部 liveNodes；
    // 校验范围也收敛到 dirty 集，未变节点缺盒不再拖垮整帧（完整校验只在 Full 做）。
    const removed = [];
    for (const id of decoded.removedIds || []) {
      tree.boxStates.delete(id);
      const key = removedKeyById ? removedKeyById.get(id) : undefined;
      if (key !== undefined) removed.push(key);
    }
    const dirty = new Map();
    for (const box of decoded.boxes) {
      const key = tree.idToPath.get(box.id);
      if (key === undefined || !tree.liveNodes.has(key)) {
        throw invariantError("decode_invariant", "changed box references unknown node id " + box.id);
      }
      tree.boxStates.set(box.id, {
        rect: [box.rect[0], box.rect[1], box.rect[2], box.rect[3]],
        content: [box.content[0], box.content[1], box.content[2], box.content[3]],
      });
      dirty.set(key, box.id);
    }
    for (const entry of decoded.lines) {
      const key = tree.idToPath.get(entry.id);
      if (key === undefined || !tree.liveNodes.has(key)) {
        throw invariantError("decode_invariant", "changed line entry references unknown node id " + entry.id);
      }
      const previousRev = tree.lastLineRevs.get(key);
      if (previousRev === undefined || entry.rev > previousRev) {
        tree.lastLineRevs.set(key, entry.rev);
        tree.lastLines.set(key, linesCopy(entry));
        dirty.set(key, entry.id);
      }
    }
    const ordered = [...dirty.entries()].sort((a, b) => a[1] - b[1]);
    const nodes = [];
    for (const [key, id] of ordered) {
      const live = tree.liveNodes.get(key);
      const path = live && typeof live.applyPath === "string" ? live.applyPath : key;
      const box = tree.boxStates.get(id);
      if (!box) throw invariantError("decode_invariant", "missing box state for live node id " + id);
      const lines = tree.lastLines.get(key) || [];
      nodes.push({
        path,
        key,
        rect: [box.rect[0], box.rect[1], box.rect[2], box.rect[3]],
        content: [box.content[0], box.content[1], box.content[2], box.content[3]],
        lines: lines.map((line) => ({ ...line })),
      });
    }
    if (tree.removedKeyById === removedKeyById) tree.removedKeyById = null;
    return { version: 0, engine: "typora-layout-rust", delta: true, nodes, removed };
  }

  function decodedToResponseTimed(tree, decoded, detail) {
    const started = detail ? now() : 0;
    try {
      return decodedToResponse(tree, decoded);
    } catch (error) {
      if (error && error.kind === "decode_invariant") {
        probeBump("decodeErrors");
        if (detail) detail.decodeErrors = (detail.decodeErrors || 0) + 1;
      }
      throw error;
    } finally {
      if (detail) detail.materializeMs = (detail.materializeMs || 0) + (now() - started);
    }
  }

  function v1JsonStep(fnName, payload, detail) {
    const encoder = textEncoder;
    const decoder = textDecoder;
    let t0 = 0, t1 = 0, t2 = 0;
    if (detail) t0 = now();
    const input = encoder.encode(JSON.stringify(payload));
    if (detail) t1 = now();
    const pointer = api.alloc(input.length);
    new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
    const length = api[fnName](pointer, input.length);
    if (detail) t2 = now();
    const text = decoder.decode(new Uint8Array(api.memory.buffer, api.result_ptr(), length));
    const response = JSON.parse(text);
    if (detail) {
      const t3 = now();
      detail.jsonEncodeMs = (detail.jsonEncodeMs || 0) + (t1 - t0);
      detail.wasmCallMs = (detail.wasmCallMs || 0) + (t2 - t1);
      detail.jsonParseMs = (detail.jsonParseMs || 0) + (t3 - t2);
      detail.responseBytes = (detail.responseBytes || 0) + length;
      detail.kernelCalls = (detail.kernelCalls || 0) + 1;
    }
    return response;
  }

  function remapV1ResponsePaths(tree, response) {
    if (!response || !Array.isArray(response.nodes)) return response;
    for (const node of response.nodes) {
      if (!node) continue;
      const live = tree.liveNodes.get(node.path);
      if (live && typeof live.applyPath === "string" && live.applyPath !== node.path) node.path = live.applyPath;
    }
    return response;
  }

  function remapV1RequestResponsePaths(nodes, response) {
    if (!response || !Array.isArray(response.nodes) || !Array.isArray(nodes)) return response;
    const map = new Map();
    for (const node of nodes) {
      if (node && typeof node.path === "string" && typeof node.applyPath === "string") map.set(node.path, node.applyPath);
    }
    if (!map.size) return response;
    for (const box of response.nodes) {
      if (!box) continue;
      const mapped = map.get(box.path);
      if (mapped && mapped !== box.path) box.path = mapped;
    }
    return response;
  }

  function v1FullDeltaResponse(tree, viewport, detail) {
    const nodes = materializeLiveNodes(tree);
    const response = v1JsonStep("layout_delta_len", {
      tree: tree.key,
      viewport: { width: viewport.width, height: viewport.height },
      reset: true,
      remove: [],
      upsert: nodes,
    }, detail);
    return remapV1ResponsePaths(tree, response);
  }

  function layoutV2(request, detail) {
    const treeKey = String(request && request.tree != null && request.tree !== "" ? request.tree : "default");
    const tree = treeFor(treeKey);
    tree.v2Used = true;
    const viewport = normalizeViewport(request && request.viewport);
    reconcileFullLiveNodes(tree, Array.isArray(request && request.nodes) ? request.nodes : []);
    const initialResync = false;
    const result = sendV2(tree, {
      kind: "full",
      initialResync,
      buildInitial: () => buildFullFrame(tree, viewport, detail),
      buildFull: () => buildFullFrame(tree, viewport, detail),
      detail,
      fallback: () => v1JsonStep("layout_len", request, detail),
    });
    if (!result.ok) {
      tree.forceV1 = true;
      return result.response;
    }
    const response = decodedToResponseTimed(tree, result.decoded, detail);
    commitFull(tree, result.built, viewport);
    return response;
  }

  function layoutDeltaV1(delta, detail) {
    const treeKey = String(delta && delta.tree != null ? delta.tree : "default");
    const tree = trees.get(treeKey);
    if (!tree || !tree.v2Used) {
      return v1JsonStep("layout_delta_len", delta, detail);
    }
    // 该 tree 曾走过 v2：保持逻辑 live 树同步，再用 v1 全量 delta（reset）返回完整盒。
    applyDeltaToLiveNodes(tree, delta);
    const viewport = normalizeViewport(delta && delta.viewport);
    tree.needsV2Resync = true;
    const response = v1FullDeltaResponse(tree, viewport, detail);
    tree.v1Synced = true;
    return response;
  }

  function layoutDeltaV2(delta, detail) {
    const treeKey = String(delta && delta.tree != null ? delta.tree : "default");
    const tree = treeFor(treeKey);
    tree.v2Used = true;
    const viewport = normalizeViewport(delta && delta.viewport);

    if (delta.reset === true || !tree.initialized || tree.needsV2Resync) {
      const explicitReset = delta.reset === true;
      if (explicitReset) {
        reconcileFullLiveNodes(tree, Array.isArray(delta.upsert) ? delta.upsert : []);
      } else {
        applyDeltaToLiveNodes(tree, delta);
        reconcileFullLiveNodes(tree, [...tree.liveNodes.values()]);
      }
      const initialResync = tree.initialized;
      const result = sendV2(tree, {
        kind: "full",
        initialResync,
        buildInitial: () => buildFullFrame(tree, viewport, detail),
        buildFull: () => buildFullFrame(tree, viewport, detail),
        detail,
        fallback: () => v1FullDeltaResponse(tree, viewport, detail),
      });
      if (!result.ok) {
        tree.forceV1 = true;
        tree.v1Synced = true;
        return result.response;
      }
      const response = decodedToResponseTimed(tree, result.decoded, detail);
      commitFull(tree, result.built, viewport);
        return response;
    }

    const opsPrepStarted = detail ? now() : 0;
    const localSentStyles = new Set(tree.sentStyles);
    const localSentTexts = new Set(tree.sentTexts);
    const pendingMeta = new Map(tree.meta);
    const ops = [];
    const removedKeyById = new Map();
    tree.removedKeyById = removedKeyById;
    let needFull = false;

    if (!sameViewport(tree.lastViewport, viewport)) {
      ops.push({ op: OP_SET_VIEWPORT, viewport });
    }

    const removePaths = new Set(Array.isArray(delta.remove) ? delta.remove : []);
    const topRemovals = [];
    for (const path of removePaths) {
      if (!tree.liveNodes.has(path)) continue;
      let ancestorRemoved = false;
      let cursor = tree.liveNodes.get(path) ? tree.liveNodes.get(path).parent : null;
      while (cursor != null) {
        if (removePaths.has(cursor) && tree.liveNodes.has(cursor)) {
          ancestorRemoved = true;
          break;
        }
        const parentNode = tree.liveNodes.get(cursor);
        cursor = parentNode ? parentNode.parent : null;
      }
      if (!ancestorRemoved) topRemovals.push(path);
    }
    topRemovals.sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    for (const path of topRemovals) {
      const id = tree.pathToId.get(path);
      if (id === undefined) continue;
      ops.push({ op: OP_REMOVE_SUBTREE, nodeId: id });
      deleteSubtreeState(tree, path, removedKeyById);
    }
    // 兜底：remove 列表里仍残留在 live 的路径（例如祖先不在 live）直接清理。
    for (const path of removePaths) {
      if (tree.liveNodes.has(path)) deleteSubtreeState(tree, path, removedKeyById);
    }

    const upserts = Array.isArray(delta.upsert) ? delta.upsert : [];
    if (detail) {
      detail.upserts = (detail.upserts || 0) + upserts.length;
      detail.textChanged = detail.textChanged || 0;
      detail.textBuilds = detail.textBuilds || 0;
      detail.textReuseHits = detail.textReuseHits || 0;
      detail.textRefHits = detail.textRefHits || 0;
      detail.textCompareHits = detail.textCompareHits || 0;
      detail.textCompareSkipped = detail.textCompareSkipped || 0;
      detail.styleSigCalls = detail.styleSigCalls || 0;
      detail.styleSigBuilds = detail.styleSigBuilds || 0;
      detail.styleSigCacheHits = detail.styleSigCacheHits || 0;
      detail.styleSigReuseHits = detail.styleSigReuseHits || 0;
      detail.extraKeyChecks = detail.extraKeyChecks || 0;
      detail.extraKeyReuseHits = detail.extraKeyReuseHits || 0;
    }
    const oldEntries = new Map();
    const newNodes = [];
    for (const node of upserts) {
      if (!node || typeof node.path !== "string") continue;
      if (tree.liveNodes.has(node.path) && tree.meta.has(node.path)) {
        oldEntries.set(node.path, tree.liveNodes.get(node.path));
      } else {
        newNodes.push(node);
      }
    }
    // 为新节点分配 NodeId（按请求顺序，保持兄弟 tie-break 与 v1 遍历一致）。
    for (const node of newNodes) allocateNodeId(tree, node.path, node);
    // 更新 liveNodes 到当前逻辑状态；父节点可能在同一批 upsert 中。
    for (const node of upserts) {
      if (!node || typeof node.path !== "string") continue;
      if (!tree.pathToId.has(node.path)) allocateNodeId(tree, node.path, node);
      else syncEntryNodeId(node, tree.pathToId.get(node.path));
      tree.liveNodes.set(node.path, node);
    }
    // 伪节点/旧 path 清理：删除 upsert 中但 meta 缺失的旧残影（正常不会发生）。
    for (const path of oldEntries.keys()) pendingMeta.delete(path);
    for (const node of newNodes) pendingMeta.delete(node.path);

    const ensureStyleOp = (styleId) => {
      if (localSentStyles.has(styleId)) return;
      const style = tree.styleById.get(styleId);
      if (style === undefined) throw new Error("[typora-kernel-v2] missing style id " + styleId);
      ops.push({ op: OP_UPSERT_STYLE, styleId, style });
      localSentStyles.add(styleId);
    };
    const ensureTextOp = (textId, bytes = null) => {
      if (localSentTexts.has(textId)) return;
      const bundle = tree.textById.get(textId);
      if (bundle === undefined) throw new Error("[typora-kernel-v2] missing text id " + textId);
      ops.push({ op: OP_UPSERT_TEXT, textId, bundle, bytes: bytes instanceof Uint8Array ? bytes : null });
      localSentTexts.add(textId);
    };

    // 新节点：按已分配 NodeId 升序 InsertNode（父先于子；内核要求 id 单调 > high_water）。
    const newNodeSet = new Set(newNodes.map((node) => node.path));
    const sortedNew = newNodes.slice().sort((a, b) => {
      const ia = tree.pathToId.get(a.path);
      const ib = tree.pathToId.get(b.path);
      if (ia !== undefined && ib !== undefined && ia !== ib) return ia - ib;
      const da = String(a.path).split("/").length;
      const db = String(b.path).split("/").length;
      return da - db;
    });
    for (const node of sortedNew) {
      const parentId = node.parent == null ? ROOT_SENTINEL : tree.pathToId.get(node.parent);
      if (node.parent != null && parentId === undefined) {
        throw invariantError("state_invariant", "new node missing parent " + String(node.parent));
      }
      const prepared = prepareNodePayload(tree, node);
      ensureStyleOp(prepared.record.styleId);
      if (prepared.record.firstLine) ensureStyleOp(prepared.record.firstLine.styleId);
      ensureTextOp(prepared.record.textId, prepared.bytes);
      ops.push({ op: OP_INSERT_NODE, record: prepared.record });
      pendingMeta.set(node.path, prepared.meta);
    }

    // 既有节点：移动/样式/文本/附加字段差异。
    const resolveInlinePath = (path) => resolveInlineId(tree, path);
    for (const node of upserts) {
      if (!node || typeof node.path !== "string") continue;
      if (newNodeSet.has(node.path)) continue;
      const oldNode = oldEntries.get(node.path);
      const oldMeta = pendingMeta.get(node.path) || tree.meta.get(node.path);
      if (!oldNode || !oldMeta) {
        // 没有 v2 元数据的旧 live 节点：用 Full 自愈补齐。
        needFull = true;
        continue;
      }
      if (!extraKeyMatchesMeta(node, oldMeta, detail)) {
        // 无对应 delta op（firstLine/transformCB 等）：收敛为同 tree_key Full 自愈。
        needFull = true;
        continue;
      }
      const newExtraKey = oldMeta.extraKey;
      const oldParentPath = oldNode.parent == null ? null : oldNode.parent;
      const newParentPath = node.parent == null ? null : node.parent;
      const oldOrder = intOf(oldNode.orderIndex == null ? 0 : oldNode.orderIndex);
      const newOrder = intOf(node.orderIndex == null ? 0 : node.orderIndex);
      if (oldParentPath !== newParentPath || oldOrder !== newOrder) {
        const parentId = newParentPath == null ? ROOT_SENTINEL : tree.pathToId.get(newParentPath);
        if (newParentPath != null && parentId === undefined) {
          needFull = true;
        } else {
          ops.push({ op: OP_MOVE_NODE, nodeId: tree.pathToId.get(node.path), parentId, order: newOrder });
        }
      }
      const styleRef = styleInputRefOf(node.style);
      let newStyleSig;
      if (oldMeta.styleRef === styleRef && oldMeta.styleSig !== undefined) {
        newStyleSig = oldMeta.styleSig;
        if (detail) detail.styleSigReuseHits = (detail.styleSigReuseHits || 0) + 1;
      } else {
        newStyleSig = styleRef ? styleSignature(styleRef, detail) : EMPTY_STYLE_SIGNATURE;
      }
      let styleId = oldMeta.styleId;
      if (newStyleSig !== oldMeta.styleSig) {
        styleId = getOrCreateStyleId(tree, node.style || {}, newStyleSig);
        if (styleId !== oldMeta.styleId) {
          ensureStyleOp(styleId);
          ops.push({ op: OP_SET_STYLE, nodeId: tree.pathToId.get(node.path), styleId });
        }
      }
      const defaultMetricsRev = currentMetricsRev();
      const metricsRev = textMetricsRevOf(node, defaultMetricsRev);
      const oldBundle = oldMeta.bundleId != null ? tree.textById.get(oldMeta.bundleId) : undefined;
      let bundle = null;
      let bundleUnchanged = false;
      if (oldBundle) {
        // Gate B deck 切口1：先命中按节点缓存的引用与轻量键；未命中时才按规范化字段对旧 bundle
        // 做轻量等价校验。任一命中都复用旧 bundleId/bundleKey，跳过 buildTextBundle 分配与
        // 递归深比较；未命中才走 build + registry canonical key。
        if (cachedTextSourceMatches(oldMeta, node, metricsRev, tree.nodeIdEpoch)) {
          bundleUnchanged = true;
          if (detail) detail.textRefHits = (detail.textRefHits || 0) + 1;
        } else if (textSourceMatchesBundle(node, oldBundle, resolveInlinePath, defaultMetricsRev)) {
          bundleUnchanged = true;
          if (detail) detail.textCompareHits = (detail.textCompareHits || 0) + 1;
        }
        if (detail) detail.textCompareSkipped = (detail.textCompareSkipped || 0) + 1;
      }
      if (!bundleUnchanged) {
        bundle = buildTextBundle(node, resolveInlinePath, defaultMetricsRev);
        if (detail) {
          detail.textChanged = (detail.textChanged || 0) + 1;
          detail.textBuilds = (detail.textBuilds || 0) + 1;
        }
      } else if (detail) {
        detail.textReuseHits = (detail.textReuseHits || 0) + 1;
      }
      let bundleKey = oldMeta.bundleKey;
      let textId = oldMeta.bundleId;
      if (textRegistry) {
        // Wire meta cache: reuse the previous TextId without re-encoding canonical bytes
        // when the bundle is structurally identical. With a registry we never build the
        // legacy JSON string key (it used to be an unconditional JSON.stringify per upsert).
        if (!bundleUnchanged) {
          const interned = getOrCreateTextId(tree, bundle);
          bundleKey = interned.bundleKey;
          if (interned.textId !== oldMeta.bundleId) {
            textId = interned.textId;
            ensureTextOp(textId, interned.bytes);
            ops.push({ op: OP_SET_TEXT, nodeId: tree.pathToId.get(node.path), textId });
          }
        }
      } else if (!bundleUnchanged) {
        const legacyBundleKey = JSON.stringify(bundle);
        bundleKey = legacyBundleKey;
        if (legacyBundleKey !== oldMeta.bundleKey) {
          const interned = getOrCreateTextId(tree, bundle);
          bundleKey = interned.bundleKey;
          if (interned.textId !== oldMeta.bundleId) {
            textId = interned.textId;
            ensureTextOp(textId, interned.bytes);
            ops.push({ op: OP_SET_TEXT, nodeId: tree.pathToId.get(node.path), textId });
          }
        }
      }
      pendingMeta.set(node.path, {
        styleId,
        styleSig: newStyleSig,
        styleRef,
        bundleId: textId,
        bundleKey,
        extraKey: newExtraKey,
        extraTag: oldMeta.extraTag,
        extraColSpan: oldMeta.extraColSpan,
        extraRowSpan: oldMeta.extraRowSpan,
        extraTcb: oldMeta.extraTcb,
        extraIntrinsic: oldMeta.extraIntrinsic,
        extraIntrinsic0: oldMeta.extraIntrinsic0,
        extraIntrinsic1: oldMeta.extraIntrinsic1,
        extraFirst: oldMeta.extraFirst,
        extraFirstPresent: oldMeta.extraFirstPresent,
        extraFirstStyleRef: node.firstLine ? styleInputRefOf(node.firstLine.style) : oldMeta.extraFirstStyleRef,
        extraFirstStyleSig: oldMeta.extraFirstStyleSig,
        extraFirstFontMetrics: oldMeta.extraFirstFontMetrics,
        order: newOrder,
        parentPath: newParentPath,
        textCacheEpoch: tree.nodeIdEpoch,
        textCacheRev: metricsRev,
        textCacheText: node.text,
        textCacheInline: node.inline,
        textCacheTextMetrics: node.textMetrics,
        textCacheFontMetrics: node.fontMetrics,
      });
    }

    if (detail) detail.opsPrepMs = (detail.opsPrepMs || 0) + (now() - opsPrepStarted);
    if (needFull) {
      const result = sendV2(tree, {
        kind: "full",
        initialResync: true,
        buildInitial: () => buildFullFrame(tree, viewport, detail),
        buildFull: () => buildFullFrame(tree, viewport, detail),
        detail,
        fallback: () => v1FullDeltaResponse(tree, viewport, detail),
      });
      if (!result.ok) {
        tree.forceV1 = true;
        tree.v1Synced = true;
        return result.response;
      }
      const response = decodedToResponseTimed(tree, result.decoded, detail);
      commitFull(tree, result.built, viewport);
        return response;
    }

    // 本帧只有 paint/no-op 变化（例如 class 切换后 CompiledStyle 未变）：
    // 不调用 kernel_step，clean/空 op 帧严格 0 内核调用。
    if (ops.length === 0) {
      tree.meta = pendingMeta;
      tree.sentStyles = localSentStyles;
      tree.sentTexts = localSentTexts;
      tree.lastViewport = { width: viewport.width, height: viewport.height };
      tree.initialized = true;
      return decodedToResponseTimed(tree, { status: 0, flags: 0, boxes: [], lines: [], removedIds: [] }, detail);
    }

    // 编码 Delta 帧。
    const buildDelta = () => {
      const started = detail ? now() : 0;
      const frameId = nextFrameId();
      const w = new ByteWriter();
      const typedStyle = isTypedCompiledStyleEnabled();
      const deltaFlags = (globalThis.__typoraDisableTemplateCache === true ? FRAME_DISABLE_TEMPLATE : 0)
        | (typedStyle ? FRAME_TYPED_STYLE : 0);
      writeHeader(w, 1, deltaFlags, frameId, viewport, tree.key);
      w.varint(ops.length);
      for (const op of ops) {
        w.u8(op.op);
        if (op.op === OP_SET_VIEWPORT) {
          w.f32(op.viewport.width);
          w.f32(op.viewport.height);
          w.f32(op.viewport.dpr == null ? 1 : op.viewport.dpr);
        } else if (op.op === OP_REMOVE_SUBTREE) {
          w.varint(op.nodeId);
        } else if (op.op === OP_INSERT_NODE) {
          encodeNodeRecord(w, op.record);
        } else if (op.op === OP_MOVE_NODE) {
          w.varint(op.nodeId);
          w.varint(op.parentId == null ? ROOT_SENTINEL : op.parentId);
          w.varint(op.order);
        } else if (op.op === OP_SET_STYLE) {
          w.varint(op.nodeId);
          w.varint(op.styleId);
        } else if (op.op === OP_SET_TEXT) {
          w.varint(op.nodeId);
          w.varint(op.textId);
        } else if (op.op === OP_SET_CHILDREN_ORDER) {
          w.varint(op.parentId == null ? ROOT_SENTINEL : op.parentId);
          w.varint(op.childIds.length);
          for (const id of op.childIds) w.varint(id);
        } else if (op.op === OP_INVALIDATE) {
          w.u8(op.kind);
          if (op.nodeId == null) {
            w.u8(0);
          } else {
            w.u8(1);
            w.varint(op.nodeId);
          }
        } else if (op.op === OP_UPSERT_STYLE) {
          w.varint(op.styleId);
          encodeStyleRecord(w, op.style, typedStyle);
        } else if (op.op === OP_UPSERT_TEXT) {
          w.varint(op.textId);
          if (op.bytes) w.appendBytes(op.bytes);
          else encodeTextBundle(w, op.bundle);
        } else {
          throw new Error("[typora-kernel-v2] unsupported delta op " + op.op);
        }
      }
      const bytes = w.finish();
      if (detail) detail.jsonEncodeMs = (detail.jsonEncodeMs || 0) + (now() - started);
      return { bytes, frameId };
    };

    const result = sendV2(tree, {
      kind: "delta",
      initialResync: false,
      buildInitial: buildDelta,
      buildFull: () => buildFullFrame(tree, viewport, detail),
      detail,
      fallback: () => v1FullDeltaResponse(tree, viewport, detail),
    });
    if (!result.ok) {
      tree.forceV1 = true;
      tree.v1Synced = true;
      return result.response;
    }
    const response = decodedToResponseTimed(tree, result.decoded, detail);
    if (result.frame === "retry") {
      commitFull(tree, result.built, viewport);
    } else {
      tree.meta = pendingMeta;
      tree.sentStyles = localSentStyles;
      tree.sentTexts = localSentTexts;
      tree.lastViewport = { width: viewport.width, height: viewport.height };
      tree.initialized = true;
    }
    return response;
  }

  function layout(request, detail) {
    if ((forceV2 || isKernelV2Enabled()) && typeof api.kernel_step === "function") {
      try {
        return layoutV2(request, detail);
      } catch (error) {
        if (error && error.needsFullRebuild === true) throw error;
        probeBump("fallbackCount");
        if (detail) detail.fallbackCount = (detail.fallbackCount || 0) + 1;
        logStepFailure(error);
        return remapV1RequestResponsePaths(request && request.nodes, v1JsonStep("layout_len", request, detail));
      }
    }
    return v1JsonStep("layout_len", request, detail);
  }

  function layoutDeltaImpl(delta, detail) {
    const wanted = (forceV2 || isKernelV2Enabled()) && typeof api.kernel_step === "function";
    if (!wanted) return layoutDeltaV1(delta, detail);
    const treeKey = String(delta && delta.tree != null ? delta.tree : "default");
    const tree = trees.get(treeKey);
    if (!forceV2) {
      if (!tree || !tree.initialized) {
        if (!(delta && delta.reset === true)) {
          return layoutDeltaV1(delta, detail);
        }
      } else if (tree.forceV1) {
        return layoutDeltaV1(delta, detail);
      } else if (!isKernelV2Enabled()) {
        return layoutDeltaV1(delta, detail);
      }
    }
    try {
      return layoutDeltaV2(delta, detail);
    } catch (error) {
      if (error && error.needsFullRebuild === true) throw error;
      probeBump("fallbackCount");
      if (detail) detail.fallbackCount = (detail.fallbackCount || 0) + 1;
      logStepFailure(error);
      const t = treeFor(treeKey);
      t.v2Used = true;
      applyDeltaToLiveNodes(t, delta);
      t.needsV2Resync = true;
      return v1FullDeltaResponse(t, normalizeViewport(delta && delta.viewport), detail);
    }
  }

  function resolveTemplateMarks(tree, nodes, rawMarks) {
    const marks = [];
    const seenNodes = new Set();
    const seenTemplates = new Set();
    for (const raw of rawMarks) {
      let templateId = null;
      let nodeId = null;
      if (Array.isArray(raw)) {
        const target = raw[0];
        templateId = raw[1];
        if (typeof target === "string") nodeId = tree.pathToId.get(target);
        else if (target && typeof target === "object") nodeId = target.path != null ? tree.pathToId.get(target.path) : target.nodeId;
        else nodeId = Number(target);
      } else if (raw && typeof raw === "object") {
        templateId = raw.templateId != null ? raw.templateId : raw.template_id;
        if (raw.path != null) nodeId = tree.pathToId.get(String(raw.path));
        else if (raw.nodeId != null) nodeId = raw.nodeId;
        else if (raw.node && raw.node.path != null) nodeId = tree.pathToId.get(String(raw.node.path));
        else if (raw.preorderIndex != null) {
          const entry = nodes[Number(raw.preorderIndex)];
          nodeId = entry ? tree.pathToId.get(entry.path) : undefined;
        }
      }
      templateId = Number(templateId);
      nodeId = Number(nodeId);
      if (!Number.isInteger(nodeId) || nodeId <= 0 || !Number.isInteger(templateId) || templateId <= 0) {
        return { error: "invalid template mark" };
      }
      if (seenNodes.has(nodeId) || seenTemplates.has(templateId)) {
        return { error: "duplicate template mark" };
      }
      seenNodes.add(nodeId);
      seenTemplates.add(templateId);
      marks.push({ nodeId, templateId });
    }
    return { marks };
  }

  function warmTemplateFrame(request = {}) {
    try {
      if (typeof api.kernel_step !== "function") return { ok: false, error: "kernel_step unavailable" };
      const treeKey = String(request.treeKey != null ? request.treeKey : (request.tree != null ? request.tree : ""));
      if (!treeKey) return { ok: false, error: "missing warm treeKey" };
      const viewport = normalizeViewport(request.viewport);
      const nodes = Array.isArray(request.nodes) ? request.nodes : (Array.isArray(request.entries) ? request.entries : []);
      const tree = createTreeState(treeKey);
      reconcileFullLiveNodes(tree, nodes);
      const rawMarks = Array.isArray(request.templateMarks) ? request.templateMarks : (Array.isArray(request.marks) ? request.marks : []);
      const resolved = resolveTemplateMarks(tree, nodes, rawMarks);
      if (resolved.error) return { ok: false, error: resolved.error };
      const disable = request.disableTemplate === true || globalThis.__typoraDisableTemplateCache === true;
      const flags = FRAME_WARM_TEMPLATE | (disable ? FRAME_DISABLE_TEMPLATE : 0);
      const built = buildFullFrame(tree, viewport, null, { flags, templateMarks: resolved.marks });
      const output = rawStep(built.bytes, "full", null);
      const decoded = decodeOutputFrame(output);
      recordTemplateStats(decoded);
      return {
        ok: decoded.status === 0,
        status: decoded.status,
        templateHits: decoded.stats.templateHits,
        templateMisses: decoded.stats.templateMisses,
        templateEntries: decoded.stats.templateEntries,
        templateBytes: decoded.stats.templateBytes,
        cacheHits: decoded.stats.cacheHits,
        cacheMisses: decoded.stats.cacheMisses,
        warmNodes: nodes.length,
        ...(decoded.status === 0 ? {} : { error: "kernel status " + decoded.status }),
      };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  }

  function resetWarmTree(treeKey, viewport, request = {}) {
    try {
      if (typeof api.kernel_step !== "function") return { ok: false, error: "kernel_step unavailable" };
      const key = String(treeKey != null ? treeKey : "");
      if (!key) return { ok: false, error: "missing warm treeKey" };
      const vp = normalizeViewport(viewport);
      const disable = request.disableTemplate === true || globalThis.__typoraDisableTemplateCache === true;
      const flags = FRAME_WARM_TEMPLATE | (disable ? FRAME_DISABLE_TEMPLATE : 0);
      const frameId = nextFrameId();
      const w = new ByteWriter();
      writeHeader(w, 1, flags, frameId, vp, key);
      w.varint(1);
      w.u8(OP_RESET);
      const output = rawStep(w.finish(), "delta", null);
      const decoded = decodeOutputFrame(output);
      recordTemplateStats(decoded);
      trees.delete(key);
      return {
        ok: decoded.status === 0,
        status: decoded.status,
        templateHits: decoded.stats.templateHits,
        templateMisses: decoded.stats.templateMisses,
        templateEntries: decoded.stats.templateEntries,
        templateBytes: decoded.stats.templateBytes,
      };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  }

  function getTemplateStats() {
    return {
      hits: lastTemplateStats.hits,
      misses: lastTemplateStats.misses,
      entries: lastTemplateStats.entries,
      bytes: lastTemplateStats.bytes,
      last: { ...lastTemplateStats },
      total: { hits: totalTemplateStats.hits, misses: totalTemplateStats.misses, frames: totalTemplateStats.frames },
      templateHits: lastTemplateStats.hits,
      templateMisses: lastTemplateStats.misses,
      templateEntries: lastTemplateStats.entries,
      templateBytes: lastTemplateStats.bytes,
    };
  }

  return {
    layout,
    layoutDelta: (typeof api.layout_delta_len === "function" || typeof api.kernel_step === "function") ? layoutDeltaImpl : null,
    kernelV2Available: typeof api.kernel_step === "function",
    warmTemplateFrame,
    resetWarmTree,
    getTemplateStats,
  };
}

export default createWasmKernel;
