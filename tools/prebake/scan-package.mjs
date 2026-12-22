// PREBAKE-1 B1：Editor/Node 特征零进包扫描器（构建期工具，不进包）。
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

const TEXT_EXT = new Set(['.js', '.mjs', '.cjs']);

export function scanPrebakePackage(rootDir) {
  const root = path.resolve(rootDir);
  const hits = [];
  let filesScanned = 0;
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      const ext = path.extname(entry.name).toLowerCase();
      let text = null;
      if (TEXT_EXT.has(ext)) {
        text = fs.readFileSync(full, 'utf8');
      } else if (ext === '.json') {
        // 数据文件按 PREBAKE-0② 只查头部（防二进制/大 JSON 全文字符串误报），普通 JSON 配置仍全扫但排除烘焙数据体
        const raw = fs.readFileSync(full, 'utf8');
        text = entry.name === 'prebake.json' ? raw.slice(0, 2048) : raw;
      }
      if (text == null) continue;
      filesScanned += 1;
      const lines = text.split(/\r?\n/);
      for (let li = 0; li < lines.length; li += 1) {
        const line = lines[li];
        for (const p of PREBAKE_FORBIDDEN_PATTERNS) {
          p.re.lastIndex = 0;
          const m = p.re.exec(line);
          if (m) {
            hits.push({ file: path.relative(root, full).split(path.sep).join('/'), line: li + 1, patternId: p.id, match: m[0] });
          }
        }
      }
    }
  }
  if (fs.existsSync(root)) walk(root);
  return { ok: hits.length === 0, filesScanned, hitCount: hits.length, hits };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const idx = process.argv.indexOf('--root');
  const rootArg = idx >= 0 ? process.argv[idx + 1] : process.cwd();
  const res = scanPrebakePackage(rootArg);
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 1);
}
