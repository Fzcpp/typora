/**
 * 兼容层单文件入口：小游戏打包（IIFE）时用静态 import 一次拿全，
 * 避免运行时的动态 `import(url)`（小游戏不支持）。
 */
export { boot } from './boot.js';
export { createBrowserPlatform } from './platform/browser.js';
export { createWxPlatform } from './platform/wx.js';
export { registerBackend, setDefaultBackend, layout } from './layout/index.js';
export { setLayoutHost } from './ui/layout-host.js';
export { isDirty } from './ui/painter.js';
export { layoutStyleOf, baseLayoutStyleOf, clearLayoutSources, layoutVersion, layoutPlan, setTextWidthHook, setContainerSize, takePaintSources, peekPaintSources, clearDirtyNodes, rootFontSizeOf, resolvedFontPxOf, mediaViewportOf, TreeMutationObserver, takeInvalidations, pendingInvalidationCount, recordViewportInvalidation } from './ui/tree.js';
export { createInput } from './ui/events.js';
export { createInput as createInputEvents } from './ui/events.js';
export { transformMatrix, transformOrigin } from './css/transform.js';
export { tickAnimations } from './ui/animation.js';
export { disposeCompatGlContexts } from './dom/canvas.js';
export { clearMeasureCache, invalidateMeasureCache } from './ui/text.js';
