/**
 * B18 Step2a：wasm 布局内核的唯一 ABI 边界（LK2/LKO2 二进制帧）。
 *
 * 传输：
 *   - layout()/layoutDelta() 统一经 api.kernel_step 二进制帧（Full/Delta）。
 *   - 状态 1(resync_needed)/2(protocol_error) 或输出不合法：同 tree_key/NodeId 自动发一次 Full 帧自愈；
 *     再次失败抛结构化 V2_DECODE_INVARIANT / V2_STATE_INVARIANT（needsFullRebuild=true）。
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

const textEncoder = (() => { let e = null; return { encode(input) { return (e || (e = typeof globalThis.TextEncoder === "function" ? new globalThis.TextEncoder() : new globalThis.__typoraWxTextCodec.TextEncoderShim())).encode(input); } }; })();
const textDecoderFatal = (() => { let d = null; return { decode(input) { return (d || (d = typeof globalThis.TextDecoder === "function" ? new globalThis.TextDecoder("utf-8", { fatal: true }) : new globalThis.__typoraWxTextCodec.TextDecoderShim("utf-8", { fatal: true }))).decode(input); } }; })();
const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
const f64Scratch = new Float64Array(1);
const f64Bytes = new Uint8Array(f64Scratch.buffer);
const f32Bytes = new Uint8Array(f32Scratch.buffer);

function now() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

// J1 opsPrep 探针：Level0 仅 detail 存在时累积粗分段/计数；Level1 深剖析由
// globalThis.__typoraOpsPrepDeep === true 或 detail.opsPrepDeep === true 开启。
const OP_TRACE_FIELD = {
  [OP_SET_VIEWPORT]: "opsSetViewport",
  [OP_INSERT_NODE]: "opsInsertNode",
  [OP_REMOVE_SUBTREE]: "opsRemoveSubtree",
  [OP_MOVE_NODE]: "opsMoveNode",
  [OP_SET_STYLE]: "opsSetStyle",
  [OP_SET_TEXT]: "opsSetText",
  [OP_SET_CHILDREN_ORDER]: "opsSetChildrenOrder",
  [OP_INVALIDATE]: "opsInvalidate",
  [OP_UPSERT_STYLE]: "opsUpsertStyle",
  [OP_UPSERT_TEXT]: "opsUpsertText",
  [OP_RESET]: "opsReset",
};
let activeInternDetail = null;
let activeOpsPrepFlags = null;

// DeckOps2：每帧首次进入 layout 时把热路径开关与深剖析标志读取一次，避免每个新节点
// 反复访问 globalThis（Window 命名属性）造成数百次慢查找；离开帧恢复旧值。
// DeckOps6：level0 帧内热路径计数先写入小型 Float64Array，帧尾一次性回写 detail，
// 避免每节点对 100+ 字段 detail 对象做数千次读改写；深剖析/关态保持逐次直写。
const ACC_PREPARE_CALLS = 0;
const ACC_STYLE_NEW_CALLS = 1;
const ACC_STYLE_CALLS = 2;
const ACC_STYLE_NEW_BUILDS = 3;
const ACC_STYLE_BUILDS = 4;
const ACC_STYLE_LAST_CHECKS = 5;
const ACC_STYLE_LAST_HITS = 6;
const ACC_STYLE_CONTENT_HITS = 7;
const ACC_STYLE_PAIRS_TOTAL = 8;
const ACC_STYLE_PAIRS_REUSED = 9;
const ACC_STYLE_PAIRS_ENCODED = 10;
const ACC_STYLE_ID_LOOKUPS = 11;
const ACC_STYLE_ID_MISSES = 12;
const ACC_EXTRA_KEY_BUILDS = 13;
const ACC_NEW_TEXT_CALLS = 14;
const ACC_TEXT_INLINE_BUILT = 15;
const ACC_NEW_TEXT_CACHE_HITS = 16;
const ACC_INTERN_CALLS = 17;
const ACC_INTERN_CREATED = 18;
const ACC_INTERN_TOTAL_BYTES = 19;
const ACC_INTERN_KEY_CHARS = 20;
const ACC_META_OVERLAY_WRITES = 21;
const ACC_STYLE_OP_CHECKS = 22;
const ACC_STYLE_OP_ADDED = 23;
const ACC_TEXT_OP_CHECKS = 24;
const ACC_TEXT_OP_ADDED = 25;
// DeckOps7：小于该 upsert 数的帧跳过帧级累加器与帧尾回写，直接走 detail 计数路径。
const DECK_OPS7_ACC_MIN_UPSERTS = 8;

function flushDeckOps6Acc(acc, detail) {
  if (!detail || acc === null) return;
  let v = acc[ACC_PREPARE_CALLS];
  if (v !== 0) detail.prepareNodePayloadCalls = (detail.prepareNodePayloadCalls || 0) + v;
  v = acc[ACC_STYLE_NEW_CALLS];
  if (v !== 0) detail.styleSigNewCalls = (detail.styleSigNewCalls || 0) + v;
  v = acc[ACC_STYLE_CALLS];
  if (v !== 0) detail.styleSigCalls = (detail.styleSigCalls || 0) + v;
  v = acc[ACC_STYLE_NEW_BUILDS];
  if (v !== 0) detail.styleSigNewBuilds = (detail.styleSigNewBuilds || 0) + v;
  v = acc[ACC_STYLE_BUILDS];
  if (v !== 0) detail.styleSigBuilds = (detail.styleSigBuilds || 0) + v;
  v = acc[ACC_STYLE_LAST_CHECKS];
  if (v !== 0) detail.styleSigLastHitChecks = (detail.styleSigLastHitChecks || 0) + v;
  v = acc[ACC_STYLE_LAST_HITS];
  if (v !== 0) detail.styleSigLastHitHits = (detail.styleSigLastHitHits || 0) + v;
  v = acc[ACC_STYLE_CONTENT_HITS];
  if (v !== 0) detail.styleSigContentHits = (detail.styleSigContentHits || 0) + v;
  v = acc[ACC_STYLE_PAIRS_TOTAL];
  if (v !== 0) detail.styleSigPairsTotal = (detail.styleSigPairsTotal || 0) + v;
  v = acc[ACC_STYLE_PAIRS_REUSED];
  if (v !== 0) detail.styleSigPairsReused = (detail.styleSigPairsReused || 0) + v;
  v = acc[ACC_STYLE_PAIRS_ENCODED];
  if (v !== 0) detail.styleSigPairsEncoded = (detail.styleSigPairsEncoded || 0) + v;
  v = acc[ACC_STYLE_ID_LOOKUPS];
  if (v !== 0) detail.styleIdLookups = (detail.styleIdLookups || 0) + v;
  v = acc[ACC_STYLE_ID_MISSES];
  if (v !== 0) detail.styleIdMisses = (detail.styleIdMisses || 0) + v;
  v = acc[ACC_EXTRA_KEY_BUILDS];
  if (v !== 0) detail.extraKeyNewBuilds = (detail.extraKeyNewBuilds || 0) + v;
  v = acc[ACC_NEW_TEXT_CALLS];
  if (v !== 0) detail.newTextBuildCalls = (detail.newTextBuildCalls || 0) + v;
  v = acc[ACC_TEXT_INLINE_BUILT];
  if (v !== 0) detail.textInlineEntriesBuilt = (detail.textInlineEntriesBuilt || 0) + v;
  v = acc[ACC_NEW_TEXT_CACHE_HITS];
  if (v !== 0) detail.newTextBuildCacheHits = (detail.newTextBuildCacheHits || 0) + v;
  v = acc[ACC_INTERN_CALLS];
  if (v !== 0) detail.internCalls = (detail.internCalls || 0) + v;
  v = acc[ACC_INTERN_CREATED];
  if (v !== 0) detail.internCreated = (detail.internCreated || 0) + v;
  v = acc[ACC_INTERN_TOTAL_BYTES];
  if (v !== 0) detail.internTotalBytes = (detail.internTotalBytes || 0) + v;
  v = acc[ACC_INTERN_KEY_CHARS];
  if (v !== 0) detail.internKeyChars = (detail.internKeyChars || 0) + v;
  v = acc[ACC_META_OVERLAY_WRITES];
  if (v !== 0) detail.metaOverlayWrites = (detail.metaOverlayWrites || 0) + v;
  v = acc[ACC_STYLE_OP_CHECKS];
  if (v !== 0) detail.styleOpChecks = (detail.styleOpChecks || 0) + v;
  v = acc[ACC_STYLE_OP_ADDED];
  if (v !== 0) detail.styleOpAdded = (detail.styleOpAdded || 0) + v;
  v = acc[ACC_TEXT_OP_CHECKS];
  if (v !== 0) detail.textOpChecks = (detail.textOpChecks || 0) + v;
  v = acc[ACC_TEXT_OP_ADDED];
  if (v !== 0) detail.textOpAdded = (detail.textOpAdded || 0) + v;
}

function captureOpsPrepFrameFlags(detail) {
  const scope = typeof globalThis !== "undefined" ? globalThis : null;
  // DeckOps7：静态属性读取替代动态键查找闭包，避免 Chrome Window named-property 慢路径与每帧闭包分配。
  const bundleEncodeReuse = !(scope !== null && scope.__typoraDisableBundleEncodeReuse === true);
  const deckOps2 = !(scope !== null && scope.__typoraDisableDeckOps2 === true);
  const deckOps3 = !(scope !== null && scope.__typoraDisableDeckOps3 === true);
  const deckOps4 = !(scope !== null && scope.__typoraDisableDeckOps4 === true);
  const deckOps5 = !(scope !== null && scope.__typoraDisableDeckOps5 === true);
  const deckOps6 = !(scope !== null && scope.__typoraDisableDeckOps6 === true);
  const deckOps7 = !(scope !== null && scope.__typoraDisableDeckOps7 === true);
  const eventFastPath = !(scope !== null && scope.__typoraDisableEventFastPath === true);
  const newNodeStyleSigCache = !(scope !== null && scope.__typoraDisableNewNodeStyleSigCache === true);
  const styleSigLastHit = !(scope !== null && scope.__typoraDisableStyleSigLastHit === true);
  const newTextBundleBuildCache = bundleEncodeReuse
    && !(scope !== null && scope.__typoraDisableNewTextBundleBuildCache === true);
  return {
    deckOps2,
    deckOps3,
    deckOps4,
    deckOps5,
    deckOps6,
    deckOps7,
    eventFastPath,
    byteWriterFastPath: !(scope !== null && scope.__typoraDisableByteWriterFastPath === true),
    byteWriterPrealloc: !(scope !== null && scope.__typoraDisableByteWriterPrealloc === true),
    newNodeStyleSigCache,
    styleSigLastHit,
    styleSigFast: deckOps2 && deckOps4 && styleSigLastHit,
    bundleEncodeReuse,
    newTextBundleBuildCache,
    opsPrepDeep: !!(detail && detail.opsPrepDeep === true)
      || !!(scope !== null && scope.__typoraOpsPrepDeep === true),
    deckOps6Acc: null,
    deckOps6AccEligible: deckOps6 && deckOps2 && deckOps3 && deckOps4 && deckOps5
      && bundleEncodeReuse && newTextBundleBuildCache && newNodeStyleSigCache && styleSigLastHit,
  };
}

function opsPrepDeepActive(detail) {
  if (!detail) return false;
  if (activeOpsPrepFlags !== null) return activeOpsPrepFlags.opsPrepDeep;
  if (detail.opsPrepDeep === true) return true;
  return typeof globalThis !== "undefined" && globalThis.__typoraOpsPrepDeep === true;
}

function markOpsPrepDeep(detail) {
  if (detail && typeof globalThis !== "undefined" && globalThis.__typoraOpsPrepDeep === true) {
    detail.opsPrepDeep = true;
  }
}

function finishTimedCheck(detail, deep, started, timingField, result, failField = "") {
  if (result === false && failField && detail) detail[failField] = (detail[failField] || 0) + 1;
  if (deep) detail[timingField] = (detail[timingField] || 0) + (now() - started);
  return result;
}

function finishStyleSig(detail, deep, started, signature, scope = "") {
  if (deep) {
    const elapsed = now() - started;
    detail.opsPrepStyleSigMs = (detail.opsPrepStyleSigMs || 0) + elapsed;
    if (scope === "new") detail.opsPrepNewStyleSigMs = (detail.opsPrepNewStyleSigMs || 0) + elapsed;
    else if (scope === "existing") detail.opsPrepExistingStyleSigMs = (detail.opsPrepExistingStyleSigMs || 0) + elapsed;
  }
  return signature;
}

function flushDeltaOpsCounters(ops, detail) {
  const total = ops.length;
  if (total === 0) return;
  detail.opsPushCalls = (detail.opsPushCalls || 0) + total;
  detail.opsTotal = (detail.opsTotal || 0) + total;
  let viewport = 0, insert = 0, remove = 0, move = 0, setStyle = 0, setText = 0, childOrder = 0, invalidate = 0, upsertStyle = 0, upsertText = 0, reset = 0;
  for (let index = 0; index < total; index += 1) {
    switch (ops[index].op) {
      case OP_SET_VIEWPORT: viewport += 1; break;
      case OP_INSERT_NODE: insert += 1; break;
      case OP_REMOVE_SUBTREE: remove += 1; break;
      case OP_MOVE_NODE: move += 1; break;
      case OP_SET_STYLE: setStyle += 1; break;
      case OP_SET_TEXT: setText += 1; break;
      case OP_SET_CHILDREN_ORDER: childOrder += 1; break;
      case OP_INVALIDATE: invalidate += 1; break;
      case OP_UPSERT_STYLE: upsertStyle += 1; break;
      case OP_UPSERT_TEXT: upsertText += 1; break;
      case OP_RESET: reset += 1; break;
      default: break;
    }
  }
  if (viewport) detail.opsSetViewport = (detail.opsSetViewport || 0) + viewport;
  if (insert) detail.opsInsertNode = (detail.opsInsertNode || 0) + insert;
  if (remove) detail.opsRemoveSubtree = (detail.opsRemoveSubtree || 0) + remove;
  if (move) detail.opsMoveNode = (detail.opsMoveNode || 0) + move;
  if (setStyle) detail.opsSetStyle = (detail.opsSetStyle || 0) + setStyle;
  if (setText) detail.opsSetText = (detail.opsSetText || 0) + setText;
  if (childOrder) detail.opsSetChildrenOrder = (detail.opsSetChildrenOrder || 0) + childOrder;
  if (invalidate) detail.opsInvalidate = (detail.opsInvalidate || 0) + invalidate;
  if (upsertStyle) detail.opsUpsertStyle = (detail.opsUpsertStyle || 0) + upsertStyle;
  if (upsertText) detail.opsUpsertText = (detail.opsUpsertText || 0) + upsertText;
  if (reset) detail.opsReset = (detail.opsReset || 0) + reset;
}
function makeOpsPusher(ops, detail, deep) {
  if (!detail) return (op) => { ops.push(op); };
  if (!deep && activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps5) return (op) => { ops.push(op); };
  return (op) => {
    if (deep) {
      const started = now();
      ops.push(op);
      detail.opsPrepOpsPushMs = (detail.opsPrepOpsPushMs || 0) + (now() - started);
    } else {
      ops.push(op);
    }
    detail.opsPushCalls = (detail.opsPushCalls || 0) + 1;
    detail.opsTotal = (detail.opsTotal || 0) + 1;
    const field = OP_TRACE_FIELD[op.op];
    if (field) detail[field] = (detail[field] || 0) + 1;
  };
}


function byteWriterPreallocEnabled() {
  if (activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps6) return activeOpsPrepFlags.byteWriterPrealloc;
  return !(typeof globalThis !== "undefined" && globalThis.__typoraDisableByteWriterPrealloc === true);
}

function byteWriterFastPathEnabled() {
  if (activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps6) return activeOpsPrepFlags.byteWriterFastPath;
  return !(typeof globalThis !== "undefined" && globalThis.__typoraDisableByteWriterFastPath === true);
}

class ByteWriter {
  constructor(capacity = 256) {
    const size = Number.isFinite(capacity) && capacity > 256 ? Math.ceil(capacity) : 256;
    this.buf = new Uint8Array(size);
    this.len = 0;
    this.fast = byteWriterFastPathEnabled();
  }
  reset(capacity = 256) {
    this.len = 0;
    const size = Number.isFinite(capacity) && capacity > 0 ? Math.ceil(capacity) : 0;
    if (size > this.buf.length) this.buf = new Uint8Array(size);
    this.fast = byteWriterFastPathEnabled();
    return this;
  }
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.len + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  reserve(n) {
    if (this.len + n > this.buf.length) this.ensure(n);
  }
  u8(v) {
    if (this.fast) {
      let len = this.len;
      if (len >= this.buf.length) { this.ensure(1); len = this.len; }
      this.buf[len] = v & 0xFF;
      this.len = len + 1;
      return;
    }
    this.ensure(1);
    this.buf[this.len++] = v & 0xFF;
  }
  bool(v) {
    if (this.fast) {
      let len = this.len;
      if (len >= this.buf.length) { this.ensure(1); len = this.len; }
      this.buf[len] = v ? 1 : 0;
      this.len = len + 1;
      return;
    }
    this.u8(v ? 1 : 0);
  }
  u16le(v) {
    if (this.fast) {
      let len = this.len;
      if (len + 2 > this.buf.length) { this.ensure(2); len = this.len; }
      this.buf[len] = v & 0xFF;
      this.buf[len + 1] = (v >>> 8) & 0xFF;
      this.len = len + 2;
      return;
    }
    this.ensure(2);
    this.buf[this.len++] = v & 0xFF;
    this.buf[this.len++] = (v >>> 8) & 0xFF;
  }
  u32le(v) {
    const value = v >>> 0;
    if (this.fast) {
      let len = this.len;
      if (len + 4 > this.buf.length) { this.ensure(4); len = this.len; }
      const buf = this.buf;
      buf[len] = value & 0xFF;
      buf[len + 1] = (value >>> 8) & 0xFF;
      buf[len + 2] = (value >>> 16) & 0xFF;
      buf[len + 3] = (value >>> 24) & 0xFF;
      this.len = len + 4;
      return;
    }
    this.ensure(4);
    this.buf[this.len++] = value & 0xFF;
    this.buf[this.len++] = (value >>> 8) & 0xFF;
    this.buf[this.len++] = (value >>> 16) & 0xFF;
    this.buf[this.len++] = (value >>> 24) & 0xFF;
  }
  f32(v) {
    f32Scratch[0] = Number(v);
    if (this.fast) {
      let len = this.len;
      if (len + 4 > this.buf.length) { this.ensure(4); len = this.len; }
      const buf = this.buf;
      buf[len] = f32Bytes[0];
      buf[len + 1] = f32Bytes[1];
      buf[len + 2] = f32Bytes[2];
      buf[len + 3] = f32Bytes[3];
      this.len = len + 4;
      return;
    }
    this.ensure(4);
    for (let i = 0; i < 4; i += 1) this.buf[this.len++] = f32Bytes[i];
  }
  f64(v) {
    f64Scratch[0] = Number(v);
    if (this.fast) {
      let len = this.len;
      if (len + 8 > this.buf.length) { this.ensure(8); len = this.len; }
      const buf = this.buf;
      buf[len] = f64Bytes[0];
      buf[len + 1] = f64Bytes[1];
      buf[len + 2] = f64Bytes[2];
      buf[len + 3] = f64Bytes[3];
      buf[len + 4] = f64Bytes[4];
      buf[len + 5] = f64Bytes[5];
      buf[len + 6] = f64Bytes[6];
      buf[len + 7] = f64Bytes[7];
      this.len = len + 8;
      return;
    }
    this.ensure(8);
    for (let i = 0; i < 8; i += 1) this.buf[this.len++] = f64Bytes[i];
  }
  varint(value) {
    const v = Number(value);
    if (!Number.isInteger(v) || v < 0 || v > 0xFFFFFFFF) {
      throw new Error("[typora-kernel-v2] varint out of range: " + String(value));
    }
    if (this.fast) {
      let len = this.len;
      if (v < 128) {
        if (len >= this.buf.length) { this.ensure(1); len = this.len; }
        this.buf[len] = v;
        this.len = len + 1;
        return;
      }
      if (len + 5 > this.buf.length) { this.ensure(5); len = this.len; }
      const buf = this.buf;
      let n = v;
      while (n >= 128) {
        buf[len++] = (n & 0x7F) | 0x80;
        n >>>= 7;
      }
      buf[len++] = n;
      this.len = len;
      return;
    }
    let n = v;
    while (n >= 128) {
      this.u8((n % 128) | 0x80);
      n = Math.floor(n / 128);
    }
    this.u8(n);
  }
  str(value) {
    const text = String(value);
    if (this.fast) {
      const textLength = text.length;
      // DeckOps6：短 ASCII 字符串单遍历完成校验+拷贝，避免第二遍字符扫描与长度 varint 循环。
      if (activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps6 && textLength < 128) {
        let fastLen = this.len;
        if (fastLen + 1 + textLength > this.buf.length) { this.ensure(1 + textLength); fastLen = this.len; }
        const fastBuf = this.buf;
        fastBuf[fastLen++] = textLength;
        let fastIndex = 0;
        for (; fastIndex < textLength; fastIndex += 1) {
          const code = text.charCodeAt(fastIndex);
          if (code >= 0x80) break;
          fastBuf[fastLen++] = code;
        }
        if (fastIndex === textLength) {
          this.len = fastLen;
          return;
        }
      }
      let ascii = true;
      for (let index = 0; index < textLength; index += 1) {
        if (text.charCodeAt(index) >= 0x80) { ascii = false; break; }
      }
      if (ascii) {
        let vlen = 1;
        let t = textLength;
        while (t >= 128) { t >>>= 7; vlen += 1; }
        let len = this.len;
        if (len + vlen + textLength > this.buf.length) { this.ensure(vlen + textLength); len = this.len; }
        const buf = this.buf;
        if (textLength < 128) {
          buf[len++] = textLength;
        } else {
          let n = textLength;
          while (n >= 128) { buf[len++] = (n & 0x7F) | 0x80; n >>>= 7; }
          buf[len++] = n;
        }
        for (let index = 0; index < textLength; index += 1) buf[len++] = text.charCodeAt(index);
        this.len = len;
        return;
      }
      const bytes = textEncoder.encode(text);
      const count = bytes.length;
      let vlen = 1;
      let t = count;
      while (t >= 128) { t >>>= 7; vlen += 1; }
      let len = this.len;
      if (len + vlen + count > this.buf.length) { this.ensure(vlen + count); len = this.len; }
      const buf = this.buf;
      if (count < 128) {
        buf[len++] = count;
      } else {
        let n = count;
        while (n >= 128) { buf[len++] = (n & 0x7F) | 0x80; n >>>= 7; }
        buf[len++] = n;
      }
      if (count > 0) {
        buf.set(bytes, len);
        len += count;
      }
      this.len = len;
      return;
    }
    const bytes = textEncoder.encode(text);
    this.varint(bytes.length);
    this.ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }
  appendBytes(bytes) {
    if (!(bytes instanceof Uint8Array)) {
      throw new Error("[typora-kernel-v2] appendBytes expects Uint8Array");
    }
    const count = bytes.length;
    if (count === 0) return;
    if (this.fast) {
      let len = this.len;
      if (len + count > this.buf.length) { this.ensure(count); len = this.len; }
      this.buf.set(bytes, len);
      this.len = len + count;
      return;
    }
    this.ensure(count);
    this.buf.set(bytes, this.len);
    this.len += count;
  }
  optVarint(v) {
    if (v == null) {
      this.u8(0);
      return;
    }
    if (!this.fast) {
      this.u8(1);
      this.varint(v);
      return;
    }
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 0xFFFFFFFF) {
      throw new Error("[typora-kernel-v2] varint out of range: " + String(v));
    }
    let len = this.len;
    if (len + 6 > this.buf.length) { this.ensure(6); len = this.len; }
    const buf = this.buf;
    buf[len++] = 1;
    let x = n;
    while (x >= 128) { buf[len++] = (x & 0x7F) | 0x80; x >>>= 7; }
    buf[len++] = x;
    this.len = len;
  }
  optF32(v) {
    if (v == null) {
      this.u8(0);
      return;
    }
    if (!this.fast) {
      this.u8(1);
      this.f32(v);
      return;
    }
    f32Scratch[0] = Number(v);
    let len = this.len;
    if (len + 5 > this.buf.length) { this.ensure(5); len = this.len; }
    const buf = this.buf;
    buf[len++] = 1;
    buf[len++] = f32Bytes[0];
    buf[len++] = f32Bytes[1];
    buf[len++] = f32Bytes[2];
    buf[len++] = f32Bytes[3];
    this.len = len;
  }
  optStr(v) {
    if (v == null) {
      this.u8(0);
      return;
    }
    this.u8(1);
    this.str(v);
  }
  optF32Array(values) {
    if (!Array.isArray(values)) {
      this.u8(0);
      return;
    }
    const count = values.length;
    if (this.fast) {
      let len = this.len;
      if (len + 5 + count * 4 > this.buf.length) { this.ensure(5 + count * 4); len = this.len; }
      const buf = this.buf;
      buf[len++] = 1;
      let n = count;
      while (n >= 128) { buf[len++] = (n & 0x7F) | 0x80; n >>>= 7; }
      buf[len++] = n;
      for (let index = 0; index < count; index += 1) {
        f32Scratch[0] = Number(values[index]);
        buf[len++] = f32Bytes[0];
        buf[len++] = f32Bytes[1];
        buf[len++] = f32Bytes[2];
        buf[len++] = f32Bytes[3];
      }
      this.len = len;
      return;
    }
    this.u8(1);
    this.varint(count);
    for (let index = 0; index < count; index += 1) this.f32(values[index]);
  }
  finish() {
    return this.buf.slice(0, this.len);
  }
  finishView() {
    return this.buf.subarray(0, this.len);
  }
}

class ByteReader {
  constructor(bytes) {
    this.data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.pos = 0;
    this.view = new DataView(this.data.buffer, this.data.byteOffset, this.data.byteLength);
    this.deck7BoxesSorted = true;
    this.deck7LinesSorted = true;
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
  if (typeof value === "number") return Number.isFinite(value) ? Math.fround(value) : 0;
  const number = Number(value);
  return Number.isFinite(number) ? Math.fround(number) : 0;
}

function intOf(value) {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : 0;
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.trunc(number);
}

function uintOf(value) {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.trunc(number);
}

const STYLE_SIGNATURE_CACHE = new WeakMap();
const EMPTY_STYLE_SIGNATURE = "[]";

function styleSignatureBaseline(source, detail, deep, deepStarted, scope) {
  const cached = STYLE_SIGNATURE_CACHE.get(source);
  if (cached !== undefined) {
    if (detail) detail.styleSigCacheHits = (detail.styleSigCacheHits || 0) + 1;
    return finishStyleSig(detail, deep, deepStarted, cached, scope);
  }
  const keys = Object.keys(source).filter((key) => source[key] !== undefined).sort();
  if (detail) detail.styleSigPairsTotal = (detail.styleSigPairsTotal || 0) + keys.length;
  if (keys.length === 0) {
    STYLE_SIGNATURE_CACHE.set(source, EMPTY_STYLE_SIGNATURE);
    if (detail) detail.styleSigBuilds = (detail.styleSigBuilds || 0) + 1;
    return finishStyleSig(detail, deep, deepStarted, EMPTY_STYLE_SIGNATURE, scope);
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
  return finishStyleSig(detail, deep, deepStarted, signature, scope);
}

function newNodeStyleSigCacheEnabled() {
  if (activeOpsPrepFlags !== null) return activeOpsPrepFlags.newNodeStyleSigCache;
  return !(typeof globalThis !== "undefined" && globalThis.__typoraDisableNewNodeStyleSigCache === true);
}

// DeckOps2：opsPrep NewLoop/State 热路径优化总回退开关；置 true 回到基线逐字节行为。
function deckOps2Enabled() {
  if (activeOpsPrepFlags !== null) return activeOpsPrepFlags.deckOps2;
  return !(typeof globalThis !== "undefined" && globalThis.__typoraDisableDeckOps2 === true);
}

// DeckOps3：opsPrep new 路径深化优化总回退开关；置 true 回到基线逐字节行为。
function deckOps3Enabled() {
  if (activeOpsPrepFlags !== null) return activeOpsPrepFlags.deckOps3;
  return !(typeof globalThis !== "undefined" && globalThis.__typoraDisableDeckOps3 === true);
}

// DeckOps4：opsPrep NewLoop 深水区第二轮回退开关；置 true 回到 54ef689 基线行为。
function deckOps4Enabled() {
  if (activeOpsPrepFlags !== null) return activeOpsPrepFlags.deckOps4;
  return !(typeof globalThis !== "undefined" && globalThis.__typoraDisableDeckOps4 === true);
}

// DeckOps5：opsPrep existing 样式签名快路径与 NewLoop 细化回退开关；置 true 回到 9bf6538 基线行为。
function deckOps5Enabled() {
  if (activeOpsPrepFlags !== null) return activeOpsPrepFlags.deckOps5;
  return !(typeof globalThis !== "undefined" && globalThis.__typoraDisableDeckOps5 === true);
}

// J3：new 节点样式签名的预索引 schema + 内容候选缓存（按 schema 候选逐值 Object.is）。
// 仅原始值（null/string/number/boolean）进入跨对象缓存，命中前逐值精确校验，
// 原地 mutate 会失效重建；非原始值不进入新缓存。schema/内容缓存均有界。
// 计数口径：styleSigBuilds 保持与基线 WeakMap miss 对齐（每次 new 解析 +1），
// 内容候选命中由新增 styleSigContentHits 记录；pairsTotal 保持基线计数，
// 实际编码/复用键对由 styleSigPairsEncoded/styleSigPairsReused 记录。
const NEW_STYLE_SCHEMA_ORDER = [];
const NEW_STYLE_SCHEMA_BY_LENGTH = new Map();
const NEW_STYLE_SCHEMA_MAX = 64;
const NEW_STYLE_CONTENT_MAX = 64;
const NEW_STYLE_RECENT_MAX = 8;
const NEW_STYLE_RECENT_SCHEMAS = [];
let newStyleLastSchema = null;

function sameStringArray(a, b) {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

// DeckOps2：样式 key 集合在交替节点间变化时，最近 schema 的原始键序命中可直接
// 复用 schema，避免每次走 newStyleSchemaFor 的 Set 线性扫描。
function noteRecentStyleSchema(schema) {
  const list = NEW_STYLE_RECENT_SCHEMAS;
  const at = list.indexOf(schema);
  if (at === 0) return;
  if (at > 0) list.splice(at, 1);
  list.unshift(schema);
  if (list.length > NEW_STYLE_RECENT_MAX) list.pop();
}

// DeckOps4：按原始键序采样哈希直接索引样式 schema，跳过 recent 列表线性扫描与 Set 逐键比较；
// 命中前仍用完整键序数组严格校验，键序变化或冲突自动回退既有解析路径。
const DECK4_STYLE_ORDER_MAX = 96;
const DECK4_STYLE_ORDER_BUCKETS = new Map();
const DECK4_STYLE_ORDER_FIFO = [];

function deck4MixStyleKey(hash, key) {
  const length = key.length;
  if (length === 0) return Math.imul(hash ^ 0x10, 16777619);
  return Math.imul(hash ^ (length + (key.charCodeAt(0) << 8) + (key.charCodeAt(length - 1) << 16)), 16777619);
}

function deck4StyleOrderHash(rawKeys) {
  const length = rawKeys.length;
  let hash = 0x811c9dc5 ^ Math.imul(length, 0x9e3779b1);
  if (length > 0) {
    hash = deck4MixStyleKey(hash, rawKeys[0]);
    if (length > 1) hash = deck4MixStyleKey(hash, rawKeys[length - 1]);
    if (length > 2) hash = deck4MixStyleKey(hash, rawKeys[length >> 1]);
    if (length > 4) hash = deck4MixStyleKey(hash, rawKeys[length >> 2]);
    if (length > 5) hash = deck4MixStyleKey(hash, rawKeys[(length * 3) >> 2]);
  }
  return hash >>> 0;
}

function resolveDeck4StyleOrder(hash, rawKeys) {
  const bucket = DECK4_STYLE_ORDER_BUCKETS.get(hash);
  if (bucket === undefined) return null;
  for (let index = bucket.length - 1; index >= 0; index -= 1) {
    const schema = bucket[index];
    const keys = schema.rawKeys;
    if (keys !== null && keys.length === rawKeys.length && sameStringArray(keys, rawKeys)) return schema;
  }
  return null;
}

function rememberDeck4StyleOrder(hash, rawKeys, schema) {
  const keys = schema.rawKeys;
  if (keys === null || keys.length !== rawKeys.length || !sameStringArray(keys, rawKeys)) return;
  let bucket = DECK4_STYLE_ORDER_BUCKETS.get(hash);
  if (bucket === undefined) {
    bucket = [];
    DECK4_STYLE_ORDER_BUCKETS.set(hash, bucket);
  }
  if (bucket.indexOf(schema) >= 0) return;
  bucket.push(schema);
  DECK4_STYLE_ORDER_FIFO.push({ hash, schema });
  if (DECK4_STYLE_ORDER_FIFO.length > DECK4_STYLE_ORDER_MAX) {
    const old = DECK4_STYLE_ORDER_FIFO.shift();
    const oldBucket = DECK4_STYLE_ORDER_BUCKETS.get(old.hash);
    if (oldBucket !== undefined) {
      const at = oldBucket.indexOf(old.schema);
      if (at >= 0) oldBucket.splice(at, 1);
      if (oldBucket.length === 0) DECK4_STYLE_ORDER_BUCKETS.delete(old.hash);
    }
  }
}

function forgetDeck4StyleOrderSchema(schema) {
  if (DECK4_STYLE_ORDER_BUCKETS.size === 0) return;
  for (const [hash, bucket] of DECK4_STYLE_ORDER_BUCKETS) {
    const at = bucket.indexOf(schema);
    if (at >= 0) bucket.splice(at, 1);
    if (bucket.length === 0) DECK4_STYLE_ORDER_BUCKETS.delete(hash);
  }
  for (let index = DECK4_STYLE_ORDER_FIFO.length - 1; index >= 0; index -= 1) {
    if (DECK4_STYLE_ORDER_FIFO[index].schema === schema) DECK4_STYLE_ORDER_FIFO.splice(index, 1);
  }
}

function resolveRecentStyleSchema(rawKeys) {
  const list = NEW_STYLE_RECENT_SCHEMAS;
  const length = rawKeys.length;
  for (let index = 0; index < list.length; index += 1) {
    const schema = list[index];
    const keys = schema.rawKeys;
    if (keys === null || keys.length !== length) continue;
    if (length > 0 && keys[0] !== rawKeys[0]) continue;
    if (!sameStringArray(keys, rawKeys)) continue;
    if (index !== 0) noteRecentStyleSchema(schema);
    return schema;
  }
  return null;
}

function sameStyleKeySet(schema, rawKeys) {
  if (schema.sortedKeys.length !== rawKeys.length) return false;
  const keySet = schema.keySet;
  for (let index = 0; index < rawKeys.length; index += 1) {
    if (!keySet.has(rawKeys[index])) return false;
  }
  return true;
}

function resolveNewStyleSchemaSlow(source, rawKeys) {
  const defined = [];
  for (let index = 0; index < rawKeys.length; index += 1) {
    const key = rawKeys[index];
    if (source[key] !== undefined) defined.push(key);
  }
  defined.sort();
  let byLength = NEW_STYLE_SCHEMA_BY_LENGTH.get(defined.length);
  let schema = null;
  if (byLength !== undefined) {
    for (let index = 0; index < byLength.length; index += 1) {
      if (sameStringArray(byLength[index].sortedKeys, defined)) {
        schema = byLength[index];
        break;
      }
    }
  }
  if (schema === null) {
    schema = {
      rawKeys: null,
      sortedKeys: defined,
      keySet: new Set(defined),
      keyFragments: defined.map((key) => JSON.stringify(key)),
      entries: [],
      lastHit: null,
    };
    if (byLength === undefined) {
      byLength = [];
      NEW_STYLE_SCHEMA_BY_LENGTH.set(defined.length, byLength);
    }
    if (NEW_STYLE_SCHEMA_ORDER.length >= NEW_STYLE_SCHEMA_MAX) {
      const evicted = NEW_STYLE_SCHEMA_ORDER.shift();
      forgetDeck4StyleOrderSchema(evicted);
      const recentAt = NEW_STYLE_RECENT_SCHEMAS.indexOf(evicted);
      if (recentAt >= 0) NEW_STYLE_RECENT_SCHEMAS.splice(recentAt, 1);
      const evictedBucket = NEW_STYLE_SCHEMA_BY_LENGTH.get(evicted.sortedKeys.length);
      if (evictedBucket !== undefined) {
        const at = evictedBucket.indexOf(evicted);
        if (at >= 0) evictedBucket.splice(at, 1);
        if (evictedBucket.length === 0) NEW_STYLE_SCHEMA_BY_LENGTH.delete(evicted.sortedKeys.length);
      }
    }
    byLength.push(schema);
    NEW_STYLE_SCHEMA_ORDER.push(schema);
  }
  if (defined.length === rawKeys.length) {
    schema.rawKeys = rawKeys;
    newStyleLastSchema = schema;
    if (deckOps2Enabled()) noteRecentStyleSchema(schema);
  }
  return schema;
}

function newStyleSchemaFor(source, rawKeys) {
  const last = newStyleLastSchema;
  if (last !== null) {
    if (last.rawKeys !== null && sameStringArray(rawKeys, last.rawKeys)) {
      if (deckOps2Enabled()) noteRecentStyleSchema(last);
      return last;
    }
    if (sameStyleKeySet(last, rawKeys)) {
      if (deckOps2Enabled()) noteRecentStyleSchema(last);
      return last;
    }
  }
  const byLength = NEW_STYLE_SCHEMA_BY_LENGTH.get(rawKeys.length);
  if (byLength !== undefined) {
    for (let index = 0; index < byLength.length; index += 1) {
      const schema = byLength[index];
      if (sameStyleKeySet(schema, rawKeys)) {
        schema.rawKeys = rawKeys;
        newStyleLastSchema = schema;
        if (deckOps2Enabled()) noteRecentStyleSchema(schema);
        return schema;
      }
    }
  }
  return resolveNewStyleSchemaSlow(source, rawKeys);
}

function jsonStyleEncodedString(encoded) {
  for (let index = 2; index < encoded.length; index += 1) {
    const code = encoded.charCodeAt(index);
    if (code < 32 || code === 34 || code === 92 || (code >= 0xD800 && code <= 0xDFFF)) {
      return JSON.stringify(encoded);
    }
  }
  return '"' + encoded + '"';
}

function buildNewStyleSignature(values, schema) {
  const keyFragments = schema.keyFragments;
  let out = "[";
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    let encoded;
    if (value === null) encoded = '"null"';
    else if (typeof value === "string") encoded = jsonStyleEncodedString("s:" + value);
    else if (typeof value === "number") encoded = '"n:' + (Number.isFinite(value) ? String(value) : "null") + '"';
    else if (typeof value === "boolean") encoded = value ? '"b:1"' : '"b:0"';
    else encoded = JSON.stringify("other:" + String(value));
    if (index > 0) out += ",";
    out += "[" + keyFragments[index] + "," + encoded + "]";
  }
  return out + "]";
}

function readNewStyleValues(source, schema) {
  const keys = schema.sortedKeys;
  const values = new Array(keys.length);
  let primitive = true;
  for (let index = 0; index < keys.length; index += 1) {
    const value = source[keys[index]];
    if (value === undefined) return null;
    values[index] = value;
    if (value !== null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      primitive = false;
    }
  }
  return { values, primitive };
}

function styleSigLastHitEnabled() {
  if (activeOpsPrepFlags !== null) return activeOpsPrepFlags.styleSigLastHit;
  return !(typeof globalThis !== "undefined" && globalThis.__typoraDisableStyleSigLastHit === true);
}

// A1：J3 new 内容候选增加 per-schema last-hit 指针复用；命中前仍逐值严格相等校验，
// 命中/未命中计数口径不变；开关置位回退纯线性扫描。
function pushNewStyleEntry(schema, values, signature) {
  const cacheEntries = schema.entries;
  if (cacheEntries.length >= NEW_STYLE_CONTENT_MAX) {
    const evicted = cacheEntries.shift();
    if (evicted !== undefined && schema.lastHit === evicted) schema.lastHit = null;
  }
  const entry = { values, signature };
  cacheEntries.push(entry);
  schema.lastHit = entry;
  rememberStyleSignatureMeta(signature, schema, values);
}

function styleSignatureNewMiss(source, detail, deep, deepStarted, schema, rawKeys, values, primitive, needsReread) {
  if (needsReread) {
    if (newStyleLastSchema === schema) newStyleLastSchema = null;
    schema = resolveNewStyleSchemaSlow(source, rawKeys);
    const read = readNewStyleValues(source, schema);
    values = read.values;
    primitive = read.primitive;
  }
  const keyCount = schema.sortedKeys.length;
  if (detail) {
    detail.styleSigPairsTotal = (detail.styleSigPairsTotal || 0) + keyCount;
    detail.styleSigPairsEncoded = (detail.styleSigPairsEncoded || 0) + keyCount;
  }
  const signature = buildNewStyleSignature(values, schema);
  if (primitive) pushNewStyleEntry(schema, values, signature);
  if (deep) return finishStyleSig(detail, deep, deepStarted, signature, "new");
  return signature;
}

function styleSignatureNew(source, detail, deep, deepStarted) {
  const rawKeys = Object.keys(source);
  if (detail) detail.styleSigBuilds = (detail.styleSigBuilds || 0) + 1;
  const frameFlags = activeOpsPrepFlags;
  const useLastHit = frameFlags !== null
    ? frameFlags.styleSigLastHit
    : !(typeof globalThis !== "undefined" && globalThis.__typoraDisableStyleSigLastHit === true);
  // DeckOps2：交替样式节点优先命中最近 schema 的键序缓存，未命中再走原有解析。
  const recentEnabled = frameFlags !== null
    ? frameFlags.deckOps2
    : !(typeof globalThis !== "undefined" && globalThis.__typoraDisableDeckOps2 === true);
  const deckOps4 = frameFlags !== null
    ? frameFlags.deckOps4
    : !(typeof globalThis !== "undefined" && globalThis.__typoraDisableDeckOps4 === true);
  let schema;
  if (deckOps4) {
    const orderHash = deck4StyleOrderHash(rawKeys);
    schema = resolveDeck4StyleOrder(orderHash, rawKeys);
    if (schema === null) {
      schema = recentEnabled ? (resolveRecentStyleSchema(rawKeys) || newStyleSchemaFor(source, rawKeys)) : newStyleSchemaFor(source, rawKeys);
      rememberDeck4StyleOrder(orderHash, rawKeys, schema);
    }
  } else {
    schema = recentEnabled ? (resolveRecentStyleSchema(rawKeys) || newStyleSchemaFor(source, rawKeys)) : newStyleSchemaFor(source, rawKeys);
  }
  const keys = schema.sortedKeys;
  const entries = schema.entries;
  const lastHit = schema.lastHit !== undefined ? schema.lastHit : null;
  if (useLastHit && lastHit !== null) {
    if (detail) detail.styleSigLastHitChecks = (detail.styleSigLastHitChecks || 0) + 1;
    const stored = lastHit.values;
    let same = true;
    for (let index = 0; index < keys.length; index += 1) {
      if (source[keys[index]] !== stored[index]) {
        same = false;
        break;
      }
    }
    if (same) {
      if (detail) {
        detail.styleSigPairsTotal = (detail.styleSigPairsTotal || 0) + keys.length;
        detail.styleSigContentHits = (detail.styleSigContentHits || 0) + 1;
        detail.styleSigPairsReused = (detail.styleSigPairsReused || 0) + keys.length;
        detail.styleSigLastHitHits = (detail.styleSigLastHitHits || 0) + 1;
      }
      if (deep) return finishStyleSig(detail, deep, deepStarted, lastHit.signature, "new");
      return lastHit.signature;
    }
  }
  const entryCount = entries.length;
  for (let scan = 0; scan < entryCount; scan += 1) {
    const entryIndex = deckOps4 ? entryCount - 1 - scan : scan;
    const entry = entries[entryIndex];
    if (useLastHit && entry === lastHit) continue;
    const stored = entry.values;
    let same = true;
    for (let index = 0; index < keys.length; index += 1) {
      if (source[keys[index]] !== stored[index]) {
        same = false;
        break;
      }
    }
    if (!same) continue;
    schema.lastHit = entry;
    if (detail) {
      detail.styleSigPairsTotal = (detail.styleSigPairsTotal || 0) + keys.length;
      detail.styleSigContentHits = (detail.styleSigContentHits || 0) + 1;
      detail.styleSigPairsReused = (detail.styleSigPairsReused || 0) + keys.length;
    }
    if (deep) return finishStyleSig(detail, deep, deepStarted, entry.signature, "new");
    return entry.signature;
  }
  const read = readNewStyleValues(source, schema);
  if (read === null) {
    return styleSignatureNewMiss(source, detail, deep, deepStarted, schema, rawKeys, null, false, true);
  }
  return styleSignatureNewMiss(source, detail, deep, deepStarted, schema, rawKeys, read.values, read.primitive, false);
}

// DeckOps6：level0 常用组合（deckOps2/4 + lastHit 全开、非 deep、detail 恒在）的样式签名热路径。
// 去掉每调用开关三元分支、deep/detail 判定与未用计数分支；语义与 styleSignatureNew 完全一致。
function styleSignatureNewDeckOps6Level0(source, detail, acc) {
  const rawKeys = Object.keys(source);
  if (acc !== null) acc[ACC_STYLE_BUILDS] += 1;
  else detail.styleSigBuilds = (detail.styleSigBuilds || 0) + 1;
  const orderHash = deck4StyleOrderHash(rawKeys);
  let schema = resolveDeck4StyleOrder(orderHash, rawKeys);
  if (schema === null) {
    schema = resolveRecentStyleSchema(rawKeys) || newStyleSchemaFor(source, rawKeys);
    rememberDeck4StyleOrder(orderHash, rawKeys, schema);
  }
  const keys = schema.sortedKeys;
  const keyCount = keys.length;
  const entries = schema.entries;
  const lastHit = schema.lastHit;
  if (lastHit != null) {
    if (acc !== null) acc[ACC_STYLE_LAST_CHECKS] += 1;
    else detail.styleSigLastHitChecks = (detail.styleSigLastHitChecks || 0) + 1;
    const stored = lastHit.values;
    let same = true;
    for (let index = 0; index < keyCount; index += 1) {
      if (source[keys[index]] !== stored[index]) { same = false; break; }
    }
    if (same) {
      if (acc !== null) {
        acc[ACC_STYLE_PAIRS_TOTAL] += keyCount;
        acc[ACC_STYLE_CONTENT_HITS] += 1;
        acc[ACC_STYLE_PAIRS_REUSED] += keyCount;
        acc[ACC_STYLE_LAST_HITS] += 1;
      } else {
        detail.styleSigPairsTotal = (detail.styleSigPairsTotal || 0) + keyCount;
        detail.styleSigContentHits = (detail.styleSigContentHits || 0) + 1;
        detail.styleSigPairsReused = (detail.styleSigPairsReused || 0) + keyCount;
        detail.styleSigLastHitHits = (detail.styleSigLastHitHits || 0) + 1;
      }
      return lastHit.signature;
    }
  }
  const entryCount = entries.length;
  for (let scan = 0; scan < entryCount; scan += 1) {
    const entry = entries[entryCount - 1 - scan];
    if (entry === lastHit) continue;
    const stored = entry.values;
    let same = true;
    for (let index = 0; index < keyCount; index += 1) {
      if (source[keys[index]] !== stored[index]) { same = false; break; }
    }
    if (!same) continue;
    schema.lastHit = entry;
    if (acc !== null) {
      acc[ACC_STYLE_PAIRS_TOTAL] += keyCount;
      acc[ACC_STYLE_CONTENT_HITS] += 1;
      acc[ACC_STYLE_PAIRS_REUSED] += keyCount;
    } else {
      detail.styleSigPairsTotal = (detail.styleSigPairsTotal || 0) + keyCount;
      detail.styleSigContentHits = (detail.styleSigContentHits || 0) + 1;
      detail.styleSigPairsReused = (detail.styleSigPairsReused || 0) + keyCount;
    }
    return entry.signature;
  }
  const read = readNewStyleValues(source, schema);
  if (read === null) {
    if (newStyleLastSchema === schema) newStyleLastSchema = null;
    schema = resolveNewStyleSchemaSlow(source, rawKeys);
    const reread = readNewStyleValues(source, schema);
    const rereadCount = schema.sortedKeys.length;
    if (acc !== null) {
      acc[ACC_STYLE_PAIRS_TOTAL] += rereadCount;
      acc[ACC_STYLE_PAIRS_ENCODED] += rereadCount;
    } else {
      detail.styleSigPairsTotal = (detail.styleSigPairsTotal || 0) + rereadCount;
      detail.styleSigPairsEncoded = (detail.styleSigPairsEncoded || 0) + rereadCount;
    }
    const rereadSignature = buildNewStyleSignature(reread.values, schema);
    if (reread.primitive) pushNewStyleEntry(schema, reread.values, rereadSignature);
    return rereadSignature;
  }
  if (acc !== null) {
    acc[ACC_STYLE_PAIRS_TOTAL] += keyCount;
    acc[ACC_STYLE_PAIRS_ENCODED] += keyCount;
  } else {
    detail.styleSigPairsTotal = (detail.styleSigPairsTotal || 0) + keyCount;
    detail.styleSigPairsEncoded = (detail.styleSigPairsEncoded || 0) + keyCount;
  }
  const signature = buildNewStyleSignature(read.values, schema);
  if (read.primitive) pushNewStyleEntry(schema, read.values, signature);
  return signature;
}

// DeckOps6：level0 累加器专用快路径（detail 计数帧尾统一回写，热路径无 detail 分支）。
function styleSignatureNewDeckOps6Acc(source, acc) {
  const rawKeys = Object.keys(source);
  acc[ACC_STYLE_BUILDS] += 1;
  const orderHash = deck4StyleOrderHash(rawKeys);
  let schema = resolveDeck4StyleOrder(orderHash, rawKeys);
  if (schema === null) {
    schema = resolveRecentStyleSchema(rawKeys) || newStyleSchemaFor(source, rawKeys);
    rememberDeck4StyleOrder(orderHash, rawKeys, schema);
  }
  const keys = schema.sortedKeys;
  const keyCount = keys.length;
  const entries = schema.entries;
  const lastHit = schema.lastHit;
  if (lastHit != null) {
    acc[ACC_STYLE_LAST_CHECKS] += 1;
    const stored = lastHit.values;
    let same = true;
    for (let index = 0; index < keyCount; index += 1) {
      if (source[keys[index]] !== stored[index]) { same = false; break; }
    }
    if (same) {
      acc[ACC_STYLE_PAIRS_TOTAL] += keyCount;
      acc[ACC_STYLE_CONTENT_HITS] += 1;
      acc[ACC_STYLE_PAIRS_REUSED] += keyCount;
      acc[ACC_STYLE_LAST_HITS] += 1;
      return lastHit.signature;
    }
  }
  const entryCount = entries.length;
  for (let scan = 0; scan < entryCount; scan += 1) {
    const entry = entries[entryCount - 1 - scan];
    if (entry === lastHit) continue;
    const stored = entry.values;
    let same = true;
    for (let index = 0; index < keyCount; index += 1) {
      if (source[keys[index]] !== stored[index]) { same = false; break; }
    }
    if (!same) continue;
    schema.lastHit = entry;
    acc[ACC_STYLE_PAIRS_TOTAL] += keyCount;
    acc[ACC_STYLE_CONTENT_HITS] += 1;
    acc[ACC_STYLE_PAIRS_REUSED] += keyCount;
    return entry.signature;
  }
  const read = readNewStyleValues(source, schema);
  if (read === null) {
    if (newStyleLastSchema === schema) newStyleLastSchema = null;
    schema = resolveNewStyleSchemaSlow(source, rawKeys);
    const reread = readNewStyleValues(source, schema);
    const rereadCount = schema.sortedKeys.length;
    acc[ACC_STYLE_PAIRS_TOTAL] += rereadCount;
    acc[ACC_STYLE_PAIRS_ENCODED] += rereadCount;
    const rereadSignature = buildNewStyleSignature(reread.values, schema);
    if (reread.primitive) pushNewStyleEntry(schema, reread.values, rereadSignature);
    return rereadSignature;
  }
  acc[ACC_STYLE_PAIRS_TOTAL] += keyCount;
  acc[ACC_STYLE_PAIRS_ENCODED] += keyCount;
  const signature = buildNewStyleSignature(read.values, schema);
  if (read.primitive) pushNewStyleEntry(schema, read.values, signature);
  return signature;
}

// DeckOps5：existing 作用域样式签名快路径。WeakMap 命中保持基线计数；未命中时用 schema/内容缓存
// 避免每次对新建样式对象做 Object.keys().filter().sort() + JSON.stringify；命中前仍逐值严格校验，
// 签名与基线计数（styleSigBuilds/styleSigPairsTotal）完全一致。
function styleSignatureExistingFast(source, detail, deep, deepStarted) {
  const cached = STYLE_SIGNATURE_CACHE.get(source);
  if (cached !== undefined) {
    if (detail) detail.styleSigCacheHits = (detail.styleSigCacheHits || 0) + 1;
    if (deep) return finishStyleSig(detail, deep, deepStarted, cached, "existing");
    return cached;
  }
  const rawKeys = Object.keys(source);
  const orderHash = deck4StyleOrderHash(rawKeys);
  let schema = resolveDeck4StyleOrder(orderHash, rawKeys);
  if (schema === null) {
    schema = newStyleSchemaFor(source, rawKeys);
    rememberDeck4StyleOrder(orderHash, rawKeys, schema);
  }
  const keys = schema.sortedKeys;
  if (keys.length !== rawKeys.length) {
    return styleSignatureBaseline(source, detail, deep, deepStarted, "existing");
  }
  let entries = schema.existingEntries;
  if (entries === undefined) { entries = []; schema.existingEntries = entries; }
  const lastHit = schema.lastHitExisting !== undefined ? schema.lastHitExisting : null;
  const useLastHit = activeOpsPrepFlags !== null
    ? activeOpsPrepFlags.styleSigLastHit
    : !(typeof globalThis !== "undefined" && globalThis.__typoraDisableStyleSigLastHit === true);
  let signature;
  if (useLastHit && lastHit !== null) {
    const stored = lastHit.values;
    let same = true;
    for (let index = 0; index < keys.length; index += 1) {
      if (source[keys[index]] !== stored[index]) { same = false; break; }
    }
    if (same) signature = lastHit.signature;
  }
  if (signature === undefined) {
    const entryCount = entries.length;
    for (let scan = 0; scan < entryCount; scan += 1) {
      const entry = entries[entryCount - 1 - scan];
      if (useLastHit && entry === lastHit) continue;
      const stored = entry.values;
      let same = true;
      for (let index = 0; index < keys.length; index += 1) {
        if (source[keys[index]] !== stored[index]) { same = false; break; }
      }
      if (same) {
        schema.lastHitExisting = entry;
        signature = entry.signature;
        break;
      }
    }
  }
  if (signature === undefined) {
    const read = readNewStyleValues(source, schema);
    if (read === null) return styleSignatureBaseline(source, detail, deep, deepStarted, "existing");
    signature = buildNewStyleSignature(read.values, schema);
    if (read.primitive) {
      if (entries.length >= NEW_STYLE_CONTENT_MAX) entries.shift();
      const created = { values: read.values, signature };
      entries.push(created);
      schema.lastHitExisting = created;
    }
  }
  STYLE_SIGNATURE_CACHE.set(source, signature);
  if (detail) {
    detail.styleSigBuilds = (detail.styleSigBuilds || 0) + 1;
    detail.styleSigPairsTotal = (detail.styleSigPairsTotal || 0) + keys.length;
  }
  if (deep) return finishStyleSig(detail, deep, deepStarted, signature, "existing");
  return signature;
}
export function styleSignature(style, detail = null, scope = "") {
  const frameFlags = activeOpsPrepFlags;
  const deep = detail ? (frameFlags !== null ? frameFlags.opsPrepDeep : opsPrepDeepActive(detail)) : false;
  const deepStarted = deep ? now() : 0;
  if (detail) detail.styleSigCalls = (detail.styleSigCalls || 0) + 1;
  const source = style && typeof style === "object" ? style : null;
  if (!source) return finishStyleSig(detail, deep, deepStarted, EMPTY_STYLE_SIGNATURE, scope);
  if (scope === "new" && (frameFlags !== null ? frameFlags.newNodeStyleSigCache : newNodeStyleSigCacheEnabled())) {
    return styleSignatureNew(source, detail, deep, deepStarted);
  }
  if (scope === "existing" && (frameFlags !== null ? frameFlags.deckOps5 : deckOps5Enabled())) {
    return styleSignatureExistingFast(source, detail, deep, deepStarted);
  }
  return styleSignatureBaseline(source, detail, deep, deepStarted, scope);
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

function bundleEncodeReuseEnabled() {
  if (activeOpsPrepFlags !== null) return activeOpsPrepFlags.bundleEncodeReuse;
  return !(typeof globalThis !== "undefined" && globalThis.__typoraDisableBundleEncodeReuse === true);
}

// J2：简单/空 TextBundle（无 inline / metrics）经 buildTextBundle 规范化后，
// 复用其 canonical bytes/key，避免重复 encode 与 binaryKeyOf；有界 FIFO 缓存。
const SIMPLE_TEXT_BUNDLE_CACHE_MAX = 512;
const SIMPLE_TEXT_BUNDLE_CACHE_MAX_TEXT = 256;
const PRE_NORMALIZED_BUNDLE_OPTIONS = { preNormalized: true };
const PRE_NORMALIZED_BUNDLE_TRUST_OPTIONS = { preNormalized: true, trustBundle: true };
const PRE_NORMALIZED_BUNDLE_OPTIONS_DECK3 = { preNormalized: true, fastPath: true };
const PRE_NORMALIZED_BUNDLE_TRUST_OPTIONS_DECK3 = { preNormalized: true, trustBundle: true, fastPath: true };

function simpleTextBundleCacheKey(bundle) {
  if (!bundle || bundle.textMetrics != null || bundle.fontMetrics != null) return null;
  const inlineNull = bundle.inline == null;
  if (!inlineNull && (!Array.isArray(bundle.inline) || bundle.inline.length !== 0)) return null;
  const text = bundle.text == null ? "" : String(bundle.text);
  if (text.length > SIMPLE_TEXT_BUNDLE_CACHE_MAX_TEXT) return null;
  const rev = uintOf(bundle.metricsRev == null ? 0 : bundle.metricsRev) >>> 0;
  return rev + "@" + (inlineNull ? "n" : "e") + "@" + text.length + "@" + text;
}
// J2：任意规范化 TextBundle（含 textMetrics/fontMetrics/inline）的 canonical bytes/key 复用缓存。
// 以轻量采样哈希分桶，命中前对快照做逐字段精确校验；快照引用 buildTextBundle 的不可变产物；
// 有界 FIFO 控制内存。
const NORMALIZED_BUNDLE_CACHE_MAX = 512;
const BUNDLE_HASH_F64 = new Float64Array(1);
const BUNDLE_HASH_U32 = new Uint32Array(BUNDLE_HASH_F64.buffer);

function hashBundleString(hash, value, full) {
  if (value == null) return Math.imul(hash ^ 0x101, 16777619);
  const text = String(value);
  hash = Math.imul(hash ^ (0x102 ^ text.length), 16777619);
  if (text.length === 0) return hash;
  if (full) {
    for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
    return hash;
  }
  hash = Math.imul(hash ^ text.charCodeAt(0), 16777619);
  hash = Math.imul(hash ^ text.charCodeAt(text.length >> 1), 16777619);
  hash = Math.imul(hash ^ text.charCodeAt(text.length - 1), 16777619);
  return hash;
}

function hashBundleNumber(hash, value) {
  if (value == null) return Math.imul(hash ^ 0x201, 16777619);
  BUNDLE_HASH_F64[0] = Number(value);
  hash = Math.imul(hash ^ BUNDLE_HASH_U32[0], 16777619);
  return Math.imul(hash ^ BUNDLE_HASH_U32[1], 16777619);
}

function hashNormalizedBundle(bundle) {
  let hash = 0x811c9dc5;
  hash = hashBundleString(hash, bundle.text, true);
  hash = hashBundleNumber(hash, bundle.metricsRev);
  const inline = bundle.inline;
  if (!Array.isArray(inline)) {
    hash = Math.imul(hash ^ 0x300, 16777619);
  } else {
    hash = Math.imul(hash ^ (0x301 ^ inline.length), 16777619);
    for (let index = 0; index < inline.length; index += 1) {
      const entry = inline[index] || {};
      if (entry.kind === "element") {
        hash = Math.imul(hash ^ 0x31, 16777619);
        hash = hashBundleNumber(hash, entry.nodeId);
      } else {
        hash = Math.imul(hash ^ 0x32, 16777619);
        hash = hashBundleString(hash, entry.text, false);
        hash = hashBundleNumber(hash, entry.width);
        hash = hashBundleNumber(hash, entry.ascent);
        hash = hashBundleNumber(hash, entry.descent);
        hash = hashBundleNumber(hash, entry.textOffset);
        hash = Math.imul(hash ^ (entry.advances == null ? 0x33 : (0x34 ^ entry.advances.length)), 16777619);
        hash = Math.imul(hash ^ (entry.firstLine == null ? 0x35 : 0x36), 16777619);
      }
    }
  }
  const tm = bundle.textMetrics;
  if (!tm) {
    hash = Math.imul(hash ^ 0x400, 16777619);
  } else {
    hash = Math.imul(hash ^ 0x401, 16777619);
    hash = hashBundleNumber(hash, tm.width);
    hash = hashBundleNumber(hash, tm.ascent);
    hash = hashBundleNumber(hash, tm.descent);
    hash = hashBundleNumber(hash, tm.normalLineHeight);
    hash = hashBundleNumber(hash, tm.xHeight);
    hash = hashBundleNumber(hash, tm.strutAscent);
    hash = hashBundleNumber(hash, tm.lineAscent);
    hash = hashBundleNumber(hash, tm.lineBoxHeight);
  }
  const fm = bundle.fontMetrics;
  if (!fm) {
    hash = Math.imul(hash ^ 0x500, 16777619);
  } else {
    hash = Math.imul(hash ^ 0x501, 16777619);
    hash = hashBundleNumber(hash, fm.ascent);
    hash = hashBundleNumber(hash, fm.descent);
    hash = hashBundleNumber(hash, fm.strutAscent);
    hash = hashBundleNumber(hash, fm.normalLineHeight);
    hash = hashBundleNumber(hash, fm.lineAscent);
    hash = hashBundleNumber(hash, fm.lineBoxHeight);
    hash = hashBundleNumber(hash, fm.primaryNormalLineHeight);
    hash = hashBundleNumber(hash, fm.primaryLineAscent);
  }
  return hash >>> 0;
}

function sameBundleOpt(a, b) {
  if (a == null) return b == null;
  if (b == null) return false;
  return Object.is(a, b);
}

function sameBundleF32Array(a, b) {
  if (a == null) return b == null;
  if (b == null || !Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (!Object.is(a[index], b[index])) return false;
  }
  return true;
}

function sameFirstLineForBundleCache(firstLine, snap) {
  if (!firstLine) return snap == null;
  if (!snap) return false;
  return sameBundleOpt(firstLine.width, snap.width)
    && sameBundleOpt(firstLine.ascent, snap.ascent)
    && sameBundleOpt(firstLine.descent, snap.descent)
    && sameBundleOpt(firstLine.normalLineHeight, snap.normalLineHeight)
    && sameBundleOpt(firstLine.trimWidth, snap.trimWidth)
    && sameBundleOpt(firstLine.strutAscent, snap.strutAscent)
    && sameBundleOpt(firstLine.naturalLineHeight, snap.naturalLineHeight)
    && sameBundleOpt(firstLine.lineAscent, snap.lineAscent)
    && sameBundleOpt(firstLine.lineBoxHeight, snap.lineBoxHeight)
    && sameBundleF32Array(firstLine.advances, snap.advances);
}

function sameInlineEntryForBundleCache(entry, snap) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.kind === "element") return snap.kind === "element" && Object.is(entry.nodeId, snap.nodeId);
  if (snap.kind !== "text") return false;
  return sameBundleOpt(entry.width, snap.width)
    && sameBundleOpt(entry.ascent, snap.ascent)
    && sameBundleOpt(entry.descent, snap.descent)
    && sameBundleOpt(entry.normalLineHeight, snap.normalLineHeight)
    && sameBundleOpt(entry.trimWidth, snap.trimWidth)
    && sameBundleOpt(entry.strutAscent, snap.strutAscent)
    && (entry.text == null ? null : String(entry.text)) === snap.text
    && sameBundleOpt(entry.textOffset, snap.textOffset)
    && sameBundleF32Array(entry.advances, snap.advances)
    && sameBundleOpt(entry.lineAscent, snap.lineAscent)
    && sameBundleOpt(entry.lineBoxHeight, snap.lineBoxHeight)
    && (entry.advanceOnly === true) === snap.advanceOnly
    && sameBundleOpt(entry.naturalLineHeight, snap.naturalLineHeight)
    && sameFirstLineForBundleCache(entry.firstLine, snap.firstLine);
}

function sameTextMetricsForBundleCache(metrics, snap) {
  if (!metrics) return snap == null;
  if (!snap) return false;
  return sameBundleOpt(metrics.width, snap.width)
    && sameBundleOpt(metrics.ascent, snap.ascent)
    && sameBundleOpt(metrics.descent, snap.descent)
    && sameBundleOpt(metrics.normalLineHeight, snap.normalLineHeight)
    && sameBundleOpt(metrics.xHeight, snap.xHeight)
    && sameBundleOpt(metrics.strutAscent, snap.strutAscent)
    && sameBundleOpt(metrics.lineAscent, snap.lineAscent)
    && sameBundleOpt(metrics.lineBoxHeight, snap.lineBoxHeight);
}

function sameFontMetricsForBundleCache(metrics, snap) {
  if (!metrics) return snap == null;
  if (!snap) return false;
  return sameBundleOpt(metrics.ascent, snap.ascent)
    && sameBundleOpt(metrics.descent, snap.descent)
    && sameBundleOpt(metrics.strutAscent, snap.strutAscent)
    && sameBundleOpt(metrics.normalLineHeight, snap.normalLineHeight)
    && sameBundleOpt(metrics.lineAscent, snap.lineAscent)
    && sameBundleOpt(metrics.lineBoxHeight, snap.lineBoxHeight)
    && sameBundleOpt(metrics.primaryNormalLineHeight, snap.primaryNormalLineHeight)
    && sameBundleOpt(metrics.primaryLineAscent, snap.primaryLineAscent);
}

function sameBundleAsCache(bundle, snap) {
  if (bundle === snap) return true;
  if ((bundle.text == null ? "" : String(bundle.text)) !== snap.text) return false;
  if (!Object.is(bundle.metricsRev, snap.metricsRev)) return false;
  const inline = bundle.inline;
  if (!Array.isArray(inline)) {
    if (snap.inline !== null) return false;
  } else {
    if (snap.inline === null || inline.length !== snap.inline.length) return false;
    for (let index = 0; index < inline.length; index += 1) {
      if (!sameInlineEntryForBundleCache(inline[index], snap.inline[index])) return false;
    }
  }
  return sameTextMetricsForBundleCache(bundle.textMetrics, snap.textMetrics)
    && sameFontMetricsForBundleCache(bundle.fontMetrics, snap.fontMetrics);
}

function lookupNormalizedBundleCache(cache, bundle) {
  const hash = hashNormalizedBundle(bundle);
  const bucket = cache.get(hash);
  if (bucket !== undefined) {
    for (let index = 0; index < bucket.length; index += 1) {
      const entry = bucket[index];
      if (sameBundleAsCache(bundle, entry.snapshot)) return { hash, entry };
    }
  }
  return { hash, entry: null };
}

function insertNormalizedBundleCache(cache, order, hash, bundle, bytes, key) {
  let bucket = cache.get(hash);
  if (bucket === undefined) {
    bucket = [];
    cache.set(hash, bucket);
  }
  const entry = {
    hash,
    snapshot: bundle,
    options: { preNormalized: true, precomputed: { canonicalBytes: bytes, key } },
  };
  bucket.push(entry);
  order.push(entry);
  if (order.length > NORMALIZED_BUNDLE_CACHE_MAX) {
    const evicted = order.shift();
    const evictedBucket = cache.get(evicted.hash);
    if (evictedBucket !== undefined) {
      const at = evictedBucket.indexOf(evicted);
      if (at >= 0) evictedBucket.splice(at, 1);
      if (evictedBucket.length === 0) cache.delete(evicted.hash);
    }
  }
}

// A2：new 节点文本构建缓存（按源字段粗键分桶 + 原始标量快照 Object.is 精确校验），
// 命中复用规范化 bundle 与 precomputed options，跳过逐节点 normalize 分配与 J2 哈希查表；
// 源字段任意变更都会失配重建；含内联元素引用或非标量度量的节点直接跳过缓存。
// 有界 FIFO；仅在 __typoraDisableBundleEncodeReuse 关闭且新开关未置位时启用。
const NEW_TEXT_BUILD_CACHE_MAX = 512;
const A2_UNSUPPORTED = Object.freeze({});
const A2_TEXT_METRIC_FIELDS = ["width", "ascent", "descent", "normalLineHeight", "xHeight", "strutAscent", "lineAscent", "lineBoxHeight"];
const A2_FONT_METRIC_FIELDS = ["ascent", "descent", "strutAscent", "normalLineHeight", "lineAscent", "lineBoxHeight", "primaryNormalLineHeight", "primaryLineAscent"];
const A2_FIRST_LINE_FIELDS = ["width", "ascent", "descent", "normalLineHeight", "trimWidth", "strutAscent", "naturalLineHeight", "lineAscent", "lineBoxHeight"];
const A2_INLINE_SCALAR_FIELDS = ["width", "ascent", "descent", "normalLineHeight", "trimWidth", "strutAscent", "textOffset", "lineAscent", "lineBoxHeight", "naturalLineHeight"];

function newTextBundleBuildCacheEnabled() {
  if (activeOpsPrepFlags !== null) return activeOpsPrepFlags.newTextBundleBuildCache;
  if (!bundleEncodeReuseEnabled()) return false;
  return !(typeof globalThis !== "undefined" && globalThis.__typoraDisableNewTextBundleBuildCache === true);
}

function a2Primitive(value) {
  return value === null || value === undefined || typeof value === "number" || typeof value === "string" || typeof value === "boolean";
}

function snapshotA2Fields(source, fields) {
  const out = new Array(fields.length);
  for (let index = 0; index < fields.length; index += 1) {
    const value = source[fields[index]];
    if (!a2Primitive(value)) return A2_UNSUPPORTED;
    out[index] = value;
  }
  return out;
}

function sameA2Fields(source, fields, snap) {
  for (let index = 0; index < fields.length; index += 1) {
    if (!Object.is(source[fields[index]], snap[index])) return false;
  }
  return true;
}

function snapshotA2Metrics(metrics, fields) {
  if (!metrics) return null;
  if (typeof metrics !== "object") return A2_UNSUPPORTED;
  return snapshotA2Fields(metrics, fields);
}

function sameA2Metrics(metrics, fields, snap) {
  if (snap === null) return !metrics;
  if (!metrics || typeof metrics !== "object") return false;
  return sameA2Fields(metrics, fields, snap);
}

function snapshotA2Advances(advances) {
  if (!Array.isArray(advances)) return null;
  const out = new Array(advances.length);
  for (let index = 0; index < advances.length; index += 1) {
    const value = advances[index];
    if (!a2Primitive(value)) return A2_UNSUPPORTED;
    out[index] = value;
  }
  return out;
}

function sameA2Advances(advances, snap) {
  if (snap === null) return !Array.isArray(advances);
  if (!Array.isArray(advances) || advances.length !== snap.length) return false;
  for (let index = 0; index < advances.length; index += 1) {
    const left = advances[index];
    const right = snap[index];
    if (left !== right && !Object.is(left, right)) return false;
  }
  return true;
}

function snapshotA2FirstLine(firstLine) {
  if (firstLine == null) return null;
  if (typeof firstLine !== "object") return A2_UNSUPPORTED;
  const nums = snapshotA2Fields(firstLine, A2_FIRST_LINE_FIELDS);
  if (nums === A2_UNSUPPORTED) return A2_UNSUPPORTED;
  const advances = snapshotA2Advances(firstLine.advances);
  if (advances === A2_UNSUPPORTED) return A2_UNSUPPORTED;
  return { nums, advances };
}

function sameA2FirstLine(firstLine, snap) {
  if (snap === null) return firstLine == null;
  if (firstLine == null || typeof firstLine !== "object") return false;
  return sameA2Fields(firstLine, A2_FIRST_LINE_FIELDS, snap.nums) && sameA2Advances(firstLine.advances, snap.advances);
}

function snapshotA2InlineEntry(entry) {
  if (!entry) return { falsy: true };
  if (typeof entry !== "object") return A2_UNSUPPORTED;
  if (entry.type === "element") return A2_UNSUPPORTED;
  const nums = snapshotA2Fields(entry, A2_INLINE_SCALAR_FIELDS);
  if (nums === A2_UNSUPPORTED) return A2_UNSUPPORTED;
  const advances = snapshotA2Advances(entry.advances);
  if (advances === A2_UNSUPPORTED) return A2_UNSUPPORTED;
  const firstLine = snapshotA2FirstLine(entry.firstLine);
  if (firstLine === A2_UNSUPPORTED) return A2_UNSUPPORTED;
  const text = entry.text == null ? null : String(entry.text);
  if (!a2Primitive(text)) return A2_UNSUPPORTED;
  return { falsy: false, nums, advances, firstLine, text, advanceOnly: entry.advanceOnly === true };
}

function sameA2InlineEntry(entry, snap) {
  if (snap.falsy) return !entry;
  if (!entry || typeof entry !== "object") return false;
  if (entry.type === "element") return false;
  if ((entry.advanceOnly === true) !== snap.advanceOnly) return false;
  if ((entry.text == null ? null : String(entry.text)) !== snap.text) return false;
  return sameA2Fields(entry, A2_INLINE_SCALAR_FIELDS, snap.nums)
    && sameA2Advances(entry.advances, snap.advances)
    && sameA2FirstLine(entry.firstLine, snap.firstLine);
}

function snapshotA2Inline(inline) {
  if (!Array.isArray(inline)) return { kind: 0, entries: null };
  const entries = new Array(inline.length);
  for (let index = 0; index < inline.length; index += 1) {
    const entry = inline[index];
    if (entry && entry.type === "element") return A2_UNSUPPORTED;
    const snap = snapshotA2InlineEntry(entry);
    if (snap === A2_UNSUPPORTED) return A2_UNSUPPORTED;
    entries[index] = snap;
  }
  return { kind: 1, entries };
}

function sameA2Inline(inline, snap) {
  if (snap.kind === 0) return !Array.isArray(inline);
  if (!Array.isArray(inline) || inline.length !== snap.entries.length) return false;
  for (let index = 0; index < inline.length; index += 1) {
    if (!sameA2InlineEntry(inline[index], snap.entries[index])) return false;
  }
  return true;
}

function snapshotNewTextRawSource(source, defaultMetricsRev) {
  const text = source.text == null ? "" : String(source.text);
  const textMetrics = snapshotA2Metrics(source.textMetrics, A2_TEXT_METRIC_FIELDS);
  if (textMetrics === A2_UNSUPPORTED) return null;
  const fontMetrics = snapshotA2Metrics(source.fontMetrics, A2_FONT_METRIC_FIELDS);
  if (fontMetrics === A2_UNSUPPORTED) return null;
  const inline = snapshotA2Inline(source.inline);
  if (inline === A2_UNSUPPORTED) return null;
  return { text, rev: textMetricsRevOf(source, defaultMetricsRev), textMetrics, fontMetrics, inline };
}

function sameNewTextRawSource(source, snap, defaultMetricsRev) {
  if ((source.text == null ? "" : String(source.text)) !== snap.text) return false;
  if (textMetricsRevOf(source, defaultMetricsRev) !== snap.rev) return false;
  if (!sameA2Metrics(source.textMetrics, A2_TEXT_METRIC_FIELDS, snap.textMetrics)) return false;
  if (!sameA2Metrics(source.fontMetrics, A2_FONT_METRIC_FIELDS, snap.fontMetrics)) return false;
  return sameA2Inline(source.inline, snap.inline);
}

// DeckOps2：A2 文本构建缓存命中校验改为固定字段直读，避免逐字段动态键查表；
// 快照结构与旧实现完全一致，开关切换前后的缓存条目可互相校验。
function snapshotA2TextMetricsDirect(metrics) {
  if (!metrics) return null;
  if (typeof metrics !== "object") return A2_UNSUPPORTED;
  const width = metrics.width; if (!a2Primitive(width)) return A2_UNSUPPORTED;
  const ascent = metrics.ascent; if (!a2Primitive(ascent)) return A2_UNSUPPORTED;
  const descent = metrics.descent; if (!a2Primitive(descent)) return A2_UNSUPPORTED;
  const normalLineHeight = metrics.normalLineHeight; if (!a2Primitive(normalLineHeight)) return A2_UNSUPPORTED;
  const xHeight = metrics.xHeight; if (!a2Primitive(xHeight)) return A2_UNSUPPORTED;
  const strutAscent = metrics.strutAscent; if (!a2Primitive(strutAscent)) return A2_UNSUPPORTED;
  const lineAscent = metrics.lineAscent; if (!a2Primitive(lineAscent)) return A2_UNSUPPORTED;
  const lineBoxHeight = metrics.lineBoxHeight; if (!a2Primitive(lineBoxHeight)) return A2_UNSUPPORTED;
  return [width, ascent, descent, normalLineHeight, xHeight, strutAscent, lineAscent, lineBoxHeight];
}

function sameA2TextMetricsDirect(metrics, snap) {
  if (snap === null) return !metrics;
  if (!metrics || typeof metrics !== "object") return false;
  let left;
  left = metrics.width; if (left !== snap[0] && !Object.is(left, snap[0])) return false;
  left = metrics.ascent; if (left !== snap[1] && !Object.is(left, snap[1])) return false;
  left = metrics.descent; if (left !== snap[2] && !Object.is(left, snap[2])) return false;
  left = metrics.normalLineHeight; if (left !== snap[3] && !Object.is(left, snap[3])) return false;
  left = metrics.xHeight; if (left !== snap[4] && !Object.is(left, snap[4])) return false;
  left = metrics.strutAscent; if (left !== snap[5] && !Object.is(left, snap[5])) return false;
  left = metrics.lineAscent; if (left !== snap[6] && !Object.is(left, snap[6])) return false;
  left = metrics.lineBoxHeight;
  return left === snap[7] || Object.is(left, snap[7]);
}

function snapshotA2FontMetricsDirect(metrics) {
  if (!metrics) return null;
  if (typeof metrics !== "object") return A2_UNSUPPORTED;
  const ascent = metrics.ascent; if (!a2Primitive(ascent)) return A2_UNSUPPORTED;
  const descent = metrics.descent; if (!a2Primitive(descent)) return A2_UNSUPPORTED;
  const strutAscent = metrics.strutAscent; if (!a2Primitive(strutAscent)) return A2_UNSUPPORTED;
  const normalLineHeight = metrics.normalLineHeight; if (!a2Primitive(normalLineHeight)) return A2_UNSUPPORTED;
  const lineAscent = metrics.lineAscent; if (!a2Primitive(lineAscent)) return A2_UNSUPPORTED;
  const lineBoxHeight = metrics.lineBoxHeight; if (!a2Primitive(lineBoxHeight)) return A2_UNSUPPORTED;
  const primaryNormalLineHeight = metrics.primaryNormalLineHeight; if (!a2Primitive(primaryNormalLineHeight)) return A2_UNSUPPORTED;
  const primaryLineAscent = metrics.primaryLineAscent; if (!a2Primitive(primaryLineAscent)) return A2_UNSUPPORTED;
  return [ascent, descent, strutAscent, normalLineHeight, lineAscent, lineBoxHeight, primaryNormalLineHeight, primaryLineAscent];
}

function sameA2FontMetricsDirect(metrics, snap) {
  if (snap === null) return !metrics;
  if (!metrics || typeof metrics !== "object") return false;
  let left;
  left = metrics.ascent; if (left !== snap[0] && !Object.is(left, snap[0])) return false;
  left = metrics.descent; if (left !== snap[1] && !Object.is(left, snap[1])) return false;
  left = metrics.strutAscent; if (left !== snap[2] && !Object.is(left, snap[2])) return false;
  left = metrics.normalLineHeight; if (left !== snap[3] && !Object.is(left, snap[3])) return false;
  left = metrics.lineAscent; if (left !== snap[4] && !Object.is(left, snap[4])) return false;
  left = metrics.lineBoxHeight; if (left !== snap[5] && !Object.is(left, snap[5])) return false;
  left = metrics.primaryNormalLineHeight; if (left !== snap[6] && !Object.is(left, snap[6])) return false;
  left = metrics.primaryLineAscent;
  return left === snap[7] || Object.is(left, snap[7]);
}

function snapshotA2FirstLineDirect(firstLine) {
  if (firstLine == null) return null;
  if (typeof firstLine !== "object") return A2_UNSUPPORTED;
  const width = firstLine.width; if (!a2Primitive(width)) return A2_UNSUPPORTED;
  const ascent = firstLine.ascent; if (!a2Primitive(ascent)) return A2_UNSUPPORTED;
  const descent = firstLine.descent; if (!a2Primitive(descent)) return A2_UNSUPPORTED;
  const normalLineHeight = firstLine.normalLineHeight; if (!a2Primitive(normalLineHeight)) return A2_UNSUPPORTED;
  const trimWidth = firstLine.trimWidth; if (!a2Primitive(trimWidth)) return A2_UNSUPPORTED;
  const strutAscent = firstLine.strutAscent; if (!a2Primitive(strutAscent)) return A2_UNSUPPORTED;
  const naturalLineHeight = firstLine.naturalLineHeight; if (!a2Primitive(naturalLineHeight)) return A2_UNSUPPORTED;
  const lineAscent = firstLine.lineAscent; if (!a2Primitive(lineAscent)) return A2_UNSUPPORTED;
  const lineBoxHeight = firstLine.lineBoxHeight; if (!a2Primitive(lineBoxHeight)) return A2_UNSUPPORTED;
  const advances = snapshotA2Advances(firstLine.advances);
  if (advances === A2_UNSUPPORTED) return A2_UNSUPPORTED;
  return { nums: [width, ascent, descent, normalLineHeight, trimWidth, strutAscent, naturalLineHeight, lineAscent, lineBoxHeight], advances };
}

function sameA2FirstLineDirect(firstLine, snap) {
  if (snap === null) return firstLine == null;
  if (firstLine == null || typeof firstLine !== "object") return false;
  const nums = snap.nums;
  let left;
  left = firstLine.width; if (left !== nums[0] && !Object.is(left, nums[0])) return false;
  left = firstLine.ascent; if (left !== nums[1] && !Object.is(left, nums[1])) return false;
  left = firstLine.descent; if (left !== nums[2] && !Object.is(left, nums[2])) return false;
  left = firstLine.normalLineHeight; if (left !== nums[3] && !Object.is(left, nums[3])) return false;
  left = firstLine.trimWidth; if (left !== nums[4] && !Object.is(left, nums[4])) return false;
  left = firstLine.strutAscent; if (left !== nums[5] && !Object.is(left, nums[5])) return false;
  left = firstLine.naturalLineHeight; if (left !== nums[6] && !Object.is(left, nums[6])) return false;
  left = firstLine.lineAscent; if (left !== nums[7] && !Object.is(left, nums[7])) return false;
  left = firstLine.lineBoxHeight; if (left !== nums[8] && !Object.is(left, nums[8])) return false;
  return sameA2Advances(firstLine.advances, snap.advances);
}

function snapshotA2InlineEntryDirect(entry) {
  if (!entry) return { falsy: true };
  if (typeof entry !== "object") return A2_UNSUPPORTED;
  if (entry.type === "element") return A2_UNSUPPORTED;
  const width = entry.width; if (!a2Primitive(width)) return A2_UNSUPPORTED;
  const ascent = entry.ascent; if (!a2Primitive(ascent)) return A2_UNSUPPORTED;
  const descent = entry.descent; if (!a2Primitive(descent)) return A2_UNSUPPORTED;
  const normalLineHeight = entry.normalLineHeight; if (!a2Primitive(normalLineHeight)) return A2_UNSUPPORTED;
  const trimWidth = entry.trimWidth; if (!a2Primitive(trimWidth)) return A2_UNSUPPORTED;
  const strutAscent = entry.strutAscent; if (!a2Primitive(strutAscent)) return A2_UNSUPPORTED;
  const textOffset = entry.textOffset; if (!a2Primitive(textOffset)) return A2_UNSUPPORTED;
  const lineAscent = entry.lineAscent; if (!a2Primitive(lineAscent)) return A2_UNSUPPORTED;
  const lineBoxHeight = entry.lineBoxHeight; if (!a2Primitive(lineBoxHeight)) return A2_UNSUPPORTED;
  const naturalLineHeight = entry.naturalLineHeight; if (!a2Primitive(naturalLineHeight)) return A2_UNSUPPORTED;
  const advances = snapshotA2Advances(entry.advances);
  if (advances === A2_UNSUPPORTED) return A2_UNSUPPORTED;
  const firstLine = snapshotA2FirstLineDirect(entry.firstLine);
  if (firstLine === A2_UNSUPPORTED) return A2_UNSUPPORTED;
  const text = entry.text == null ? null : String(entry.text);
  if (!a2Primitive(text)) return A2_UNSUPPORTED;
  return { falsy: false, nums: [width, ascent, descent, normalLineHeight, trimWidth, strutAscent, textOffset, lineAscent, lineBoxHeight, naturalLineHeight], advances, firstLine, text, advanceOnly: entry.advanceOnly === true };
}

function sameA2InlineEntryDirect(entry, snap) {
  if (snap.falsy) return !entry;
  if (!entry || typeof entry !== "object") return false;
  if (entry.type === "element") return false;
  if ((entry.advanceOnly === true) !== snap.advanceOnly) return false;
  if ((entry.text == null ? null : String(entry.text)) !== snap.text) return false;
  const nums = snap.nums;
  let left;
  left = entry.width; if (left !== nums[0] && !Object.is(left, nums[0])) return false;
  left = entry.ascent; if (left !== nums[1] && !Object.is(left, nums[1])) return false;
  left = entry.descent; if (left !== nums[2] && !Object.is(left, nums[2])) return false;
  left = entry.normalLineHeight; if (left !== nums[3] && !Object.is(left, nums[3])) return false;
  left = entry.trimWidth; if (left !== nums[4] && !Object.is(left, nums[4])) return false;
  left = entry.strutAscent; if (left !== nums[5] && !Object.is(left, nums[5])) return false;
  left = entry.textOffset; if (left !== nums[6] && !Object.is(left, nums[6])) return false;
  left = entry.lineAscent; if (left !== nums[7] && !Object.is(left, nums[7])) return false;
  left = entry.lineBoxHeight; if (left !== nums[8] && !Object.is(left, nums[8])) return false;
  left = entry.naturalLineHeight; if (left !== nums[9] && !Object.is(left, nums[9])) return false;
  if (snap.advances === null) {
    if (Array.isArray(entry.advances)) return false;
  } else if (!sameA2Advances(entry.advances, snap.advances)) {
    return false;
  }
  if (snap.firstLine === null) {
    if (entry.firstLine != null) return false;
  } else if (!sameA2FirstLineDirect(entry.firstLine, snap.firstLine)) {
    return false;
  }
  return true;
}

function snapshotA2InlineDirect(inline) {
  if (!Array.isArray(inline)) return { kind: 0, entries: null };
  const entries = new Array(inline.length);
  for (let index = 0; index < inline.length; index += 1) {
    const entry = inline[index];
    if (entry && entry.type === "element") return A2_UNSUPPORTED;
    const snap = snapshotA2InlineEntryDirect(entry);
    if (snap === A2_UNSUPPORTED) return A2_UNSUPPORTED;
    entries[index] = snap;
  }
  return { kind: 1, entries };
}

function sameA2InlineDirect(inline, snap) {
  if (snap.kind === 0) return !Array.isArray(inline);
  if (!Array.isArray(inline) || inline.length !== snap.entries.length) return false;
  for (let index = 0; index < inline.length; index += 1) {
    if (!sameA2InlineEntryDirect(inline[index], snap.entries[index])) return false;
  }
  return true;
}

function snapshotNewTextRawSourceDirect(source, defaultMetricsRev) {
  const text = source.text == null ? "" : String(source.text);
  const textMetrics = snapshotA2TextMetricsDirect(source.textMetrics);
  if (textMetrics === A2_UNSUPPORTED) return null;
  const fontMetrics = snapshotA2FontMetricsDirect(source.fontMetrics);
  if (fontMetrics === A2_UNSUPPORTED) return null;
  const inline = snapshotA2InlineDirect(source.inline);
  if (inline === A2_UNSUPPORTED) return null;
  return { text, rev: textMetricsRevOf(source, defaultMetricsRev), textMetrics, fontMetrics, inline };
}

function sameNewTextRawSourceDirect(source, snap, defaultMetricsRev) {
  if ((source.text == null ? "" : String(source.text)) !== snap.text) return false;
  if (textMetricsRevOf(source, defaultMetricsRev) !== snap.rev) return false;
  if (!sameA2TextMetricsDirect(source.textMetrics, snap.textMetrics)) return false;
  if (!sameA2FontMetricsDirect(source.fontMetrics, snap.fontMetrics)) return false;
  return sameA2InlineDirect(source.inline, snap.inline);
}

function hashA2CacheScalar(hash, value) {
  if (typeof value === "number") {
    BUNDLE_HASH_F64[0] = value;
    hash = Math.imul(hash ^ BUNDLE_HASH_U32[0], 16777619);
    return Math.imul(hash ^ BUNDLE_HASH_U32[1], 16777619);
  }
  if (value === undefined) return Math.imul(hash ^ 0x1a2b3c, 16777619);
  if (value === null) return Math.imul(hash ^ 0x2b3c4d, 16777619);
  if (typeof value === "string") return hashBundleString(hash, value, true);
  if (typeof value === "boolean") return Math.imul(hash ^ (value ? 0x3c4d5e : 0x4d5e6f), 16777619);
  return Math.imul(hash ^ 0x5e6f70, 16777619);
}

// DeckOps3：A2 new 文本构建缓存改用数值哈希桶（命中前仍逐字段精确校验），
// 并把 inline element 节点纳入缓存；键不再拼接字符串，元素节点在快照中记录解析后的 NodeId。
function newTextBuildCacheHash(source, defaultMetricsRev) {
  let hash = 0x811c9dc5;
  const inline = source.inline;
  let inlineTag = 0x2000;
  if (Array.isArray(inline)) {
    for (let index = 0; index < inline.length; index += 1) {
      const entry = inline[index];
      if (entry && entry.type === "element") return null;
    }
    inlineTag = 0x1000 + inline.length * 2;
  }
  hash = Math.imul(hash ^ inlineTag, 16777619);
  const text = source.text == null ? "" : String(source.text);
  hash = hashBundleString(hash, text, true);
  hash = hashBundleNumber(hash, textMetricsRevOf(source, defaultMetricsRev));
  const tm = source.textMetrics;
  if (tm && typeof tm === "object") {
    hash = Math.imul(hash ^ 0x31, 16777619);
    hash = hashA2CacheScalar(hash, tm.width);
    hash = hashA2CacheScalar(hash, tm.ascent);
    hash = hashA2CacheScalar(hash, tm.descent);
    hash = hashA2CacheScalar(hash, tm.normalLineHeight);
  } else {
    hash = Math.imul(hash ^ (tm ? 0x32 : 0x33), 16777619);
  }
  const fm = source.fontMetrics;
  if (fm && typeof fm === "object") {
    hash = Math.imul(hash ^ 0x41, 16777619);
    hash = hashA2CacheScalar(hash, fm.ascent);
    hash = hashA2CacheScalar(hash, fm.descent);
    hash = hashA2CacheScalar(hash, fm.normalLineHeight);
    hash = hashA2CacheScalar(hash, fm.lineBoxHeight);
  } else {
    hash = Math.imul(hash ^ (fm ? 0x42 : 0x43), 16777619);
  }
  return hash >>> 0;
}

function newTextBuildCacheKey(source, defaultMetricsRev) {
  const inline = source.inline;
  let inlineTag = "n";
  if (Array.isArray(inline)) {
    for (let index = 0; index < inline.length; index += 1) {
      const entry = inline[index];
      if (entry && entry.type === "element") return null;
    }
    inlineTag = "a" + inline.length;
  }
  const text = source.text == null ? "" : String(source.text);
  const tm = source.textMetrics;
  const fm = source.fontMetrics;
  let key = textMetricsRevOf(source, defaultMetricsRev)
    + "|" + inlineTag
    + "|" + (tm ? "t" : "n")
    + (fm ? "f" : "n")
    + "|" + text;
  if (tm && typeof tm === "object") {
    key += "|t" + tm.width + "," + tm.ascent + "," + tm.descent + "," + tm.normalLineHeight;
  }
  if (fm && typeof fm === "object") {
    key += "|f" + fm.ascent + "," + fm.descent + "," + fm.normalLineHeight + "," + fm.lineBoxHeight;
  }
  return key;
}

function lookupNewTextBuildCache(cache, key, source, defaultMetricsRev, direct = false) {
  const bucket = cache.get(key);
  if (bucket === undefined) return null;
  for (let index = bucket.length - 1; index >= 0; index -= 1) {
    const entry = bucket[index];
    if ((direct ? sameNewTextRawSourceDirect : sameNewTextRawSource)(source, entry.raw, defaultMetricsRev)) return entry;
  }
  return null;
}

// DeckOps3：含 inline element 的 new 节点使用独立有界缓存，快照记录解析后的 NodeId；
// 命中前重新解析路径并校验 NodeId，ID 变化或路径失效自动回退构建，不污染 A2 缓存。
function snapshotElementInlineDirect(inline, pathToId) {
  if (!Array.isArray(inline)) return A2_UNSUPPORTED;
  const entries = new Array(inline.length);
  for (let index = 0; index < inline.length; index += 1) {
    const entry = inline[index];
    if (entry && entry.type === "element") {
      if (typeof entry.path !== "string") return A2_UNSUPPORTED;
      const nodeId = pathToId.get(entry.path);
      if (!Number.isInteger(nodeId) || nodeId <= 0 || nodeId > MAX_NODE_ID) return A2_UNSUPPORTED;
      entries[index] = { element: true, path: entry.path, nodeId };
      continue;
    }
    const snap = snapshotA2InlineEntryDirect(entry);
    if (snap === A2_UNSUPPORTED) return A2_UNSUPPORTED;
    entries[index] = snap;
  }
  return { kind: 1, entries };
}

function sameElementInlineDirect(inline, snap, pathToId) {
  if (!Array.isArray(inline) || inline.length !== snap.entries.length) return false;
  for (let index = 0; index < inline.length; index += 1) {
    const entry = inline[index];
    const expected = snap.entries[index];
    if (expected.element === true) {
      if (!entry || entry.type !== "element") return false;
      if (entry.path !== expected.path) return false;
      if (pathToId.get(entry.path) !== expected.nodeId) return false;
      continue;
    }
    if (entry && entry.type === "element") return false;
    if (!sameA2InlineEntryDirect(entry, expected)) return false;
  }
  return true;
}

function snapshotElementRawSourceDirect(source, defaultMetricsRev, pathToId) {
  const text = source.text == null ? "" : String(source.text);
  const textMetrics = snapshotA2TextMetricsDirect(source.textMetrics);
  if (textMetrics === A2_UNSUPPORTED) return null;
  const fontMetrics = snapshotA2FontMetricsDirect(source.fontMetrics);
  if (fontMetrics === A2_UNSUPPORTED) return null;
  const inline = snapshotElementInlineDirect(source.inline, pathToId);
  if (inline === A2_UNSUPPORTED) return null;
  return { text, rev: textMetricsRevOf(source, defaultMetricsRev), textMetrics, fontMetrics, inline };
}

function sameElementRawSourceDirect(source, snap, defaultMetricsRev, pathToId) {
  if ((source.text == null ? "" : String(source.text)) !== snap.text) return false;
  if (textMetricsRevOf(source, defaultMetricsRev) !== snap.rev) return false;
  if (!sameA2TextMetricsDirect(source.textMetrics, snap.textMetrics)) return false;
  if (!sameA2FontMetricsDirect(source.fontMetrics, snap.fontMetrics)) return false;
  return sameElementInlineDirect(source.inline, snap.inline, pathToId);
}

function lookupElementTextBuildCache(cache, key, source, defaultMetricsRev, pathToId) {
  const bucket = cache.get(key);
  if (bucket === undefined) return null;
  for (let index = bucket.length - 1; index >= 0; index -= 1) {
    const entry = bucket[index];
    if (sameElementRawSourceDirect(source, entry.raw, defaultMetricsRev, pathToId)) return entry;
  }
  return null;
}

function newElementTextBuildHash(source, defaultMetricsRev) {
  const inline = source.inline;
  if (!Array.isArray(inline)) return null;
  let hash = 0x811c9dc5;
  hash = Math.imul(hash ^ (0x3000 + inline.length), 16777619);
  let elements = 0;
  for (let index = 0; index < inline.length; index += 1) {
    const entry = inline[index];
    if (entry && entry.type === "element") {
      elements += 1;
      hash = hashBundleString(hash, typeof entry.path === "string" ? entry.path : String(entry.path), true);
      hash = Math.imul(hash ^ 0x51, 16777619);
    }
  }
  if (elements === 0) return null;
  const text = source.text == null ? "" : String(source.text);
  hash = hashBundleString(hash, text, true);
  hash = hashBundleNumber(hash, textMetricsRevOf(source, defaultMetricsRev));
  const tm = source.textMetrics;
  if (tm && typeof tm === "object") {
    hash = Math.imul(hash ^ 0x31, 16777619);
    hash = hashA2CacheScalar(hash, tm.width);
    hash = hashA2CacheScalar(hash, tm.ascent);
    hash = hashA2CacheScalar(hash, tm.descent);
    hash = hashA2CacheScalar(hash, tm.normalLineHeight);
  } else {
    hash = Math.imul(hash ^ (tm ? 0x32 : 0x33), 16777619);
  }
  const fm = source.fontMetrics;
  if (fm && typeof fm === "object") {
    hash = Math.imul(hash ^ 0x41, 16777619);
    hash = hashA2CacheScalar(hash, fm.ascent);
    hash = hashA2CacheScalar(hash, fm.descent);
    hash = hashA2CacheScalar(hash, fm.normalLineHeight);
    hash = hashA2CacheScalar(hash, fm.lineBoxHeight);
  } else {
    hash = Math.imul(hash ^ (fm ? 0x42 : 0x43), 16777619);
  }
  return hash >>> 0;
}

function textBuildCacheOptionsOf(entry) {
  if (entry.options !== undefined) return entry.options;
  const precomputed = { canonicalBytes: entry.canonicalBytes, key: entry.bundleKey };
  entry.options = entry.fastPath
    ? { preNormalized: true, precomputed, fastPath: true }
    : { preNormalized: true, precomputed };
  return entry.options;
}

function insertNewTextBuildCache(cache, order, key, bundle, bytes, bundleKey, raw, fastPath = false, textId = 0, bundleEpoch = -1) {
  let bucket = cache.get(key);
  if (bucket === undefined) {
    bucket = [];
    cache.set(key, bucket);
  }
  const cachedResult = textId > 0 && bytes instanceof Uint8Array && typeof bundleKey === "string"
    ? { textId, bundleKey, bytes }
    : null;
  const deckOps6 = activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps6;
  const entry = deckOps6
    ? { key, bundle, raw, canonicalBytes: bytes, bundleKey, fastPath, textId, bundleEpoch, cachedResult }
    : {
      key,
      bundle,
      raw,
      options: fastPath
        ? { preNormalized: true, precomputed: { canonicalBytes: bytes, key: bundleKey }, fastPath: true }
        : { preNormalized: true, precomputed: { canonicalBytes: bytes, key: bundleKey } },
      textId,
      bundleEpoch,
      cachedResult,
    };
  bucket.push(entry);
  order.push(entry);
  if (order.length > NEW_TEXT_BUILD_CACHE_MAX) {
    const evicted = order.shift();
    const evictedBucket = cache.get(evicted.key);
    if (evictedBucket !== undefined) {
      const at = evictedBucket.indexOf(evicted);
      if (at >= 0) evictedBucket.splice(at, 1);
      if (evictedBucket.length === 0) cache.delete(evicted.key);
    }
  }
}

let DECK6_TEXT_BUNDLE_BUF = new Uint8Array(4096);
let DECK6_TEXT_BUNDLE_VIEW = new DataView(DECK6_TEXT_BUNDLE_BUF.buffer);

function deck6TextBundleMaxBytes(bundle) {
  let need = 128;
  need += String(bundle.text).length * 3 + 5;
  const inline = bundle.inline;
  if (Array.isArray(inline)) {
    need += 6;
    for (let index = 0; index < inline.length; index += 1) {
      const entry = inline[index];
      need += 112;
      if (entry && entry.kind !== "element") {
        if (entry.text != null) need += String(entry.text).length * 3 + 5;
        if (Array.isArray(entry.advances)) need += 5 + entry.advances.length * 4;
        const fl = entry.firstLine;
        if (fl != null) {
          need += 64;
          if (Array.isArray(fl.advances)) need += 5 + fl.advances.length * 4;
        }
      }
    }
  }
  return need;
}

// DeckOps6：规范化 TextBundle 直接写入模块级 scratch buffer，省去 ByteWriter 每字段方法调用/边界检查/池 reset。
function encodeTextBundleBytesDeckOps6(bundle) {
  const normalized = bundle || {};
  const need = deck6TextBundleMaxBytes(normalized);
  if (need > DECK6_TEXT_BUNDLE_BUF.length) {
    let cap = DECK6_TEXT_BUNDLE_BUF.length;
    while (cap < need) cap *= 2;
    DECK6_TEXT_BUNDLE_BUF = new Uint8Array(cap);
    DECK6_TEXT_BUNDLE_VIEW = new DataView(DECK6_TEXT_BUNDLE_BUF.buffer);
  }
  const buf = DECK6_TEXT_BUNDLE_BUF;
  const view = DECK6_TEXT_BUNDLE_VIEW;
  let pos = 0;
  {
    const text = String(normalized.text);
    const textLength = text.length;
    let ascii = true;
    for (let index = 0; index < textLength; index += 1) {
      if (text.charCodeAt(index) >= 0x80) { ascii = false; break; }
    }
    if (ascii) {
      let n = textLength;
      while (n >= 128) { buf[pos++] = (n & 0x7F) | 0x80; n >>>= 7; }
      buf[pos++] = n;
      for (let index = 0; index < textLength; index += 1) buf[pos++] = text.charCodeAt(index);
    } else {
      const encoded = textEncoder.encode(text);
      let n = encoded.length;
      while (n >= 128) { buf[pos++] = (n & 0x7F) | 0x80; n >>>= 7; }
      buf[pos++] = n;
      buf.set(encoded, pos);
      pos += encoded.length;
    }
  }
  const inline = normalized.inline;
  if (inline == null) {
    buf[pos++] = 0;
  } else {
    buf[pos++] = 1;
    let inlineCount = inline.length;
    while (inlineCount >= 128) { buf[pos++] = (inlineCount & 0x7F) | 0x80; inlineCount >>>= 7; }
    buf[pos++] = inlineCount;
    for (let entryIndex = 0; entryIndex < inline.length; entryIndex += 1) {
      const entry = inline[entryIndex];
      if (entry.kind === "element") {
        buf[pos++] = 1;
        let nodeId = Number(entry.nodeId);
        while (nodeId >= 128) { buf[pos++] = (nodeId & 0x7F) | 0x80; nodeId >>>= 7; }
        buf[pos++] = nodeId;
        continue;
      }
      buf[pos++] = 0;
      view.setFloat32(pos, entry.width, true); pos += 4;
      view.setFloat32(pos, entry.ascent, true); pos += 4;
      view.setFloat32(pos, entry.descent, true); pos += 4;
      if (entry.normalLineHeight == null) { buf[pos++] = 0; } else { buf[pos++] = 1; view.setFloat32(pos, entry.normalLineHeight, true); pos += 4; }
      if (entry.trimWidth == null) { buf[pos++] = 0; } else { buf[pos++] = 1; view.setFloat32(pos, entry.trimWidth, true); pos += 4; }
      view.setFloat32(pos, entry.strutAscent, true); pos += 4;
      const rawText = entry.text;
      if (rawText == null) {
        buf[pos++] = 0;
      } else {
        buf[pos++] = 1;
        const inlineText = String(rawText);
        const inlineLength = inlineText.length;
        let ascii = true;
        for (let index = 0; index < inlineLength; index += 1) {
          if (inlineText.charCodeAt(index) >= 0x80) { ascii = false; break; }
        }
        if (ascii) {
          let n = inlineLength;
          while (n >= 128) { buf[pos++] = (n & 0x7F) | 0x80; n >>>= 7; }
          buf[pos++] = n;
          for (let index = 0; index < inlineLength; index += 1) buf[pos++] = inlineText.charCodeAt(index);
        } else {
          const encoded = textEncoder.encode(inlineText);
          let n = encoded.length;
          while (n >= 128) { buf[pos++] = (n & 0x7F) | 0x80; n >>>= 7; }
          buf[pos++] = n;
          buf.set(encoded, pos);
          pos += encoded.length;
        }
      }
      if (entry.textOffset == null) {
        buf[pos++] = 0;
      } else {
        buf[pos++] = 1;
        let n = Number(entry.textOffset);
        while (n >= 128) { buf[pos++] = (n & 0x7F) | 0x80; n >>>= 7; }
        buf[pos++] = n;
      }
      const advances = entry.advances;
      if (!Array.isArray(advances)) {
        buf[pos++] = 0;
      } else {
        buf[pos++] = 1;
        let count = advances.length;
        while (count >= 128) { buf[pos++] = (count & 0x7F) | 0x80; count >>>= 7; }
        buf[pos++] = count;
        for (let advanceIndex = 0; advanceIndex < advances.length; advanceIndex += 1) {
          view.setFloat32(pos, advances[advanceIndex], true);
          pos += 4;
        }
      }
      view.setFloat32(pos, entry.lineAscent, true); pos += 4;
      view.setFloat32(pos, entry.lineBoxHeight, true); pos += 4;
      buf[pos++] = entry.advanceOnly ? 1 : 0;
      if (entry.naturalLineHeight == null) { buf[pos++] = 0; } else { buf[pos++] = 1; view.setFloat32(pos, entry.naturalLineHeight, true); pos += 4; }
      const firstLine = entry.firstLine;
      if (firstLine == null) {
        buf[pos++] = 0;
      } else {
        buf[pos++] = 1;
        view.setFloat32(pos, firstLine.width, true); pos += 4;
        view.setFloat32(pos, firstLine.ascent, true); pos += 4;
        view.setFloat32(pos, firstLine.descent, true); pos += 4;
        if (firstLine.normalLineHeight == null) { buf[pos++] = 0; } else { buf[pos++] = 1; view.setFloat32(pos, firstLine.normalLineHeight, true); pos += 4; }
        if (firstLine.trimWidth == null) { buf[pos++] = 0; } else { buf[pos++] = 1; view.setFloat32(pos, firstLine.trimWidth, true); pos += 4; }
        view.setFloat32(pos, firstLine.strutAscent, true); pos += 4;
        if (firstLine.naturalLineHeight == null) { buf[pos++] = 0; } else { buf[pos++] = 1; view.setFloat32(pos, firstLine.naturalLineHeight, true); pos += 4; }
        view.setFloat32(pos, firstLine.lineAscent, true); pos += 4;
        view.setFloat32(pos, firstLine.lineBoxHeight, true); pos += 4;
        const firstAdvances = firstLine.advances;
        if (!Array.isArray(firstAdvances)) {
          buf[pos++] = 0;
        } else {
          buf[pos++] = 1;
          let count = firstAdvances.length;
          while (count >= 128) { buf[pos++] = (count & 0x7F) | 0x80; count >>>= 7; }
          buf[pos++] = count;
          for (let advanceIndex = 0; advanceIndex < firstAdvances.length; advanceIndex += 1) {
            view.setFloat32(pos, firstAdvances[advanceIndex], true);
            pos += 4;
          }
        }
      }
    }
  }
  const textMetrics = normalized.textMetrics;
  if (textMetrics == null) {
    buf[pos++] = 0;
  } else {
    buf[pos++] = 1;
    view.setFloat32(pos, textMetrics.width, true); pos += 4;
    view.setFloat32(pos, textMetrics.ascent, true); pos += 4;
    view.setFloat32(pos, textMetrics.descent, true); pos += 4;
    if (textMetrics.normalLineHeight == null) { buf[pos++] = 0; } else { buf[pos++] = 1; view.setFloat32(pos, textMetrics.normalLineHeight, true); pos += 4; }
    view.setFloat32(pos, textMetrics.xHeight, true); pos += 4;
    view.setFloat32(pos, textMetrics.strutAscent, true); pos += 4;
    view.setFloat32(pos, textMetrics.lineAscent, true); pos += 4;
    view.setFloat32(pos, textMetrics.lineBoxHeight, true); pos += 4;
  }
  const fontMetrics = normalized.fontMetrics;
  if (fontMetrics == null) {
    buf[pos++] = 0;
  } else {
    buf[pos++] = 1;
    view.setFloat32(pos, fontMetrics.ascent, true); pos += 4;
    view.setFloat32(pos, fontMetrics.descent, true); pos += 4;
    view.setFloat32(pos, fontMetrics.strutAscent, true); pos += 4;
    if (fontMetrics.normalLineHeight == null) { buf[pos++] = 0; } else { buf[pos++] = 1; view.setFloat32(pos, fontMetrics.normalLineHeight, true); pos += 4; }
    view.setFloat32(pos, fontMetrics.lineAscent, true); pos += 4;
    view.setFloat32(pos, fontMetrics.lineBoxHeight, true); pos += 4;
    if (fontMetrics.primaryNormalLineHeight == null) { buf[pos++] = 0; } else { buf[pos++] = 1; view.setFloat32(pos, fontMetrics.primaryNormalLineHeight, true); pos += 4; }
    if (fontMetrics.primaryLineAscent == null) { buf[pos++] = 0; } else { buf[pos++] = 1; view.setFloat32(pos, fontMetrics.primaryLineAscent, true); pos += 4; }
  }
  view.setUint32(pos, uintOf(normalized.metricsRev != null ? normalized.metricsRev : 0) >>> 0, true);
  pos += 4;
  if (pos > buf.length) throw new Error("[typora-kernel-v2] text bundle scratch overflow");
  return buf.slice(0, pos);
}

const TEXT_BUNDLE_WRITER_POOL = [];

/**
 * 确定性 TextBundle 字节编码（与 LK2 wire 字段顺序一致），供 TextRegistry 内容寻址复用。
 * preNormalized=true 时 bundle 已由 buildTextBundle 规范化，跳过一次 normalizeTextBundleForWire。
 */
