// PREBAKE-1 B1 / B1b：Editor/Node 特征零进包扫描器（构建期工具，不进包）。
// 采用 PREBAKE-0② §3.2 八类精确规则，避免裸禁 Buffer/fs 子串误报。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PREBAKE_FORBIDDEN_PATTERNS = [
  { id: 'editor-path', re: /tools[\\/]prebake|\brun-prebake\b|prebake[\\/]run/ },
  { id: 'browser-driver', re: /\bplaywright\b|chrome-remote-interface|\bpuppeteer\b/ },
  { id: 'node-builtin', re: /node:(fs|path|child_process|os|net|http|https|worker_threads)/ },
  { id: 'cjs-require', re: /require\(\s*['"](fs|path|child_process|os|net|http)['"]\s*\)/ },
  { id: 'node-globals', re: /\b__dirname\b|\b__filename\b/ },
  { id: 'process-api', re: /process\.(env|exit|argv)\b/ },
  { id: 'node-buffer-api', re: /\bBuffer\s*\.\s*(from|alloc|allocUnsafe|concat|byteLength)\b|new\s+Buffer\b/ },
  { id: 'bundle-dep-path', re: /esm?\/node_modules\/(playwright|puppeteer|chrome-remote-interface)/ },
];

// 微信内联游戏体段落标记（仅在 prebake 开启构建时由打包器写入 __typoraRunGameInner 内部首尾）。
// 不带分号的赋值子串对 esbuild minify 的逗号/分号连接均稳健，且 globalThis 属性写副作用不被 minify 消除。
// 仅作用于文件名为 game.js 的文件；shared/typora.js 等引擎文件即使出现标记也绝不豁免、全文全扫。
export const WX_RUNGAME_SEG_BEGIN = 'globalThis.__typoraPrebakeSeg=1';
export const WX_RUNGAME_SEG_END = 'globalThis.__typoraPrebakeSeg=0';

const TEXT_EXT = new Set(['.js', '.mjs', '.cjs']);

function matchPatterns(text, fileLabel, lineOffset, hits, pLines) {
  const lines = text.split(/\r?\n/);
  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    for (const p of PREBAKE_FORBIDDEN_PATTERNS) {
      p.re.lastIndex = 0;
      const m = p.re.exec(line);
      if (m) {
        hits.push({ file: fileLabel, line: li + 1 + lineOffset, patternId: p.id, match: m[0] });
      }
    }
  }
  return lines.length;
}

export function scanPrebakePackage(rootDir, options = {}) {
  const root = path.resolve(rootDir);
  const exemptRunGame = options.exemptRunGameSegments === true;
  const hits = [];
  const placementErrors = [];
  let filesScanned = 0;
  let exemptSegments = 0;
  let exemptSegmentBytes = 0;
  let exemptSegmentHits = 0;
  const perFile = [];

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      const rel = path.relative(root, full).split(path.sep).join('/');
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === '.gz' && /^prebake/.test(entry.name)) {
        // 打包后的 gzip 二进制文件本身不扫压缩字节，只核对落位（必须 games/<id>/prebake.bin.gz）
      } else if (!TEXT_EXT.has(ext) && ext !== '.json') {
        // 非文本扩展名跳过
      }
      // 主包禁放 prebake 文件硬规则：prebake* 数据文件只允许 games/<id>/prebake.bin.gz
      if (exemptRunGame && (ext === '.gz' || ext === '.json' || entry.name.startsWith('prebake'))) {
        if (entry.name.startsWith('prebake') && !/^games\/[^/]+\/prebake\.bin\.gz$/.test(rel)) {
          placementErrors.push({ file: rel, reason: 'prebake data must only exist at games/<id>/prebake.bin.gz (subpackage), never main package or loose file' });
        }
      }

      let text = null;
      if (TEXT_EXT.has(ext)) {
        text = fs.readFileSync(full, 'utf8');
      } else if (ext === '.json') {
        const raw = fs.readFileSync(full, 'utf8');
        text = entry.name === 'prebake.json' ? raw.slice(0, 2048) : raw;
      }
      if (text == null) continue;
      filesScanned += 1;
      const beforeHits = hits.length;
      if (exemptRunGame && entry.name === 'game.js') {
        const bIdx = text.indexOf(WX_RUNGAME_SEG_BEGIN);
        const eIdxRaw = bIdx >= 0 ? text.indexOf(WX_RUNGAME_SEG_END, bIdx + WX_RUNGAME_SEG_BEGIN.length) : -1;
        if (bIdx >= 0 && eIdxRaw > bIdx) {
          const eEndIdx = text[eIdxRaw + WX_RUNGAME_SEG_END.length] === ';' ? eIdxRaw + WX_RUNGAME_SEG_END.length + 1 : eIdxRaw + WX_RUNGAME_SEG_END.length;
          const middle = text.slice(bIdx, eEndIdx);
          exemptSegments += 1;
          exemptSegmentBytes += middle.length;
          const segHits = [];
          matchPatterns(middle, rel + '::__runGameExemptSegment', 0, segHits, 0);
          exemptSegmentHits += segHits.length;
          const masked = middle.replace(/[^\n]/g, ' ');
          const combined = text.slice(0, bIdx) + masked + text.slice(eEndIdx);
          matchPatterns(combined, rel, 0, hits);
          perFile.push({ file: rel, engineAndWrapperScanned: true, exemptSegment: true, exemptSegmentHits: segHits.length, nonExemptHits: hits.length - beforeHits });
          continue;
        }
      }
      matchPatterns(text, rel, 0, hits);
      perFile.push({ file: rel, engineAndWrapperScanned: true, exemptSegment: false, nonExemptHits: hits.length - beforeHits });
    }
  }
  if (fs.existsSync(root)) walk(root);
  return {
    ok: hits.length === 0 && placementErrors.length === 0,
    filesScanned,
    hitCount: hits.length,
    hits,
    placementOk: placementErrors.length === 0,
    placementErrors,
    exemptSegments,
    exemptSegmentBytes,
    exemptSegmentHits,
    perFile,
  };
}

// 微信分包产物专用扫描入口：开启 runGame 标记段豁免 + 主包落位硬门。
export function scanWxPrebakePackage(rootDir) {
  return scanPrebakePackage(rootDir, { exemptRunGameSegments: true });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const idx = process.argv.indexOf('--root');
  const rootArg = idx >= 0 ? process.argv[idx + 1] : process.cwd();
  const wxMode = process.argv.includes('--wx');
  const res = wxMode ? scanWxPrebakePackage(rootArg) : scanPrebakePackage(rootArg);
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 1);
}
