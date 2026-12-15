/**
 * Hit testing + pointer event dispatch on the retained UI tree.
 * Browser hover is emulated with a `hover` class so compiled `:hover` rules
 * (rewritten at build time) keep working.
 */

// Namespace import on purpose: `visualRectOf` is an additive export from
// tree.js. A static named import would make this whole module fail to load in
// builds that predate it; a missing namespace member is just `undefined`, and
// visualBoxOf falls back to the untransformed layout box.
import * as tree from './tree.js';
import { flushLayout } from './layout-host.js';

/**
 * The painted box of a node, in the same coordinates as `node.layout`.
 *
 * `tree.visualRectOf` accumulates ancestor transforms, so a flying card is hit
 * where it is *seen*, not where layout left it. Reading it is side-effect free:
 * nothing here calls markDirty/flushLayout or writes to the node.
 */
function visualBoxOf(node) {
  const provider = tree.visualRectOf;
  if (typeof provider === 'function') {
    let rect;
    try {
      rect = provider(node);
    } catch {
      rect = null; // A bad rect must never break pointer dispatch.
    }
    const box = Array.isArray(rect)
      ? { x: rect[0], y: rect[1], w: rect[2], h: rect[3] }
      : rect && {
        x: rect.x ?? rect.left,
        y: rect.y ?? rect.top,
        w: rect.w ?? rect.width,
        h: rect.h ?? rect.height
      };
    if (box && [box.x, box.y, box.w, box.h].every(Number.isFinite)) return box;
  }
  return node.layout;
}

function inBox(box, x, y) {
  if (!box) return false;
  const { x: nx, y: ny, w, h } = box;
  if (![nx, ny, w, h].every(Number.isFinite)) return false;
  return x >= nx && x <= nx + w && y >= ny && y <= ny + h;
}

function containsPoint(node, x, y) {
  // 视觉盒是主判据；布局盒作为兜底。悬停 transform 会把元素从光标下移开，
  // 若只认视觉盒，`.mover:hover` 刚生效就会立刻丢 hover（光标停在旧位置）。
  // 兜底用「扣掉祖先滚动偏移的布局盒」：既不丢 transform 元素的 hover，
  // 也不会让已经滚走的行在旧位置仍然能点到。
  if (inBox(visualBoxOf(node), x, y)) return true;
  const layout = node.layout;
  if (!layout) return false;
  const scroll = typeof tree.ancestorScrollOf === 'function'
    ? tree.ancestorScrollOf(node)
    : { x: 0, y: 0 };
  return inBox({ x: layout.x - scroll.x, y: layout.y - scroll.y, w: layout.w, h: layout.h }, x, y);
}

/**
 * Hit traversal must follow CSS paint order, not DOM order. Normal-flow boxes
 * paint before positioned boxes; z-index then orders positioned siblings.
 * This mirrors the canvas painter's stacking phases (CSS 2.1 appendix E,
 * simplified like painter.paintOrder).
 */
function stackingKey(node) {
  if (!node || node.nodeType === 3) return 0;
  const raw = tree.layoutStyleOf(node).zIndex;
  const text = raw == null ? '' : String(raw).trim();
  if (text === '' || text === 'auto') return 0;
  const numeric = Number(text);
  return Number.isFinite(numeric) ? numeric : 0;
}

function stackingPhase(node, z) {
  if (!node || node.nodeType !== 1) return 1;
  const position = String(tree.layoutStyleOf(node).position || 'static').trim().toLowerCase();
  if (position === 'static') return 1;
  if (z < 0) return 0;
  if (z > 0) return 3;
  return 2;
}

function hitOrderChildren(children) {
  const entries = [];
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    const z = stackingKey(child);
    entries.push({ child, index, z, phase: stackingPhase(child, z) });
  }
  entries.sort((left, right) => (left.phase - right.phase) || (left.z - right.z) || (left.index - right.index));
  return entries;
}

/** Find the topmost visible node at a viewport point. */
export function hitTest(root, x, y) {
  const probe = globalThis.__typoraInputProbe || null;
  if (probe) probe.hitTestCalls = (probe.hitTestCalls || 0) + 1;
  return hitTestAt(root, x, y, probe);
}

function hitTestAt(root, x, y, probe) {
  if (probe) probe.nodesVisited = (probe.nodesVisited || 0) + 1;
  // One computed-style read covers hidden/display/visibility and pointer-events.
  // Reading root.style.pointerEvents only saw the boot-time flattened value, so
  // classList changes (pointer-events from a class) did not change hit targets.
  if (root.hidden) return null;
  const style = tree.layoutStyleOf(root);
  const display = String(style.display || '').trim().toLowerCase();
  if (display === 'none') return null;
  const visibility = String(style.visibility || 'visible').trim().toLowerCase();
  if (visibility === 'hidden') return null;
  // body/html 的高度由内容决定，绝对定位的子树可以完全落在 0 高度之外；
  // 浏览器里它们照样能收到指针事件。文档根不参与命中裁剪，子节点仍逐层判断。
  const doc = root.ownerDocument;
  const documentRoot = !root.parentElement || (doc && (doc.body === root || doc.documentElement === root));
  if (!documentRoot && !containsPoint(root, x, y)) return null;
  const ordered = hitOrderChildren(root._children || []);
  for (let index = ordered.length - 1; index >= 0; index--) {
    const hit = hitTestAt(ordered[index].child, x, y, probe);
    if (hit) return hit;
  }
  return String(style.pointerEvents || '').trim().toLowerCase() === 'none' ? null : root;
}

