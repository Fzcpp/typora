#!/usr/bin/env node
/**
 * 兼容层构建工具：把原版站点（index.html + styles.css + game.js）编译成
 * CompiledDocument（HTML/CSS → compiled.json + 游戏 bundle）。
 *
 *   node tools/build-game.mjs <gameId> [--out build/<id>] [--src <site 目录>] [--viewport 800x997]
 *
 * 输入默认 <hub>/games/<gameId>/site（可用 TYPORA_GAMES_ROOT 覆盖）。
 * 不依赖第三方 HTML 解析器：分词器只覆盖游戏实际用到的子集，未识别结构直接失败。
 *
 * 只产出编译产物：引导脚本由调用方写（typora 的页面走 Rust 内核 + WebGL2）。
 */

import { readFile, writeFile, mkdir, readdir, copyFile, stat, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileCSS } from '../src/css/compile.js';
import { GAMES_ROOT, COMPAT_ROOT } from './paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = COMPAT_ROOT;
const DEFAULT_GAMES_ROOT = GAMES_ROOT;
const DEFAULT_VIEWPORT = { width: 800, height: 997 };

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

/** 内容整段跳过的元素（script/style 是 raw text；其余是不进 UI 树的文档头元素）。 */
const RAW_TEXT_TAGS = new Set(['script', 'style']);
const SKIP_TAGS = new Set(['script', 'style', 'link', 'meta', 'base', 'title', 'noscript']);

const kebabToCamel = (key) => key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

export function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x?[\da-fA-F]+|[a-zA-Z]+);/g, (raw, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : raw;
    }
    const named = ENTITIES[body.toLowerCase()];
    return named === undefined ? raw : named;
  });
}

/** 找到开始标签的结束 '>'，跳过引号内的 '>'。 */
function findTagEnd(source, from) {
  let quote = '';
  for (let index = from; index < source.length; index++) {
    const ch = source[index];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '>') return index;
  }
  return source.length - 1;
}

/** 解析属性串：带引号、不带引号、布尔属性。 */
export function parseAttributes(source) {
  const attrs = {};
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;
  let match;
  while ((match = pattern.exec(String(source || '')))) {
    const name = match[1].toLowerCase();
    if (!name) continue;
    attrs[name] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

/** 内联 style → 契约 2.2 的值形状（px/数字为 number，百分比保持字符串）。 */
export function parseInlineStyle(source) {
  const style = {};
  for (const part of String(source || '').split(';')) {
    const index = part.indexOf(':');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key || !value) continue;
    if (key.startsWith('--')) { style[key] = value; continue; }
    if (/^-?\d+(?:\.\d+)?px$/.test(value) || /^-?\d+(?:\.\d+)?$/.test(value)) {
      style[kebabToCamel(key)] = parseFloat(value);
    } else {
      style[kebabToCamel(key)] = value;
    }
  }
  return style;
}

function findCloseTag(source, from, tag) {
  const pattern = new RegExp('</' + tag + '\\s*>', 'ig');
  pattern.lastIndex = from;
  const match = pattern.exec(source);
  return match ? { start: match.index, end: match.index + match[0].length } : { start: source.length, end: source.length };
}

/** 找到匹配的结束标签（考虑同名嵌套），返回结束标签之后的下标。 */
function findMatchingClose(source, from, tag) {
  const openPattern = new RegExp('<' + tag + '\\b', 'ig');
  const closePattern = new RegExp('</' + tag + '\\s*>', 'ig');
  let depth = 1;
  let index = from;
  while (index < source.length) {
    closePattern.lastIndex = index;
    const close = closePattern.exec(source);
    if (!close) return source.length;
    openPattern.lastIndex = index;
    const open = openPattern.exec(source);
    if (open && open.index < close.index) {
      depth += 1;
      index = open.index + open[0].length;
      continue;
    }
    depth -= 1;
    index = close.index + close[0].length;
    if (depth === 0) return index;
  }
  return source.length;
}

function createNode(tag, attrs = {}) {
  const classes = String(attrs.class || '').split(/\s+/).filter(Boolean);
  const clean = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'id' || key === 'class' || key === 'style') continue;
    clean[key] = value;
  }
  return {
    tag,
    id: attrs.id || '',
    classes,
    attrs: clean,
    text: null,
    style: parseInlineStyle(attrs.style || ''),
    children: []
  };
}

