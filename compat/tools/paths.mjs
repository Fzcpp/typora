/**
 * 兼容层的仓库内路径。
 *
 * 兼容层（DOM shim / 级联 / 事件 / 构建期编译）原先住在 switch 仓库里；typora 引擎只换了
 * 布局内核与渲染，这层代码现在跟着 typora 走，落在 typora/compat/：
 *
 *   lowpoly-game/          总站仓库
 *   ├─ games/<id>/site/    原版站点（输入）
 *   └─ typora/
 *      ├─ compat/          本目录：src/ 兼容层 + tools/ 编译器
 *      ├─ conformance/     判定语料
 *      └─ verify-output/   对拍产物（忽略）
 *
 * 独立检出时用 TYPORA_GAMES_ROOT（或 GAMES_DIR）覆盖语料根。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute path of this directory (typora/compat). */
export const COMPAT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 兼容层所在的仓库（typora/）。 */
export const TYPORA_ROOT = path.dirname(COMPAT_ROOT);

/** 总站仓库。 */
export const HUB_ROOT = path.dirname(TYPORA_ROOT);

/** Root of the game corpus: <hub>/games, overridable for a standalone checkout. */
export const GAMES_ROOT = path.resolve(
  process.env.TYPORA_GAMES_ROOT
  || process.env.GAMES_DIR
  || path.join(HUB_ROOT, 'games')
);

/** Where compiled builds are written. */
export const BUILD_ROOT = path.join(COMPAT_ROOT, 'build');

/** Where verification artifacts (screenshots, diffs, reports) are written. */
export const VERIFY_ROOT = path.join(TYPORA_ROOT, 'verify-output');

export default { COMPAT_ROOT, TYPORA_ROOT, HUB_ROOT, GAMES_ROOT, BUILD_ROOT, VERIFY_ROOT };
