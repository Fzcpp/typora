#!/usr/bin/env node
/**
 * B17 路径枚举 → warm-manifest（schema: b17-warm-manifest-v1）生产者。
 * 用法：node tools/emit-warm-manifest.mjs [--game clash-royale] [--site out/performance-fixtures/site] [--out tools/warm-manifests/clash-royale.json] [--viewport 390x844]
 * 离线/CI 生成；预热器运行时只读 manifest、不重放点击。脚本只读遍历 __typora.root + 与 B17 相同的点击。
 */
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = { game: 'clash-royale', site: 'out/performance-fixtures/site', out: 'tools/warm-manifests/clash-royale.json', viewport: '390x844', seed: 1592594996 };
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i];
  if (a === '--game') args.game = process.argv[++i];
  else if (a === '--site') args.site = process.argv[++i];
  else if (a === '--out') args.out = process.argv[++i];
  else if (a === '--viewport') args.viewport = process.argv[++i];
  else if (a === '--seed') args.seed = Number(process.argv[++i]) || args.seed;
}
const site = path.resolve(root, args.site);
const outFile = path.resolve(root, args.out);
const game = args.game;
const [width, height] = args.viewport.split('x').map((n) => Number(n));
if (!(width > 0 && height > 0)) { console.error('bad --viewport'); process.exit(2); }
const pagePath = path.join(site, 'typora', game, 'index.html');
if (!existsSync(pagePath)) { console.error('[warm-manifest] missing built page: ' + pagePath + ' (run node tools/prepare-performance.mjs battle)'); process.exit(2); }
const requireFromRoot = createRequire(path.join(root, 'package.json'));
const { chromium } = requireFromRoot('playwright');
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.glb': 'model/gltf-binary', '.mp3': 'audio/mpeg' };
const server = createServer((request, response) => {
  let url = decodeURIComponent(String(request.url || '/').split('?')[0]);
  if (url.endsWith('/')) url += 'index.html';
  const file = path.join(site, url);
  if (!file.startsWith(site + path.sep) || !existsSync(file) || statSync(file).isDirectory()) { response.statusCode = 404; response.end('not found'); return; }
  response.setHeader('content-type', mime[path.extname(file)] || 'application/octet-stream');
  response.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
const pageErrors = [];
page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
await page.addInitScript(({ s }) => {
  let state = s >>> 0;
  Math.random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 0x100000000; };
  try { Object.defineProperty(globalThis, '__typoraDisablePrewarm', { value: true, configurable: true, writable: true }); } catch { globalThis.__typoraDisablePrewarm = true; }
}, { s: args.seed });

const docExpr = "((globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.window && globalThis.__typora.dom.window.document) || document)";
const waitVisible = async (selector, timeout = 20000) => {
  await page.waitForFunction(({ sel, expr }) => { const d = eval(expr); const el = d.querySelector(sel); return !!el && !el.hidden; }, { sel: selector, expr: docExpr }, { timeout });
};
const waitHidden = async (selector, timeout = 10000) => {
  await page.waitForFunction(({ sel, expr }) => { const d = eval(expr); const el = d.querySelector(sel); return !el || el.hidden; }, { sel: selector, expr: docExpr }, { timeout });
};
const clickSel = async (selector) => {
  const ok = await page.evaluate(({ sel, expr }) => { const d = eval(expr); const el = d.querySelector(sel); if (!el) return false; el.dispatchEvent({ type: 'click', bubbles: true }); return true; }, { sel: selector, expr: docExpr });
  if (!ok) throw new Error('click target missing: ' + selector);
};

await page.goto('http://127.0.0.1:' + server.address().port + '/typora/' + game + '/index.html', { waitUntil: 'load' });
await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 60000 });
await waitVisible('#screen-title', 120000);
await page.waitForTimeout(400);

const STYLE_KEYS = [
  'display', 'visibility', 'whiteSpace',
  // B18 Step2c C4：模板布局与文本形需要与 live compactStyle 同源的全部布局键（paint 键继续保留给 P2）。
  'position', 'boxSizing', 'overflow', 'opacity', 'zIndex',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight',
  'top', 'right', 'bottom', 'left', 'transform',
  'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing',
  'fontVariantNumeric', 'fontFeatureSettings', 'fontKerning', 'textTransform',
  'textAlign', 'whiteSpace', 'verticalAlign', 'textIndent', 'direction',
  'containerType', 'containerName', 'aspectRatio', 'webkitLineClamp',
  'float', 'clear', 'flexDirection', 'flexWrap', 'justifyContent', 'alignContent', 'alignItems', 'alignSelf', 'justifySelf',
  'flexGrow', 'flexShrink', 'flexBasis', 'order',
  'gridTemplateColumns', 'gridTemplateRows', 'gridColumnStart', 'gridColumnEnd', 'gridAutoRows', 'gridAutoColumns',
  'gridTemplateAreas', 'gridArea', 'gridAutoFlow', 'justifyItems', 'gridRowStart', 'gridRowEnd',
  'rowGap', 'columnGap', 'gap', 'columnCount', 'columnWidth', 'columns', 'columnFill',
  'borderCollapse', 'borderSpacing', 'tableLayout', 'captionSide',
  'color', 'backgroundColor', 'backgroundImage', 'backgroundClip', 'background',
  'WebkitTextFillColor', 'webkitTextFillColor', 'textFillColor',
  'WebkitTextStrokeWidth', 'webkitTextStrokeWidth', 'WebkitTextStrokeColor', 'webkitTextStrokeColor', 'textStroke',
  'textShadow', 'textDecorationLine', 'textDecorationColor', 'textDecorationThickness', 'textUnderlineOffset'
];

