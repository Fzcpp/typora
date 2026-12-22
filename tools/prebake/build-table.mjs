// 纯同步建表器（v2 紧凑字符串表）：CLI 与单测共用，直接 import 运行时原函数现算并全量自校。
import zlib from "node:zlib";
import {
  PREBAKE_SCHEMA_VERSION, computeRulesDigest, fontSigVersionToken, fontStylePrefixOf, hashStyle64, decodePrebakeRow,
} from "../../src/layout/prebake-table.js";
import { styleCompactKeyOf } from "../../src/layout/text-registry.js";
import { cssStyleOf } from "../../src/page/css.js";
import { fontSignatureOf } from "../../src/text/font-signature.js";

export function buildPrebakeTable({
  candidates = [],
  compiledRules = [],
  engineHash = "",
  metricsRev = 0,
  viewportBits = "",
  parentFontPx = 0,
  rootFontPx = 16,
  budgetGzip = 2 * 1024 * 1024,
  minEntries = 0,
  prepareStyle = cssStyleOf,
} = {}) {
  const byContent = new Map();
  for (const raw of candidates) {
    let cssStyle = null;
    try { cssStyle = prepareStyle(raw || {}) || {}; } catch { continue; }
    let styleKey = "";
    try { styleKey = styleCompactKeyOf(cssStyle); } catch { continue; }
    if (!styleKey) continue;
    const fontKey = fontSignatureOf(cssStyle).key;
    const contentId = styleKey + "\u0002" + fontKey;
    if (byContent.has(contentId)) continue;
    const h = hashStyle64(cssStyle);
    byContent.set(contentId, {
      cssStyle,
      styleKey,
      fontKey,
      h1: h.h1 >>> 0,
      h2: h.h2 >>> 0,
      keyCount: h.keyCount,
      lenSum: h.lenSum,
    });
  }

  // 同 (h1,h2) 不同内容歧义组整组剔除
  const byPair = new Map();
  for (const rec of byContent.values()) {
    const pk = rec.h1 + ":" + rec.h2;
    let list = byPair.get(pk);
    if (!list) { list = []; byPair.set(pk, list); }
    list.push(rec);
  }
  let droppedAmbiguous = 0;
  const kept = [];
  for (const list of byPair.values()) {
    if (list.length > 1) {
      const distinct = new Set(list.map((r) => r.styleKey + "\u0002" + r.fontKey));
      if (distinct.size > 1) { droppedAmbiguous += list.length; continue; }
    }
    kept.push(list[0]);
  }

  // v2 外置字符串表：fontKey / styleKey 全表去重各存一份，行只存整数索引与哈希字段
  const fontKeys = [...new Set(kept.map((r) => r.fontKey))].sort();
  const styleKeys = [...new Set(kept.map((r) => r.styleKey))].sort();
  const fontIdxOf = new Map(fontKeys.map((k, i) => [k, i]));
  const styleIdxOf = new Map(styleKeys.map((k, i) => [k, i]));
  kept.sort((a, b) => (a.styleKey < b.styleKey ? -1 : a.styleKey > b.styleKey ? 1 : (a.fontKey < b.fontKey ? -1 : a.fontKey > b.fontKey ? 1 : 0)));
  const rows = kept.map((rec) => [
    rec.h1 >>> 0, rec.h2 >>> 0, rec.keyCount, rec.lenSum, fontIdxOf.get(rec.fontKey), styleIdxOf.get(rec.styleKey),
  ]);

  const header = {
    schemaVersion: PREBAKE_SCHEMA_VERSION,
    engineHash,
    rulesDigest: computeRulesDigest(compiledRules),
    baselineOff: globalThis.__typoraDisableFlexBaselineAlign === true,
    fontSig: fontSigVersionToken(),
    metricsRev: Number(metricsRev) || 0,
    partition: {
      viewportBits: String(viewportBits),
      parentFontPx: Number.isFinite(Number(parentFontPx)) ? Number(parentFontPx) : 0,
      rootFontPx: Number.isFinite(Number(rootFontPx)) ? Number(rootFontPx) : 16,
    },
  };
  const table = { header, fontKeys, styleKeys, entries: rows };

  // 烘焙期全量往返自校验：用 v2 解码器解回每行，必须与 origin 原函数结果逐字一致
  for (let i = 0; i < kept.length; i += 1) {
    const rec = kept[i];
    const dec = decodePrebakeRow(table, rows[i]);
    if (!dec) throw new Error("[prebake] v2 row decode failed at " + i);
    const h = hashStyle64(rec.cssStyle);
    if ((h.h1 >>> 0) !== dec.h1 || (h.h2 >>> 0) !== dec.h2 || h.keyCount !== dec.keyCount || h.lenSum !== dec.lenSum) {
      throw new Error("[prebake] hash self-check failed");
    }
    if (styleCompactKeyOf(rec.cssStyle) !== dec.styleKey) throw new Error("[prebake] styleKey self-check failed");
    if (fontSignatureOf(rec.cssStyle).key !== dec.fontKey) throw new Error("[prebake] fontKey self-check failed");
    if (fontStylePrefixOf(dec.fontKey, dec.styleKey) !== dec.fontStylePrefix) throw new Error("[prebake] fontStylePrefix self-check failed");
  }

  const rawJson = JSON.stringify(table);
  const rawBytes = Buffer.byteLength(rawJson);
  const gzipBytes = zlib.gzipSync(Buffer.from(rawJson, "utf8"), { level: 9 }).length;
  const brotliBytes = zlib.brotliCompressSync(Buffer.from(rawJson, "utf8")).length;
  if (gzipBytes > budgetGzip) throw new Error("[prebake] gzip budget exceeded: " + gzipBytes + " > " + budgetGzip);
  if (table.entries.length < minEntries) throw new Error("[prebake] entries below minimum: " + table.entries.length);

  return {
    table,
    rawJson,
    rawBytes,
    gzipBytes,
    brotliBytes,
    entries: table.entries.length,
    stats: {
      candidates: candidates.length,
      uniqueContents: byContent.size,
      uniqueFontKeys: fontKeys.length,
      uniqueStyleKeys: styleKeys.length,
      droppedAmbiguous,
      selfCheckFailures: 0,
    },
  };
}
