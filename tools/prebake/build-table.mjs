// 纯同步建表器：CLI 与单测共用，直接 import 运行时原函数现算并全量自校，绝不复制粘贴算法。
import zlib from "node:zlib";
import {
  PREBAKE_SCHEMA_VERSION, computeRulesDigest, fontSigVersionToken, fontStylePrefixOf, hashStyle64,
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
      entry: {
        h1: h.h1 >>> 0,
        h2: h.h2 >>> 0,
        keyCount: h.keyCount,
        lenSum: h.lenSum,
        styleKey,
        fontKey,
        fontStylePrefix: fontStylePrefixOf(fontKey, styleKey),
      },
    });
  }

  // 同 (h1,h2) 不同内容歧义组整组剔除
  const byPair = new Map();
  for (const rec of byContent.values()) {
    const pk = rec.entry.h1 + ":" + rec.entry.h2;
    let list = byPair.get(pk);
    if (!list) { list = []; byPair.set(pk, list); }
    list.push(rec);
  }
  let droppedAmbiguous = 0;
  const kept = [];
  for (const list of byPair.values()) {
    if (list.length > 1) {
      const distinct = new Set(list.map((r) => r.entry.styleKey + "\u0002" + r.entry.fontKey));
      if (distinct.size > 1) { droppedAmbiguous += list.length; continue; }
    }
    kept.push(list[0]);
  }

  // 烘焙期全量往返自校验：每条必须用原函数重算逐字一致，否则硬失败
  for (const rec of kept) {
    const e = rec.entry;
    const h = hashStyle64(rec.cssStyle);
    if ((h.h1 >>> 0) !== e.h1 || (h.h2 >>> 0) !== e.h2 || h.keyCount !== e.keyCount || h.lenSum !== e.lenSum) {
      throw new Error("[prebake] hash self-check failed");
    }
    if (styleCompactKeyOf(rec.cssStyle) !== e.styleKey) throw new Error("[prebake] styleKey self-check failed");
    if (fontSignatureOf(rec.cssStyle).key !== e.fontKey) throw new Error("[prebake] fontKey self-check failed");
    if (fontStylePrefixOf(e.fontKey, e.styleKey) !== e.fontStylePrefix) throw new Error("[prebake] fontStylePrefix self-check failed");
  }
  kept.sort((a, b) => a.entry.styleKey < b.entry.styleKey ? -1 : (a.entry.styleKey > b.entry.styleKey ? 1 : 0));

  const header = {
    schemaVersion: PREBAKE_SCHEMA_VERSION,
    engineHash,
    rulesDigest: computeRulesDigest(compiledRules),
    baselineOff: globalThis.__typoraDisableFlexBaselineAlign === true,
    fontSig: fontSigVersionToken(),
    metricsRev: Number(metricsRev) || 0,
    partition: {
      viewportBits: String(viewportBits),
      parentFontPx: Number(parentFontPx) || 0,
      rootFontPx: Number(rootFontPx) || 16,
    },
  };
  const table = { header, entries: kept.map((r) => r.entry) };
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
      droppedAmbiguous,
      selfCheckFailures: 0,
    },
  };
}
