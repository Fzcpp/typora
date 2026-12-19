import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walkFiles(dir, extensions) {
  const out = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'out' || entry.name === 'target'
        || entry.name === 'verify-output' || entry.name === '.git') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && extensions.has(path.extname(entry.name))) out.push(full);
    }
  };
  visit(dir);
  return out.sort();
}

test('Stage V 守卫：Rust 导出集合仅 alloc/kernel_step/result_ptr（源码 + wasm 函数导出）', () => {
  const exported = [];
  const pattern = /#\[\s*no_mangle\s*\]\s*(?:#\[[^\]]*\]\s*)*pub\s+extern\s+"C"\s+fn\s+([A-Za-z0-9_]+)/g;
  for (const file of walkFiles(path.join(rootDir, 'layout-kernel', 'src'), new Set(['.rs']))) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(pattern)) exported.push(match[1]);
  }
  assert.deepEqual([...exported].sort(), ['alloc', 'kernel_step', 'result_ptr'], 'Rust #[no_mangle] extern "C" 导出仅三函数');
  const wasm = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
  const module = new WebAssembly.Module(wasm);
  const functionExports = WebAssembly.Module.exports(module)
    .filter((entry) => entry.kind === 'function')
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(functionExports, ['alloc', 'kernel_step', 'result_ptr'], 'wasm 函数导出仅 ABI 三函数');
});

test('Stage V 守卫：旧 ABI/死标记 token 源码零命中（仅 R-01 历史注释登记豁免）', () => {
  const tokens = [
    'layout' + '_len',
    'layout' + '_delta_len',
    'layout' + '_session_len',
    'v1Json' + 'Step',
    'v1Full' + 'DeltaResponse',
    'layoutDelta' + 'V1',
    'remap' + 'V1',
    'force' + 'V1',
    'v1' + 'Synced',
    'needsV2' + 'Resync',
    'v1' + 'Fallback',
    'call' + 'Json',
    'force' + 'V2',
  ];
  const patterns = tokens.map((token) => ({ token, re: new RegExp('\\b' + token + '\\b') }));
  const roots = [
    ['src', new Set(['.js', '.mjs', '.rs'])],
    ['tools', new Set(['.js', '.mjs', '.rs'])],
    ['test', new Set(['.js', '.mjs', '.rs'])],
    ['layout-kernel/src', new Set(['.rs'])],
    ['layout-kernel/tests', new Set(['.rs'])],
  ];
  // R-01：k742 现场回归溯源历史注释，保留不改写；只允许 1 行且必须在守卫中显式登记。
  const R01_EXEMPT = {
    rel: 'test/tree-mutation-v2.test.mjs',
    token: 'needsV2' + 'Resync',
    linePrefix: '//',
    mustContain: 'k742 现场',
    reason: 'R-01 历史注释（k742 回归溯源）',
  };
  const hits = [];
  const exemptions = [];
  for (const [relRoot, extensions] of roots) {
    for (const file of walkFiles(path.join(rootDir, relRoot), extensions)) {
      const rel = path.relative(rootDir, file).replace(/\\/g, '/');
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        for (const { token, re } of patterns) {
          if (!re.test(line)) continue;
          const trimmed = line.trim();
          if (rel === R01_EXEMPT.rel && token === R01_EXEMPT.token
            && trimmed.startsWith(R01_EXEMPT.linePrefix) && line.includes(R01_EXEMPT.mustContain)) {
            exemptions.push({ rel, token, line: index + 1 });
            continue;
          }
          hits.push({ rel, token, line: index + 1, text: trimmed });
        }
      }
    }
  }
  assert.equal(exemptions.length, 1, 'R-01 历史注释豁免须恰好命中 1 行: ' + R01_EXEMPT.reason);
  assert.deepEqual(hits, [], '旧 ABI/死标记 token 在源码面必须零命中');
});