const capturedStates = [];
const manifest = {
  schema: 'b17-warm-manifest-v1', game, generatedAt: new Date().toISOString(), seed: args.seed,
  viewports: [[width, height]],
  paths: [{ id: 'main', steps: ['title-loaded', 'open-help', 'open-settings', 'open-deck', 'enter-battle', 'battle-pause', 'battle-sample'] }],
  styles: {}, states: [],
  charsets: { digits: '0-9', symbols: [], cjk: [], latin: [] },
  formats: ['m:ss', '×N', 'N/M', 'N.N', '+N', 'N%', '0-10'],
  dynamicStyles: [], assets: { icons: [], images: [], backgrounds: [] },
  programs: ['rect', 'backdrop', 'glyph', 'glyph-sdf'],
};
const allDynamic = new Set(); const allSymbols = new Set([':', '×', '/', '%', '+', '·', '♛', '←', '!']); const allCjk = new Set(); const allLatin = new Set(); const allAssets = new Set();
const globalStyleByJson = new Map(); let globalStyleSeq = 0;

const timerRange = (fromSec, toSec) => {
  const out = [];
  for (let s = fromSec; s >= toSec; s -= 1) {
    out.push(String(Math.floor(s / 60)) + ':' + String(s % 60).padStart(2, '0'));
  }
  return out;
};
// A1-78 开局档（A1 gate 冻结保留前 78 条，顺序与清单不变）：
// 准备 1 + 对战结束 1 + 常规时间 3:00..1:45 76 = 78 变体；A0 20 变体保留。
const BATTLE_CLOCK_OPENING_REGULAR_END_SEC = 105; // 1:45；76 个常规时间值
const BATTLE_CLOCK_OPENING_COMBOS = [
  { phase: '准备', timer: '3:00', rate: '×1' },
  { phase: '对战结束', timer: '0:00', rate: '×2' },
  ...timerRange(180, BATTLE_CLOCK_OPENING_REGULAR_END_SEC).map((timer) => ({ phase: '常规时间', timer, rate: '×1' })),
];
// 完整303档：在 A1-78 78 条之后追加剩余 225 条（常规 1:44..1:01 44 + 双倍 1:00..0:00 61 + 加时 2:00..1:01 60 + 三倍 1:00..0:01 60）。
// 槽位口径：0=phase（#phase-label）、1=timer（#timer）、2=rate（#elixir-rate）。
const BATTLE_CLOCK_REMAINING_COMBOS = [
  ...timerRange(104, 61).map((timer) => ({ phase: '常规时间', timer, rate: '×1' })),
  ...timerRange(60, 0).map((timer) => ({ phase: '双倍圣水', timer, rate: '×2' })),
  ...timerRange(120, 61).map((timer) => ({ phase: '加时赛', timer, rate: '×2' })),
  ...timerRange(60, 1).map((timer) => ({ phase: '三倍圣水', timer, rate: '×3' })),
];
const BATTLE_CLOCK_FULL_COMBOS = [...BATTLE_CLOCK_OPENING_COMBOS, ...BATTLE_CLOCK_REMAINING_COMBOS];
if (BATTLE_CLOCK_FULL_COMBOS.length !== 303) {
  throw new Error('battle-clock full combos must be 303, got ' + BATTLE_CLOCK_FULL_COMBOS.length);
}

const HUD_VARIANT_SPECS = {
  battle: [
    {
      // 变体根必须取无伪元素/无 out-of-flow 后代的子树：.elixir-row 含 10 个 i::after
      // 生成伪元素（live buildRequest 会作为真实节点发送，manifest 模板树跳过 _pseudo），
      // 会让结构键失配且 live relative 资格被 out-of-flow 挡掉；改指 .elixir-orb（槽位不变）。
      id: 'elixir-row', className: 'elixir-orb', dynamicId: 'elixir-count',
      values: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
    },
    {
      id: 'phase-label', idMatch: 'phase-label', dynamicId: 'phase-label',
      values: ['准备', '常规时间', '双倍圣水', '加时赛', '三倍圣水', '对战结束'],
    },
    {
      id: 'elixir-rate', idMatch: 'elixir-rate', dynamicId: 'elixir-rate',
      values: ['×1', '×2', '×3'],
    },
    {
      id: 'battle-clock', className: 'battle-clock',
      slots: [
        { key: 'phase', dynamicId: 'phase-label' },
        { key: 'timer', dynamicId: 'timer' },
        { key: 'rate', dynamicId: 'elixir-rate' },
      ],
      combos: BATTLE_CLOCK_FULL_COMBOS,
    },
  ],
};