export function encodeTextBundleBytes(bundle, preNormalized = false) {
  const detail = activeInternDetail;
  const deep = detail !== null && opsPrepDeepActive(detail);
  const started = deep ? now() : 0;
  const normalized = preNormalized === true ? bundle : normalizeTextBundleForWire(bundle);
  const frameFlags = activeOpsPrepFlags;
  const ops6 = frameFlags !== null && frameFlags.deckOps6 === true;
  if (ops6) {
    const fastBytes = encodeTextBundleBytesDeckOps6(normalized);
    if (deep) {
      detail.opsPrepInternEncodeCalls = (detail.opsPrepInternEncodeCalls || 0) + 1;
      detail.opsPrepInternEncodeBytes = (detail.opsPrepInternEncodeBytes || 0) + fastBytes.length;
      detail.opsPrepInternEncodeMs = (detail.opsPrepInternEncodeMs || 0) + (now() - started);
    }
    return fastBytes;
  }
  const pooled = frameFlags !== null && frameFlags.deckOps4 === true;
  const w = pooled ? (TEXT_BUNDLE_WRITER_POOL.pop() || new ByteWriter(512)) : new ByteWriter();
  if (ops6) { w.len = 0; w.fast = frameFlags.byteWriterFastPath; }
  let bytes;
  try {
    encodeTextBundle(w, normalized);
    bytes = w.finish();
  } finally {
    if (pooled) {
      if (ops6) { w.len = 0; w.fast = frameFlags.byteWriterFastPath; } else w.reset(512);
      if (TEXT_BUNDLE_WRITER_POOL.length < 4) TEXT_BUNDLE_WRITER_POOL.push(w);
    }
  }
  if (deep) {
    detail.opsPrepInternEncodeCalls = (detail.opsPrepInternEncodeCalls || 0) + 1;
    detail.opsPrepInternEncodeBytes = (detail.opsPrepInternEncodeBytes || 0) + bytes.length;
    detail.opsPrepInternEncodeMs = (detail.opsPrepInternEncodeMs || 0) + (now() - started);
  }
  return bytes;
}