function hasOwnEventHandler(node) {
  if (!node) return false;
  for (const key of Object.keys(node)) {
    if (key.length > 2 && key.startsWith('on') && typeof node[key] === 'function') return true;
  }
  return false;
}

function nearestInteractive(node) {
  let current = node;
  while (current) {
    const tag = String(current.tagName || '').toLowerCase();
    // A compiled `<button>` carries no role (only widget-built ones do), so the
    // hit test skipped it and it never received a pointer event — it looked
    // interactive and was dead. Disabled controls stay inert, as in a browser.
    // `disabled` 有两种来源：HTML 里的空串（禁用），和 `el.disabled = false` 反射出来的
    // 布尔 false（可用）。只判「属性存在」会让脚本启用过的按钮永久锁死，点什么都没反应。
    const rawDisabled = current.attrs ? current.attrs.disabled : undefined;
    const disabled = rawDisabled != null && rawDisabled !== false && rawDisabled !== 'false';
    const ariaDisabled = current.attrs && current.attrs['aria-disabled'] === 'true';
    const interactive = !disabled && !ariaDisabled && (current.role === 'button' || current.role === 'list' || current.role === 'scroll'
      || current._listeners?.size > 0 || current.attrs.interactive
      || hasOwnEventHandler(current)
      || tag === 'button' || tag === 'a' || current.attrs.role === 'button');
    if (interactive) return current;
    current = current.parentElement;
  }
  return null;
}