function textNode(text, raw) {
  const node = { tag: '#text', id: '', classes: [], attrs: {}, text, style: {}, children: [] };
  // Collapsed text is what white-space:normal needs, but <pre>/pre-wrap/pre-line
  // need the source run verbatim. Keep it only when folding actually changed
  // something so normal documents do not pay for it.
  if (raw != null && raw !== text) node.raw = raw;
  return node;
}

/** 遍历树找第一个指定标签。 */
export function findDescendant(node, tag) {
  for (const child of node.children || []) {
    if (child.tag === tag) return child;
    const found = findDescendant(child, tag);
    if (found) return found;
  }
  return null;
}

/**
 * HTML 分词 + 建树。返回 { lang, title, bodyClass, root, scripts, assets }。
 * - doctype / 注释 / 结束标签 / 自闭合 / 无引号属性；
 * - script、style 内容整段跳过；
 * - svg 整棵子树只保留原始字符串到 attrs.svg，不展开。
 */
export function parseHTML(source) {
  const html = String(source ?? '');
  const documentNode = createNode('html');
  const stack = [documentNode];
  const scripts = [];
  const assets = [];
  let titleText = '';
  let cursor = 0;

  const current = () => stack[stack.length - 1];
  const pushText = (raw) => {
    // Collapse whitespace runs but keep the single spaces that separate inline
    // content ("FRUIT NINJA <span>·</span> 一刀两断"); trimming here would glue
    // words together. Block edges drop the space during layout instead.
    const decoded = decodeEntities(raw).replace(/\r\n?/g, '\n');
    const value = decoded.replace(/\s+/g, ' ');
    if (!value) return;
    const parent = current();
    if (parent.tag === 'title') { titleText += value.trim(); return; }
    if (parent.tag === 'head' || parent.tag === 'html') return;
    parent.children.push(textNode(value, decoded));
  };
  const recordAsset = (href, type = 'image') => {
    if (!href || /^(data:|https?:|\/\/|#)/i.test(href)) return;
    assets.push({ path: href.split('?')[0], type });
  };

  while (cursor < html.length) {
    const lt = html.indexOf('<', cursor);
    if (lt < 0) { pushText(html.slice(cursor)); break; }
    if (lt > cursor) pushText(html.slice(cursor, lt));

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      cursor = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt);
      cursor = end < 0 ? html.length : end + 1;
      continue;
    }
    if (html.startsWith('</', lt)) {
      const end = html.indexOf('>', lt);
      const name = html.slice(lt + 2, end < 0 ? html.length : end).trim().toLowerCase();
      cursor = end < 0 ? html.length : end + 1;
      for (let index = stack.length - 1; index > 0; index--) {
        if (stack[index].tag === name) { stack.length = index; break; }
      }
      continue;
    }

    const start = /^<([a-zA-Z][\w:-]*)/.exec(html.slice(lt));
    if (!start) { pushText('<'); cursor = lt + 1; continue; }
    const tag = start[1].toLowerCase();
    const tagEnd = findTagEnd(html, lt + start[0].length);
    const attrText = html.slice(lt + start[0].length, tagEnd);
    const attrs = parseAttributes(attrText);
    const selfClosing = /\/\s*$/.test(attrText);
    cursor = tagEnd + 1;

    // <br> stays an element: the inline layout needs a real forced break, and a
    // "\n" text node would show up as content in text comparisons.
    if (tag === 'br') { current().children.push(createNode('br', {})); continue; }

    if (tag === 'svg') {
      const end = findMatchingClose(html, cursor, 'svg');
      const node = createNode('svg', attrs);
      node.attrs.svg = html.slice(lt, end);
      current().children.push(node);
      cursor = end;
      continue;
    }

    if (tag === 'title') {
      const close = findCloseTag(html, cursor, 'title');
      titleText += decodeEntities(html.slice(cursor, close.start));
      cursor = close.end;
      continue;
    }

    if (RAW_TEXT_TAGS.has(tag)) {
      const close = findCloseTag(html, cursor, tag);
      if (tag === 'script' && attrs.src) scripts.push(String(attrs.src).split('?')[0]);
      cursor = close.end;
      continue;
    }

    if (tag === 'link') {
      if (String(attrs.rel || '').toLowerCase().includes('icon')) recordAsset(attrs.href);
      continue;
    }
    if (tag === 'meta' || tag === 'base' || tag === 'noscript') continue;

    if (tag === 'img') recordAsset(attrs.src);

    const node = createNode(tag, attrs);
    current().children.push(node);
    if (!selfClosing && !VOID_TAGS.has(tag)) stack.push(node);
  }

  const htmlNode = findDescendant(documentNode, 'html') || documentNode;
  const body = findDescendant(htmlNode, 'body') || createNode('body');
  const head = findDescendant(htmlNode, 'head');

  return {
    lang: htmlNode.attrs.lang || '',
    title: decodeEntities(titleText).replace(/\s+/g, ' ').trim(),
    bodyClass: body.classes.join(' '),
    root: stripNonVisual(body),
    scripts,
    assets,
    head: head ? { children: head.children.filter((child) => ['title'].includes(child.tag)) } : null
  };
}

