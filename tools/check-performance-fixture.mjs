#!/usr/bin/env node
/** Verify that the generated browser fixture still matches the current runtime source. */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const site = path.resolve(process.env.TYPORA_TEST_SITE || path.join(root, 'out', 'performance-fixtures', 'site'));
const pairs = [
  ['src', path.join(site, 'typora', 'src')],
  ['compat/src', path.join(site, 'typora', 'compat', 'src')],
  ['layout-kernel/dist/layout_kernel.wasm', path.join(site, 'typora', 'layout_kernel.wasm')]
];

const filesUnder = (target) => {
  if (!existsSync(target)) return [];
  const stat = statSync(target);
  if (stat.isFile()) return [''];
  const files = [];
  const walk = (current, relative) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const childRelative = relative ? path.join(relative, entry.name) : entry.name;
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) walk(child, childRelative);
      else if (entry.isFile()) files.push(childRelative);
    }
  };
  walk(target, '');
  return files.sort();
};

const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const mismatches = [];
let checked = 0;
for (const [sourceRelative, fixture] of pairs) {
  const source = path.join(root, sourceRelative);
  const sourceFiles = filesUnder(source);
  const fixtureFiles = filesUnder(fixture);
  if (!sourceFiles.length || sourceFiles.length !== fixtureFiles.length || sourceFiles.some((file, index) => file !== fixtureFiles[index])) {
    mismatches.push(`${sourceRelative}: file list differs`);
    continue;
  }
  for (const relative of sourceFiles) {
    const sourceFile = relative ? path.join(source, relative) : source;
    const fixtureFile = relative ? path.join(fixture, relative) : fixture;
    checked += 1;
    if (!existsSync(fixtureFile) || digest(sourceFile) !== digest(fixtureFile)) mismatches.push(`${sourceRelative}${relative ? '/' + relative : ''}`);
  }
}

if (mismatches.length) {
  console.error(`[perf-fixtures] source mismatch (${mismatches.length}): ${mismatches.slice(0, 12).join(', ')}`);
  process.exitCode = 1;
} else {
  console.log(`[perf-fixtures] source equality PASS (${checked} files) · ${site}`);
}