/** Wire platform touch events into the UI tree. */
export function createInput(platform, getRoot, getCanvas) {
  let hovered = null;
  let pressed = null;
  let pressedClass = null;
  let startPoint = null;
  let lastPoint = null;
  // Touch-only devices must not keep a sticky hover after a tap: there is no
  // cursor to move away, so Chrome would not leave the control hovered either.
  const coarsePointer = Boolean(platform.getSystemInfoSync?.().pointerCoarse)
    || globalThis.__typoraForceCoarsePointer === true;

  /** `:active` and `:focus` only exist if someone sets them: a tap both presses
   *  and focuses a control, and the focus has to survive the release. The class
   *  is `pressed`, not `active` — games use `.active` for their own state. */
  const setPressed = (node) => {
    if (pressedClass === node) return;
    if (pressedClass) pressedClass.classList.remove('pressed');
    pressedClass = node;
    if (pressedClass) pressedClass.classList.add('pressed');
  };

  const toLocal = (event) => {
    const canvas = getCanvas();
    const rect = canvas?.getBoundingClientRect?.();
    const point = event.changedTouches?.[0] || event.touches?.[0] || { x: 0, y: 0 };
    return {
      x: point.x - (rect?.left || 0),
      y: point.y - (rect?.top || 0)
    };
  };

  const setHover = (node) => {
    if (hovered === node) return;
    if (hovered) hovered.classList.remove('hover');
    hovered = node;
    if (hovered) hovered.classList.add('hover');
  };

  /**
   * Re-evaluate `:hover` against the tree that exists *now*, at the last known
   * pointer position. A click handler may rebuild the subtree (`innerHTML=''`),
   * which drops the hovered node and leaves `hovered` pointing at a detached
   * node; Chrome re-evaluates the element under a stationary cursor for us.
   */
  const refreshHover = (knownHit = undefined, canReuse = false) => {
    const root = getRoot();
    if (hovered && (!root || !root.contains(hovered))) {
      hovered.classList.remove('hover');
      hovered = null;
    }
    if (coarsePointer) { setHover(null); return; }
    if (!root || !lastPoint) return;
    // pointerup/click 处理器没有改树且没有待排 layout 时，pointerup 的命中就是
    // 当前光标下的目标；省掉一次同步 flushLayout + 整树 hitTest。
    if (canReuse) {
      setHover(knownHit || null);
      return;
    }
    // The replacement nodes have no layout until the next frame. Hit testing
    // them here needs the same synchronous layout a browser getBoundingClientRect
    // would force, otherwise every box is still 0×0 and we would clear hover.
    flushLayout();
    setHover(nearestInteractive(hitTest(root, lastPoint.x, lastPoint.y)));
  };

  platform.onTouchStart((event) => {
    const point = toLocal(event);
    lastPoint = point;
    startPoint = point;
    const target = nearestInteractive(hitTest(getRoot(), point.x, point.y));
    pressed = target;
    setPressed(target);
    // Focus follows a press, so `:focus` rules (focus rings) reach the same
    // element the browser would focus.
    if (target && typeof target.focus === 'function') target.focus();
    if (target) {
      target.dispatchEvent({
        type: 'pointerdown',
        clientX: point.x,
        clientY: point.y,
        // 主键按下：游戏普遍用 `event.button === 0` 过滤左键（羊了个羊的拾取就是这么
        // 开头的）。缺了它所有指针处理都会在第一个判断处静默退出。
        button: 0,
        buttons: 1,
        pointerType: 'mouse',
        isPrimary: true,
        touches: event.touches,
        changedTouches: event.changedTouches,
        bubbles: true
      });
    }
  });

  platform.onTouchMove((event) => {
    const point = toLocal(event);
    lastPoint = point;
    // 粗指针（触摸）没有 hover：旧路径仍为 hover 做一次命中并切 .hover class；
    // 拖动时 pressed 已确定，这等于每次触摸移动都白跑一整棵树的 hitTest。
    const coarseSkipHover = coarsePointer && globalThis.__typoraDisableCoarseHoverSkip !== true;
    let hit = null;
    if (!coarseSkipHover) {
      hit = nearestInteractive(hitTest(getRoot(), point.x, point.y));
      setHover(hit);
    } else if (hovered) {
      setHover(null);
    }
    // 未按下时旧路径为 hover 与 pointermove 各做一次完整命中；同一事件内复用。
    const target = pressed || (globalThis.__typoraDisableInputFastPath === true
      ? nearestInteractive(hitTest(getRoot(), point.x, point.y))
      : (hit || (hit = nearestInteractive(hitTest(getRoot(), point.x, point.y)))));
    if (target) {
      target.dispatchEvent({
        type: 'pointermove', clientX: point.x, clientY: point.y,
        touches: event.touches, changedTouches: event.changedTouches, bubbles: true
      });
    }
  });

  platform.onTouchEnd((event) => {
    const point = toLocal(event);
    lastPoint = point;
    const hit = nearestInteractive(hitTest(getRoot(), point.x, point.y));
    const target = pressed || hit;
    const epochBefore = typeof tree.mutationEpoch === 'function' ? tree.mutationEpoch() : null;
    if (target) {
      target.dispatchEvent({
        type: 'pointerup', clientX: point.x, clientY: point.y,
        touches: event.touches, changedTouches: event.changedTouches, bubbles: true
      });
      const moved = startPoint ? Math.hypot(point.x - startPoint.x, point.y - startPoint.y) : Infinity;
      if (hit === pressed && target === pressed && moved < 12) {
        target.dispatchEvent({ type: 'click', clientX: point.x, clientY: point.y, bubbles: true });
      }
    }
    // Must run AFTER click: the handler may have replaced the hovered node.
    // 处理器没有改动树且没有待排 layout 时，pointerup 的命中结果可以复用。
    const rootAfter = getRoot();
    const layoutPending = !!(rootAfter && rootAfter.dirty && rootAfter.dirty.layout);
    const unchanged = epochBefore != null && typeof tree.mutationEpoch === 'function'
      && tree.mutationEpoch() === epochBefore;
    const reuseHit = globalThis.__typoraDisableRefreshHoverFastPath !== true
      && unchanged && !layoutPending;
    refreshHover(hit, reuseHit);
    setPressed(null);
    pressed = null;
    startPoint = null;
  });

  // 滚轮：先找最近的滚动容器；没有滚动容器时把 wheel 派发给命中节点，
  // 3D 浏览/缩放类游戏自己处理。浏览器默认滚动由 platform 的 passive:false 拦住。
  if (typeof platform.onWheel === 'function') {
    platform.onWheel((event) => {
      const canvas = getCanvas();
      const rect = canvas?.getBoundingClientRect?.();
      const x = Number(event.clientX || 0) - (rect?.left || 0);
      const y = Number(event.clientY || 0) - (rect?.top || 0);
      const hit = hitTest(getRoot(), x, y);
      if (!hit) return;
      let scroller = null;
      for (let current = hit; current; current = current.parentElement) {
        if (tree.isScrollContainer(tree.layoutStyleOf(current))) { scroller = current; break; }
      }
      if (scroller) {
        scroller.scrollTop = scroller.scrollTop + (Number(event.deltaY) || 0);
        scroller.scrollLeft = scroller.scrollLeft + (Number(event.deltaX) || 0);
        return;
      }
      hit.dispatchEvent({
        type: 'wheel', clientX: x, clientY: y,
        deltaX: Number(event.deltaX) || 0, deltaY: Number(event.deltaY) || 0,
        deltaMode: Number(event.deltaMode) || 0, bubbles: true
      });
    });
  }

  return {
    hitTest: (x, y) => nearestInteractive(hitTest(getRoot(), x, y)),
    getHovered: () => hovered
  };
}

export default { hitTest, createInput };