const captureState = async (id, step, rootSelector) => {
  const data = await page.evaluate(({ id, step, rootSelector, viewport, styleKeys, variantSpecs }) => {
    const rootNode = globalThis.__typora && globalThis.__typora.root;
    if (!rootNode) return { error: 'no __typora.root' };
    const styles = {}; const refByKey = new Map(); let seq = 0;
    const dynamicStyles = new Set(); const texts = []; const textSeen = new Set(); const textByKey = new Map();
    const symbols = new Set(); const cjk = new Set(); const latin = new Set(); const assets = new Set(); const snap = [];
    let snapRoot = null;
    const safeVal = (v) => {
      if (v == null || v === '') return undefined;
      const t = typeof v;
      if (t === 'number' || t === 'string' || t === 'boolean') return v;
      if (t === 'object') { try { const s = JSON.stringify(v); return s.length <= 4000 ? JSON.parse(s) : undefined; } catch { return undefined; } }
      return undefined;
    };
    const makeStyle = (raw, parentFontPx) => {
      const subset = {};
      for (const k of styleKeys) { const v = safeVal(raw && raw[k]); if (v != null) subset[k] = v; }
      subset.parentFontPx = parentFontPx;
      const key = JSON.stringify(subset);
      if (refByKey.has(key)) return refByKey.get(key);
      const ref = 's' + (++seq); refByKey.set(key, ref); styles[ref] = subset; return ref;
    };
    const sigOf = (st) => [st.fontFamily || '', st.fontSize || '', st.fontWeight || '', st.fontStyle || '', st.lineHeight || '', st.letterSpacing || ''].join('|');
    const fontOf = (st) => (st.fontStyle && st.fontStyle !== 'normal' ? String(st.fontStyle) + ' ' : '') + String(st.fontWeight || '400') + ' ' + String(st.fontSize || '16px') + ' ' + String(st.fontFamily || 'sans-serif');
    const dynamicIds = /^(timer|elixir-count|elixir-rate|player-crowns|enemy-crowns|phase-label|countdown|deck-count|avg-cost|collection-count|gold|title-avg|title-deck-count|player-level|player-winrate|stat-games|stat-record|stat-streak|result-stats|result-crowns|result-title|result-reason)$/i;
    const rectOf = (node) => {
      try {
        if (node && typeof node.getBoundingClientRect === 'function') {
          const r = node.getBoundingClientRect();
          if (r && Number.isFinite(r.left) && Number.isFinite(r.top) && Number.isFinite(r.right) && Number.isFinite(r.bottom)) return r;
        }
      } catch { /* ignore */ }
      const l = node && node.layout;
      if (l && Number.isFinite(l.x) && Number.isFinite(l.y)) return { left: l.x, top: l.y, right: l.x + (Number(l.w) || 0), bottom: l.y + (Number(l.h) || 0), width: Number(l.w) || 0, height: Number(l.h) || 0 };
      return null;
    };
    const intersectRect = (a, b) => {
      if (!a) return b;
      if (!b) return a;
      const left = Math.max(a.left, b.left); const top = Math.max(a.top, b.top);
      const right = Math.min(a.right, b.right); const bottom = Math.min(a.bottom, b.bottom);
      return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
    };
    const clipsOverflow = (computed) => {
      if (!computed) return false;
      const ok = (v) => /^(hidden|clip|auto|scroll|overlay)$/i.test(String(v || '').trim());
      return ok(computed.overflowX) || ok(computed.overflowY) || ok(computed.overflow);
    };
    const resolvePxToken = (raw, parentPx) => {
      const t = String(raw == null ? '' : raw).trim();
      if (!t) return null;
      if (/^-?[\d.]+px$/i.test(t)) return Number.parseFloat(t);
      if (/^-?[\d.]+rem$/i.test(t)) return Number.parseFloat(t) * 16;
      if (/^-?[\d.]+em$/i.test(t)) return Number.parseFloat(t) * parentPx;
      if (/^-?[\d.]+%$/.test(t)) return (Number.parseFloat(t) / 100) * parentPx;
      if (/^-?[\d.]+$/i.test(t)) return Number.parseFloat(t);
      if (/^-?[\d.]+vw$/i.test(t)) return (Number.parseFloat(t) / 100) * viewport[0];
      if (/^-?[\d.]+vh$/i.test(t)) return (Number.parseFloat(t) / 100) * viewport[1];
      return null;
    };
    const fontSizePxOf = (value, parentPx) => {
      const t = String(value == null ? '' : value).trim();
      if (!t) return parentPx;
      const mc = /^clamp\((.+)\)$/i.exec(t);
      if (mc) {
        const parts = mc[1].split(',').map((s) => resolvePxToken(s.trim(), parentPx));
        if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) return Math.min(Math.max(parts[0], parts[1]), parts[2]);
      }
      const n = resolvePxToken(t, parentPx);
      return Number.isFinite(n) && n > 0 ? n : parentPx;
    };
    const walk = (node, visible, parentFontPx, clip) => {
      if (!node || typeof node !== 'object' || node.nodeType !== 1) return;
      const computed = node._computed || null;
      const display = computed ? String(computed.display || '') : '';
      const visibility = computed ? String(computed.visibility || 'visible') : 'visible';
      const hiddenFlag = node.hidden === true || (node.attrs && node.attrs.hidden != null);
      const box = rectOf(node);
      const boxOk = !!box && box.width > 0.01 && box.height > 0.01;
      const inClip = !boxOk || !clip || (box.right > clip.left && box.left < clip.right && box.bottom > clip.top && box.top < clip.bottom);
      const vis = visible && !hiddenFlag && display !== 'none' && visibility !== 'hidden';
      const onScreen = vis && inClip;
      const ownFont = computed ? fontSizePxOf(computed.fontSize, parentFontPx) : parentFontPx;
      let childClip = clip;
      if (vis && boxOk && computed && clipsOverflow(computed)) childClip = intersectRect(clip, box);
      if (vis && computed) {
        const styleRef = makeStyle(computed, parentFontPx);
        const nodeId = String(node.id || '');
        const cls = Array.from(node._classes || []).join(' ');
        const parts = [];
        for (const kid of node._children || []) {
          if (!kid) continue;
          const isText = kid.nodeType === 3 || kid.tagName === '#TEXT' || kid.tag === '#text';
          if (!isText) continue;
          const raw = kid._text != null ? kid._text : (kid.nodeValue != null ? kid.nodeValue : (kid.textContent != null ? kid.textContent : ''));
          const text = String(raw == null ? '' : raw);
          if (!text) continue;
          parts.push(text);
          const key = styleRef + '\u0000' + text;
          if (!textSeen.has(key)) {
            textSeen.add(key);
            const entry = { sample: text, styleRef, styleSig: sigOf(computed), font: fontOf(computed), lineHeight: computed.lineHeight != null ? String(computed.lineHeight) : 'normal', role: nodeId || cls.split(/\s+/)[0] || 'text', onScreen };
            texts.push(entry); textByKey.set(key, entry);
          } else if (onScreen) {
            const entry = textByKey.get(key);
            if (entry) entry.onScreen = true;
          }
          if (dynamicIds.test(nodeId) || /^\s*\d+:\d+\s*$/.test(text)) dynamicStyles.add(styleRef);
          for (const ch of Array.from(text)) {
            if (/[\u4e00-\u9fff]/.test(ch)) { if (cjk.size < 140) cjk.add(ch); }
            else if (/[A-Za-z]/.test(ch)) { if (latin.size < 80) latin.add(ch); }
            else if (/[:×/%+·♛←!\-.,]/.test(ch)) symbols.add(ch);
          }
        }
        if (parts.length > 1) {
          const combined = parts.join('');
          const key = styleRef + '\u0000' + combined;
          // 空白合并文本也是运行期 entry.text 的真实整段字符串（measure 缓存按整段键命中），一并入 manifest。
          if (combined && !textSeen.has(key)) { textSeen.add(key); texts.push({ sample: combined, styleRef, styleSig: sigOf(computed), font: fontOf(computed), lineHeight: computed.lineHeight != null ? String(computed.lineHeight) : 'normal', role: (nodeId || 'combined') + ':joined', onScreen }); }
        }
        for (const cssKey of ['backgroundImage', 'background']) {
          const v = computed[cssKey];
          if (typeof v === 'string') for (const m of v.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) { const u = String(m[1] || '').trim(); if (u && assets.size < 50) assets.add(u.slice(0, 180)); }
        }
        if (rootSelector && ('#' + nodeId) === rootSelector && !snapRoot) snapRoot = node;
      }
      for (const kid of node._children || []) { if (!kid || kid._pseudo) continue; if (kid.nodeType === 1) walk(kid, vis, ownFont, childClip); }
    };
    const viewportClip = { left: 0, top: 0, right: viewport[0], bottom: viewport[1], width: viewport[0], height: viewport[1] };
    walk(rootNode, true, 16, viewportClip);
    const collectSnap = (node) => {
      if (!node || snap.length >= 120 || node.nodeType !== 1) return;
      const computed = node._computed || {};
      if (String(computed.display || '') === 'none' || node.hidden === true) return;
      const entry = { tag: String(node.tagName || 'div').toLowerCase() };
      const id = String(node.id || ''); if (id) entry.id = id;
      const cls = Array.from(node._classes || []).join(' '); if (cls) entry.class = cls;
      let own = '';
      for (const kid of node._children || []) if (kid && (kid.nodeType === 3 || kid.tagName === '#TEXT')) own += String(kid._text != null ? kid._text : (kid.textContent != null ? kid.textContent : ''));
      if (own) entry.text = own.slice(0, 200);
      snap.push(entry);
      for (const kid of node._children || []) if (kid && kid.nodeType === 1 && !kid._pseudo) collectSnap(kid);
    };
    if (snapRoot) collectSnap(snapRoot);

    // B18 Step2c C4：可选 snapshot.template（嵌套树 + styleRef + 静态子树 marks）。
    const templateRootNode = snapRoot || rootNode;
    const TIMER_TEXT_RE = /^\s*\d+:\d+\s*$/;
    const buildTemplateNode = (node, parentFontPx) => {
      if (!node || node.nodeType !== 1) return null;
      const tag = String(node.tagName || node.tag || 'div').toLowerCase();
      const computed = node._computed || {};
      const ownFont = fontSizePxOf(computed.fontSize, parentFontPx);
      const styleRef = makeStyle(computed, parentFontPx);
      const nodeId = String(node.id || '');
      let dynamic = dynamicIds.test(nodeId);
      const content = [];
      if (tag !== 'svg') {
        for (const kid of node._children || []) {
          if (!kid || kid._pseudo) continue;
          if (kid.nodeType === 3 || kid.tagName === '#TEXT' || kid.tag === '#text') {
            const raw = kid._text != null ? kid._text : (kid.nodeValue != null ? kid.nodeValue : (kid.textContent != null ? kid.textContent : ''));
            const text = String(raw == null ? '' : raw);
            if (!text) continue;
            if (TIMER_TEXT_RE.test(text)) dynamic = true;
            content.push({ kind: 'text', text });
          } else if (kid.nodeType === 1) {
            const child = buildTemplateNode(kid, ownFont);
            if (child) { if (child.dynamic) dynamic = true; content.push({ kind: 'element', node: child }); }
          }
        }
      }
      const spanOf = (v) => { const n = Number.parseInt(String(v == null ? '' : v), 10); return Number.isFinite(n) && n > 1 ? n : 1; };
      const transformRaw = computed && computed.transform != null ? String(computed.transform).trim().toLowerCase() : '';
      const intrinsicRaw = node.intrinsicSize;
      const intrinsic = intrinsicRaw && Number(intrinsicRaw.width) > 0 && Number(intrinsicRaw.height) > 0
        ? [Number(intrinsicRaw.width), Number(intrinsicRaw.height)] : null;
      return {
        kind: 'element', tag, styleRef, firstLineStyleRef: null,
        flags: {
          colSpan: spanOf(node.colSpan ?? (node.attrs && node.attrs.colspan) ?? (node.attrs && node.attrs.colSpan)),
          rowSpan: spanOf(node.rowSpan ?? (node.attrs && node.attrs.rowspan) ?? (node.attrs && node.attrs.rowSpan)),
          transformCB: !!transformRaw && transformRaw !== 'none',
          intrinsic,
        },
        dynamic,
        content,
      };
    };
    const templateTree = templateRootNode ? buildTemplateNode(templateRootNode, 16) : null;
    let template = null;
    if (templateTree) {
      const infos = [];
      const analyze = (tn, depth, parentDisp) => {
        const idx = infos.length;
        const st = styles[tn.styleRef] || {};
        const disp = String(st.display || 'block').trim().toLowerCase();
        const pos = String(st.position || 'static').trim().toLowerCase();
        const overflow = String(st.overflow || 'visible').trim().toLowerCase();
        const floatVal = String(st.float || 'none').trim().toLowerCase();
        const info = {
          idx, tn, depth, count: 1, dynamic: tn.dynamic === true, hasAbs: pos === 'absolute' || pos === 'fixed',
          hasGrid: disp.includes('grid'), disp,
          bfcLike: (overflow !== '' && overflow !== 'visible') || floatVal !== 'none' || disp.includes('flex') || disp.includes('grid')
            || disp.includes('inline-block') || disp.includes('inline-table') || disp === 'flow-root' || disp === 'table-cell'
            || parentDisp.includes('flex') || parentDisp.includes('grid'),
        };
        infos.push(info);
        for (const part of tn.content) {
          if (part && part.kind === 'element' && part.node) {
            const childInfo = analyze(part.node, depth + 1, disp);
            info.count += childInfo.count;
            info.dynamic = info.dynamic || childInfo.dynamic;
            info.hasAbs = info.hasAbs || childInfo.hasAbs;
            info.hasGrid = info.hasGrid || childInfo.hasGrid;
          }
        }
        return info;
      };
      analyze(templateTree, 0, '');
      const eligible = infos.filter((info) => !info.dynamic && !info.hasAbs && !info.hasGrid && info.disp !== 'none' && info.bfcLike);
      const pool = eligible.length ? eligible : infos.filter((info) => !info.dynamic && !info.hasAbs && !info.hasGrid && info.disp !== 'none');
      const chosen = pool.slice().sort((a, b) => (b.count - a.count) || (a.idx - b.idx)).slice(0, 64);
      const marks = chosen.map((info) => info.idx).sort((a, b) => a - b);
      template = { version: 1, root: templateTree, marks };
    }
    // A0：可选 HUD 变体（base 复用 template 的 styleRef，overrides 用非空白文本槽位序号）。
    let templateVariants = null;
    if (Array.isArray(variantSpecs) && variantSpecs.length) {
      const classes = [];
      let tplIndex = 0;
      const nonWhitespaceSlots = (tn) => {
        const out = [];
        const scan = (node) => {
          if (!node) return;
          if (node.kind === 'text') {
            const text = String(node.text == null ? '' : node.text);
            if (text.trim() !== '') out.push(text);
            return;
          }
          if (node.kind === 'element' && node.node) { scan(node.node); return; }
          for (const part of node.content || []) scan(part);
        };
        scan(tn);
        return out;
      };
      const findById = (node, targetId) => {
        if (!node || node.nodeType !== 1) return null;
        if (String(node.id || '') === targetId) return node;
        if (String(node.tagName || node.tag || '').toLowerCase() === 'svg') return null;
        for (const kid of node._children || []) {
          if (!kid || kid._pseudo || kid.nodeType !== 1) continue;
          const found = findById(kid, targetId);
          if (found) return found;
        }
        return null;
      };
      const directText = (node) => {
        let out = '';
        for (const kid of (node && node._children) || []) {
          if (!kid || kid._pseudo) continue;
          if (kid.nodeType === 3 || kid.tagName === '#TEXT' || kid.tag === '#text') {
            out += String(kid._text != null ? kid._text : (kid.nodeValue != null ? kid.nodeValue : (kid.textContent != null ? kid.textContent : '')));
          }
        }
        return out;
      };
      // 变体根护栏：manifest 模板树显式跳过 _pseudo 节点，而 live buildRequest 会把伪元素
      // 作为真实子树节点发送；且 out-of-flow 后代会让 live cache_lookup 的 relative 资格失败。
      // 为防止同类“warm 可捕获、live 不可命中”静默回归，变体根及其子树一律禁含 _pseudo 或 absolute/fixed 后代。
      const variantRootViolation = (rootNode) => {
        let violation = '';
        const visit = (n) => {
          if (!n || violation) return;
          if (n._pseudo) { violation = 'pseudo:' + String(n._pseudo); return; }
          if (n.nodeType !== 1) return;
          const computed = n._computed || {};
          const pos = String(computed.position || (n.style && n.style.position) || '').trim().toLowerCase();
          if (pos === 'absolute' || pos === 'fixed') { violation = 'out-of-flow:' + pos; return; }
          for (const kid of n._children || []) {
            if (!kid) continue;
            if (kid._pseudo) { violation = 'pseudo:' + String(kid._pseudo); return; }
            if (kid.nodeType === 1) visit(kid);
          }
        };
        visit(rootNode);
        return violation;
      };
      const walkSpecs = (node, parentFontPx) => {
        if (!node || node.nodeType !== 1) return;
        const computed = node._computed || {};
        const ownFont = fontSizePxOf(computed.fontSize, parentFontPx);
        const idx = tplIndex++;
        const cls = Array.from(node._classes || []).join(' ');
        const clsList = cls ? cls.split(/\s+/) : [];
        const nodeId = String(node.id || '');
        for (const spec of variantSpecs) {
          const match = (spec.idMatch && nodeId === spec.idMatch) || (spec.className && clsList.includes(spec.className));
          if (!match) continue;
          const rootViolation = variantRootViolation(node);
          if (rootViolation) {
            throw new Error('templateVariants root forbidden pseudo/out-of-flow descendant for ' + spec.id + ': ' + rootViolation + ' @' + (nodeId || cls || String(node.tagName || node.tag || '').toLowerCase()) + ' idx=' + idx);
          }
          const base = buildTemplateNode(node, parentFontPx);
          if (!base) continue;
          const slots = nonWhitespaceSlots(base);
          let variants;
          if (Array.isArray(spec.combos) && spec.combos.length) {
            const slotSpecs = Array.isArray(spec.slots) ? spec.slots : [];
            if (!slotSpecs.length) throw new Error('templateVariants combos missing slots for ' + spec.id);
            const slotIndexByKey = {};
            const usedSlots = new Set();
            for (const slotSpec of slotSpecs) {
              const targetNode = findById(node, slotSpec.dynamicId || slotSpec.idMatch);
              if (!targetNode) throw new Error('templateVariants slot node missing for ' + spec.id + '/' + slotSpec.key);
              const dynamicText = directText(targetNode);
              const hits = slots.map((text, slot) => ({ text, slot }))
                .filter((item) => item.text === dynamicText || item.text.trim() === dynamicText.trim());
              if (hits.length !== 1) throw new Error('templateVariants slot match failed for ' + spec.id + '/' + slotSpec.key + ': ' + JSON.stringify({ dynamicText, slots }));
              const slotKey = String(hits[0].slot);
              if (usedSlots.has(slotKey)) throw new Error('templateVariants duplicate slot ' + slotKey + ' for ' + spec.id);
              usedSlots.add(slotKey);
              slotIndexByKey[slotSpec.key] = slotKey;
            }
            variants = spec.combos.map((combo, comboIndex) => {
              const overrides = {};
              for (const slotSpec of slotSpecs) {
                if (!Object.prototype.hasOwnProperty.call(combo, slotSpec.key)) {
                  throw new Error('templateVariants combo missing ' + slotSpec.key + ' for ' + spec.id + '#' + comboIndex);
                }
                overrides[slotIndexByKey[slotSpec.key]] = String(combo[slotSpec.key]);
              }
              return { overrides };
            });
          } else {
            const targetNode = findById(node, spec.dynamicId || spec.idMatch || nodeId) || node;
            const dynamicText = directText(targetNode);
            const hits = slots.map((text, slot) => ({ text, slot }))
              .filter((item) => item.text === dynamicText || item.text.trim() === dynamicText.trim());
            if (hits.length !== 1) throw new Error('templateVariants slot match failed for ' + spec.id + ': ' + JSON.stringify({ dynamicText, slots }));
            const slotKey = String(hits[0].slot);
            variants = spec.values.map((value) => ({ overrides: { [slotKey]: String(value) } }));
          }
          classes.push({ id: spec.id, rootIndex: idx, marks: [0], base, variants });
        }
        const tag = String(node.tagName || node.tag || 'div').toLowerCase();
        if (tag !== 'svg') {
          for (const kid of node._children || []) {
            if (!kid || kid._pseudo || kid.nodeType !== 1) continue;
            walkSpecs(kid, ownFont);
          }
        }
      };
      if (templateRootNode) walkSpecs(templateRootNode, 16);
      if (classes.length) {
        const specOrder = new Map(variantSpecs.map((spec, index) => [spec.id, index]));
        classes.sort((a, b) => (specOrder.get(a.id) ?? 0) - (specOrder.get(b.id) ?? 0));
        templateVariants = { version: 1, classes };
      }
    }
    const snapshot = { rootSelector, dom: snap, template };
    if (templateVariants) snapshot.templateVariants = templateVariants;
    return { id, step, viewport, snapshot, texts, containers: [], dynamicTexts: dynamicStyles.size ? [{ family: 'digits', format: '0-10' }, { family: 'timer', format: 'm:ss' }] : [], styles, dynamicStyles: Array.from(dynamicStyles), symbols: Array.from(symbols), cjk: Array.from(cjk), latin: Array.from(latin), assets: Array.from(assets) };
  }, { id, step, rootSelector, viewport: [width, height], styleKeys: STYLE_KEYS, variantSpecs: HUD_VARIANT_SPECS[id] || [] });
  if (data.error) throw new Error(data.error);
  const refMap = new Map();
  for (const [localRef, styleObj] of Object.entries(data.styles || {})) {
    const json = JSON.stringify(styleObj);
    let globalRef = globalStyleByJson.get(json);
    if (!globalRef) { globalRef = 's' + (++globalStyleSeq); globalStyleByJson.set(json, globalRef); manifest.styles[globalRef] = styleObj; }
    refMap.set(localRef, globalRef);
  }
  const mapRef = (value) => refMap.get(String(value)) || String(value);
  const remappedTexts = (data.texts || []).map((entry) => ({ ...entry, styleRef: mapRef(entry.styleRef) }));
  const remappedDynamic = (data.dynamicStyles || []).map(mapRef);
  const remapTemplateNode = (node) => {
    if (!node) return null;
    return {
      ...node,
      styleRef: mapRef(node.styleRef),
      firstLineStyleRef: node.firstLineStyleRef ? mapRef(node.firstLineStyleRef) : null,
      content: (node.content || []).map((part) => (part && part.kind === 'element'
        ? { ...part, node: remapTemplateNode(part.node) }
        : { ...part })),
    };
  };
  const remappedTemplate = data.snapshot && data.snapshot.template && data.snapshot.template.root
    ? { version: 1, root: remapTemplateNode(data.snapshot.template.root), marks: Array.isArray(data.snapshot.template.marks) ? data.snapshot.template.marks.slice(0, 64) : [] }
    : null;
  const remappedVariants = data.snapshot && data.snapshot.templateVariants
    ? {
        version: 1,
        classes: data.snapshot.templateVariants.classes.map((cls) => ({
          ...cls,
          base: remapTemplateNode(cls.base),
          variants: (cls.variants || []).map((variant) => ({ ...variant, overrides: { ...(variant.overrides || {}) } })),
        })),
      }
    : null;
  const remappedSnapshot = { rootSelector: data.snapshot ? data.snapshot.rootSelector : null, dom: data.snapshot ? data.snapshot.dom : [], ...(remappedTemplate ? { template: remappedTemplate } : {}), ...(remappedVariants ? { templateVariants: remappedVariants } : {}) };
  manifest.states.push({ id, step, viewport: [width, height], snapshot: remappedSnapshot, texts: remappedTexts, containers: data.containers, dynamicTexts: data.dynamicTexts });
  for (const rr of remappedDynamic) allDynamic.add(rr);
  for (const s of data.symbols || []) allSymbols.add(s);
  for (const c of data.cjk || []) allCjk.add(c);
  for (const l of data.latin || []) allLatin.add(l);
  for (const a of data.assets || []) allAssets.add(a);
  capturedStates.push({ id, texts: data.texts.length, styles: Object.keys(data.styles).length, snap: data.snapshot.dom.length, marks: remappedTemplate ? remappedTemplate.marks.length : 0 });
  return data;
};