/** 清理树里不该进入运行时的节点（文档头元素、脚本、空文本）。 */
function stripNonVisual(node) {
  const children = [];
  for (const child of node.children || []) {
    if (SKIP_TAGS.has(child.tag)) continue;
    // Keep whitespace-only text nodes: between two inline siblings that text
    // is a real space (it advances the line), and dropping it glued the title
    // spans together. A whitespace-only run inside a block or flex container is
    // dropped by the layout engine, which owns the CSS collapse rules.
    if (child.tag === '#text' && String(child.text || '') === '') continue;
    if (child.tag !== '#text') stripNonVisual(child);
    children.push(child);
  }
  node.children = children;
  return node;
}

/* ------------------------------------------------------------------ */
/* CSS                                                                  */
/* ------------------------------------------------------------------ */

/** 选择器权重 [id, class/attr/pseudo, tag]。 */
export function specificityOf(selector) {
  let text = String(selector || '').replace(/::[\w-]+(?:\([^)]*\))?/g, '');
  let a = 0;
  let b = 0;
  let c = 0;
  text = text.replace(/\[[^\]]*\]/g, () => { b += 1; return ' '; });
  for (const token of text.split(/[\s>+~]+/).filter(Boolean)) {
    b += (token.match(/:(?!:)[\w-]+/g) || []).length;
    const withoutPseudo = token.replace(/:(?!:)[\w-]+/g, '');
    a += (withoutPseudo.match(/#[\w-]+/g) || []).length;
    const withoutId = withoutPseudo.replace(/#[\w-]+/g, '');
    b += (withoutId.match(/\.[\w-]+/g) || []).length;
    const tagPart = withoutId.replace(/\.[\w-]+/g, '');
    if (tagPart && tagPart !== '*' && /^[a-zA-Z][\w-]*$/.test(tagPart)) c += 1;
  }
  return [a, b, c];
}

/** 把 compileCSS 的诊断折叠成契约里的 unsupported 列表。 */
function collectUnsupported(diagnostics = []) {
  const seen = new Map();
  for (const item of diagnostics) {
    if (!item || item.property === '@rule' || item.property === 'pseudo') continue;
    // Length expressions that need the containing block are resolved by the
    // layout engine at runtime; they are not a missing capability.
    if (item.category === 'runtime') continue;
    const key = item.selector + '\u0000' + item.property;
    const entry = seen.get(key);
    if (entry) entry.count += 1;
    else seen.set(key, { selector: item.selector, property: item.property, count: 1 });
  }
  return [...seen.values()];
}

/* ------------------------------------------------------------------ */
/* 构建                                                                 */
/* ------------------------------------------------------------------ */

function countNodes(node) {
  let total = 1;
  for (const child of node.children || []) total += countNodes(child);
  return total;
}

function escapeHTML(text) {
  return String(text).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
}

const INDEX_TEMPLATE = (title, lang) => `<!doctype html>
<html lang="${escapeHTML(lang || 'zh-CN')}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHTML(title || 'typora')}</title>
<style>
  html, body { margin: 0; padding: 0; background: #05070c; overflow: hidden; }
  body > canvas { display: block; }
</style>
</head>
<body>
<!-- 引导脚本由调用方写入（typora 写 typora-boot.js）。 -->
</body>
</html>
`;

async function copyTree(sourceDir, targetDir) {
  const entries = await readdir(sourceDir, { withFileTypes: true });
  let copied = 0;
  for (const entry of entries) {
    const source = path.join(sourceDir, entry.name);
    const target = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copied += await copyTree(source, target);
      continue;
    }
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(source, target);
    copied += 1;
  }
  return copied;
}

export function parseArgs(argv) {
  const config = { game: '', out: '', src: '', viewport: null };
  const rest = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--out') { config.out = argv[++index] || ''; continue; }
    if (arg === '--src') { config.src = argv[++index] || ''; continue; }
    if (arg === '--runtime-prefix') { config.runtimePrefix = argv[++index] || ''; continue; }
    if (arg === '--viewport') {
      const [width, height] = String(argv[++index] || '').split('x').map(Number);
      if (!width || !height) throw new Error('[build-game] --viewport 需要 WIDTHxHEIGHT，例如 800x997');
      config.viewport = { width, height };
      continue;
    }
    if (arg.startsWith('--')) throw new Error('[build-game] 未知参数 ' + arg);
    rest.push(arg);
  }
  config.game = rest[0] || '';
  return config;
}