function textMetricsRevOf(node, defaultMetricsRev = 0) {
  const source = node || {};
  const rawRev = source.metricsRev != null
    ? source.metricsRev
    : (source.textMetricsRev != null ? source.textMetricsRev : defaultMetricsRev);
  return uintOf(rawRev == null ? 0 : rawRev) >>> 0;
}

function buildTextBundle(node, resolveNodeId, defaultMetricsRev = 0, detail = null, scope = "") {
  const deep = opsPrepDeepActive(detail);
  const started = deep ? now() : 0;
  const source = node || {};
  let inline = null;
  let inlineLength = 0;
  if (Array.isArray(source.inline)) {
    const sourceInline = source.inline;
    inlineLength = sourceInline.length;
    inline = new Array(inlineLength);
    for (let index = 0; index < inlineLength; index += 1) {
      const entry = sourceInline[index];
      if (entry && entry.type === "element") {
        const id = resolveNodeId(entry.path);
        if (!Number.isInteger(id) || id <= 0 || id > MAX_NODE_ID) {
          throw new Error("[typora-kernel-v2] inline element path missing node id: " + String(entry.path));
        }
        inline[index] = { kind: "element", nodeId: id };
      } else {
        inline[index] = normalizeInlineTextEntry(entry);
      }
    }
  }
  const bundle = {
    text: source.text == null ? "" : String(source.text),
    inline,
    textMetrics: source.textMetrics ? normalizeTextMetrics(source.textMetrics) : null,
    fontMetrics: source.fontMetrics ? normalizeFontMetrics(source.fontMetrics) : null,
    metricsRev: textMetricsRevOf(source, defaultMetricsRev),
  };
  if (detail) {
    if (scope === "new") detail.newTextBuildCalls = (detail.newTextBuildCalls || 0) + 1;
    else if (scope === "existing") detail.existingTextBuildCalls = (detail.existingTextBuildCalls || 0) + 1;
    detail.textInlineEntriesBuilt = (detail.textInlineEntriesBuilt || 0) + inlineLength;
  }
  if (deep) {
    const elapsed = now() - started;
    detail.opsPrepTextBuildMs = (detail.opsPrepTextBuildMs || 0) + elapsed;
    if (scope === "new") detail.opsPrepNewTextBuildMs = (detail.opsPrepNewTextBuildMs || 0) + elapsed;
    else if (scope === "existing") detail.opsPrepExistingTextBuildMs = (detail.opsPrepExistingTextBuildMs || 0) + elapsed;
  }
  return bundle;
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

function noteTextMetricField(detail) {
  if (detail) detail.textMetricFieldsCompared = (detail.textMetricFieldsCompared || 0) + 1;
}

function sameTextMetricsAs(raw, expected, detail = null) {
  if (!raw) return expected == null;
  if (!expected) return false;
  const source = raw || {};
  noteTextMetricField(detail); if (!sameF32As(source, "width", expected.width)) return false;
  noteTextMetricField(detail); if (!sameF32As(source, "ascent", expected.ascent)) return false;
  noteTextMetricField(detail); if (!sameF32As(source, "descent", expected.descent)) return false;
  noteTextMetricField(detail); if (!sameOptF32As(source, "normalLineHeight", expected.normalLineHeight)) return false;
  noteTextMetricField(detail); if (!sameF32As(source, "xHeight", expected.xHeight)) return false;
  noteTextMetricField(detail); if (!sameF32As(source, "strutAscent", expected.strutAscent)) return false;
  noteTextMetricField(detail); if (!sameF32As(source, "lineAscent", expected.lineAscent)) return false;
  noteTextMetricField(detail); if (!sameF32As(source, "lineBoxHeight", expected.lineBoxHeight)) return false;
  return true;
}

function sameFontMetricsAs(raw, expected, detail = null) {
  if (!raw) return expected == null;
  if (!expected) return false;
  const source = raw || {};
  noteTextMetricField(detail); if (!sameF32As(source, "ascent", expected.ascent)) return false;
  noteTextMetricField(detail); if (!sameF32As(source, "descent", expected.descent)) return false;
  noteTextMetricField(detail); if (!sameF32As(source, "strutAscent", expected.strutAscent)) return false;
  noteTextMetricField(detail); if (!sameOptF32As(source, "normalLineHeight", expected.normalLineHeight)) return false;
  noteTextMetricField(detail); if (!sameF32As(source, "lineAscent", expected.lineAscent)) return false;
  noteTextMetricField(detail); if (!sameF32As(source, "lineBoxHeight", expected.lineBoxHeight)) return false;
  noteTextMetricField(detail); if (!sameOptF32As(source, "primaryNormalLineHeight", expected.primaryNormalLineHeight)) return false;
  noteTextMetricField(detail); if (!sameOptF32As(source, "primaryLineAscent", expected.primaryLineAscent)) return false;
  return true;
}

// 轻量等价校验：直接按 buildTextBundle 的规范化规则逐字段比对新请求与旧 bundle，
// 命中即复用旧 bundleId/bundleKey，跳过 buildTextBundle 分配与递归 textBundleEquals。
// 返回 false 为保守结论（不确定时交回 build+registry canonical key 路径）。
function textSourceMatchesBundle(node, bundle, resolveNodeId, defaultMetricsRev = 0, detail = null) {
  const deep = opsPrepDeepActive(detail);
  const started = deep ? now() : 0;
  if (detail) detail.textDeepChecks = (detail.textDeepChecks || 0) + 1;
  if (!bundle) return finishTimedCheck(detail, deep, started, "opsPrepTextDeepMs", false);
  const source = node || {};
  const text = source.text == null ? "" : String(source.text);
  if (text !== bundle.text) return finishTimedCheck(detail, deep, started, "opsPrepTextDeepMs", false, "textDeepFailText");
  if (textMetricsRevOf(source, defaultMetricsRev) !== bundle.metricsRev) {
    return finishTimedCheck(detail, deep, started, "opsPrepTextDeepMs", false, "textDeepFailMetricsRev");
  }
  if (!Array.isArray(source.inline)) {
    if (bundle.inline != null) return finishTimedCheck(detail, deep, started, "opsPrepTextDeepMs", false, "textDeepFailInline");
  } else {
    if (!Array.isArray(bundle.inline) || source.inline.length !== bundle.inline.length) {
      return finishTimedCheck(detail, deep, started, "opsPrepTextDeepMs", false, "textDeepFailInline");
    }
    for (let index = 0; index < source.inline.length; index += 1) {
      if (detail) detail.textInlineEntriesCompared = (detail.textInlineEntriesCompared || 0) + 1;
      const entry = source.inline[index];
      const expected = bundle.inline[index];
      if (entry && entry.type === "element") {
        const id = resolveNodeId(entry.path);
        if (!Number.isInteger(id) || id <= 0 || id > MAX_NODE_ID) {
          throw new Error("[typora-kernel-v2] inline element path missing node id: " + String(entry.path));
        }
        if (!expected || expected.kind !== "element" || expected.nodeId !== id) {
          return finishTimedCheck(detail, deep, started, "opsPrepTextDeepMs", false, "textDeepFailInline");
        }
      } else if (!sameInlineTextEntry(entry, expected)) {
        return finishTimedCheck(detail, deep, started, "opsPrepTextDeepMs", false, "textDeepFailInline");
      }
    }
  }
  if (!sameTextMetricsAs(source.textMetrics, bundle.textMetrics, detail)) {
    return finishTimedCheck(detail, deep, started, "opsPrepTextDeepMs", false, "textDeepFailTextMetrics");
  }
  if (!sameFontMetricsAs(source.fontMetrics, bundle.fontMetrics, detail)) {
    return finishTimedCheck(detail, deep, started, "opsPrepTextDeepMs", false, "textDeepFailFontMetrics");
  }
  return finishTimedCheck(detail, deep, started, "opsPrepTextDeepMs", true);
}

function cachedTextSourceMatches(meta, node, metricsRev, nodeIdEpoch, detail = null) {
  const deep = opsPrepDeepActive(detail);
  const started = deep ? now() : 0;
  if (detail) detail.textRefChecks = (detail.textRefChecks || 0) + 1;
  if (!meta || meta.textCacheRev === undefined) return finishTimedCheck(detail, deep, started, "opsPrepTextRefMs", false);
  if (meta.textCacheRev !== metricsRev || meta.textCacheEpoch !== nodeIdEpoch) return finishTimedCheck(detail, deep, started, "opsPrepTextRefMs", false);
  if (node.text !== meta.textCacheText) {
    if (!(node.text == null && meta.textCacheText == null)) return finishTimedCheck(detail, deep, started, "opsPrepTextRefMs", false);
  }
  const matched = node.inline === meta.textCacheInline
    && node.textMetrics === meta.textCacheTextMetrics
    && node.fontMetrics === meta.textCacheFontMetrics;
  return finishTimedCheck(detail, deep, started, "opsPrepTextRefMs", matched);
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

function styleEncodeCacheEnabled() {
  return !(typeof globalThis !== "undefined" && globalThis.__typoraDisableStyleEncodeCache === true);
}

// E3：StyleRecord 编码元数据缓存（排序键/known/extras/fontMetricsId）。
// 与 styleSignature 缓存同口径按 style 对象缓存，但编码前逐键逐值 Object.is 校验；
// 原地 mutate（改值/增删键）会使缓存失效并重算，typed 编码开关仅在编码时读取。
const STYLE_RECORD_META = new WeakMap();
const STYLE_RECORD_META_TRUSTED = new WeakMap();
const STYLE_RECORD_META_BY_SIG = new Map();
const STYLE_RECORD_META_BY_SIG_MAX = 256;

function styleRecordPlanOf(schema) {
  if (schema.recordPlan !== undefined) return schema.recordPlan;
  const known = [];
  const extras = [];
  const keyBytes = new Array(schema.sortedKeys.length);
  for (let index = 0; index < schema.sortedKeys.length; index += 1) {
    const key = schema.sortedKeys[index];
    const bytes = textEncoder.encode(key);
    keyBytes[index] = bytes;
    const fieldIndex = STYLE_FIELD_INDEX.get(key);
    if (fieldIndex !== undefined) known.push({ index: fieldIndex, key, bytes });
    else extras.push({ key, bytes });
  }
  known.sort((a, b) => a.index - b.index);
  schema.recordPlan = { known, extras, keyBytes };
  return schema.recordPlan;
}

function computeStyleFontMetricsId(keys, values) {
  const fontStyle = {};
  for (let index = 0; index < keys.length; index += 1) {
    if (typeof values[index] === "string") fontStyle[keys[index]] = values[index];
  }
  return fontSignatureOf(fontStyle).hash32 >>> 0;
}

function buildStyleRecordMetaFromSchemaValues(schema, values) {
  const plan = styleRecordPlanOf(schema);
  return {
    schema,
    keys: schema.sortedKeys,
    keyBytes: plan.keyBytes,
    values,
    known: plan.known,
    extras: plan.extras,
    fontMetricsId: computeStyleFontMetricsId(schema.sortedKeys, values),
  };
}

function sameStyleRecordMeta(source, meta) {
  const rawKeys = Object.keys(source);
  const keys = meta.keys;
  if (activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps5 && rawKeys.length === keys.length) {
    const values = meta.values;
    for (let index = 0; index < keys.length; index += 1) {
      if (!Object.is(source[keys[index]], values[index])) return false;
    }
    return true;
  }
  const keySet = meta.schema.keySet;
  let definedCount = 0;
  for (let index = 0; index < rawKeys.length; index += 1) {
    const key = rawKeys[index];
    if (source[key] === undefined) continue;
    definedCount += 1;
    if (!keySet.has(key)) return false;
  }
  if (definedCount !== keys.length) return false;
  const values = meta.values;
  for (let index = 0; index < keys.length; index += 1) {
    if (!Object.is(source[keys[index]], values[index])) return false;
  }
  return true;
}

function buildStyleRecordMetaForSource(source) {
  const rawKeys = Object.keys(source);
  const schema = resolveNewStyleSchemaSlow(source, rawKeys);
  const keys = schema.sortedKeys;
  const values = new Array(keys.length);
  for (let index = 0; index < keys.length; index += 1) values[index] = source[keys[index]];
  return buildStyleRecordMetaFromSchemaValues(schema, values);
}

function rememberStyleSignatureMeta(signature, schema, values) {
  if (!styleEncodeCacheEnabled()) return;
  if (STYLE_RECORD_META_BY_SIG.has(signature)) return;
  if (STYLE_RECORD_META_BY_SIG.size >= STYLE_RECORD_META_BY_SIG_MAX) {
    STYLE_RECORD_META_BY_SIG.delete(STYLE_RECORD_META_BY_SIG.keys().next().value);
  }
  STYLE_RECORD_META_BY_SIG.set(signature, { schema, values, meta: null });
}

function primeStyleRecordMeta(style, styleSig, detail, trusted = false) {
  if (!styleEncodeCacheEnabled() || !style || typeof style !== "object") return;
  if (STYLE_RECORD_META.has(style)) return;
  const descriptor = STYLE_RECORD_META_BY_SIG.get(styleSig);
  if (descriptor === undefined) return;
  if (descriptor.meta === null) {
    descriptor.meta = buildStyleRecordMetaFromSchemaValues(descriptor.schema, descriptor.values);
    if (detail) detail.styleEncodeMetaBuilds = (detail.styleEncodeMetaBuilds || 0) + 1;
  }
  if (!trusted && !sameStyleRecordMeta(style, descriptor.meta)) return;
  STYLE_RECORD_META.set(style, descriptor.meta);
  if (activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps6) STYLE_RECORD_META_TRUSTED.set(style, activeOpsPrepFlags);
}

function writeStyleKeyCached(w, bytes) {
  w.varint(bytes.length);
  w.appendBytes(bytes);
}

function getStyleRecordMeta(source, detail) {
  const cached = STYLE_RECORD_META.get(source);
  if (cached !== undefined && ((activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps6
    && STYLE_RECORD_META_TRUSTED.get(source) === activeOpsPrepFlags) || sameStyleRecordMeta(source, cached))) {
    if (detail) detail.styleEncodeMetaHits = (detail.styleEncodeMetaHits || 0) + 1;
    return cached;
  }
  const meta = buildStyleRecordMetaForSource(source);
  STYLE_RECORD_META.set(source, meta);
  if (detail) {
    detail.styleEncodeMetaMisses = (detail.styleEncodeMetaMisses || 0) + 1;
    detail.styleEncodeMetaBuilds = (detail.styleEncodeMetaBuilds || 0) + 1;
  }
  return meta;
}

function encodeStyleRecordTyped(w, style, detail = null) {
  const source = style && typeof style === "object" ? style : {};
  if (styleEncodeCacheEnabled()) {
    const meta = getStyleRecordMeta(source, detail);
    w.u8(STYLE_TYPED_MARKER);
    w.u8(STYLE_SCHEMA_REV);
    w.u32le(meta.fontMetricsId);
    w.varint(meta.known.length);
    for (let index = 0; index < meta.known.length; index += 1) {
      const entry = meta.known[index];
      w.varint(entry.index);
      encodeStyleTaggedValue(w, source[entry.key], entry.key);
    }
    w.varint(meta.extras.length);
    for (let index = 0; index < meta.extras.length; index += 1) {
      const entry = meta.extras[index];
      writeStyleKeyCached(w, entry.bytes);
      encodeStyleTaggedValue(w, source[entry.key], entry.key);
    }
    return;
  }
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

function encodeStyleRecord(w, style, typedStyle = isTypedCompiledStyleEnabled(), detail = null) {
  if (typedStyle) {
    encodeStyleRecordTyped(w, style, detail);
    return;
  }
  const source = style && typeof style === "object" ? style : {};
  if (styleEncodeCacheEnabled()) {
    const meta = getStyleRecordMeta(source, detail);
    w.varint(meta.keys.length);
    for (let index = 0; index < meta.keys.length; index += 1) {
      const key = meta.keys[index];
      writeStyleKeyCached(w, meta.keyBytes[index]);
      encodeStyleTaggedValue(w, source[key], key);
    }
    return;
  }
  const keys = Object.keys(source).filter((key) => source[key] !== undefined).sort();
  w.varint(keys.length);
  for (const key of keys) {
    w.str(key);
    encodeStyleTaggedValue(w, source[key], key);
  }
}

function writeFastDeltaOp(w, op) {
  const code = op.op;
  if (code === OP_SET_VIEWPORT) {
    w.reserve(13);
    const buf = w.buf;
    let pos = w.len;
    buf[pos++] = OP_SET_VIEWPORT;
    pos = writeF32Raw(buf, pos, op.viewport.width);
    pos = writeF32Raw(buf, pos, op.viewport.height);
    pos = writeF32Raw(buf, pos, op.viewport.dpr == null ? 1 : op.viewport.dpr);
    w.len = pos;
    return true;
  }
  if (code === OP_REMOVE_SUBTREE) {
    const nodeId = Number(op.nodeId);
    if (!varintNumberValid(nodeId)) return false;
    w.reserve(6);
    const buf = w.buf;
    let pos = w.len;
    buf[pos++] = OP_REMOVE_SUBTREE;
    pos = writeVarintRaw(buf, pos, nodeId);
    w.len = pos;
    return true;
  }
  if (code === OP_MOVE_NODE) {
    const nodeId = Number(op.nodeId);
    const parentId = Number(op.parentId == null ? ROOT_SENTINEL : op.parentId);
    const order = Number(op.order);
    if (!varintNumberValid(nodeId) || !varintNumberValid(parentId) || !varintNumberValid(order)) return false;
    w.reserve(16);
    const buf = w.buf;
    let pos = w.len;
    buf[pos++] = OP_MOVE_NODE;
    pos = writeVarintRaw(buf, pos, nodeId);
    pos = writeVarintRaw(buf, pos, parentId);
    pos = writeVarintRaw(buf, pos, order);
    w.len = pos;
    return true;
  }
  if (code === OP_SET_STYLE) {
    const nodeId = Number(op.nodeId);
    const styleId = Number(op.styleId);
    if (!varintNumberValid(nodeId) || !varintNumberValid(styleId)) return false;
    w.reserve(11);
    const buf = w.buf;
    let pos = w.len;
    buf[pos++] = OP_SET_STYLE;
    pos = writeVarintRaw(buf, pos, nodeId);
    pos = writeVarintRaw(buf, pos, styleId);
    w.len = pos;
    return true;
  }
  if (code === OP_SET_TEXT) {
    const nodeId = Number(op.nodeId);
    const textId = Number(op.textId);
    if (!varintNumberValid(nodeId) || !varintNumberValid(textId)) return false;
    w.reserve(11);
    const buf = w.buf;
    let pos = w.len;
    buf[pos++] = OP_SET_TEXT;
    pos = writeVarintRaw(buf, pos, nodeId);
    pos = writeVarintRaw(buf, pos, textId);
    w.len = pos;
    return true;
  }
  if (code === OP_SET_CHILDREN_ORDER) {
    const childIds = op.childIds;
    if (!Array.isArray(childIds)) return false;
    const parentId = Number(op.parentId == null ? ROOT_SENTINEL : op.parentId);
    const count = Number(childIds.length);
    if (!varintNumberValid(parentId) || !varintNumberValid(count)) return false;
    let valid = true;
    for (let index = 0; index < childIds.length; index += 1) {
      if (!varintNumberValid(Number(childIds[index]))) { valid = false; break; }
    }
    if (!valid) return false;
    w.reserve(11 + childIds.length * 5);
    const buf = w.buf;
    let pos = w.len;
    buf[pos++] = OP_SET_CHILDREN_ORDER;
    pos = writeVarintRaw(buf, pos, parentId);
    pos = writeVarintRaw(buf, pos, count);
    for (let index = 0; index < childIds.length; index += 1) {
      pos = writeVarintRaw(buf, pos, Number(childIds[index]));
    }
    w.len = pos;
    return true;
  }
  if (code === OP_INVALIDATE) {
    const hasNode = op.nodeId != null;
    const nodeId = hasNode ? Number(op.nodeId) : 0;
    if (hasNode && !varintNumberValid(nodeId)) return false;
    w.reserve(8);
    const buf = w.buf;
    let pos = w.len;
    buf[pos++] = OP_INVALIDATE;
    buf[pos++] = op.kind & 0xFF;
    buf[pos++] = hasNode ? 1 : 0;
    if (hasNode) pos = writeVarintRaw(buf, pos, nodeId);
    w.len = pos;
    return true;
  }
  return false;
}

function varintNumberValid(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xFFFFFFFF;
}

function writeVarintRaw(buf, pos, value) {
  let v = value;
  while (v >= 128) {
    buf[pos++] = (v & 0x7F) | 0x80;
    v >>>= 7;
  }
  buf[pos++] = v;
  return pos;
}

function writeF32Raw(buf, pos, value) {
  f32Scratch[0] = Number(value);
  buf[pos] = f32Bytes[0];
  buf[pos + 1] = f32Bytes[1];
  buf[pos + 2] = f32Bytes[2];
  buf[pos + 3] = f32Bytes[3];
  return pos + 4;
}

function writeFontMetricsRaw(buf, pos, metrics) {
  let at = writeF32Raw(buf, pos, metrics.ascent);
  at = writeF32Raw(buf, at, metrics.descent);
  at = writeF32Raw(buf, at, metrics.strutAscent);
  if (metrics.normalLineHeight == null) {
    buf[at++] = 0;
  } else {
    buf[at++] = 1;
    at = writeF32Raw(buf, at, metrics.normalLineHeight);
  }
  at = writeF32Raw(buf, at, metrics.lineAscent);
  at = writeF32Raw(buf, at, metrics.lineBoxHeight);
  if (metrics.primaryNormalLineHeight == null) {
    buf[at++] = 0;
  } else {
    buf[at++] = 1;
    at = writeF32Raw(buf, at, metrics.primaryNormalLineHeight);
  }
  if (metrics.primaryLineAscent == null) {
    buf[at++] = 0;
  } else {
    buf[at++] = 1;
    at = writeF32Raw(buf, at, metrics.primaryLineAscent);
  }
  return at;
}

function encodeNodeRecordSlow(w, record) {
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

function encodeNodeRecord(w, record) {
  if (w.fast) {
    const id = Number(record.id);
    const parentId = Number(record.parentId == null ? ROOT_SENTINEL : record.parentId);
    const order = Number(record.order);
    const styleId = Number(record.styleId);
    const textId = Number(record.textId);
    const colSpan = Number(record.colSpan);
    const rowSpan = Number(record.rowSpan);
    const firstLine = record.firstLine;
    const firstStyleId = firstLine != null ? Number(firstLine.styleId) : 0;
    if (varintNumberValid(id) && varintNumberValid(parentId) && varintNumberValid(order)
      && varintNumberValid(styleId) && varintNumberValid(textId)
      && varintNumberValid(colSpan) && varintNumberValid(rowSpan)
      && (firstLine == null || varintNumberValid(firstStyleId))) {
      w.reserve(25);
      let buf = w.buf;
      let pos = w.len;
      pos = writeVarintRaw(buf, pos, id);
      pos = writeVarintRaw(buf, pos, parentId);
      pos = writeVarintRaw(buf, pos, order);
      pos = writeVarintRaw(buf, pos, styleId);
      pos = writeVarintRaw(buf, pos, textId);
      w.len = pos;
      w.str(record.tag);
      let flags = 0;
      if (record.intrinsic != null) flags |= 1;
      if (firstLine != null) flags |= 2;
      if (record.transformContainingBlock === true) flags |= 4;
      w.reserve(64);
      buf = w.buf;
      pos = w.len;
      pos = writeVarintRaw(buf, pos, colSpan);
      pos = writeVarintRaw(buf, pos, rowSpan);
      buf[pos++] = flags;
      if (record.intrinsic != null) {
        pos = writeF32Raw(buf, pos, record.intrinsic[0]);
        pos = writeF32Raw(buf, pos, record.intrinsic[1]);
      }
      if (firstLine != null) {
        pos = writeVarintRaw(buf, pos, firstStyleId);
        if (firstLine.fontMetrics == null) {
          buf[pos++] = 0;
        } else {
          buf[pos++] = 1;
          pos = writeFontMetricsRaw(buf, pos, firstLine.fontMetrics);
        }
      }
      w.len = pos;
      return;
    }
  }
  encodeNodeRecordSlow(w, record);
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

function extraFirstLinePartsOf(firstLine, detail = null, scope = "") {
  if (!firstLine) {
    return { present: false, first: "", styleRef: null, styleSig: undefined, fontMetrics: null };
  }
  const styleRef = styleInputRefOf(firstLine.style);
  const styleSig = styleRef ? styleSignature(styleRef, detail, scope) : EMPTY_STYLE_SIGNATURE;
  const fm = firstLine.fontMetrics ? normalizeFontMetrics(firstLine.fontMetrics) : null;
  const first = styleSig + "/" + (fm ? [
    fm.ascent, fm.descent, fm.strutAscent, fm.normalLineHeight, fm.lineAscent,
    fm.lineBoxHeight, fm.primaryNormalLineHeight, fm.primaryLineAscent,
  ].map(f32Key).join(",") : "null");
  return { present: true, first, styleRef, styleSig, fontMetrics: fm };
}

export function extraKeyPartsOf(node, detail = null, scope = "") {
  const deep = opsPrepDeepActive(detail);
  const started = deep ? now() : 0;
  const source = node || {};
  const tag = String(source.tag == null ? "" : source.tag);
  const colSpan = intOf(source.colSpan == null ? 1 : source.colSpan);
  const rowSpan = intOf(source.rowSpan == null ? 1 : source.rowSpan);
  const tcb = source.transformContainingBlock === true ? 1 : 0;
  const hasIntrinsic = Array.isArray(source.intrinsic) && source.intrinsic.length >= 2;
  const intrinsic0 = hasIntrinsic ? f32KeyNumber(source.intrinsic[0]) : null;
  const intrinsic1 = hasIntrinsic ? f32KeyNumber(source.intrinsic[1]) : null;
  const intrinsic = hasIntrinsic ? String(intrinsic0) + "x" + String(intrinsic1) : "";
  const firstParts = extraFirstLinePartsOf(source.firstLine, detail, scope);
  const parts = {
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
  if (deep) {
    const elapsed = now() - started;
    detail.opsPrepExtraKeyMs = (detail.opsPrepExtraKeyMs || 0) + elapsed;
    if (scope === "new") detail.opsPrepNewExtraKeyMs = (detail.opsPrepNewExtraKeyMs || 0) + elapsed;
    else if (scope === "existing") detail.opsPrepExistingExtraKeyMs = (detail.opsPrepExistingExtraKeyMs || 0) + elapsed;
  }
  return parts;
}

// DeckOps3：新节点额外字段一次换算，同时产出 record 需要的 intrinsic f32 数组，
// 避免 prepareNodePayload 与 record 重复做 tag/span/intrinsic 转换。
// DeckOps5：prepareNodePayload 同步消费返回值；复用模块级 scratch 消除每节点临时对象分配。
const DECK5_EXTRA_PARTS_SCRATCH = {
  tag: "", colSpan: 1, rowSpan: 1, tcb: 0, intrinsic0: null, intrinsic1: null, intrinsicRecord: null,
  firstPresent: false, firstStyleRef: null, firstStyleSig: undefined, firstFontMetrics: null,
};
function extraKeyPartsForNewNodeDeckOps3(node, detail = null) {
  const deep = detail ? (activeOpsPrepFlags !== null ? activeOpsPrepFlags.opsPrepDeep : opsPrepDeepActive(detail)) : false;
  const started = deep ? now() : 0;
  const source = node || {};
  const tag = String(source.tag == null ? "" : source.tag);
  const rawColSpan = source.colSpan;
  const colSpan = rawColSpan == null ? 1 : intOf(rawColSpan);
  const rawRowSpan = source.rowSpan;
  const rowSpan = rawRowSpan == null ? 1 : intOf(rawRowSpan);
  const tcb = source.transformContainingBlock === true ? 1 : 0;
  const rawIntrinsic = source.intrinsic;
  let intrinsic0 = null;
  let intrinsic1 = null;
  let intrinsicRecord = null;
  if (Array.isArray(rawIntrinsic) && rawIntrinsic.length >= 2) {
    const f0 = f32Of(rawIntrinsic[0]);
    const f1 = f32Of(rawIntrinsic[1]);
    intrinsicRecord = [f0, f1];
    intrinsic0 = f0 === 0 ? 0 : f0;
    intrinsic1 = f1 === 0 ? 0 : f1;
  }
  let firstPresent = false;
  let firstStyleRef = null;
  let firstStyleSig;
  let firstFontMetrics = null;
  if (source.firstLine) {
    firstPresent = true;
    firstStyleRef = styleInputRefOf(source.firstLine.style);
    firstStyleSig = firstStyleRef ? styleSignature(firstStyleRef, detail, "new") : EMPTY_STYLE_SIGNATURE;
    firstFontMetrics = source.firstLine.fontMetrics ? normalizeFontMetrics(source.firstLine.fontMetrics) : null;
  }
  if (deep) {
    const elapsed = now() - started;
    detail.opsPrepExtraKeyMs = (detail.opsPrepExtraKeyMs || 0) + elapsed;
    detail.opsPrepNewExtraKeyMs = (detail.opsPrepNewExtraKeyMs || 0) + elapsed;
  }
  if (activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps5) {
    const scratch = DECK5_EXTRA_PARTS_SCRATCH;
    scratch.tag = tag;
    scratch.colSpan = colSpan;
    scratch.rowSpan = rowSpan;
    scratch.tcb = tcb;
    scratch.intrinsic0 = intrinsic0;
    scratch.intrinsic1 = intrinsic1;
    scratch.intrinsicRecord = intrinsicRecord;
    scratch.firstPresent = firstPresent;
    scratch.firstStyleRef = firstStyleRef;
    scratch.firstStyleSig = firstStyleSig;
    scratch.firstFontMetrics = firstFontMetrics;
    return scratch;
  }
  return { tag, colSpan, rowSpan, tcb, intrinsic0, intrinsic1, intrinsicRecord, firstPresent, firstStyleRef, firstStyleSig, firstFontMetrics };
}

// DeckOps2：新节点首帧 meta 只保留后续帧比较真正读取的额外字段，省掉未消费的
// intrinsic/first/extraKey 字符串与中间对象；首行样式签名仍走 new 路径。
function extraKeyPartsForNewNode(node, detail = null) {
  const deep = opsPrepDeepActive(detail);
  const started = deep ? now() : 0;
  const source = node || {};
  const tag = String(source.tag == null ? "" : source.tag);
  const colSpan = intOf(source.colSpan == null ? 1 : source.colSpan);
  const rowSpan = intOf(source.rowSpan == null ? 1 : source.rowSpan);
  const tcb = source.transformContainingBlock === true ? 1 : 0;
  const hasIntrinsic = Array.isArray(source.intrinsic) && source.intrinsic.length >= 2;
  const intrinsic0 = hasIntrinsic ? f32KeyNumber(source.intrinsic[0]) : null;
  const intrinsic1 = hasIntrinsic ? f32KeyNumber(source.intrinsic[1]) : null;
  let firstPresent = false;
  let firstStyleRef = null;
  let firstStyleSig;
  let firstFontMetrics = null;
  if (source.firstLine) {
    firstPresent = true;
    firstStyleRef = styleInputRefOf(source.firstLine.style);
    firstStyleSig = firstStyleRef ? styleSignature(firstStyleRef, detail, "new") : EMPTY_STYLE_SIGNATURE;
    firstFontMetrics = source.firstLine.fontMetrics ? normalizeFontMetrics(source.firstLine.fontMetrics) : null;
  }
  if (deep) {
    const elapsed = now() - started;
    detail.opsPrepExtraKeyMs = (detail.opsPrepExtraKeyMs || 0) + elapsed;
    detail.opsPrepNewExtraKeyMs = (detail.opsPrepNewExtraKeyMs || 0) + elapsed;
  }
  return { tag, colSpan, rowSpan, tcb, intrinsic0, intrinsic1, firstPresent, firstStyleRef, firstStyleSig, firstFontMetrics };
}

export function extraKeyOf(node, detail = null) {
  return extraKeyStringOf(extraKeyPartsOf(node, detail));
}

function extraKeyMatchesMeta(node, meta, detail = null) {
  const deep = opsPrepDeepActive(detail);
  const started = deep ? now() : 0;
  if (detail) detail.extraKeyChecks = (detail.extraKeyChecks || 0) + 1;
  const source = node || {};
  const tag = String(source.tag == null ? "" : source.tag);
  if (tag !== meta.extraTag) return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailTag");
  if (intOf(source.colSpan == null ? 1 : source.colSpan) !== meta.extraColSpan) {
    return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailColSpan");
  }
  if (intOf(source.rowSpan == null ? 1 : source.rowSpan) !== meta.extraRowSpan) {
    return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailRowSpan");
  }
  if ((source.transformContainingBlock === true ? 1 : 0) !== meta.extraTcb) {
    return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailTcb");
  }
  const hasIntrinsic = Array.isArray(source.intrinsic) && source.intrinsic.length >= 2;
  if (hasIntrinsic) {
    if (meta.extraIntrinsic0 === null || meta.extraIntrinsic1 === null) {
      return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailIntrinsic");
    }
    if (!Object.is(f32KeyNumber(source.intrinsic[0]), meta.extraIntrinsic0)) {
      return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailIntrinsic");
    }
    if (!Object.is(f32KeyNumber(source.intrinsic[1]), meta.extraIntrinsic1)) {
      return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailIntrinsic");
    }
  } else if (meta.extraIntrinsic0 !== null) {
    return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailIntrinsic");
  }
  const firstLine = source.firstLine || null;
  if (!firstLine) {
    if (meta.extraFirstPresent) {
      return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailFirstPresent");
    }
    if (detail) detail.extraKeyReuseHits = (detail.extraKeyReuseHits || 0) + 1;
    return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", true);
  }
  if (!meta.extraFirstPresent) {
    return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailFirstPresent");
  }
  const firstStyleRef = styleInputRefOf(firstLine.style);
  let firstStyleSig;
  if (meta.extraFirstStyleRef === firstStyleRef && meta.extraFirstStyleSig !== undefined) {
    firstStyleSig = meta.extraFirstStyleSig;
    if (detail) detail.styleSigReuseHits = (detail.styleSigReuseHits || 0) + 1;
  } else {
    firstStyleSig = firstStyleRef ? styleSignature(firstStyleRef, detail) : EMPTY_STYLE_SIGNATURE;
  }
  if (firstStyleSig !== meta.extraFirstStyleSig) {
    return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailFirstStyle");
  }
  const fmRaw = firstLine.fontMetrics;
  if (!fmRaw) {
    if (meta.extraFirstFontMetrics != null) {
      return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailFirstFont");
    }
  } else {
    if (!meta.extraFirstFontMetrics) {
      return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailFirstFont");
    }
    if (!sameExtraFontMetricsAs(fmRaw, meta.extraFirstFontMetrics)) {
      return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", false, "extraKeyFailFirstFont");
    }
  }
  if (detail) detail.extraKeyReuseHits = (detail.extraKeyReuseHits || 0) + 1;
  return finishTimedCheck(detail, deep, started, "opsPrepExtraKeyMs", true);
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

function resolveViewportDpr(source) {
  const raw = source.dpr != null ? source.dpr : (source.pixelRatio != null ? source.pixelRatio : null);
  if (raw != null) {
    const explicit = Number(raw);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
  }
  try {
    const globalDpr = Number(globalThis.devicePixelRatio);
    if (Number.isFinite(globalDpr) && globalDpr > 0) return globalDpr;
  } catch { /* 无全局 DPR 时按 1 */ }
  return 1;
}

function normalizeViewport(viewport) {
  const source = viewport || {};
  const width = f32Of(source.width);
  const height = f32Of(source.height);
  const dpr = f32Of(resolveViewportDpr(source));
  return { width, height, dpr };
}

function sameViewport(a, b) {
  if (!a || !b) return false;
  const aDpr = a.dpr == null ? 1 : a.dpr;
  const bDpr = b.dpr == null ? 1 : b.dpr;
  return a.width === b.width && a.height === b.height && aDpr === bDpr;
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

const DECK6_VARINT_MULT = [1, 128, 16384, 2097152, 268435456];

// DeckOps6：输出帧解码热路径改为局部 data/view/pos 与内联 varint，减少 ByteReader 方法调用与边界重查。
function decodeOutputBoxesDeckOps6(r, full) {
  const data = r.data;
  const len = data.length;
  let pos = r.pos;
  let boxCount = 0;
  for (let index = 0; ; index += 1) {
    if (index === 5) throw new Error("unterminated varint");
    if (pos >= len) throw new Error("truncated");
    const byte = data[pos++];
    if (index === 4 && byte > 0x0F) throw new Error("varint too large");
    boxCount += (byte & 0x7F) * DECK6_VARINT_MULT[index];
    if ((byte & 0x80) === 0) break;
  }
  if (boxCount > 1000000) throw new Error("box count too large");
  // DeckOps7：push 保持 PACKED 数组，顺带记录 NodeId 严格升序供物化阶段免预扫描。
  const boxes = [];
  let boxesSorted = true;
  let previousBoxId = -1;
  const view = r.view;
  for (let boxIndex = 0; boxIndex < boxCount; boxIndex += 1) {
    let id = 0;
    for (let index = 0; ; index += 1) {
      if (index === 5) throw new Error("unterminated varint");
      if (pos >= len) throw new Error("truncated");
      const byte = data[pos++];
      if (index === 4 && byte > 0x0F) throw new Error("varint too large");
      id += (byte & 0x7F) * DECK6_VARINT_MULT[index];
      if ((byte & 0x80) === 0) break;
    }
    if (id <= previousBoxId) boxesSorted = false;
    previousBoxId = id;
    if (pos >= len) throw new Error("truncated");
    const boxFlags = data[pos++];
    if (boxFlags & ~3) throw new Error("bad box flags");
    if (full ? boxFlags !== 3 : boxFlags === 0) throw new Error("bad box flags");
    if (pos + 32 > len) throw new Error("truncated");
    const rect = [view.getFloat32(pos, true), view.getFloat32(pos + 4, true), view.getFloat32(pos + 8, true), view.getFloat32(pos + 12, true)];
    const content = [view.getFloat32(pos + 16, true), view.getFloat32(pos + 20, true), view.getFloat32(pos + 24, true), view.getFloat32(pos + 28, true)];
    pos += 32;
    boxes.push({ id, flags: boxFlags, rect, content });
  }
  r.pos = pos;
  r.deck7BoxesSorted = boxesSorted;
  return boxes;
}

function decodeOutputLinesDeckOps6(r) {
  const data = r.data;
  const len = data.length;
  let pos = r.pos;
  const view = r.view;
  let lineCount = 0;
  for (let index = 0; ; index += 1) {
    if (index === 5) throw new Error("unterminated varint");
    if (pos >= len) throw new Error("truncated");
    const byte = data[pos++];
    if (index === 4 && byte > 0x0F) throw new Error("varint too large");
    lineCount += (byte & 0x7F) * DECK6_VARINT_MULT[index];
    if ((byte & 0x80) === 0) break;
  }
  if (lineCount > 1000000) throw new Error("line entry count too large");
  const lines = [];
  let linesSorted = true;
  let previousLineId = -1;
  for (let lineIndex = 0; lineIndex < lineCount; lineIndex += 1) {
    let id = 0;
    for (let index = 0; ; index += 1) {
      if (index === 5) throw new Error("unterminated varint");
      if (pos >= len) throw new Error("truncated");
      const byte = data[pos++];
      if (index === 4 && byte > 0x0F) throw new Error("varint too large");
      id += (byte & 0x7F) * DECK6_VARINT_MULT[index];
      if ((byte & 0x80) === 0) break;
    }
    if (id <= previousLineId) linesSorted = false;
    previousLineId = id;
    if (pos + 4 > len) throw new Error("truncated");
    const rev = (data[pos] | (data[pos + 1] << 8) | (data[pos + 2] << 16) | (data[pos + 3] << 24)) >>> 0;
    pos += 4;
    let count = 0;
    for (let index = 0; ; index += 1) {
      if (index === 5) throw new Error("unterminated varint");
      if (pos >= len) throw new Error("truncated");
      const byte = data[pos++];
      if (index === 4 && byte > 0x0F) throw new Error("varint too large");
      count += (byte & 0x7F) * DECK6_VARINT_MULT[index];
      if ((byte & 0x80) === 0) break;
    }
    if (count > 1000000) throw new Error("line count too large");
    const items = [];
    for (let item = 0; item < count; item += 1) {
      let start = 0;
      for (let index = 0; ; index += 1) {
        if (index === 5) throw new Error("unterminated varint");
        if (pos >= len) throw new Error("truncated");
        const byte = data[pos++];
        if (index === 4 && byte > 0x0F) throw new Error("varint too large");
        start += (byte & 0x7F) * DECK6_VARINT_MULT[index];
        if ((byte & 0x80) === 0) break;
      }
      let end = 0;
      for (let index = 0; ; index += 1) {
        if (index === 5) throw new Error("unterminated varint");
        if (pos >= len) throw new Error("truncated");
        const byte = data[pos++];
        if (index === 4 && byte > 0x0F) throw new Error("varint too large");
        end += (byte & 0x7F) * DECK6_VARINT_MULT[index];
        if ((byte & 0x80) === 0) break;
      }
      if (pos + 12 > len) throw new Error("truncated");
      const x = view.getFloat32(pos, true);
      const width = view.getFloat32(pos + 4, true);
      const baseline = view.getFloat32(pos + 8, true);
      pos += 12;
      items.push({ start, end, x, width, baseline });
    }
    lines.push({ id, rev, lines: items });
  }
  r.pos = pos;
  r.deck7LinesSorted = linesSorted;
  return lines;
}

function decodeOutputFrame(bytes) {
  const r = new ByteReader(bytes);
  const ops6 = activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps6;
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
    boxes = ops6 ? decodeOutputBoxesDeckOps6(r, true) : decodeOutputBoxes(r, true);
    lines = ops6 ? decodeOutputLinesDeckOps6(r) : decodeOutputLines(r);
  } else {
    const removedCount = r.varint();
    if (removedCount > 1000000) throw new Error("removed count too large");
    for (let index = 0; index < removedCount; index += 1) removedIds.push(r.varint());
    boxes = ops6 ? decodeOutputBoxesDeckOps6(r, false) : decodeOutputBoxes(r, false);
    lines = ops6 ? decodeOutputLinesDeckOps6(r) : decodeOutputLines(r);
  }
  if (r.remaining() !== 0) throw new Error("trailing output bytes");
  return {
    status, frameId, flags, stats, boxes, lines, removedIds,
    boxesSorted: ops6 && r.deck7BoxesSorted === true,
    linesSorted: ops6 && r.deck7LinesSorted === true,
  };
}

export function createWasmKernel(api, options = {}) {
  if (!api || typeof api.alloc !== "function" || typeof api.result_ptr !== "function") {
    throw new Error("[typora-kernel-v2] 需要 wasm exports（alloc/result_ptr）");
  }
  const textRegistry = options && options.textRegistry && typeof options.textRegistry === "object" ? options.textRegistry : null;
  const registryFastTouch = textRegistry !== null && typeof textRegistry.touchBundleByIdAtEpoch === "function";
  // J2：规范 bundle/bytes 复用缓存随内核实例隔离（同一内核跨帧命中，换实例/测试互不污染）。
  const simpleTextBundleCache = new Map();
  const normalizedBundleCache = new Map();
  const normalizedBundleCacheOrder = [];
  // A2：new 节点文本构建缓存随内核实例隔离，与 J2 规范缓存同生命周期。
  const newTextBuildCache = new Map();
  const newTextBuildCacheOrder = [];
  const elementTextBuildCache = new Map();
  const elementTextBuildCacheOrder = [];
  const trees = new Map();
  let frameCounter = 0;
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

  function estimateFrameCapacity(tree, opCount, fullNodeCount = 0, styleCount = 0, textCount = 0) {
    const last = tree && Number.isFinite(tree.lastInputBytes) ? tree.lastInputBytes : 0;
    const fromLast = last > 0 ? Math.ceil(last * 1.1) : 0;
    const fromOps = opCount > 0 ? opCount * 96 + 256 : 0;
    const fromFull = fullNodeCount > 0 ? fullNodeCount * 48 + styleCount * 128 + textCount * 128 + 256 : 0;
    return Math.max(256, fromLast, fromOps, fromFull);
  }

  function acquireFrameWriter(tree, estimate, detail) {
    if (!byteWriterPreallocEnabled()) return new ByteWriter();
    const capacity = Math.max(256, Number.isFinite(estimate) ? estimate : 256);
    let writer = tree.encodeWriter;
    if (writer === null) {
      writer = new ByteWriter(capacity);
      tree.encodeWriter = writer;
      if (detail) detail.byteWriterNewCalls = (detail.byteWriterNewCalls || 0) + 1;
    } else {
      writer.reset(capacity);
      if (detail) detail.byteWriterReuseCalls = (detail.byteWriterReuseCalls || 0) + 1;
    }
    return writer;
  }

  function finishFrameBytes(writer, detail) {
    if (detail && writer.fast) detail.byteWriterFastPathFinishes = (detail.byteWriterFastPathFinishes || 0) + 1;
    if (!byteWriterPreallocEnabled()) return writer.finish();
    if (detail) detail.byteWriterViewFinishes = (detail.byteWriterViewFinishes || 0) + 1;
    return writer.finishView();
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
      lastViewport: null,
      encodeWriter: null,
      lastInputBytes: 0,
      lastMetricsRev: null,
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
    // 层级 path 可按前缀匹配，不依赖父链。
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

  // DeckOps2：同一帧多个顶层删除共享一次前缀归类与父子索引，按 topRemovals 原顺序
  // 逐个出 op 并删除；若前一根通过父链已带走后续根（pathToId 已无该 id）则同样跳过。
  function deleteTopRemovalsBatch(tree, roots, pushOp, getRemovedMap) {
    const rootCount = roots.length;
    const prefixBuckets = new Array(rootCount);
    const slashPrefixes = new Array(rootCount);
    const colonPrefixes = new Array(rootCount);
    for (let index = 0; index < rootCount; index += 1) {
      prefixBuckets[index] = null;
      const root = roots[index];
      slashPrefixes[index] = root + "/";
      colonPrefixes[index] = root + "::";
    }
    for (const path of tree.pathToId.keys()) {
      for (let index = 0; index < rootCount; index += 1) {
        if (path !== roots[index] && !path.startsWith(slashPrefixes[index]) && !path.startsWith(colonPrefixes[index])) continue;
        let bucket = prefixBuckets[index];
        if (bucket === null) {
          bucket = [];
          prefixBuckets[index] = bucket;
        }
        bucket.push(path);
      }
    }
    const childrenByParent = new Map();
    for (const [path, node] of tree.liveNodes) {
      if (typeof path !== "string" || !node) continue;
      const parent = node.parent != null ? node.parent : node.parentPath;
      if (parent == null) continue;
      let list = childrenByParent.get(parent);
      if (!list) { list = []; childrenByParent.set(parent, list); }
      list.push(path);
    }
    for (const [path, node] of tree.meta) {
      if (typeof path !== "string" || !node) continue;
      const parent = node.parent != null ? node.parent : node.parentPath;
      if (parent == null) continue;
      let list = childrenByParent.get(parent);
      if (!list) { list = []; childrenByParent.set(parent, list); }
      list.push(path);
    }
    const deleted = new Set();
    for (let index = 0; index < rootCount; index += 1) {
      const root = roots[index];
      const rootId = tree.pathToId.get(root);
      if (rootId === undefined) continue;
      pushOp({ op: OP_REMOVE_SUBTREE, nodeId: rootId });
      const doomed = new Set([root]);
      const bucket = prefixBuckets[index];
      if (bucket !== null) {
        for (let b = 0; b < bucket.length; b += 1) {
          const path = bucket[b];
          if (!deleted.has(path)) doomed.add(path);
        }
      }
      const queue = [...doomed];
      while (queue.length) {
        const parent = queue.pop();
        const kids = childrenByParent.get(parent);
        if (!kids) continue;
        for (let k = 0; k < kids.length; k += 1) {
          const kid = kids[k];
          if (deleted.has(kid) || doomed.has(kid)) continue;
          doomed.add(kid);
          queue.push(kid);
        }
      }
      const removedKeyById = getRemovedMap();
      for (const path of doomed) {
        deleted.add(path);
        const id = tree.pathToId.get(path);
        if (removedKeyById && id !== undefined) removedKeyById.set(id, path);
        tree.liveNodes.delete(path);
        if (id !== undefined) tree.idToPath.delete(id);
        clearPathState(tree, path);
      }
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

  function getOrCreateStyleId(tree, style, styleSig, detail = null) {
    const frameFlags = activeOpsPrepFlags;
    const deckOps6Acc = frameFlags !== null ? frameFlags.deckOps6Acc : null;
    if (detail) {
      if (deckOps6Acc !== null) deckOps6Acc[ACC_STYLE_ID_LOOKUPS] += 1;
      else detail.styleIdLookups = (detail.styleIdLookups || 0) + 1;
    }
    const key = styleSig !== undefined ? styleSig : styleSignature(style, detail);
    let id = tree.styles.get(key);
    if (id === undefined) {
      if (detail) {
        if (deckOps6Acc !== null) deckOps6Acc[ACC_STYLE_ID_MISSES] += 1;
        else detail.styleIdMisses = (detail.styleIdMisses || 0) + 1;
      }
      id = tree.nextStyleId++;
      tree.styles.set(key, id);
      const storedStyle = style || {};
      tree.styleById.set(id, storedStyle);
      primeStyleRecordMeta(storedStyle, key, detail, deckOps2Enabled());
    }
    return id;
  }

  function getOrCreateTextId(tree, bundle, detail = null, scope = "", presetOptions = null, skipNormalizedCache = false, cachedEntry = null) {
    const frameFlags = activeOpsPrepFlags;
    const deckOps6Acc = frameFlags !== null ? frameFlags.deckOps6Acc : null;
    const deep = detail ? (frameFlags !== null ? frameFlags.opsPrepDeep : opsPrepDeepActive(detail)) : false;
    if (textRegistry && typeof textRegistry.internBundle === "function") {
      const started = deep ? now() : 0;
      const encodeBefore = deep ? (detail.opsPrepInternEncodeMs || 0) : 0;
      const reuseEnabled = frameFlags !== null ? frameFlags.bundleEncodeReuse : bundleEncodeReuseEnabled();
      const deckOps2 = frameFlags !== null ? frameFlags.deckOps2 : deckOps2Enabled();
      const deckOps3 = frameFlags !== null ? frameFlags.deckOps3 : deckOps3Enabled();
      if (cachedEntry !== null && deckOps3 && reuseEnabled && cachedEntry.textId > 0 && cachedEntry.cachedResult !== null
        && registryFastTouch) {
        const cachedResult = cachedEntry.cachedResult;
        const cachedBytes = cachedResult.bytes;
        const cachedKey = cachedResult.bundleKey;
        if (cachedBytes instanceof Uint8Array && typeof cachedKey === "string"
          && textRegistry.touchBundleByIdAtEpoch(cachedEntry.textId, cachedEntry.bundleEpoch)) {
          const cachedId = cachedEntry.textId;
          if (deckOps2) {
            tree.textById.set(cachedId, bundle);
          } else {
            tree.texts.set(cachedKey, cachedId);
            tree.textById.set(cachedId, bundle);
          }
          if (detail) {
            if (deckOps6Acc !== null) {
              deckOps6Acc[ACC_INTERN_CALLS] += 1;
              deckOps6Acc[ACC_INTERN_TOTAL_BYTES] += cachedBytes.byteLength;
              deckOps6Acc[ACC_INTERN_KEY_CHARS] += cachedKey.length;
            } else {
              detail.internCalls = (detail.internCalls || 0) + 1;
              detail.internTotalBytes = (detail.internTotalBytes || 0) + cachedBytes.byteLength;
              detail.internKeyChars = (detail.internKeyChars || 0) + cachedKey.length;
            }
          }
          if (deep) {
            const elapsed = now() - started;
            detail.opsPrepInternTotalMs = (detail.opsPrepInternTotalMs || 0) + elapsed;
            detail.opsPrepInternKeyMapMs = (detail.opsPrepInternKeyMapMs || 0) + elapsed;
            if (scope === "new") detail.opsPrepNewInternMs = (detail.opsPrepNewInternMs || 0) + elapsed;
            else if (scope === "existing") detail.opsPrepExistingInternMs = (detail.opsPrepExistingInternMs || 0) + elapsed;
          }
          return cachedResult;
        }
      }
      let options = reuseEnabled
        ? (presetOptions !== null
          ? presetOptions
          : (deckOps2
            ? (deckOps3 ? PRE_NORMALIZED_BUNDLE_TRUST_OPTIONS_DECK3 : PRE_NORMALIZED_BUNDLE_TRUST_OPTIONS)
            : (deckOps3 ? PRE_NORMALIZED_BUNDLE_OPTIONS_DECK3 : PRE_NORMALIZED_BUNDLE_OPTIONS)))
        : null;
      let simpleCacheKey = null;
      let normalizedCacheLookup = null;
      if (reuseEnabled && presetOptions === null && !skipNormalizedCache) {
        simpleCacheKey = simpleTextBundleCacheKey(bundle);
        if (simpleCacheKey !== null) {
          const cached = simpleTextBundleCache.get(simpleCacheKey);
          if (cached !== undefined) options = cached;
        } else if (bundle && typeof bundle === "object") {
          normalizedCacheLookup = lookupNormalizedBundleCache(normalizedBundleCache, bundle);
          if (normalizedCacheLookup.entry !== null) options = normalizedCacheLookup.entry.options;
        }
      }
      let interned;
      if (deep) {
        const previousActive = activeInternDetail;
        activeInternDetail = detail;
        try {
          interned = options !== null ? textRegistry.internBundle(bundle, options) : textRegistry.internBundle(bundle);
        } finally {
          activeInternDetail = previousActive;
        }
      } else {
        interned = options !== null ? textRegistry.internBundle(bundle, options) : textRegistry.internBundle(bundle);
      }
      const elapsed = deep ? now() - started : 0;
      const id = interned && Number.isInteger(interned.textId) ? interned.textId : 0;
      if (id <= 0) throw new Error("[typora-kernel-v2] text registry returned invalid text id");
      const key = interned && interned.key != null ? interned.key : (interned && interned.canonicalBytes ? String(interned.canonicalBytes.length) : JSON.stringify(bundle));
      const bytes = interned && interned.canonicalBytes instanceof Uint8Array ? interned.canonicalBytes : null;
      if (cachedEntry !== null && deckOps3 && reuseEnabled && typeof textRegistry.getBundleEpoch === "function"
        && Number.isInteger(id) && bytes && typeof key === "string") {
        cachedEntry.textId = id;
        cachedEntry.bundleEpoch = textRegistry.getBundleEpoch();
        cachedEntry.cachedResult = { textId: id, bundleKey: key, bytes };
      }
      if (reuseEnabled && bytes && typeof key === "string") {
        if (simpleCacheKey !== null) {
          if (!simpleTextBundleCache.has(simpleCacheKey)) {
            if (simpleTextBundleCache.size >= SIMPLE_TEXT_BUNDLE_CACHE_MAX) {
              simpleTextBundleCache.delete(simpleTextBundleCache.keys().next().value);
            }
            simpleTextBundleCache.set(simpleCacheKey, deckOps3
              ? { preNormalized: true, precomputed: { canonicalBytes: bytes, key }, fastPath: true }
              : {
                preNormalized: true,
                precomputed: { canonicalBytes: bytes, key },
              });
          }
        } else if (normalizedCacheLookup !== null && normalizedCacheLookup.entry === null) {
          insertNormalizedBundleCache(normalizedBundleCache, normalizedBundleCacheOrder, normalizedCacheLookup.hash, bundle, bytes, key);
        }
      }
      if (deckOps2Enabled()) {
        // registry 路径不再读取 tree.texts（仅无 registry 的旧回退分支使用）。
        tree.textById.set(id, bundle);
      } else {
        tree.texts.set(key, id);
        tree.textById.set(id, bundle);
      }
      if (detail) {
        if (deckOps6Acc !== null) {
          deckOps6Acc[ACC_INTERN_CALLS] += 1;
          if (interned && interned.created === true) deckOps6Acc[ACC_INTERN_CREATED] += 1;
          if (bytes) deckOps6Acc[ACC_INTERN_TOTAL_BYTES] += bytes.byteLength;
          if (typeof key === "string") deckOps6Acc[ACC_INTERN_KEY_CHARS] += key.length;
        } else {
          detail.internCalls = (detail.internCalls || 0) + 1;
          if (interned && interned.created === true) detail.internCreated = (detail.internCreated || 0) + 1;
          if (bytes) detail.internTotalBytes = (detail.internTotalBytes || 0) + bytes.byteLength;
          if (typeof key === "string") detail.internKeyChars = (detail.internKeyChars || 0) + key.length;
        }
      }
      if (deep) {
        const encodeDelta = (detail.opsPrepInternEncodeMs || 0) - encodeBefore;
        detail.opsPrepInternTotalMs = (detail.opsPrepInternTotalMs || 0) + elapsed;
        detail.opsPrepInternKeyMapMs = (detail.opsPrepInternKeyMapMs || 0) + Math.max(0, elapsed - encodeDelta);
        if (scope === "new") detail.opsPrepNewInternMs = (detail.opsPrepNewInternMs || 0) + elapsed;
        else if (scope === "existing") detail.opsPrepExistingInternMs = (detail.opsPrepExistingInternMs || 0) + elapsed;
      }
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

  // DeckOps7：existing 变更文本 level0 直通 intern（跳过 simple/normalized 缓存查找与插入）；
  // 独立函数避免 layoutDeltaV2 内联体积膨胀影响 NewLoop 等热路径的 V8 优化决策。
  function internExistingTextDeckOps7(tree, bundle, detail, acc) {
    const registryInterned = textRegistry.internBundle(bundle, PRE_NORMALIZED_BUNDLE_TRUST_OPTIONS_DECK3);
    const fastId = registryInterned && Number.isInteger(registryInterned.textId) ? registryInterned.textId : 0;
    if (fastId <= 0) throw new Error("[typora-kernel-v2] text registry returned invalid text id");
    const fastKey = registryInterned && registryInterned.key != null
      ? registryInterned.key
      : (registryInterned && registryInterned.canonicalBytes ? String(registryInterned.canonicalBytes.length) : JSON.stringify(bundle));
    const fastBytes = registryInterned && registryInterned.canonicalBytes instanceof Uint8Array ? registryInterned.canonicalBytes : null;
    tree.textById.set(fastId, bundle);
    if (detail) {
      if (acc !== null) {
        acc[ACC_INTERN_CALLS] += 1;
        if (registryInterned && registryInterned.created === true) acc[ACC_INTERN_CREATED] += 1;
        if (fastBytes) acc[ACC_INTERN_TOTAL_BYTES] += fastBytes.byteLength;
        if (typeof fastKey === "string") acc[ACC_INTERN_KEY_CHARS] += fastKey.length;
      } else {
        detail.internCalls = (detail.internCalls || 0) + 1;
        if (registryInterned && registryInterned.created === true) detail.internCreated = (detail.internCreated || 0) + 1;
        if (fastBytes) detail.internTotalBytes = (detail.internTotalBytes || 0) + fastBytes.byteLength;
        if (typeof fastKey === "string") detail.internKeyChars = (detail.internKeyChars || 0) + fastKey.length;
      }
    }
    return { textId: fastId, bundleKey: fastKey, bytes: fastBytes };
  }

  function resolveInlineId(tree, path) {
    const id = tree.pathToId.get(path);
    if (id === undefined) throw invariantError("state_invariant", "missing node id for inline path " + String(path));
    return id;
  }

  const deckOps6PreparedScratch = { record: null, meta: null, bytes: null };

  // DeckOps6：默认 level0 组合（deckOps2-6/缓存/累加器全开、非 deep）的新节点准备快路径；
  // 去掉逐节点开关/深剖析/detail 分支，直接写帧累加器并复用结果对象。
  function prepareNodePayloadDeckOps6Acc(tree, node, detail, knownParentId, frameMetricsRev, knownId, acc) {
    acc[ACC_PREPARE_CALLS] += 1;
    const id = knownId !== undefined ? knownId : tree.pathToId.get(node.path);
    if (id === undefined) throw invariantError("state_invariant", "missing node id for " + String(node.path));
    const nodeStyle = node.style || {};
    const styleRef = styleInputRefOf(node.style);
    let styleSig;
    if (!styleRef) {
      styleSig = EMPTY_STYLE_SIGNATURE;
    } else {
      acc[ACC_STYLE_NEW_CALLS] += 1;
      acc[ACC_STYLE_CALLS] += 1;
      styleSig = styleSignatureNewDeckOps6Acc(styleRef, acc);
      acc[ACC_STYLE_NEW_BUILDS] += 1;
    }
    acc[ACC_STYLE_ID_LOOKUPS] += 1;
    let styleId = tree.styles.get(styleSig);
    if (styleId === undefined) {
      acc[ACC_STYLE_ID_MISSES] += 1;
      styleId = tree.nextStyleId++;
      tree.styles.set(styleSig, styleId);
      const storedStyle = nodeStyle || {};
      tree.styleById.set(styleId, storedStyle);
      primeStyleRecordMeta(storedStyle, styleSig, detail, true);
    }
    const extraParts = extraKeyPartsForNewNodeDeckOps3(node, detail);
    acc[ACC_EXTRA_KEY_BUILDS] += 1;
    let firstLine = null;
    if (node.firstLine) {
      const firstStyleId = getOrCreateStyleId(tree, node.firstLine.style || {}, extraParts.firstStyleSig, detail);
      firstLine = {
        styleId: firstStyleId,
        fontMetrics: extraParts.firstFontMetrics,
      };
    }
    const defaultMetricsRev = frameMetricsRev !== undefined ? frameMetricsRev : currentMetricsRev();
    let bundle;
    let interned;
    let buildCacheEntry = null;
    let elementBuildHash = null;
    let elementCacheAllowed = false;
    const buildCacheKey = newTextBuildCacheHash(node, defaultMetricsRev);
    if (buildCacheKey !== null) {
      buildCacheEntry = lookupNewTextBuildCache(newTextBuildCache, buildCacheKey, node, defaultMetricsRev, true);
    } else {
      const nodeInline = node.inline;
      elementCacheAllowed = true;
      for (let index = 0; index < nodeInline.length; index += 1) {
        const entry = nodeInline[index];
        if (entry && entry.type === "element") {
          if (!tree.meta.has(entry.path)) { elementCacheAllowed = false; break; }
        }
      }
      if (elementCacheAllowed) {
        elementBuildHash = newElementTextBuildHash(node, defaultMetricsRev);
        if (elementBuildHash !== null) {
          buildCacheEntry = lookupElementTextBuildCache(elementTextBuildCache, elementBuildHash, node, defaultMetricsRev, tree.pathToId);
        }
      }
    }
    if (buildCacheEntry !== null) {
      bundle = buildCacheEntry.bundle;
      const inlineLen = Array.isArray(node && node.inline) ? node.inline.length : 0;
      acc[ACC_NEW_TEXT_CALLS] += 1;
      acc[ACC_TEXT_INLINE_BUILT] += inlineLen;
      acc[ACC_NEW_TEXT_CACHE_HITS] += 1;
      let reusedFast = false;
      if (registryFastTouch && buildCacheEntry.cachedResult !== null && buildCacheEntry.textId > 0) {
        if (textRegistry.touchBundleByIdAtEpoch(buildCacheEntry.textId, buildCacheEntry.bundleEpoch)) {
          const cachedResult = buildCacheEntry.cachedResult;
          const cachedBytes = cachedResult.bytes;
          const cachedKey = cachedResult.bundleKey;
          if (cachedBytes instanceof Uint8Array && typeof cachedKey === "string") {
            const cachedId = buildCacheEntry.textId;
            tree.textById.set(cachedId, bundle);
            acc[ACC_INTERN_CALLS] += 1;
            acc[ACC_INTERN_TOTAL_BYTES] += cachedBytes.byteLength;
            acc[ACC_INTERN_KEY_CHARS] += cachedKey.length;
            interned = cachedResult;
            reusedFast = true;
          }
        }
      }
      if (!reusedFast) {
        interned = getOrCreateTextId(tree, bundle, detail, "new", textBuildCacheOptionsOf(buildCacheEntry), false, buildCacheEntry);
      }
    } else {
      let rawSnapshot = null;
      if (buildCacheKey !== null) {
        rawSnapshot = snapshotNewTextRawSourceDirect(node, defaultMetricsRev);
      } else if (elementCacheAllowed && elementBuildHash !== null) {
        rawSnapshot = snapshotElementRawSourceDirect(node, defaultMetricsRev, tree.pathToId);
      }
      let resolveNodeId = null;
      if (buildCacheKey === null) resolveNodeId = (path) => resolveInlineId(tree, path);
      bundle = buildTextBundle(node, resolveNodeId, defaultMetricsRev, detail, "new");
      const skipNormalizedCache = buildCacheKey !== null ? rawSnapshot !== null : (!elementCacheAllowed || rawSnapshot !== null);
      if (buildCacheKey !== null && rawSnapshot !== null) {
        const registryInterned = textRegistry.internBundle(bundle, PRE_NORMALIZED_BUNDLE_TRUST_OPTIONS_DECK3);
        const fastId = registryInterned && Number.isInteger(registryInterned.textId) ? registryInterned.textId : 0;
        if (fastId <= 0) throw new Error("[typora-kernel-v2] text registry returned invalid text id");
        const fastKey = registryInterned && registryInterned.key != null
          ? registryInterned.key
          : (registryInterned && registryInterned.canonicalBytes ? String(registryInterned.canonicalBytes.length) : JSON.stringify(bundle));
        const fastBytes = registryInterned && registryInterned.canonicalBytes instanceof Uint8Array ? registryInterned.canonicalBytes : null;
        tree.textById.set(fastId, bundle);
        acc[ACC_INTERN_CALLS] += 1;
        if (registryInterned && registryInterned.created === true) acc[ACC_INTERN_CREATED] += 1;
        if (fastBytes) acc[ACC_INTERN_TOTAL_BYTES] += fastBytes.byteLength;
        if (typeof fastKey === "string") acc[ACC_INTERN_KEY_CHARS] += fastKey.length;
        interned = { textId: fastId, bundleKey: fastKey, bytes: fastBytes };
      } else {
        interned = getOrCreateTextId(tree, bundle, detail, "new", null, skipNormalizedCache);
      }
      if (rawSnapshot !== null && interned && interned.bytes instanceof Uint8Array && typeof interned.bundleKey === "string") {
        const bundleEpoch = typeof textRegistry.getBundleEpoch === "function" ? textRegistry.getBundleEpoch() : -1;
        if (buildCacheKey !== null) {
          insertNewTextBuildCache(newTextBuildCache, newTextBuildCacheOrder, buildCacheKey, bundle, interned.bytes, interned.bundleKey, rawSnapshot, true, interned.textId, bundleEpoch);
        } else if (elementBuildHash !== null) {
          insertNewTextBuildCache(elementTextBuildCache, elementTextBuildCacheOrder, elementBuildHash, bundle, interned.bytes, interned.bundleKey, rawSnapshot, true, interned.textId, bundleEpoch);
        }
      }
    }
    const textId = interned.textId;
    const bundleKey = interned.bundleKey;
    const parentId = knownParentId !== undefined
      ? knownParentId
      : (node.parent == null ? ROOT_SENTINEL : tree.pathToId.get(node.parent));
    if (node.parent != null && parentId === undefined) {
      throw invariantError("state_invariant", "missing parent node id for " + String(node.parent));
    }
    const record = {
      id,
      parentId,
      order: intOf(node.orderIndex == null ? 0 : node.orderIndex),
      styleId,
      textId,
      tag: extraParts.tag,
      colSpan: extraParts.colSpan,
      rowSpan: extraParts.rowSpan,
      intrinsic: extraParts.intrinsicRecord,
      transformContainingBlock: extraParts.tcb === 1,
      firstLine,
    };
    const meta = {
      styleId,
      styleSig,
      styleRef,
      bundleId: textId,
      bundleKey,
      extraTag: extraParts.tag,
      extraColSpan: extraParts.colSpan,
      extraRowSpan: extraParts.rowSpan,
      extraTcb: extraParts.tcb,
      extraIntrinsic0: extraParts.intrinsic0,
      extraIntrinsic1: extraParts.intrinsic1,
      extraFirstPresent: extraParts.firstPresent,
      extraFirstStyleRef: extraParts.firstStyleRef,
      extraFirstStyleSig: extraParts.firstStyleSig,
      extraFirstFontMetrics: extraParts.firstFontMetrics,
      order: record.order,
      parentPath: node.parent == null ? null : node.parent,
    };
    const prepared = deckOps6PreparedScratch;
    prepared.record = record;
    prepared.meta = meta;
    prepared.bytes = interned.bytes;
    return prepared;
  }

  function prepareNodePayload(tree, node, detail = null, knownParentId = undefined, frameMetricsRev = undefined, knownId = undefined) {
    const frameFlags = activeOpsPrepFlags;
    const deckOps6Acc = frameFlags !== null ? frameFlags.deckOps6Acc : null;
    if (deckOps6Acc !== null) {
      return prepareNodePayloadDeckOps6Acc(tree, node, detail, knownParentId, frameMetricsRev, knownId, deckOps6Acc);
    }
    const deep = detail ? (frameFlags !== null ? frameFlags.opsPrepDeep : opsPrepDeepActive(detail)) : false;
    const deckOps2 = frameFlags !== null ? frameFlags.deckOps2 : deckOps2Enabled();
    const deckOps3 = frameFlags !== null ? frameFlags.deckOps3 : deckOps3Enabled();
    const deckOps4 = frameFlags !== null ? frameFlags.deckOps4 : deckOps4Enabled();
    if (detail) {
      if (deckOps6Acc !== null) deckOps6Acc[ACC_PREPARE_CALLS] += 1;
      else detail.prepareNodePayloadCalls = (detail.prepareNodePayloadCalls || 0) + 1;
    }
    const id = knownId !== undefined ? knownId : tree.pathToId.get(node.path);
    if (id === undefined) throw invariantError("state_invariant", "missing node id for " + String(node.path));
    const nodeStyle = node.style || {};
    const styleRef = styleInputRefOf(node.style);
    const styleBuildsBefore = detail ? (detail.styleSigBuilds || 0) : 0;
    if (detail && styleRef) {
      if (deckOps6Acc !== null) deckOps6Acc[ACC_STYLE_NEW_CALLS] += 1;
      else detail.styleSigNewCalls = (detail.styleSigNewCalls || 0) + 1;
    }
    let styleSig;
    if (!styleRef) {
      styleSig = EMPTY_STYLE_SIGNATURE;
    } else if (deckOps4 && frameFlags !== null && frameFlags.newNodeStyleSigCache) {
      const sigStarted = deep ? now() : 0;
      if (detail) {
        if (deckOps6Acc !== null) deckOps6Acc[ACC_STYLE_CALLS] += 1;
        else detail.styleSigCalls = (detail.styleSigCalls || 0) + 1;
      }
      if (!deep && detail !== null && frameFlags.deckOps6 && frameFlags.styleSigFast) {
        styleSig = deckOps6Acc !== null
          ? styleSignatureNewDeckOps6Acc(styleRef, deckOps6Acc)
          : styleSignatureNewDeckOps6Level0(styleRef, detail, null);
      } else {
        styleSig = styleSignatureNew(styleRef, detail, deep, sigStarted);
      }
      if (detail) {
        if (deckOps6Acc !== null) deckOps6Acc[ACC_STYLE_NEW_BUILDS] += 1;
        else detail.styleSigNewBuilds = (detail.styleSigNewBuilds || 0) + 1;
      }
    } else {
      styleSig = styleSignature(styleRef, detail, "new");
      if (detail) detail.styleSigNewBuilds = (detail.styleSigNewBuilds || 0) + ((detail.styleSigBuilds || 0) - styleBuildsBefore);
    }
    let styleId;
    if (deckOps6Acc !== null) {
      deckOps6Acc[ACC_STYLE_ID_LOOKUPS] += 1;
      styleId = tree.styles.get(styleSig);
      if (styleId === undefined) {
        deckOps6Acc[ACC_STYLE_ID_MISSES] += 1;
        styleId = tree.nextStyleId++;
        tree.styles.set(styleSig, styleId);
        const storedStyle = nodeStyle || {};
        tree.styleById.set(styleId, storedStyle);
        primeStyleRecordMeta(storedStyle, styleSig, detail, deckOps2Enabled());
      }
    } else {
      styleId = getOrCreateStyleId(tree, nodeStyle, styleSig, detail);
    }
    const deckOps3Extra = deckOps3 && deckOps2;
    const extraParts = deckOps3Extra
      ? extraKeyPartsForNewNodeDeckOps3(node, detail)
      : (deckOps2 ? extraKeyPartsForNewNode(node, detail) : extraKeyPartsOf(node, detail, "new"));
    if (detail) {
      if (deckOps6Acc !== null) deckOps6Acc[ACC_EXTRA_KEY_BUILDS] += 1;
      else detail.extraKeyNewBuilds = (detail.extraKeyNewBuilds || 0) + 1;
    }
    let firstLine = null;
    if (node.firstLine) {
      const firstStyleId = getOrCreateStyleId(tree, node.firstLine.style || {}, extraParts.firstStyleSig, detail);
      firstLine = {
        styleId: firstStyleId,
        fontMetrics: extraParts.firstFontMetrics,
      };
    }
    const defaultMetricsRev = frameMetricsRev !== undefined ? frameMetricsRev : currentMetricsRev();
    let resolveNodeId = null;
    if (!deckOps2) resolveNodeId = (path) => resolveInlineId(tree, path);
    let bundle;
    let interned;
    let buildCacheEntry = null;
    let buildCacheKey = null;
    let elementBuildHash = null;
    let elementCacheAllowed = false;
    let buildCacheElapsed = 0;
    const useBuildCache = !!(textRegistry && typeof textRegistry.internBundle === "function")
      && (frameFlags !== null ? frameFlags.newTextBundleBuildCache : newTextBundleBuildCacheEnabled());
    if (useBuildCache) {
      const cacheStarted = deep ? now() : 0;
      if (deckOps3) {
        buildCacheKey = newTextBuildCacheHash(node, defaultMetricsRev);
        if (buildCacheKey !== null) {
          buildCacheEntry = lookupNewTextBuildCache(newTextBuildCache, buildCacheKey, node, defaultMetricsRev, deckOps2);
        } else {
          // 仅当 inline element 目标均为既有稳定节点时才走元素缓存；同批新节点 NodeId 会变化，缓存无复用价值。
          const nodeInline = node.inline;
          elementCacheAllowed = true;
          for (let index = 0; index < nodeInline.length; index += 1) {
            const entry = nodeInline[index];
            if (entry && entry.type === "element") {
              if (!tree.meta.has(entry.path)) { elementCacheAllowed = false; break; }
            }
          }
          if (elementCacheAllowed) {
            elementBuildHash = newElementTextBuildHash(node, defaultMetricsRev);
            if (elementBuildHash !== null) {
              buildCacheEntry = lookupElementTextBuildCache(elementTextBuildCache, elementBuildHash, node, defaultMetricsRev, tree.pathToId);
            }
          }
        }
      } else {
        buildCacheKey = newTextBuildCacheKey(node, defaultMetricsRev);
        if (buildCacheKey !== null) {
          buildCacheEntry = lookupNewTextBuildCache(newTextBuildCache, buildCacheKey, node, defaultMetricsRev, deckOps2);
        }
      }
      buildCacheElapsed = deep ? now() - cacheStarted : 0;
    }
    if (buildCacheEntry !== null) {
      bundle = buildCacheEntry.bundle;
      if (detail) {
        const inlineLen = Array.isArray(node && node.inline) ? node.inline.length : 0;
        if (deckOps6Acc !== null) {
          deckOps6Acc[ACC_NEW_TEXT_CALLS] += 1;
          deckOps6Acc[ACC_TEXT_INLINE_BUILT] += inlineLen;
          deckOps6Acc[ACC_NEW_TEXT_CACHE_HITS] += 1;
        } else {
          detail.newTextBuildCalls = (detail.newTextBuildCalls || 0) + 1;
          detail.textInlineEntriesBuilt = (detail.textInlineEntriesBuilt || 0) + inlineLen;
          detail.newTextBuildCacheHits = (detail.newTextBuildCacheHits || 0) + 1;
        }
      }
      if (deep) {
        detail.opsPrepTextBuildMs = (detail.opsPrepTextBuildMs || 0) + buildCacheElapsed;
        detail.opsPrepNewTextBuildMs = (detail.opsPrepNewTextBuildMs || 0) + buildCacheElapsed;
      }
      let reusedFast = false;
      if (deckOps4 && registryFastTouch && buildCacheEntry.cachedResult !== null && buildCacheEntry.textId > 0
        && (frameFlags === null || frameFlags.bundleEncodeReuse)) {
        const fastStarted = deep ? now() : 0;
        if (textRegistry.touchBundleByIdAtEpoch(buildCacheEntry.textId, buildCacheEntry.bundleEpoch)) {
          const cachedResult = buildCacheEntry.cachedResult;
          const cachedBytes = cachedResult.bytes;
          const cachedKey = cachedResult.bundleKey;
          if (cachedBytes instanceof Uint8Array && typeof cachedKey === "string") {
            const cachedId = buildCacheEntry.textId;
            if (deckOps2) {
              tree.textById.set(cachedId, bundle);
            } else {
              tree.texts.set(cachedKey, cachedId);
              tree.textById.set(cachedId, bundle);
            }
            if (detail) {
              if (deckOps6Acc !== null) {
                deckOps6Acc[ACC_INTERN_CALLS] += 1;
                deckOps6Acc[ACC_INTERN_TOTAL_BYTES] += cachedBytes.byteLength;
                deckOps6Acc[ACC_INTERN_KEY_CHARS] += cachedKey.length;
              } else {
                detail.internCalls = (detail.internCalls || 0) + 1;
                detail.internTotalBytes = (detail.internTotalBytes || 0) + cachedBytes.byteLength;
                detail.internKeyChars = (detail.internKeyChars || 0) + cachedKey.length;
              }
            }
            if (deep) {
              const resultElapsed = now() - fastStarted;
              detail.opsPrepInternTotalMs = (detail.opsPrepInternTotalMs || 0) + resultElapsed;
              detail.opsPrepInternKeyMapMs = (detail.opsPrepInternKeyMapMs || 0) + resultElapsed;
              detail.opsPrepNewInternMs = (detail.opsPrepNewInternMs || 0) + resultElapsed;
            }
            interned = cachedResult;
            reusedFast = true;
          }
        }
      }
      if (!reusedFast) interned = getOrCreateTextId(tree, bundle, detail, "new", textBuildCacheOptionsOf(buildCacheEntry), false, deckOps3 ? buildCacheEntry : null);
    } else {
      if (resolveNodeId === null) resolveNodeId = (path) => resolveInlineId(tree, path);
      if (deckOps3) {
        let rawSnapshot = null;
        if (useBuildCache && buildCacheKey !== null) {
          rawSnapshot = snapshotNewTextRawSourceDirect(node, defaultMetricsRev);
        } else if (useBuildCache && elementCacheAllowed && elementBuildHash !== null) {
          rawSnapshot = snapshotElementRawSourceDirect(node, defaultMetricsRev, tree.pathToId);
        }
        bundle = buildTextBundle(node, resolveNodeId, defaultMetricsRev, detail, "new");
        const skipNormalizedCache = useBuildCache
          && (buildCacheKey !== null ? rawSnapshot !== null : (!elementCacheAllowed || rawSnapshot !== null));
        if (deckOps6Acc !== null && deckOps2 && deckOps3 && frameFlags !== null && frameFlags.bundleEncodeReuse
          && useBuildCache && buildCacheKey !== null && rawSnapshot !== null && textRegistry !== null) {
          const registryInterned = textRegistry.internBundle(bundle, PRE_NORMALIZED_BUNDLE_TRUST_OPTIONS_DECK3);
          const fastId = registryInterned && Number.isInteger(registryInterned.textId) ? registryInterned.textId : 0;
          if (fastId <= 0) throw new Error("[typora-kernel-v2] text registry returned invalid text id");
          const fastKey = registryInterned && registryInterned.key != null
            ? registryInterned.key
            : (registryInterned && registryInterned.canonicalBytes ? String(registryInterned.canonicalBytes.length) : JSON.stringify(bundle));
          const fastBytes = registryInterned && registryInterned.canonicalBytes instanceof Uint8Array ? registryInterned.canonicalBytes : null;
          tree.textById.set(fastId, bundle);
          deckOps6Acc[ACC_INTERN_CALLS] += 1;
          if (registryInterned && registryInterned.created === true) deckOps6Acc[ACC_INTERN_CREATED] += 1;
          if (fastBytes) deckOps6Acc[ACC_INTERN_TOTAL_BYTES] += fastBytes.byteLength;
          if (typeof fastKey === "string") deckOps6Acc[ACC_INTERN_KEY_CHARS] += fastKey.length;
          interned = { textId: fastId, bundleKey: fastKey, bytes: fastBytes };
        } else {
          interned = getOrCreateTextId(tree, bundle, detail, "new", null, skipNormalizedCache);
        }
        if (useBuildCache && rawSnapshot !== null && interned && interned.bytes instanceof Uint8Array && typeof interned.bundleKey === "string") {
          const bundleEpoch = typeof textRegistry.getBundleEpoch === "function" ? textRegistry.getBundleEpoch() : -1;
          if (buildCacheKey !== null) {
            insertNewTextBuildCache(newTextBuildCache, newTextBuildCacheOrder, buildCacheKey, bundle, interned.bytes, interned.bundleKey, rawSnapshot, true, interned.textId, bundleEpoch);
          } else if (elementBuildHash !== null) {
            insertNewTextBuildCache(elementTextBuildCache, elementTextBuildCacheOrder, elementBuildHash, bundle, interned.bytes, interned.bundleKey, rawSnapshot, true, interned.textId, bundleEpoch);
          }
        }
      } else {
        bundle = buildTextBundle(node, resolveNodeId, defaultMetricsRev, detail, "new");
        interned = getOrCreateTextId(tree, bundle, detail, "new");
        if (useBuildCache && buildCacheKey !== null && interned && interned.bytes instanceof Uint8Array && typeof interned.bundleKey === "string") {
          const rawSnapshot = deckOps2 ? snapshotNewTextRawSourceDirect(node, defaultMetricsRev) : snapshotNewTextRawSource(node, defaultMetricsRev);
          if (rawSnapshot !== null) {
            insertNewTextBuildCache(newTextBuildCache, newTextBuildCacheOrder, buildCacheKey, bundle, interned.bytes, interned.bundleKey, rawSnapshot);
          }
        }
      }
      if (deep && buildCacheElapsed > 0) {
        detail.opsPrepTextBuildMs = (detail.opsPrepTextBuildMs || 0) + buildCacheElapsed;
        detail.opsPrepNewTextBuildMs = (detail.opsPrepNewTextBuildMs || 0) + buildCacheElapsed;
      }
    }
    const textId = interned.textId;
    const bundleKey = interned.bundleKey;
    const metaBuildStarted = deep ? now() : 0;
    const parentId = knownParentId !== undefined
      ? knownParentId
      : (node.parent == null ? ROOT_SENTINEL : tree.pathToId.get(node.parent));
    if (node.parent != null && parentId === undefined) {
      throw invariantError("state_invariant", "missing parent node id for " + String(node.parent));
    }
    const intrinsic = deckOps3Extra
      ? extraParts.intrinsicRecord
      : (Array.isArray(node.intrinsic) && node.intrinsic.length >= 2
        ? [f32Of(node.intrinsic[0]), f32Of(node.intrinsic[1])]
        : null);
    const record = {
      id,
      parentId,
      order: intOf(node.orderIndex == null ? 0 : node.orderIndex),
      styleId,
      textId,
      tag: deckOps3 ? extraParts.tag : String(node.tag == null ? "" : node.tag),
      colSpan: deckOps3 ? extraParts.colSpan : intOf(node.colSpan == null ? 1 : node.colSpan),
      rowSpan: deckOps3 ? extraParts.rowSpan : intOf(node.rowSpan == null ? 1 : node.rowSpan),
      intrinsic,
      transformContainingBlock: deckOps3 ? extraParts.tcb === 1 : node.transformContainingBlock === true,
      firstLine,
    };
    const meta = deckOps2 ? {
      styleId,
      styleSig,
      styleRef,
      bundleId: textId,
      bundleKey,
      extraTag: extraParts.tag,
      extraColSpan: extraParts.colSpan,
      extraRowSpan: extraParts.rowSpan,
      extraTcb: extraParts.tcb,
      extraIntrinsic0: extraParts.intrinsic0,
      extraIntrinsic1: extraParts.intrinsic1,
      extraFirstPresent: extraParts.firstPresent,
      extraFirstStyleRef: extraParts.firstStyleRef,
      extraFirstStyleSig: extraParts.firstStyleSig,
      extraFirstFontMetrics: extraParts.firstFontMetrics,
      order: record.order,
      parentPath: node.parent == null ? null : node.parent,
    } : {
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
    if (deep) {
      const elapsed = now() - metaBuildStarted;
      detail.opsPrepMetaBuildMs = (detail.opsPrepMetaBuildMs || 0) + elapsed;
      detail.opsPrepNewMetaBuildMs = (detail.opsPrepNewMetaBuildMs || 0) + elapsed;
    }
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
      const prepared = prepareNodePayload(tree, node, detail);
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
    const w = acquireFrameWriter(tree, estimateFrameCapacity(tree, 0, nodes.length, usedStyles.size, usedTexts.size), detail);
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
      encodeStyleRecord(w, style, typedStyle, detail);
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
    const bytes = finishFrameBytes(w, detail);
    if (tree) tree.lastInputBytes = bytes.length;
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
    const started = detail ? now() : 0;
    const pointer = api.alloc(frameBytes.length);
    new Uint8Array(api.memory.buffer, pointer, frameBytes.length).set(frameBytes);
    const length = api.kernel_step(pointer, frameBytes.length);
    const finished = detail ? now() : 0;
    const outputView = new Uint8Array(api.memory.buffer, api.result_ptr(), length);
    // DeckOps6：输出帧在本次 runStep 内立即解码，无需保留副本；省掉每帧 17KB 级 slice 拷贝。
    const output = activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps6 ? outputView : outputView.slice();
    if (detail) {
      detail.wasmCallMs = (detail.wasmCallMs || 0) + (finished - started);
      detail.responseBytes = (detail.responseBytes || 0) + length;
      detail.outputBytes = (detail.outputBytes || 0) + length;
      detail.inputBytes = (detail.inputBytes || 0) + frameBytes.length;
      detail.kernelCalls = (detail.kernelCalls || 0) + 1;
    }
    return output;
  }

  function runStepBuilt(built, kind, detail) {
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

  let warnedStepFailure = false;
  function logStepFailure(error) {
    if (warnedStepFailure) return;
    warnedStepFailure = true;
    try {
      console.warn("[typora-kernel-v2] kernel step failure: " + String(error && error.message ? error.message : error));
    } catch { /* ignore */ }
  }

  // R5 结构化错误契约：decode/state 不变量失败经 error.kind/code/needsFullRebuild 上抛，
  // 由调用方走 Full 重建恢复。
  function invariantError(kind, message) {
    const error = new Error("[typora-kernel-v2] " + message);
    error.code = kind === "decode_invariant" ? "V2_DECODE_INVARIANT" : "V2_STATE_INVARIANT";
    error.kind = kind;
    error.needsFullRebuild = true;
    return error;
  }

  // DeckOps7：build 结果直接传入，省掉每帧 runInitial/重试的闭包链与 options 对象解构。
  function sendV2(kind, buildInitial, buildFull, detail) {
    return sendV2Prepared(buildInitial(), kind, buildFull, detail);
  }
  function sendV2Prepared(initialBuilt, kind, buildFull, detail) {
    const first = runStepBuilt(initialBuilt, kind, detail);
    if (!first.malformed && first.decoded.status === 0) {
      return { ok: true, frame: "initial", built: initialBuilt, decoded: first.decoded };
    }
    const retryBuilt = buildFull();
    const retry = runStepBuilt(retryBuilt, "full", detail);
    if (!retry.malformed && retry.decoded.status === 0) {
      return { ok: true, frame: "retry", built: retryBuilt, decoded: retry.decoded };
    }
    const malformed = !!(retry.malformed || first.malformed);
    const reason = retry.error || first.error;
    const status = (retry.decoded && retry.decoded.status) || (first.decoded && first.decoded.status);
    const suffix = reason ? ": " + String(reason && reason.message ? reason.message : reason) : (status ? " (status " + status + ")" : "");
    throw invariantError(malformed ? "decode_invariant" : "state_invariant", "kernel_step failed after Full retry" + suffix);
  }

  function commitFull(tree, built, viewport) {
    tree.meta = built.meta;
    tree.sentStyles = built.sentStyles;
    tree.sentTexts = built.sentTexts;
    tree.lastViewport = { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
    tree.initialized = true;
    if (activeOpsPrepFlags !== null && activeOpsPrepFlags.eventFastPath) tree.lastMetricsRev = currentMetricsRev();
  }

  // Gate B deck 切口4：物化计数口径为函数内显式对象/数组分配（含响应、状态拷贝、跟踪结构；
  // 不含 decodeOutputFrame 已分配数据与引擎内部）。linesCopy 次数与分配数用于前后对比。
  function addMaterializeMetrics(detail, lineCopyCalls, lineCopies, lineArrays, boxCopies, allocations, nodes) {
    if (!detail) return;
    detail.materializeLinesCopyCalls = (detail.materializeLinesCopyCalls || 0) + lineCopyCalls;
    detail.materializeLineCopies = (detail.materializeLineCopies || 0) + lineCopies;
    detail.materializeLineArrays = (detail.materializeLineArrays || 0) + lineArrays;
    detail.materializeBoxCopies = (detail.materializeBoxCopies || 0) + boxCopies;
    detail.materializeAllocations = (detail.materializeAllocations || 0) + allocations;
    detail.materializeNodes = (detail.materializeNodes || 0) + nodes;
  }

  // DeckOps6：内核输出 boxes/lines 已按 NodeId 严格升序时直接归并，跳过 dirtyIds 集合排序、
  // 去重与两轮 Map 查找；计数器/响应结构与基线等价，顺序异常自动回退基线路径。
  function decodedToResponseDeltaDeckOps6(tree, decoded, detail) {
    const boxes = decoded.boxes;
    const lines = decoded.lines;
    const frameFlags = activeOpsPrepFlags;
    if (frameFlags !== null && frameFlags.deckOps7) {
      // DeckOps7：解码时已记录严格升序标志，免二次预扫描；异常顺序回退基线路径。
      if (decoded.boxesSorted !== true || decoded.linesSorted !== true) return null;
    } else {
      for (let index = 1; index < boxes.length; index += 1) {
        if (boxes[index].id <= boxes[index - 1].id) return null;
      }
      for (let index = 1; index < lines.length; index += 1) {
        if (lines[index].id <= lines[index - 1].id) return null;
      }
    }
    const idToPath = tree.idToPath;
    const liveNodes = tree.liveNodes;
    const boxStates = tree.boxStates;
    const lastLineRevs = tree.lastLineRevs;
    const lastLines = tree.lastLines;
    const removedKeyById = tree.removedKeyById || null;
    const removed = [];
    const removedIds = decoded.removedIds;
    if (removedIds) {
      for (let index = 0; index < removedIds.length; index += 1) {
        const id = removedIds[index];
        boxStates.delete(id);
        const key = removedKeyById ? removedKeyById.get(id) : undefined;
        if (key !== undefined) removed.push(key);
      }
    }
    const boxesCount = boxes.length;
    const linesCount = lines.length;
    let boxIndex = 0;
    let lineIndex = 0;
    let anyDirty = false;
    let nodeCount = 0;
    let emptyLineArrays = 0;
    const nodes = [];
    while (boxIndex < boxesCount || lineIndex < linesCount) {
      const boxId = boxIndex < boxesCount ? boxes[boxIndex].id : -1;
      const lineId = lineIndex < linesCount ? lines[lineIndex].id : -1;
      if (boxId === lineId) {
        const box = boxes[boxIndex++];
        const entry = lines[lineIndex++];
        const key = idToPath.get(box.id);
        const live = key === undefined ? undefined : liveNodes.get(key);
        if (live === undefined) {
          throw invariantError("decode_invariant", "changed box references unknown node id " + box.id);
        }
        boxStates.set(box.id, box);
        const previousRev = lastLineRevs.get(key);
        let nodeLines;
        if (previousRev === undefined || entry.rev > previousRev) {
          lastLineRevs.set(key, entry.rev);
          if (Array.isArray(entry.lines)) {
            nodeLines = entry.lines;
          } else {
            nodeLines = [];
            emptyLineArrays += 1;
          }
          lastLines.set(key, nodeLines);
        } else {
          nodeLines = lastLines.get(key);
          if (nodeLines === undefined) {
            nodeLines = [];
            emptyLineArrays += 1;
          }
        }
        const path = live && typeof live.applyPath === "string" ? live.applyPath : key;
        nodes.push({ path, key, rect: box.rect, content: box.content, lines: nodeLines });
        nodeCount += 1;
        anyDirty = true;
      } else if (lineId < 0 || (boxId >= 0 && boxId < lineId)) {
        const box = boxes[boxIndex++];
        const key = idToPath.get(box.id);
        const live = key === undefined ? undefined : liveNodes.get(key);
        if (live === undefined) {
          throw invariantError("decode_invariant", "changed box references unknown node id " + box.id);
        }
        boxStates.set(box.id, box);
        const path = live && typeof live.applyPath === "string" ? live.applyPath : key;
        let nodeLines = lastLines.get(key);
        if (nodeLines === undefined) {
          nodeLines = [];
          emptyLineArrays += 1;
        }
        nodes.push({ path, key, rect: box.rect, content: box.content, lines: nodeLines });
        nodeCount += 1;
        anyDirty = true;
      } else {
        const entry = lines[lineIndex++];
        const key = idToPath.get(entry.id);
        const live = key === undefined ? undefined : liveNodes.get(key);
        if (live === undefined) {
          throw invariantError("decode_invariant", "changed line entry references unknown node id " + entry.id);
        }
        const previousRev = lastLineRevs.get(key);
        if (previousRev === undefined || entry.rev > previousRev) {
          lastLineRevs.set(key, entry.rev);
          let nodeLines;
          if (Array.isArray(entry.lines)) {
            nodeLines = entry.lines;
          } else {
            nodeLines = [];
            emptyLineArrays += 1;
          }
          lastLines.set(key, nodeLines);
          const box = boxStates.get(entry.id);
          if (!box) throw invariantError("decode_invariant", "missing box state for live node id " + entry.id);
          const path = live && typeof live.applyPath === "string" ? live.applyPath : key;
          nodes.push({ path, key, rect: box.rect, content: box.content, lines: nodeLines });
          nodeCount += 1;
          anyDirty = true;
        }
      }
    }
    if (tree.removedKeyById === removedKeyById) tree.removedKeyById = null;
    const response = { version: 0, engine: "typora-layout-rust", delta: true, nodes, removed };
    const allocations = 1 + (anyDirty ? 1 : 0) + 1 + nodeCount + emptyLineArrays + 1;
    addMaterializeMetrics(detail, 0, 0, 0, 0, allocations, nodeCount);
    return response;
  }

  function decodedToResponse(tree, decoded, detail = null) {
    const removedKeyById = tree.removedKeyById || null;
    if (decoded.status !== 0) throw invariantError("decode_invariant", "unexpected non-ok status in response conversion");
    let allocations = 0;
    let responseNodes = 0;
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
      allocations += 1;
      for (const box of decoded.boxes) {
        if (seenIds.has(box.id)) throw invariantError("decode_invariant", "duplicate box node id");
        seenIds.add(box.id);
        const path = tree.idToPath.get(box.id);
        if (path === undefined || !tree.liveNodes.has(path)) {
          throw invariantError("decode_invariant", "output box references unknown node id " + box.id);
        }
        // 直接复用解码盒对象与 rect/content 扁平数组，避免状态层二次拷贝。
        tree.boxStates.set(box.id, box);
      }
      if (decoded.lines.length !== tree.liveNodes.size) {
        throw invariantError("decode_invariant", "full_snapshot line entry count mismatch");
      }
      const seenLineIds = new Set();
      allocations += 1;
      for (const entry of decoded.lines) {
        if (seenLineIds.has(entry.id)) throw invariantError("decode_invariant", "duplicate line entry node id");
        seenLineIds.add(entry.id);
        const path = tree.idToPath.get(entry.id);
        if (path === undefined || !tree.liveNodes.has(path)) {
          throw invariantError("decode_invariant", "line entry references unknown node id " + entry.id);
        }
        tree.lastLineRevs.set(path, entry.rev);
        let lines = entry.lines;
        if (!Array.isArray(lines)) {
          lines = [];
          allocations += 1;
        }
        tree.lastLines.set(path, lines);
      }
      const ids = [];
      allocations += 1;
      for (const path of tree.liveNodes.keys()) {
        const id = tree.pathToId.get(path);
        if (id === undefined) throw invariantError("state_invariant", "live node missing id for " + path);
        ids.push(id);
      }
      if (ids.length > 1) ids.sort((a, b) => a - b);
      const nodes = [];
      allocations += 1;
      responseNodes = ids.length;
      allocations += responseNodes;
      for (const id of ids) {
        const key = tree.idToPath.get(id);
        const live = key === undefined ? undefined : tree.liveNodes.get(key);
        const path = live && typeof live.applyPath === "string" ? live.applyPath : key;
        const box = tree.boxStates.get(id);
        if (!box) throw invariantError("decode_invariant", "missing box state for live node id " + id);
        let lines = tree.lastLines.get(key);
        if (lines === undefined) {
          lines = [];
          allocations += 1;
        }
        nodes.push({
          path,
          rect: box.rect,
          content: box.content,
          lines,
        });
      }
      const response = { version: 0, engine: "typora-layout-rust", nodes };
      allocations += 1;
      addMaterializeMetrics(detail, 0, 0, 0, 0, allocations, responseNodes);
      return response;
    }

    // R3：Delta 只物化本帧 dirty（changed boxes/lines）与 removed 键，不再遍历全部 liveNodes；
    // 校验范围也收敛到 dirty 集，未变节点缺盒不再拖垮整帧（完整校验只在 Full 做）。
    if (activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps6) {
      const fastDelta = decodedToResponseDeltaDeckOps6(tree, decoded, detail);
      if (fastDelta !== null) return fastDelta;
    }
    const removed = [];
    allocations += 1;
    for (const id of decoded.removedIds || []) {
      tree.boxStates.delete(id);
      const key = removedKeyById ? removedKeyById.get(id) : undefined;
      if (key !== undefined) removed.push(key);
    }
    // dirty 直接按 NodeId 收集；排序后相邻去重，等价旧 Map<key,id> + sort。
    let dirtyIds = null;
    for (const box of decoded.boxes) {
      const key = tree.idToPath.get(box.id);
      if (key === undefined || !tree.liveNodes.has(key)) {
        throw invariantError("decode_invariant", "changed box references unknown node id " + box.id);
      }
      tree.boxStates.set(box.id, box);
      if (dirtyIds === null) {
        dirtyIds = [];
        allocations += 1;
      }
      dirtyIds.push(box.id);
    }
    for (const entry of decoded.lines) {
      const key = tree.idToPath.get(entry.id);
      if (key === undefined || !tree.liveNodes.has(key)) {
        throw invariantError("decode_invariant", "changed line entry references unknown node id " + entry.id);
      }
      const previousRev = tree.lastLineRevs.get(key);
      if (previousRev === undefined || entry.rev > previousRev) {
        tree.lastLineRevs.set(key, entry.rev);
        let lines = entry.lines;
        if (!Array.isArray(lines)) {
          lines = [];
          allocations += 1;
        }
        tree.lastLines.set(key, lines);
        if (dirtyIds === null) {
          dirtyIds = [];
          allocations += 1;
        }
        dirtyIds.push(entry.id);
      }
    }
    const nodes = [];
    allocations += 1;
    if (dirtyIds !== null) {
      if (dirtyIds.length > 1) dirtyIds.sort((a, b) => a - b);
      let previousId;
      let hasPrevious = false;
      for (const id of dirtyIds) {
        if (hasPrevious && id === previousId) continue;
        previousId = id;
        hasPrevious = true;
        const key = tree.idToPath.get(id);
        const live = key === undefined ? undefined : tree.liveNodes.get(key);
        const path = live && typeof live.applyPath === "string" ? live.applyPath : key;
        const box = tree.boxStates.get(id);
        if (!box) throw invariantError("decode_invariant", "missing box state for live node id " + id);
        let lines = tree.lastLines.get(key);
        if (lines === undefined) {
          lines = [];
          allocations += 1;
        }
        nodes.push({
          path,
          key,
          rect: box.rect,
          content: box.content,
          lines,
        });
        responseNodes += 1;
        allocations += 1;
      }
    }
    if (tree.removedKeyById === removedKeyById) tree.removedKeyById = null;
    const response = { version: 0, engine: "typora-layout-rust", delta: true, nodes, removed };
    allocations += 1;
    addMaterializeMetrics(detail, 0, 0, 0, 0, allocations, responseNodes);
    return response;
  }

  function decodedToResponseTimed(tree, decoded, detail) {
    const started = detail ? now() : 0;
    try {
      return decodedToResponse(tree, decoded, detail);
    } catch (error) {
      if (error && error.kind === "decode_invariant") {
        if (detail) detail.decodeErrors = (detail.decodeErrors || 0) + 1;
      }
      throw error;
    } finally {
      if (detail) detail.materializeMs = (detail.materializeMs || 0) + (now() - started);
    }
  }

  function layoutV2Core(request, detail) {
    markOpsPrepDeep(detail);
    const treeKey = String(request && request.tree != null && request.tree !== "" ? request.tree : "default");
    const tree = treeFor(treeKey);
    const viewport = normalizeViewport(request && request.viewport);
    reconcileFullLiveNodes(tree, Array.isArray(request && request.nodes) ? request.nodes : []);
    const result = sendV2("full",
      () => buildFullFrame(tree, viewport, detail),
      () => buildFullFrame(tree, viewport, detail),
      detail);
    const response = decodedToResponseTimed(tree, result.decoded, detail);
    commitFull(tree, result.built, viewport);
    return response;
  }

  function layoutV2(request, detail) {
    const previous = activeOpsPrepFlags;
    activeOpsPrepFlags = captureOpsPrepFrameFlags(detail);
    if (detail && activeOpsPrepFlags.deckOps2) detail.opsPrepDeckOps2 = true;
    if (detail && activeOpsPrepFlags.deckOps3) detail.opsPrepDeckOps3 = true;
    if (detail && activeOpsPrepFlags.deckOps4) detail.opsPrepDeckOps4 = true;
    if (detail && activeOpsPrepFlags.deckOps5) detail.opsPrepDeckOps5 = true;
    if (detail && activeOpsPrepFlags.deckOps6) detail.opsPrepDeckOps6 = true;
    if (detail && activeOpsPrepFlags.deckOps7) detail.opsPrepDeckOps7 = true;
    try {
      return layoutV2Core(request, detail);
    } finally {
      activeOpsPrepFlags = previous;
    }
  }

  // DeckOps8：layoutDeltaV2 内 1-upsert 纯文本事件 JS 内核路径快路径。
  // 仅当模板/预热可用且已有模板条目时启用；wire/op/stats/状态与通用 Delta 完全一致。
  function eventFastPathTemplateReady() {
    const scope = typeof globalThis !== "undefined" ? globalThis : null;
    if (scope !== null) {
      if (scope.__typoraDisableTemplateCache === true) return false;
      if (scope.__typoraDisablePrewarm === true) return false;
      if (scope.__typoraPrewarmWarmAdvances === false) return false;
      const stages = scope.__typoraPrewarmDisabledStages;
      if (stages != null) {
        if (Array.isArray(stages)) {
          for (let index = 0; index < stages.length; index += 1) {
            if (String(stages[index]).toUpperCase() === "P3") return false;
          }
        } else if (String(stages).toUpperCase().split(/[,\s]+/).includes("P3")) {
          return false;
        }
      }
    }
    return lastTemplateStats.entries > 0;
  }

  function buildEventDeltaFrame(tree, viewport, nodeId, textId, bytes, bundle, needUpsert, detail) {
    const started = detail ? now() : 0;
    const frameId = nextFrameId();
    const opCount = needUpsert ? 2 : 1;
    const w = acquireFrameWriter(tree, estimateFrameCapacity(tree, opCount), detail);
    const typedStyle = isTypedCompiledStyleEnabled();
    const deltaFlags = (globalThis.__typoraDisableTemplateCache === true ? FRAME_DISABLE_TEMPLATE : 0)
      | (typedStyle ? FRAME_TYPED_STYLE : 0);
    writeHeader(w, 1, deltaFlags, frameId, viewport, tree.key);
    w.varint(opCount);
    if (needUpsert) {
      w.u8(OP_UPSERT_TEXT);
      w.varint(textId);
      if (bytes instanceof Uint8Array) w.appendBytes(bytes);
      else encodeTextBundle(w, bundle);
    }
    if (w.fast && varintNumberValid(nodeId) && varintNumberValid(textId)) {
      w.reserve(11);
      const buf = w.buf;
      let pos = w.len;
      buf[pos++] = OP_SET_TEXT;
      pos = writeVarintRaw(buf, pos, nodeId);
      pos = writeVarintRaw(buf, pos, textId);
      w.len = pos;
    } else {
      w.u8(OP_SET_TEXT);
      w.varint(nodeId);
      w.varint(textId);
    }
    const bytesOut = finishFrameBytes(w, detail);
    tree.lastInputBytes = bytesOut.length;
    if (detail) detail.jsonEncodeMs = (detail.jsonEncodeMs || 0) + (now() - started);
    return { bytes: bytesOut, frameId };
  }

  // 生产请求的 chWidth 注入会为同内容样式生成新对象；引用不同但内容等价时仍可视为样式未变。
  function eventStyleObjectsEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    let aCount = 0;
    let bCount = 0;
    for (let index = 0; index < bKeys.length; index += 1) {
      if (b[bKeys[index]] !== undefined) bCount += 1;
    }
    for (let index = 0; index < aKeys.length; index += 1) {
      const key = aKeys[index];
      const value = a[key];
      if (value === undefined) continue;
      aCount += 1;
      if (!Object.prototype.hasOwnProperty.call(b, key) || b[key] !== value) return false;
    }
    return aCount === bCount;
  }

  function tryLayoutDeltaEventFastPath(tree, delta, viewport, detail) {
    const frameFlags = activeOpsPrepFlags;
    if (frameFlags === null || !frameFlags.eventFastPath || frameFlags.opsPrepDeep) return null;
    if (!frameFlags.deckOps2 || !frameFlags.deckOps3 || !frameFlags.deckOps5 || !frameFlags.deckOps6
      || !frameFlags.deckOps7 || !frameFlags.bundleEncodeReuse || !frameFlags.newTextBundleBuildCache) return null;
    if (delta.reset === true || tree.initialized !== true) return null;
    if (Array.isArray(delta.remove) && delta.remove.length > 0) return null;
    const upserts = delta.upsert;
    if (!Array.isArray(upserts) || upserts.length !== 1) return null;
    if (!sameViewport(tree.lastViewport, viewport)) return null;
    const node = upserts[0];
    if (!node || typeof node.path !== "string") return null;
    if (textRegistry === null || typeof textRegistry.internBundle !== "function") return null;
    const path = node.path;
    const oldNode = tree.liveNodes.get(path);
    if (oldNode === undefined) return null;
    const oldMeta = tree.meta.get(path);
    if (oldMeta === undefined || oldMeta === null) return null;
    const nodeId = tree.pathToId.get(path);
    if (nodeId === undefined) return null;
    const oldParentPath = oldNode.parent == null ? null : oldNode.parent;
    const newParentPath = node.parent == null ? null : node.parent;
    if (oldParentPath !== newParentPath) return null;
    const oldOrder = intOf(oldNode.orderIndex == null ? 0 : oldNode.orderIndex);
    const newOrder = intOf(node.orderIndex == null ? 0 : node.orderIndex);
    if (oldOrder !== newOrder) return null;
    if (oldMeta.styleSig === undefined) return null;
    const styleRef = styleInputRefOf(node.style);
    const styleRefReused = styleRef === oldMeta.styleRef;
    if (!styleRefReused && !eventStyleObjectsEqual(styleRef, oldMeta.styleRef)) return null;
    if (node.firstLine != null || oldMeta.extraFirstPresent) return null;
    if (String(node.tag == null ? "" : node.tag) !== oldMeta.extraTag) return null;
    if (intOf(node.colSpan == null ? 1 : node.colSpan) !== oldMeta.extraColSpan) return null;
    if (intOf(node.rowSpan == null ? 1 : node.rowSpan) !== oldMeta.extraRowSpan) return null;
    if ((node.transformContainingBlock === true ? 1 : 0) !== oldMeta.extraTcb) return null;
    const intrinsicRaw = node.intrinsic;
    if (Array.isArray(intrinsicRaw) && intrinsicRaw.length >= 2) {
      if (oldMeta.extraIntrinsic0 === null || oldMeta.extraIntrinsic1 === null) return null;
      if (!Object.is(f32KeyNumber(intrinsicRaw[0]), oldMeta.extraIntrinsic0)) return null;
      if (!Object.is(f32KeyNumber(intrinsicRaw[1]), oldMeta.extraIntrinsic1)) return null;
    } else if (oldMeta.extraIntrinsic0 !== null) {
      return null;
    }
    if (!eventFastPathTemplateReady()) return null;
    const oldBundle = oldMeta.bundleId != null ? tree.textById.get(oldMeta.bundleId) : undefined;
    if (oldBundle === undefined) return null;
    const defaultMetricsRev = currentMetricsRev();
    const metricsRev = textMetricsRevOf(node, defaultMetricsRev);
    const priorMetricsRev = oldMeta.textCacheRev !== undefined ? oldMeta.textCacheRev : tree.lastMetricsRev;
    if (priorMetricsRev === undefined || priorMetricsRev === null || metricsRev !== priorMetricsRev) return null;
    const inlineRaw = node.inline;
    let resolveInlinePath = null;
    if (Array.isArray(inlineRaw)) {
      for (let index = 0; index < inlineRaw.length; index += 1) {
        const entry = inlineRaw[index];
        if (entry && entry.type === "element") {
          resolveInlinePath = (inlinePath) => resolveInlineId(tree, inlinePath);
          break;
        }
      }
    }
    if (oldMeta.textCacheRev === metricsRev && oldMeta.textCacheEpoch === tree.nodeIdEpoch
      && (node.text === oldMeta.textCacheText || (node.text == null && oldMeta.textCacheText == null))
      && node.inline === oldMeta.textCacheInline
      && node.textMetrics === oldMeta.textCacheTextMetrics
      && node.fontMetrics === oldMeta.textCacheFontMetrics) return null;
    const newText = node.text == null ? "" : String(node.text);
    const oldText = oldBundle.text == null ? "" : String(oldBundle.text);
    let textFailText = false;
    let textProbe = null;
    if (newText !== oldText) {
      textFailText = true;
    } else {
      textProbe = detail ? {} : null;
      if (textSourceMatchesBundle(node, oldBundle, resolveInlinePath, defaultMetricsRev, textProbe)) return null;
    }
    if (!styleRefReused) {
      const resolvedStyleSig = styleSignature(styleRef, detail, "existing");
      if (resolvedStyleSig !== oldMeta.styleSig) return null;
    }
    const started = detail ? now() : 0;
    if (detail) {
      // 与 createDeltaOpsPrepState 同形初始化；缺省/预初始化 detail 均按键补零，保留已有累计值。
      detail.cloneEntries = detail.cloneEntries || 0;
      detail.metaOverlayWrites = detail.metaOverlayWrites || 0;
      detail.sentStylesAdded = detail.sentStylesAdded || 0;
      detail.sentTextsAdded = detail.sentTextsAdded || 0;
      detail.removeSetAllocations = detail.removeSetAllocations || 0;
      detail.removedMapAllocations = detail.removedMapAllocations || 0;
      detail.removalSorts = detail.removalSorts || 0;
      detail.newNodeSorts = detail.newNodeSorts || 0;
      detail.removeCount = (detail.removeCount || 0);
      detail.opsPrepStateMs = detail.opsPrepStateMs || 0;
      detail.topRemovalsCount = (detail.topRemovalsCount || 0);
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
      detail.opsPrepSplitMs = detail.opsPrepSplitMs || 0;
      detail.newNodesCount = (detail.newNodesCount || 0);
      detail.opsPrepNewLoopMs = detail.opsPrepNewLoopMs || 0;
      detail.textOpChecks = detail.textOpChecks || 0;
      detail.textOpAdded = detail.textOpAdded || 0;
      detail.opsPrepExistingLoopMs = detail.opsPrepExistingLoopMs || 0;
      detail.opsPrepCommitMs = detail.opsPrepCommitMs || 0;
      const baseline = tree.meta.size + tree.sentStyles.size + tree.sentTexts.size;
      detail.cloneEntriesBaseline = (detail.cloneEntriesBaseline || 0) + baseline;
      detail.removalSortsBaseline = (detail.removalSortsBaseline || 0) + 1;
      detail.newNodeSortsBaseline = (detail.newNodeSortsBaseline || 0) + 1;
      detail.upserts = (detail.upserts || 0) + 1;
      detail.oldEntriesCount = (detail.oldEntriesCount || 0) + 1;
      detail.opsPrepEventFastPath = true;
      detail.extraKeyChecks += 1;
      detail.extraKeyReuseHits += 1;
      if (styleRefReused) detail.styleSigReuseHits += 1;
      detail.textRefChecks = (detail.textRefChecks || 0) + 1;
      if (textFailText) {
        detail.textDeepChecks = (detail.textDeepChecks || 0) + 1;
        detail.textDeepFailText = (detail.textDeepFailText || 0) + 1;
      } else if (textProbe !== null) {
        for (const key of Object.keys(textProbe)) {
          detail[key] = (detail[key] || 0) + textProbe[key];
        }
      }
      detail.textCompareSkipped += 1;
    }
    tree.removedKeyById = null;
    syncEntryNodeId(node, nodeId);
    tree.liveNodes.set(path, node);
    const bundle = buildTextBundle(node, resolveInlinePath, defaultMetricsRev, detail, "existing");
    if (detail) {
      detail.textChanged += 1;
      detail.textBuilds += 1;
    }
    const interned = internExistingTextDeckOps7(tree, bundle, detail, null);
    const textId = interned.textId;
    const bundleKey = interned.bundleKey;
    const noopText = textId === oldMeta.bundleId;
    const needUpsert = !noopText && !tree.sentTexts.has(textId);
    if (detail) {
      detail.metaOverlayWrites = (detail.metaOverlayWrites || 0) + 1;
      if (!noopText) {
        detail.textOpChecks += 1;
        if (needUpsert) {
          detail.textOpAdded += 1;
          detail.sentTextsAdded += 1;
        }
        const opCount = needUpsert ? 2 : 1;
        detail.opsTotal = (detail.opsTotal || 0) + opCount;
        detail.opsPushCalls = (detail.opsPushCalls || 0) + opCount;
        detail.opsSetText = (detail.opsSetText || 0) + 1;
        if (needUpsert) detail.opsUpsertText = (detail.opsUpsertText || 0) + 1;
      }
    }
    const prepElapsed = detail ? (now() - started) : 0;
    if (detail) {
      detail.opsPrepMs = (detail.opsPrepMs || 0) + prepElapsed;
      detail.opsPrepExistingLoopMs += prepElapsed;
    }
    if (noopText) {
      const commitStarted = detail ? now() : 0;
      if (!Object.prototype.hasOwnProperty.call(oldMeta, "extraKey")) oldMeta.extraKey = undefined;
      if (!Object.prototype.hasOwnProperty.call(oldMeta, "extraIntrinsic")) oldMeta.extraIntrinsic = undefined;
      if (!Object.prototype.hasOwnProperty.call(oldMeta, "extraFirst")) oldMeta.extraFirst = undefined;
      oldMeta.styleRef = styleRef;
      oldMeta.bundleId = textId;
      oldMeta.bundleKey = bundleKey;
      oldMeta.textCacheEpoch = tree.nodeIdEpoch;
      oldMeta.textCacheRev = metricsRev;
      oldMeta.textCacheText = node.text;
      oldMeta.textCacheInline = node.inline;
      oldMeta.textCacheTextMetrics = node.textMetrics;
      oldMeta.textCacheFontMetrics = node.fontMetrics;
      tree.lastViewport = { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
      tree.initialized = true;
      tree.lastMetricsRev = defaultMetricsRev;
      if (detail) {
        detail.opsPrepCommitMs = (detail.opsPrepCommitMs || 0) + (now() - commitStarted);
        detail.prepCommitCalls = (detail.prepCommitCalls || 0) + 1;
        detail.prepCommitMetaEntries = (detail.prepCommitMetaEntries || 0) + 1;
        detail.prepCommitStyleEntries = (detail.prepCommitStyleEntries || 0);
        detail.prepCommitTextEntries = (detail.prepCommitTextEntries || 0);
      }
      return decodedToResponseTimed(tree, { status: 0, flags: 0, boxes: [], lines: [], removedIds: [] }, detail);
    }
    const built = buildEventDeltaFrame(tree, viewport, nodeId, textId, interned.bytes, bundle, needUpsert, detail);
    const result = sendV2Prepared(built, "delta", () => buildFullFrame(tree, viewport, detail), detail);
    const response = decodedToResponseTimed(tree, result.decoded, detail);
    if (result.frame === "retry") {
      commitFull(tree, result.built, viewport);
    } else {
      const commitStarted = detail ? now() : 0;
      if (!Object.prototype.hasOwnProperty.call(oldMeta, "extraKey")) oldMeta.extraKey = undefined;
      if (!Object.prototype.hasOwnProperty.call(oldMeta, "extraIntrinsic")) oldMeta.extraIntrinsic = undefined;
      if (!Object.prototype.hasOwnProperty.call(oldMeta, "extraFirst")) oldMeta.extraFirst = undefined;
      oldMeta.styleRef = styleRef;
      oldMeta.bundleId = textId;
      oldMeta.bundleKey = bundleKey;
      oldMeta.textCacheEpoch = tree.nodeIdEpoch;
      oldMeta.textCacheRev = metricsRev;
      oldMeta.textCacheText = node.text;
      oldMeta.textCacheInline = node.inline;
      oldMeta.textCacheTextMetrics = node.textMetrics;
      oldMeta.textCacheFontMetrics = node.fontMetrics;
      if (needUpsert) tree.sentTexts.add(textId);
      tree.lastViewport = { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
      tree.initialized = true;
      tree.lastMetricsRev = defaultMetricsRev;
      if (detail) {
        detail.opsPrepCommitMs = (detail.opsPrepCommitMs || 0) + (now() - commitStarted);
        detail.prepCommitCalls = (detail.prepCommitCalls || 0) + 1;
        detail.prepCommitMetaEntries = (detail.prepCommitMetaEntries || 0) + 1;
        detail.prepCommitStyleEntries = (detail.prepCommitStyleEntries || 0);
        detail.prepCommitTextEntries = (detail.prepCommitTextEntries || 0) + (needUpsert ? 1 : 0);
      }
    }
    return response;
  }

  // Gate B deck 切口3：opsPrep 簿记改为增量/按需分配，不再整表克隆 meta 与 sent 集合。
  // 成功提交时只把本帧新增/更新的键写回 tree；失败/Full 自愈不提交 overlay。
  function createDeltaOpsPrepState(tree, detail) {
    const baseline = tree.meta.size + tree.sentStyles.size + tree.sentTexts.size;
    let pendingStyles = null;
    let pendingTexts = null;
    let metaOverlay = null;
    let newMetaPaths = null;
    let newMetaValues = null;
    const deckOps5State = activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps5;
    const deckOps6Acc = activeOpsPrepFlags !== null ? activeOpsPrepFlags.deckOps6Acc : null;
    let removedKeyById = null;
    tree.removedKeyById = null;
    if (detail) {
      detail.cloneEntries = detail.cloneEntries || 0;
      detail.cloneEntriesBaseline = (detail.cloneEntriesBaseline || 0) + baseline;
      detail.metaOverlayWrites = detail.metaOverlayWrites || 0;
      detail.sentStylesAdded = detail.sentStylesAdded || 0;
      detail.sentTextsAdded = detail.sentTextsAdded || 0;
      detail.removeSetAllocations = detail.removeSetAllocations || 0;
      detail.removedMapAllocations = detail.removedMapAllocations || 0;
      detail.removalSorts = detail.removalSorts || 0;
      detail.removalSortsBaseline = (detail.removalSortsBaseline || 0) + 1;
      detail.newNodeSorts = detail.newNodeSorts || 0;
      detail.newNodeSortsBaseline = (detail.newNodeSortsBaseline || 0) + 1;
    }
    return {
      hasSentStyle(styleId) {
        return tree.sentStyles.has(styleId) || (pendingStyles !== null && pendingStyles.has(styleId));
      },
      addSentStyle(styleId) {
        if (pendingStyles === null) pendingStyles = new Set();
        pendingStyles.add(styleId);
        if (detail) detail.sentStylesAdded += 1;
      },
      hasSentText(textId) {
        return tree.sentTexts.has(textId) || (pendingTexts !== null && pendingTexts.has(textId));
      },
      addSentText(textId) {
        if (pendingTexts === null) pendingTexts = new Set();
        pendingTexts.add(textId);
        if (detail) detail.sentTextsAdded += 1;
      },
      readMeta(path) {
        if (metaOverlay !== null && metaOverlay.has(path)) return metaOverlay.get(path);
        return tree.meta.get(path);
      },
      deleteMeta(path) {
        if (metaOverlay !== null) metaOverlay.delete(path);
      },
      writeMeta(path, meta) {
        if (deckOps5State) {
          if (newMetaPaths === null) { newMetaPaths = []; newMetaValues = []; }
          newMetaPaths.push(path);
          newMetaValues.push(meta);
        } else {
          if (metaOverlay === null) metaOverlay = new Map();
          metaOverlay.set(path, meta);
        }
        if (detail) {
          if (deckOps6Acc !== null) deckOps6Acc[ACC_META_OVERLAY_WRITES] += 1;
          else detail.metaOverlayWrites += 1;
        }
      },
      writeExistingMeta(path, meta) {
        if (deckOps5State) {
          if (metaOverlay === null) metaOverlay = new Map();
          metaOverlay.set(path, meta);
        } else {
          if (metaOverlay === null) metaOverlay = new Map();
          metaOverlay.set(path, meta);
        }
        if (detail) {
          if (deckOps6Acc !== null) deckOps6Acc[ACC_META_OVERLAY_WRITES] += 1;
          else detail.metaOverlayWrites += 1;
        }
      },
      removedMap() {
        if (removedKeyById === null) {
          removedKeyById = new Map();
          tree.removedKeyById = removedKeyById;
          if (detail) detail.removedMapAllocations += 1;
        }
        return removedKeyById;
      },
      shouldBuildRemoveSet(rawRemove) {
        return rawRemove !== null && rawRemove.length > 1;
      },
      shouldSortRemovals(count) {
        return count > 1;
      },
      shouldSortNewNodes(count, monotonic) {
        return count > 1 && !monotonic;
      },
      commit() {
        const commitStarted = detail ? now() : 0;
        let commitMetaEntries = 0;
        let commitStyleEntries = 0;
        let commitTextEntries = 0;
        if (newMetaPaths !== null) {
          commitMetaEntries += newMetaPaths.length;
          for (let index = 0; index < newMetaPaths.length; index += 1) tree.meta.set(newMetaPaths[index], newMetaValues[index]);
        }
        if (metaOverlay !== null) {
          commitMetaEntries += metaOverlay.size;
          for (const [path, meta] of metaOverlay) tree.meta.set(path, meta);
        }
        if (pendingStyles !== null) {
          commitStyleEntries = pendingStyles.size;
          for (const styleId of pendingStyles) tree.sentStyles.add(styleId);
        }
        if (pendingTexts !== null) {
          commitTextEntries = pendingTexts.size;
          for (const textId of pendingTexts) tree.sentTexts.add(textId);
        }
        if (detail) {
          detail.opsPrepCommitMs = (detail.opsPrepCommitMs || 0) + (now() - commitStarted);
          detail.prepCommitCalls = (detail.prepCommitCalls || 0) + 1;
          detail.prepCommitMetaEntries = (detail.prepCommitMetaEntries || 0) + commitMetaEntries;
          detail.prepCommitStyleEntries = (detail.prepCommitStyleEntries || 0) + commitStyleEntries;
          detail.prepCommitTextEntries = (detail.prepCommitTextEntries || 0) + commitTextEntries;
        }
      },
    };
  }

  function layoutDeltaV2(delta, detail) {
    const previousOpsPrepFlags = activeOpsPrepFlags;
    activeOpsPrepFlags = captureOpsPrepFrameFlags(detail);
    let opsForFlush = null;
    if (detail && activeOpsPrepFlags.deckOps2) detail.opsPrepDeckOps2 = true;
    if (detail && activeOpsPrepFlags.deckOps3) detail.opsPrepDeckOps3 = true;
    if (detail && activeOpsPrepFlags.deckOps4) detail.opsPrepDeckOps4 = true;
    if (detail && activeOpsPrepFlags.deckOps5) detail.opsPrepDeckOps5 = true;
    if (detail && activeOpsPrepFlags.deckOps6) detail.opsPrepDeckOps6 = true;
    if (detail && activeOpsPrepFlags.deckOps7) detail.opsPrepDeckOps7 = true;
    try {
    markOpsPrepDeep(detail);
    const deep = opsPrepDeepActive(detail);
    const treeKey = String(delta && delta.tree != null ? delta.tree : "default");
    const tree = treeFor(treeKey);
    const viewport = normalizeViewport(delta && delta.viewport);

    if (delta.reset === true || !tree.initialized) {
      const explicitReset = delta.reset === true;
      if (explicitReset) {
        reconcileFullLiveNodes(tree, Array.isArray(delta.upsert) ? delta.upsert : []);
      } else {
        applyDeltaToLiveNodes(tree, delta);
        reconcileFullLiveNodes(tree, [...tree.liveNodes.values()]);
      }
      const result = sendV2("full",
        () => buildFullFrame(tree, viewport, detail),
        () => buildFullFrame(tree, viewport, detail),
        detail);
      const response = decodedToResponseTimed(tree, result.decoded, detail);
      commitFull(tree, result.built, viewport);
      return response;
    }

    if (!deep && activeOpsPrepFlags.eventFastPath) {
      const eventResponse = tryLayoutDeltaEventFastPath(tree, delta, viewport, detail);
      if (eventResponse !== null) return eventResponse;
    }

    const opsPrepStarted = detail ? now() : 0;
    const deckOps7SkipAcc = activeOpsPrepFlags.deckOps7
      && (!Array.isArray(delta.upsert) || delta.upsert.length < DECK_OPS7_ACC_MIN_UPSERTS);
    if (activeOpsPrepFlags.deckOps6AccEligible && detail !== null && !activeOpsPrepFlags.opsPrepDeep
      && !deckOps7SkipAcc
      && textRegistry !== null && typeof textRegistry.internBundle === "function") {
      activeOpsPrepFlags.deckOps6Acc = new Float64Array(32);
    }
    const deckOps6Acc = activeOpsPrepFlags.deckOps6Acc;
    const createStateStarted = deep ? now() : 0;
    const prep = createDeltaOpsPrepState(tree, detail);
    if (deep) detail.opsPrepCreateStateMs = (detail.opsPrepCreateStateMs || 0) + (now() - createStateStarted);
    const ops = [];
    if (detail && !deep && activeOpsPrepFlags.deckOps5) opsForFlush = ops;
    const pushOp = makeOpsPusher(ops, detail, deep);
    let needFull = false;

    if (!sameViewport(tree.lastViewport, viewport)) {
      pushOp({ op: OP_SET_VIEWPORT, viewport });
    }

    const removeStarted = deep ? now() : 0;
    const rawRemove = Array.isArray(delta.remove) ? delta.remove : null;
    if (detail) detail.removeCount = (detail.removeCount || 0) + (rawRemove !== null ? rawRemove.length : 0);
    const buildRemoveSet = prep.shouldBuildRemoveSet(rawRemove);
    const removePaths = buildRemoveSet ? new Set(rawRemove || []) : null;
    if (buildRemoveSet && detail) detail.removeSetAllocations = (detail.removeSetAllocations || 0) + 1;
    const removeList = removePaths !== null ? removePaths : (rawRemove !== null && rawRemove.length === 1 ? [rawRemove[0]] : null);
    const topRemovals = [];
    if (removeList !== null) {
      for (const path of removeList) {
        if (!tree.liveNodes.has(path)) continue;
        let ancestorRemoved = false;
        let cursor = tree.liveNodes.get(path) ? tree.liveNodes.get(path).parent : null;
        while (cursor != null) {
          const removedAncestor = removePaths !== null
            ? removePaths.has(cursor)
            : rawRemove[0] === cursor;
          if (removedAncestor && tree.liveNodes.has(cursor)) {
            ancestorRemoved = true;
            break;
          }
          const parentNode = tree.liveNodes.get(cursor);
          cursor = parentNode ? parentNode.parent : null;
        }
        if (!ancestorRemoved) topRemovals.push(path);
      }
    }
    if (prep.shouldSortRemovals(topRemovals.length)) {
      topRemovals.sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
      if (detail) detail.removalSorts = (detail.removalSorts || 0) + 1;
    }
    if (deckOps2Enabled()) {
      if (topRemovals.length > 0) {
        deleteTopRemovalsBatch(tree, topRemovals, pushOp, () => prep.removedMap());
      }
    } else {
      for (const path of topRemovals) {
        const id = tree.pathToId.get(path);
        if (id === undefined) continue;
        pushOp({ op: OP_REMOVE_SUBTREE, nodeId: id });
        deleteSubtreeState(tree, path, prep.removedMap());
      }
    }
    // 兜底：remove 列表里仍残留在 live 的路径（例如祖先不在 live）直接清理。
    if (removeList !== null) {
      for (const path of removeList) {
        if (tree.liveNodes.has(path)) deleteSubtreeState(tree, path, prep.removedMap());
      }
    }
    const stateEnd = detail ? now() : 0;
    if (deep) detail.opsPrepRemoveMs = (detail.opsPrepRemoveMs || 0) + (stateEnd - removeStarted);
    if (detail) {
      detail.opsPrepStateMs = (detail.opsPrepStateMs || 0) + (stateEnd - opsPrepStarted);
      detail.topRemovalsCount = (detail.topRemovalsCount || 0) + topRemovals.length;
    }
    let prepPhase = stateEnd;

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
    const useDeckOps2 = deckOps2Enabled();
    const useDeckOps3 = deckOps3Enabled();
    const splitScanStarted = deep ? now() : 0;
    const oldEntries = new Map();
    const oldUpserts = useDeckOps3 ? [] : null;
    const newNodes = [];
    if (useDeckOps2) {
      for (const node of upserts) {
        if (!node || typeof node.path !== "string") continue;
        const liveEntry = tree.liveNodes.get(node.path);
        if (liveEntry !== undefined && tree.meta.has(node.path)) {
          oldEntries.set(node.path, liveEntry);
          if (oldUpserts !== null) oldUpserts.push(node);
        } else {
          newNodes.push(node);
        }
      }
    } else {
      for (const node of upserts) {
        if (!node || typeof node.path !== "string") continue;
        if (tree.liveNodes.has(node.path) && tree.meta.has(node.path)) {
          oldEntries.set(node.path, tree.liveNodes.get(node.path));
          if (oldUpserts !== null) oldUpserts.push(node);
        } else {
          newNodes.push(node);
        }
      }
    }
    if (deep) detail.opsPrepSplitScanMs = (detail.opsPrepSplitScanMs || 0) + (now() - splitScanStarted);
    const allocateIdsStarted = deep ? now() : 0;
    let newNodesMonotonic = true;
    let newNodesMonotonicComputed = false;
    let newIds = null;
    if (useDeckOps2) {
      if (useDeckOps3) {
        // DeckOps3：分配新节点 NodeId 时顺带记录单调性/ID 列表与 liveNodes，省掉整轮二次查表。
        newIds = new Array(newNodes.length);
        let previousNewId = -1;
        let hasPreviousNewId = false;
        for (let index = 0; index < newNodes.length; index += 1) {
          const node = newNodes[index];
          let id;
          if (deckOps6Acc !== null) {
            id = tree.pathToId.get(node.path);
            if (id === undefined) {
              const next = tree.highWater + 1;
              if (next > MAX_NODE_ID) throw new Error("[typora-kernel-v2] NodeId exhausted");
              tree.highWater = next;
              tree.pathToId.set(node.path, next);
              tree.idToPath.set(next, node.path);
              id = next;
            }
            if (node.node && Number.isInteger(id)) node.node._nodeId = id;
          } else {
            id = allocateNodeId(tree, node.path, node);
          }
          newIds[index] = id;
          if (hasPreviousNewId && previousNewId > id) newNodesMonotonic = false;
          previousNewId = id;
          hasPreviousNewId = true;
          tree.liveNodes.set(node.path, node);
        }
        newNodesMonotonicComputed = true;
        const syncEntries = activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps5 ? oldUpserts : upserts;
        for (const node of syncEntries) {
          if (!node || typeof node.path !== "string") continue;
          if (syncEntries === upserts && !oldEntries.has(node.path)) continue;
          const id = tree.pathToId.get(node.path);
          if (id === undefined) allocateNodeId(tree, node.path, node);
          else syncEntryNodeId(node, id);
          tree.liveNodes.set(node.path, node);
        }
      } else {
        // 为新节点分配 NodeId（按请求顺序，保持兄弟 tie-break 一致）。
        for (const node of newNodes) allocateNodeId(tree, node.path, node);
        // 更新 liveNodes 到当前逻辑状态；父节点可能在同一批 upsert 中。
        for (const node of upserts) {
          if (!node || typeof node.path !== "string") continue;
          const id = tree.pathToId.get(node.path);
          if (id === undefined) allocateNodeId(tree, node.path, node);
          else syncEntryNodeId(node, id);
          tree.liveNodes.set(node.path, node);
        }
      }
      // 增量 overlay 在 newLoop 首次 writeMeta 前恒为 null，旧 deleteMeta 清理循环为空操作，置 true 时跳过。
    } else {
      // 为新节点分配 NodeId（按请求顺序，保持兄弟 tie-break 一致）。
      for (const node of newNodes) allocateNodeId(tree, node.path, node);
      // 更新 liveNodes 到当前逻辑状态；父节点可能在同一批 upsert 中。
      for (const node of upserts) {
        if (!node || typeof node.path !== "string") continue;
        if (!tree.pathToId.has(node.path)) allocateNodeId(tree, node.path, node);
        else syncEntryNodeId(node, tree.pathToId.get(node.path));
        tree.liveNodes.set(node.path, node);
      }
      // 伪节点/旧 path 清理：删除 upsert 中但 meta 缺失的旧残影（正常不会发生）。
      for (const path of oldEntries.keys()) prep.deleteMeta(path);
      for (const node of newNodes) prep.deleteMeta(node.path);
    }
    if (deep) detail.opsPrepAllocateIdsMs = (detail.opsPrepAllocateIdsMs || 0) + (now() - allocateIdsStarted);
    if (detail) {
      const splitEnd = now();
      detail.opsPrepSplitMs = (detail.opsPrepSplitMs || 0) + (splitEnd - prepPhase);
      detail.newNodesCount = (detail.newNodesCount || 0) + newNodes.length;
      detail.oldEntriesCount = (detail.oldEntriesCount || 0) + oldEntries.size;
      prepPhase = splitEnd;
    }

    const frameMetricsRev = useDeckOps3 ? currentMetricsRev() : undefined;
    const newLoopPhase = prepPhase;
    const newSortSetupStarted = deep ? now() : 0;
    const ensureStyleOp = deckOps6Acc !== null
      ? (styleId) => {
        deckOps6Acc[ACC_STYLE_OP_CHECKS] += 1;
        if (prep.hasSentStyle(styleId)) return;
        const style = tree.styleById.get(styleId);
        if (style === undefined) throw new Error("[typora-kernel-v2] missing style id " + styleId);
        pushOp({ op: OP_UPSERT_STYLE, styleId, style });
        prep.addSentStyle(styleId);
        deckOps6Acc[ACC_STYLE_OP_ADDED] += 1;
      }
      : (styleId) => {
        if (detail) detail.styleOpChecks = (detail.styleOpChecks || 0) + 1;
        if (prep.hasSentStyle(styleId)) return;
        const style = tree.styleById.get(styleId);
        if (style === undefined) throw new Error("[typora-kernel-v2] missing style id " + styleId);
        pushOp({ op: OP_UPSERT_STYLE, styleId, style });
        prep.addSentStyle(styleId);
        if (detail) detail.styleOpAdded = (detail.styleOpAdded || 0) + 1;
      };
    const ensureTextOp = deckOps6Acc !== null
      ? (textId, bytes = null) => {
        deckOps6Acc[ACC_TEXT_OP_CHECKS] += 1;
        if (prep.hasSentText(textId)) return;
        const bundle = tree.textById.get(textId);
        if (bundle === undefined) throw new Error("[typora-kernel-v2] missing text id " + textId);
        pushOp({ op: OP_UPSERT_TEXT, textId, bundle, bytes: bytes instanceof Uint8Array ? bytes : null });
        prep.addSentText(textId);
        deckOps6Acc[ACC_TEXT_OP_ADDED] += 1;
      }
      : (textId, bytes = null) => {
        if (detail) detail.textOpChecks = (detail.textOpChecks || 0) + 1;
        if (prep.hasSentText(textId)) return;
        const bundle = tree.textById.get(textId);
        if (bundle === undefined) throw new Error("[typora-kernel-v2] missing text id " + textId);
        pushOp({ op: OP_UPSERT_TEXT, textId, bundle, bytes: bytes instanceof Uint8Array ? bytes : null });
        prep.addSentText(textId);
        if (detail) detail.textOpAdded = (detail.textOpAdded || 0) + 1;
      };

    // 新节点：按已分配 NodeId 升序 InsertNode（父先于子；内核要求 id 单调 > high_water）。
    // allocateNodeId 按请求顺序分配，NodeId 通常已单调；仅检测到非单调才回退排序。
    if (!newNodesMonotonicComputed && newNodes.length > 1) {
      let previousId = tree.pathToId.get(newNodes[0].path);
      for (let index = 1; index < newNodes.length; index += 1) {
        const id = tree.pathToId.get(newNodes[index].path);
        if (previousId === undefined || id === undefined || previousId > id) {
          newNodesMonotonic = false;
          break;
        }
        previousId = id;
      }
    }
    let sortedNew = newNodes;
    if (prep.shouldSortNewNodes(newNodes.length, newNodesMonotonic)) {
      sortedNew = newNodes.slice().sort((a, b) => {
        const ia = tree.pathToId.get(a.path);
        const ib = tree.pathToId.get(b.path);
        if (ia !== undefined && ib !== undefined && ia !== ib) return ia - ib;
        const da = String(a.path).split("/").length;
        const db = String(b.path).split("/").length;
        return da - db;
      });
      if (detail) detail.newNodeSorts = (detail.newNodeSorts || 0) + 1;
    }
    if (deep) detail.opsPrepNewSortSetupMs = (detail.opsPrepNewSortSetupMs || 0) + (now() - newSortSetupStarted);
    let lastParentPath = null;
    let lastParentId = undefined;
    for (let newNodeIndex = 0; newNodeIndex < sortedNew.length; newNodeIndex += 1) {
      const node = sortedNew[newNodeIndex];
      let parentId;
      if (node.parent == null) {
        parentId = ROOT_SENTINEL;
      } else if (node.parent === lastParentPath) {
        parentId = lastParentId;
      } else {
        parentId = tree.pathToId.get(node.parent);
        lastParentPath = node.parent;
        lastParentId = parentId;
      }
      if (node.parent != null && parentId === undefined) {
        throw invariantError("state_invariant", "new node missing parent " + String(node.parent));
      }
      const knownId = useDeckOps3 && sortedNew === newNodes && newIds !== null ? newIds[newNodeIndex] : undefined;
      const prepareStarted = deep ? now() : 0;
      const prepared = prepareNodePayload(tree, node, detail, parentId, frameMetricsRev, knownId);
      if (deep) detail.opsPrepNewPrepareMs = (detail.opsPrepNewPrepareMs || 0) + (now() - prepareStarted);
      const preparedRecord = prepared.record;
      ensureStyleOp(preparedRecord.styleId);
      if (preparedRecord.firstLine) ensureStyleOp(preparedRecord.firstLine.styleId);
      ensureTextOp(preparedRecord.textId, prepared.bytes);
      pushOp({ op: OP_INSERT_NODE, record: preparedRecord });
      const metaWriteStarted = deep ? now() : 0;
      prep.writeMeta(node.path, prepared.meta);
      if (deep) {
        const elapsed = now() - metaWriteStarted;
        detail.opsPrepMetaWriteMs = (detail.opsPrepMetaWriteMs || 0) + elapsed;
        detail.opsPrepNewMetaWriteMs = (detail.opsPrepNewMetaWriteMs || 0) + elapsed;
      }
    }
    if (detail) {
      const newLoopEnd = now();
      detail.opsPrepNewLoopMs = (detail.opsPrepNewLoopMs || 0) + (newLoopEnd - newLoopPhase);
      prepPhase = newLoopEnd;
    }

    // 既有节点：移动/样式/文本/附加字段差异。
    const existingLoopPhase = prepPhase;
    const resolveInlinePath = (path) => resolveInlineId(tree, path);
    const existingUpserts = oldUpserts !== null ? oldUpserts : upserts;
    const deckOps6ExistingTextCache = detail !== null && !deep && activeOpsPrepFlags.deckOps6
      && activeOpsPrepFlags.deckOps2 && activeOpsPrepFlags.deckOps3 && activeOpsPrepFlags.newTextBundleBuildCache;
    for (const node of existingUpserts) {
      if (!node || typeof node.path !== "string") continue;
      const oldNode = oldEntries.get(node.path);
      if (oldNode === undefined) continue;
      const oldMeta = prep.readMeta(node.path);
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
          pushOp({ op: OP_MOVE_NODE, nodeId: tree.pathToId.get(node.path), parentId, order: newOrder });
        }
      }
      const styleRef = styleInputRefOf(node.style);
      let newStyleSig;
      if (oldMeta.styleRef === styleRef && oldMeta.styleSig !== undefined) {
        newStyleSig = oldMeta.styleSig;
        if (detail) detail.styleSigReuseHits = (detail.styleSigReuseHits || 0) + 1;
      } else {
        newStyleSig = styleRef ? styleSignature(styleRef, detail, "existing") : EMPTY_STYLE_SIGNATURE;
      }
      let styleId = oldMeta.styleId;
      if (newStyleSig !== oldMeta.styleSig) {
        styleId = getOrCreateStyleId(tree, node.style || {}, newStyleSig, detail);
        if (styleId !== oldMeta.styleId) {
          ensureStyleOp(styleId);
          pushOp({ op: OP_SET_STYLE, nodeId: tree.pathToId.get(node.path), styleId });
        }
      }
      const defaultMetricsRev = frameMetricsRev !== undefined ? frameMetricsRev : currentMetricsRev();
      const metricsRev = textMetricsRevOf(node, defaultMetricsRev);
      const oldBundle = oldMeta.bundleId != null ? tree.textById.get(oldMeta.bundleId) : undefined;
      let bundle = null;
      let bundleUnchanged = false;
      if (oldBundle) {
        // Gate B deck 切口1：先命中按节点缓存的引用与轻量键；未命中时才按规范化字段对旧 bundle
        // 做轻量等价校验。任一命中都复用旧 bundleId/bundleKey，跳过 buildTextBundle 分配与
        // 递归深比较；未命中才走 build + registry canonical key。
        if (cachedTextSourceMatches(oldMeta, node, metricsRev, tree.nodeIdEpoch, detail)) {
          bundleUnchanged = true;
          if (detail) detail.textRefHits = (detail.textRefHits || 0) + 1;
        } else if (textSourceMatchesBundle(node, oldBundle, resolveInlinePath, defaultMetricsRev, detail)) {
          bundleUnchanged = true;
          if (detail) detail.textCompareHits = (detail.textCompareHits || 0) + 1;
        }
        if (detail) detail.textCompareSkipped = (detail.textCompareSkipped || 0) + 1;
      }
      let existingTextCacheEntry = null;
      if (!bundleUnchanged) {
        if (deckOps6ExistingTextCache) {
          const existingTextCacheKey = newTextBuildCacheHash(node, defaultMetricsRev);
          if (existingTextCacheKey !== null) {
            existingTextCacheEntry = lookupNewTextBuildCache(newTextBuildCache, existingTextCacheKey, node, defaultMetricsRev, true);
          }
        }
        if (existingTextCacheEntry !== null) {
          bundle = existingTextCacheEntry.bundle;
          if (detail) {
            detail.existingTextBuildCalls = (detail.existingTextBuildCalls || 0) + 1;
            detail.textInlineEntriesBuilt = (detail.textInlineEntriesBuilt || 0) + (Array.isArray(node && node.inline) ? node.inline.length : 0);
          }
        } else {
          bundle = buildTextBundle(node, resolveInlinePath, defaultMetricsRev, detail, "existing");
        }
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
        // JSON string key (avoiding an unconditional JSON.stringify per upsert).
        if (!bundleUnchanged) {
          let interned = null;
          if (existingTextCacheEntry !== null && registryFastTouch && existingTextCacheEntry.cachedResult !== null
            && existingTextCacheEntry.textId > 0 && activeOpsPrepFlags.bundleEncodeReuse) {
            const cachedResult = existingTextCacheEntry.cachedResult;
            const cachedBytes = cachedResult.bytes;
            const cachedKey = cachedResult.bundleKey;
            if (cachedBytes instanceof Uint8Array && typeof cachedKey === "string"
              && textRegistry.touchBundleByIdAtEpoch(existingTextCacheEntry.textId, existingTextCacheEntry.bundleEpoch)) {
              const cachedId = existingTextCacheEntry.textId;
              if (useDeckOps2) {
                tree.textById.set(cachedId, bundle);
              } else {
                tree.texts.set(cachedKey, cachedId);
                tree.textById.set(cachedId, bundle);
              }
              if (detail) {
                detail.internCalls = (detail.internCalls || 0) + 1;
                detail.internTotalBytes = (detail.internTotalBytes || 0) + cachedBytes.byteLength;
                detail.internKeyChars = (detail.internKeyChars || 0) + cachedKey.length;
              }
              interned = cachedResult;
            }
          }
          if (interned === null && !deep && activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps7
            && activeOpsPrepFlags.deckOps2 && activeOpsPrepFlags.deckOps3
            && activeOpsPrepFlags.bundleEncodeReuse && typeof textRegistry.internBundle === "function") {
            interned = internExistingTextDeckOps7(tree, bundle, detail, deckOps6Acc);
          }
          if (interned === null) interned = getOrCreateTextId(tree, bundle, detail, "existing");
          bundleKey = interned.bundleKey;
          if (interned.textId !== oldMeta.bundleId) {
            textId = interned.textId;
            ensureTextOp(textId, interned.bytes);
            pushOp({ op: OP_SET_TEXT, nodeId: tree.pathToId.get(node.path), textId });
          }
        }
      } else if (!bundleUnchanged) {
        const bundleStringKey = JSON.stringify(bundle);
        bundleKey = bundleStringKey;
        if (bundleStringKey !== oldMeta.bundleKey) {
          const interned = getOrCreateTextId(tree, bundle, detail, "existing");
          bundleKey = interned.bundleKey;
          if (interned.textId !== oldMeta.bundleId) {
            textId = interned.textId;
            ensureTextOp(textId, interned.bytes);
            pushOp({ op: OP_SET_TEXT, nodeId: tree.pathToId.get(node.path), textId });
          }
        }
      }
      const metaBuildStarted = deep ? now() : 0;
      const nextMeta = {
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
      };
      if (deep) {
        const elapsed = now() - metaBuildStarted;
        detail.opsPrepMetaBuildMs = (detail.opsPrepMetaBuildMs || 0) + elapsed;
        detail.opsPrepExistingMetaBuildMs = (detail.opsPrepExistingMetaBuildMs || 0) + elapsed;
      }
      const metaWriteStarted = deep ? now() : 0;
      if (prep.writeExistingMeta) prep.writeExistingMeta(node.path, nextMeta);
      else prep.writeMeta(node.path, nextMeta);
      if (deep) {
        const elapsed = now() - metaWriteStarted;
        detail.opsPrepMetaWriteMs = (detail.opsPrepMetaWriteMs || 0) + elapsed;
        detail.opsPrepExistingMetaWriteMs = (detail.opsPrepExistingMetaWriteMs || 0) + elapsed;
      }
    }
    if (detail) {
      const existingEnd = now();
      detail.opsPrepExistingLoopMs = (detail.opsPrepExistingLoopMs || 0) + (existingEnd - existingLoopPhase);
      detail.opsPrepMs = (detail.opsPrepMs || 0) + (existingEnd - opsPrepStarted);
      prepPhase = existingEnd;
    }
    if (needFull) {
      const result = sendV2("full",
        () => buildFullFrame(tree, viewport, detail),
        () => buildFullFrame(tree, viewport, detail),
        detail);
      const response = decodedToResponseTimed(tree, result.decoded, detail);
      commitFull(tree, result.built, viewport);
      return response;
    }

    // 本帧只有 paint/no-op 变化（例如 class 切换后 CompiledStyle 未变）：
    // 不调用 kernel_step，clean/空 op 帧严格 0 内核调用。
    if (ops.length === 0) {
      prep.commit();
      tree.lastViewport = { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
      tree.initialized = true;
      if (frameMetricsRev !== undefined && activeOpsPrepFlags !== null && activeOpsPrepFlags.eventFastPath) tree.lastMetricsRev = frameMetricsRev;
      return decodedToResponseTimed(tree, { status: 0, flags: 0, boxes: [], lines: [], removedIds: [] }, detail);
    }

    // 编码 Delta 帧。
    const buildDelta = () => {
      const started = detail ? now() : 0;
      const frameId = nextFrameId();
      const w = acquireFrameWriter(tree, estimateFrameCapacity(tree, ops.length), detail);
      const typedStyle = isTypedCompiledStyleEnabled();
      const deltaFlags = (globalThis.__typoraDisableTemplateCache === true ? FRAME_DISABLE_TEMPLATE : 0)
        | (typedStyle ? FRAME_TYPED_STYLE : 0);
      writeHeader(w, 1, deltaFlags, frameId, viewport, tree.key);
      w.varint(ops.length);
      for (const op of ops) {
        if (w.fast && writeFastDeltaOp(w, op)) continue;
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
          encodeStyleRecord(w, op.style, typedStyle, detail);
        } else if (op.op === OP_UPSERT_TEXT) {
          w.varint(op.textId);
          if (op.bytes) w.appendBytes(op.bytes);
          else encodeTextBundle(w, op.bundle);
        } else {
          throw new Error("[typora-kernel-v2] unsupported delta op " + op.op);
        }
      }
      const bytes = finishFrameBytes(w, detail);
      tree.lastInputBytes = bytes.length;
      if (detail) detail.jsonEncodeMs = (detail.jsonEncodeMs || 0) + (now() - started);
      return { bytes, frameId };
    };

    const result = sendV2("delta", buildDelta,
      () => buildFullFrame(tree, viewport, detail),
      detail);
    const response = decodedToResponseTimed(tree, result.decoded, detail);
    if (result.frame === "retry") {
      commitFull(tree, result.built, viewport);
    } else {
      prep.commit();
      tree.lastViewport = { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
      tree.initialized = true;
      if (frameMetricsRev !== undefined && activeOpsPrepFlags !== null && activeOpsPrepFlags.eventFastPath) tree.lastMetricsRev = frameMetricsRev;
    }
    return response;
    } finally {
      if (opsForFlush !== null && activeOpsPrepFlags !== null && activeOpsPrepFlags.deckOps5) flushDeltaOpsCounters(opsForFlush, detail);
      const deckOps6AccForFlush = activeOpsPrepFlags !== null ? activeOpsPrepFlags.deckOps6Acc : null;
      if (deckOps6AccForFlush !== null) flushDeckOps6Acc(deckOps6AccForFlush, detail);
      activeOpsPrepFlags = previousOpsPrepFlags;
    }
  }

  function layout(request, detail) {
    if (typeof api.kernel_step !== "function") {
      throw new Error("[typora-kernel-v2] kernel_step unavailable");
    }
    try {
      return layoutV2(request, detail);
    } catch (error) {
      if (error && error.needsFullRebuild === true) throw error;
      if (detail) detail.fallbackCount = (detail.fallbackCount || 0) + 1;
      logStepFailure(error);
      throw error;
    }
  }

  function layoutDeltaImpl(delta, detail) {
    if (typeof api.kernel_step !== "function") {
      throw new Error("[typora-kernel-v2] kernel_step unavailable");
    }
    try {
      return layoutDeltaV2(delta, detail);
    } catch (error) {
      if (error && error.needsFullRebuild === true) throw error;
      if (detail) detail.fallbackCount = (detail.fallbackCount || 0) + 1;
      logStepFailure(error);
      throw error;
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
    layoutDelta: typeof api.kernel_step === "function" ? layoutDeltaImpl : null,
    kernelV2Available: typeof api.kernel_step === "function",
    warmTemplateFrame,
    resetWarmTree,
    getTemplateStats,
  };
}

export default createWasmKernel;
