/**
 * Hit testing + pointer event dispatch on the retained UI tree.
 * Browser hover is emulated with a `hover` class so compiled `:hover` rules
 * (rewritten at build time) keep working.
 */

function containsPoint(node, x, y) {
  const { x: nx, y: ny, w, h } = node.layout;
  return x >= nx && x <= nx + w && y >= ny && y <= ny + h;
}

/** Find the topmost visible node at a viewport point. */
export function hitTest(root, x, y) {
  if (!root.painted || !containsPoint(root, x, y)) return null;
  for (let index = root._children.length - 1; index >= 0; index--) {
    const hit = hitTest(root._children[index], x, y);
    if (hit) return hit;
  }
  return root.style.pointerEvents === 'none' ? null : root;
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

  /** `:active` and `:focus` only exist if someone sets them: a tap both presses
   *  and focuses a control, and the focus has to survive the release. */
  const setPressed = (node) => {
    if (pressedClass === node) return;
    if (pressedClass) pressedClass.classList.remove('active');
    pressedClass = node;
    if (pressedClass) pressedClass.classList.add('active');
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

  platform.onTouchStart((event) => {
    const point = toLocal(event);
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
    setHover(nearestInteractive(hitTest(getRoot(), point.x, point.y)));
    const target = pressed || nearestInteractive(hitTest(getRoot(), point.x, point.y));
    if (target) {
      target.dispatchEvent({
        type: 'pointermove', clientX: point.x, clientY: point.y,
        touches: event.touches, changedTouches: event.changedTouches, bubbles: true
      });
    }
  });

  platform.onTouchEnd((event) => {
    const point = toLocal(event);
    const hit = nearestInteractive(hitTest(getRoot(), point.x, point.y));
    const target = pressed || hit;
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
    setPressed(null);
    pressed = null;
    startPoint = null;
  });

  return {
    hitTest: (x, y) => nearestInteractive(hitTest(getRoot(), x, y)),
    getHovered: () => hovered
  };
}

export default { hitTest, createInput };
