#!/usr/bin/env node
/**
 * layout-replay — DEPRECATED in Gate A Stage M.
 *
 * Legacy JSON payload capture/replay ({game, seed, payloads:[...JSON delta strings]})
 * and its direct wasm JSON export dependency are retired in Stage M. This tool must
 * not silently accept or produce the old JSON format; any capture/replay invocation
 * fails explicitly with exit code 2.
 *
 * Binary LK2 frame capture/replay (schema {version:2, frames:[...]}) is not implemented
 * in Stage M; it is pending Chief decision / a dedicated follow-up before Stage R
 * removes the remaining wasm JSON exports. --help stays available for discovery.
 */
const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('usage: node tools/layout-replay.mjs --help');
  console.log('[layout-replay] DEPRECATED (Stage M): legacy JSON payload capture/replay removed; binary LK2 frame recapture not yet implemented.');
  process.exit(0);
}
const inputAt = argv.indexOf('--input');
const input = inputAt >= 0 ? argv[inputAt + 1] : null;
console.error('[layout-replay] DEPRECATED: legacy JSON payload format is no longer supported' + (input ? ' (input: ' + input + ')' : '') + '.');
console.error('[layout-replay] Refusing to silently capture/replay old JSON format; binary LK2 frame recapture requires Chief decision / follow-up.');
process.exit(2);