/**
 * 构建一款游戏。
 * @param {{game:string, out?:string, src?:string, viewport?:{width:number,height:number}}} config
 */
export async function buildGame(config = {}) {
  const game = String(config.game || '').trim();
  if (!game) throw new Error('[build-game] 缺少 gameId');
  const sourceDir = config.src
    ? path.resolve(config.src)
    : path.join(DEFAULT_GAMES_ROOT, game, 'site');
  const outDir = config.out ? path.resolve(REPO_ROOT, config.out) : path.join(REPO_ROOT, 'build', game);
  const viewport = config.viewport || DEFAULT_VIEWPORT;

  // The entry document is index.html or game.html: the hub spec only requires a
  // static site, and flippy-knife ships game.html.
  const candidates = [path.join(sourceDir, 'index.html'), path.join(sourceDir, 'game.html')];
  let indexPath = null;
  for (const candidate of candidates) {
    if (await stat(candidate).then(() => true).catch(() => false)) { indexPath = candidate; break; }
  }
  if (!indexPath) throw new Error('[build-game] ' + sourceDir + ' 里没有 index.html 或 game.html');
  const htmlSource = await readFile(indexPath, 'utf8');
  // Stylesheets are discovered from the document, not assumed to be styles.css:
  // boxhead and clash-royale link ui/game.css, and hardcoding the name compiled
  // them to zero rules.
  const cssFiles = [];
  for (const tag of htmlSource.match(/<link\b[^>]*>/gi) || []) {
    if (!/rel\s*=\s*["']?stylesheet/i.test(tag)) continue;
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (!href) continue;
    const value = href[1].split('?')[0].split('#')[0];
    if (/^(?:https?:)?\/\//i.test(value) || value.startsWith('data:')) continue;
    cssFiles.push(path.resolve(sourceDir, value));
  }
  if (!cssFiles.length) cssFiles.push(path.join(sourceDir, 'styles.css'));
  const cssParts = [];
  for (const file of cssFiles) {
    const text = await stat(file).then(() => readFile(file, 'utf8')).catch(() => '');
    if (text) cssParts.push('/* ' + path.relative(sourceDir, file).split(path.sep).join('/') + ' */\n' + text);
  }
  for (const block of htmlSource.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    if (block[1] && block[1].trim()) cssParts.push('/* inline <style> */\n' + block[1]);
  }
  const cssSource = cssParts.join('\n');

  const parsed = parseHTML(htmlSource);
  // 竖屏视口（≤480）按粗指针编译：pointer:coarse / hover:none 的触控规则在真机才成立，
  // 编译期按桌面档求值会把触控板等规则整段烧掉（metro/crossy 实测显示不出来）。
  const compiledCss = compileCSS(cssSource, { strict: false, viewport, pointerCoarse: viewport.width <= 480 });
  const rules = compiledCss.rules.map((rule, index) => ({
    selector: rule.selector,
    specificity: rule.specificity || specificityOf(rule.selector),
    order: rule.order ?? index,
    style: rule.style,
    important: rule.important === true,
    // Element-scoped custom properties travel with the rule.
    ...(rule.vars ? { vars: rule.vars } : {}),
    ...(rule.media ? { media: rule.media } : {}),
    ...(rule.container ? { container: rule.container } : {}),
    ...(rule.motion ? { motion: rule.motion } : {})
  }));
  const unsupported = collectUnsupported(compiledCss.diagnostics);
  const runtimeLengths = (compiledCss.diagnostics || []).filter((item) => item && item.category === 'runtime').length;

  if (!parsed.scripts.length) throw new Error('[build-game] ' + indexPath + ' 里没有找到可启动的 <script src>');

  const compiled = {
    version: 1,
    game,
    viewport,
    html: { lang: parsed.lang, title: parsed.title, bodyClass: parsed.bodyClass },
    root: parsed.root,
    rules,
    pseudoRules: compiledCss.pseudoRules || [],
    // @keyframes 与动画索引必须随产物走，否则运行时只有 animation-name 却找不到帧。
    keyframes: compiledCss.keyframes || {},
    animations: compiledCss.animations || [],
    variables: compiledCss.variables || {},
    // :root values for the custom properties the runtime resolves per element.
    dynamicVariables: compiledCss.dynamicVariables || {},
    deferredProperties: compiledCss.deferredProperties || [],
    ignoredProperties: compiledCss.ignoredProperties || [],
    unsupported,
    runtimeLengths,
    scripts: parsed.scripts,
    assets: parsed.assets
  };

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  // 复制原站点资源（index.html / styles.css 由编译器接管，不复制）。
  const entries = await readdir(sourceDir, { withFileTypes: true });
  let copied = 0;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      copied += await copyTree(path.join(sourceDir, entry.name), path.join(outDir, entry.name));
      continue;
    }
    if (entry.name === 'index.html' || entry.name === 'styles.css') continue;
    await copyFile(path.join(sourceDir, entry.name), path.join(outDir, entry.name));
    copied += 1;
  }

  // 游戏 bundle 在「DOM 全局被影子化」的作用域里执行（引导脚本由调用方写）。
  //
  // The output is ESM: an IIFE cannot contain top-level await, and a site
  // bundle that awaits at module scope (metro-dash) failed to build. The
  // generated file keeps the .iife.js name because the boot script fetches it.
  const esbuild = await import('esbuild');
  // 多脚本页面（如 boxhead 的 ui/*.js + demo 模块脚本）必须按顺序全部打包：
  // 只打第一个脚本会丢掉其余逻辑（菜单在、3D 不在）。生成临时入口依次 import。
  const scriptFiles = compiled.scripts
    .map((script) => path.join(sourceDir, script))
    .filter((file) => existsSync(file));
  let entryPoint = scriptFiles[0];
  let tempEntry = null;
  if (scriptFiles.length > 1) {
    tempEntry = path.join(outDir, '.multi-entry.js');
    const lines = scriptFiles.map((file) => {
      let rel = path.relative(outDir, file).split(path.sep).join('/');
      if (!rel.startsWith('.')) rel = './' + rel;
      return `import ${JSON.stringify(rel)};`;
    });
    await writeFile(tempEntry, lines.join('\n') + '\n', 'utf8');
    entryPoint = tempEntry;
  }
  await esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['esnext'],
    outfile: path.join(outDir, 'game.iife.js'),
    logLevel: 'silent'
  });
  if (tempEntry) await rm(tempEntry, { force: true });

  await writeFile(path.join(outDir, 'compiled.json'), JSON.stringify(compiled, null, 2) + '\n', 'utf8');

  // 引导脚本由调用方写（typora 的页面走 Rust 内核 + WebGL2）；这里只留一个空壳入口，
  // 免得产物目录里躺着一份指向已删除的 v1 宿主的脚本。
  await writeFile(path.join(outDir, 'index.html'), INDEX_TEMPLATE(parsed.title, parsed.lang), 'utf8');

  return {
    game,
    sourceDir,
    outDir,
    viewport,
    nodes: countNodes(parsed.root),
    rules: rules.length,
    unsupported: unsupported.length,
    runtimeLengths,
    scripts: parsed.scripts,
    assets: parsed.assets.length,
    copied,
    files: ['compiled.json', 'index.html', 'game.iife.js', ...parsed.scripts]
  };
}

async function main() {
  let config;
  try {
    config = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  if (!config.game) {
    console.error('用法: node tools/build-game.mjs <gameId> [--out build/<id>] [--src <site 目录>] [--viewport 800x997] [--runtime-prefix ../src]');
    process.exitCode = 1;
    return;
  }
  const result = await buildGame(config);
  console.log('[build-game] ' + result.game);
  console.log('  source : ' + result.sourceDir);
  console.log('  output : ' + result.outDir);
  console.log('  nodes  : ' + result.nodes);
  console.log('  rules  : ' + result.rules + ' (unsupported ' + result.unsupported + ', runtime lengths ' + result.runtimeLengths + ')');
  console.log('  scripts: ' + result.scripts.join(', '));
  console.log('  files  : ' + result.files.join(', '));
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : String(error));
    process.exitCode = 1;
  });
}

export default buildGame;
