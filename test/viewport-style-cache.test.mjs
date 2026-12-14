import test from 'node:test';
import assert from 'node:assert/strict';
import { createViewportStyleCache } from '../src/page/css.js';

test('viewport style cache reuses only the same style object and viewport', () => {
  const cache = createViewportStyleCache();
  const source = { fontSize: '5vw' };
  const stats = { hits: 0, misses: 0 };
  let builds = 0;
  const build = () => ({ fontSize: `${++builds}px` });

  const first = cache.get(source, 390, 844, build, stats);
  const hit = cache.get(source, 390, 844, build, stats);
  const resized = cache.get(source, 800, 844, build, stats);
  const replaced = cache.get({ ...source }, 800, 844, build, stats);

  assert.equal(hit, first);
  assert.notEqual(resized, first);
  assert.notEqual(replaced, resized);
  assert.equal(builds, 3);
  assert.deepEqual(stats, { hits: 1, misses: 3 });
});

test('viewport style cache clear invalidates a cached style object', () => {
  const cache = createViewportStyleCache();
  const source = { width: '100vw' };
  const stats = { hits: 0, misses: 0 };
  let builds = 0;
  const build = () => ({ width: `${++builds}px` });

  cache.get(source, 390, 844, build);
  cache.clear(source);
  cache.get(source, 390, 844, build, stats);

  assert.equal(builds, 2);
  assert.deepEqual(stats, { hits: 0, misses: 1 });
});