try {
  await captureState('title', 'title-loaded', '#screen-title');
  await clickSel('[data-action="help"]'); await waitVisible('#screen-help'); await page.waitForTimeout(200);
  await captureState('help', 'open-help', '#screen-help');
  await clickSel('#screen-help [data-back]'); await waitVisible('#screen-title'); await page.waitForTimeout(150);
  await clickSel('[data-action="settings"]'); await waitVisible('#screen-settings'); await page.waitForTimeout(200);
  await captureState('settings', 'open-settings', '#screen-settings');
  await clickSel('#screen-settings [data-back]'); await waitVisible('#screen-title'); await page.waitForTimeout(150);
  await clickSel('[data-action="play"]'); await waitVisible('#screen-deck'); await page.waitForTimeout(300);
  await captureState('deck', 'open-deck', '#screen-deck');
  await clickSel('#start-battle'); await waitVisible('#screen-battle'); await page.waitForTimeout(650);
  await captureState('battle', 'enter-battle', '#screen-battle');
  const paused = await page.evaluate(({ expr }) => { const d = eval(expr); const el = d.querySelector('#pause-btn'); if (!el) return false; el.dispatchEvent({ type: 'click', bubbles: true }); return true; }, { expr: docExpr });
  if (paused) {
    try { await waitVisible('#pause-modal', 3000); await page.waitForTimeout(200); await captureState('battle-pause', 'battle-pause', '#pause-modal'); await clickSel('#resume-btn'); await waitHidden('#pause-modal', 5000); } catch { /* pause optional */ }
  }
  await page.waitForTimeout(1200);
  await captureState('battle-sample', 'battle-sample', '#screen-battle');
} catch (e) {
  console.error('[warm-manifest] state capture failed:', e && e.message ? e.message : e);
  console.error('[warm-manifest] captured so far:', JSON.stringify(capturedStates));
  await browser.close(); server.close(); process.exit(1);
}

manifest.charsets.symbols = Array.from(allSymbols).slice(0, 20);
manifest.charsets.cjk = Array.from(allCjk).slice(0, 160);
manifest.charsets.latin = Array.from(allLatin).slice(0, 80);
manifest.dynamicStyles = Array.from(allDynamic);
manifest.assets.backgrounds = Array.from(allAssets);
const json = JSON.stringify(manifest);
mkdirSync(path.dirname(outFile), { recursive: true });
writeFileSync(outFile, json + '\n', 'utf8');
const report = {
  out: outFile, bytes: Buffer.byteLength(json, 'utf8'), states: manifest.states.length,
  texts: manifest.states.reduce((n, st) => n + st.texts.length, 0), styles: Object.keys(manifest.styles).length,
  dynamicStyles: manifest.dynamicStyles.length, pageErrors,
  perState: manifest.states.map((st) => ({ id: st.id, texts: st.texts.length, snap: st.snapshot.dom.length, marks: st.snapshot.template ? st.snapshot.template.marks.length : 0 })),
};
console.log('[warm-manifest] ' + JSON.stringify(report));
await browser.close();
server.close();
