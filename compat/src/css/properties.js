/**
 * Property classification for the build-time compiler.
 *
 * IMPLEMENTED - the runtime can paint or lay it out.
 * IGNORED     - accepted as a no-op because it has no effect on canvas output.
 * DEFERRED    - a real feature this round does not implement; it is reported
 *               as deferred instead of "unknown", so the build log stays
 *               honest without drowning in grid noise.
 * MOTION      - animation and transition declarations. They are not layout or
 *               paint values: compileCSS emits them as metadata (see MOTION_PROPS)
 *               and mirrors the raw strings into style only so the cascade can
 *               expose them to the runtime. No coercion, no geometry effect.
 */

export const IMPLEMENTED = new Set([
  // layout
  'display', 'position', 'left', 'top', 'right', 'bottom', 'inset', 'boxSizing',
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'aspectRatio',
  'padding', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'paddingInline', 'paddingInlineStart', 'paddingInlineEnd', 'paddingBlock', 'paddingBlockStart', 'paddingBlockEnd',
  'margin', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'marginInline', 'marginInlineStart', 'marginInlineEnd', 'marginBlock', 'marginBlockStart', 'marginBlockEnd',
  'flex', 'flexGrow', 'flexShrink', 'flexBasis', 'flexDirection', 'flexWrap', 'flexFlow',
  'alignItems', 'alignSelf', 'alignContent', 'justifyContent', 'justifySelf', 'justifyItems',
  'gap', 'rowGap', 'columnGap', 'order', 'overflow', 'overflowX', 'overflowY', 'zIndex',
  // CSS Grid tracks and spans are parsed by both layout backends.
  'gridTemplateColumns', 'gridTemplateRows', 'gridColumn', 'gridRow', 'gridAutoRows', 'gridAutoColumns',
  'gridTemplateAreas', 'gridArea', 'gridAutoFlow', 'placeContent', 'placeSelf',
  'gridColumnStart', 'gridColumnEnd', 'gridRowStart', 'gridRowEnd', 'placeItems',
  // boxes and paint
  'border', 'borderWidth', 'borderStyle', 'borderColor',
  'borderTop', 'borderRight', 'borderBottom', 'borderLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor',
  'borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle',
  'borderRadius', 'boxShadow', 'outline', 'outlineOffset', 'opacity', 'visibility',
  // Painted as gradient glyphs (see painter's textFillFor).
  'backgroundClip', 'WebkitBackgroundClip',
  'background', 'backgroundColor', 'backgroundImage', 'backgroundSize', 'backgroundPosition', 'backgroundRepeat',
  'transform', 'transformOrigin', 'filter', 'backdropFilter', 'WebkitBackdropFilter',
  'mixBlendMode', 'clipPath', 'isolation',
  // text
  'color', 'font', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle',
  'lineHeight', 'letterSpacing', 'wordSpacing', 'textAlign', 'textBaseline', 'textTransform',
  'mask', 'WebkitMask', 'maskImage', 'WebkitMaskImage', 'maskSize', 'WebkitMaskSize',
  'maskPosition', 'WebkitMaskPosition', 'maskRepeat', 'WebkitMaskRepeat',
  'maskMode', 'WebkitMaskMode', 'maskOrigin', 'maskClip', 'WebkitMaskOrigin', 'WebkitMaskClip',
  'maskComposite', 'WebkitMaskComposite',
  'fontVariantNumeric', 'fontFeatureSettings', 'fontKerning',
  'columns', 'columnCount', 'columnWidth', 'columnRule', 'columnFill', 'columnSpan', 'columnGap',
  'containerName', 'containerType',
  'textShadow', 'textIndent', 'textOverflow',
  'textDecoration', 'textDecorationLine', 'textDecorationColor', 'textDecorationStyle',
  'textDecorationThickness', 'textUnderlineOffset', 'WebkitTextStroke', 'textStroke',
  'WebkitTextFillColor', 'webkitTextFillColor', 'textFillColor',
  // SVG presentation attributes: kept in compiled rules so inline <svg> can be
  // serialized with its class fills intact (see src/page/svg-markup.js).
  'fill', 'fillOpacity', 'fillRule', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin',
  'strokeDasharray', 'strokeDashoffset', 'strokeOpacity', 'clipRule',
  // getComputedStyle 只给长属性，简写在 Chrome 里读不到。
  'WebkitTextStrokeWidth', 'WebkitTextStrokeColor', 'whiteSpace', 'direction',
  // vertical-align decides where an atomic inline box sits in its line box.
  'verticalAlign',
  // 原生 input 强调色：range.js 原生轨道/勾选底读取 computed accentColor（auto 或颜色）。
  'accentColor',
  // media
  'objectFit', 'objectPosition',
  // interaction
  'cursor', 'pointerEvents',
  // pseudo-element bookkeeping
  'content', 'counterIncrement', 'counterReset',
  // Floats leave the flow; `clear` pushes later blocks below them.
  'float', 'clear',
  // -webkit-line-clamp: the layout cuts the line boxes and the painter ellipsizes.
  'WebkitLineClamp', 'lineClamp',
  // List markers: the painter draws disc/circle/square/decimal at the content edge.
  'listStyleType', 'listStyle',
  // tables: kernel（layout.rs table_layout）消费，UA 默认在 compat ui/tree.js。
  'borderCollapse', 'borderSpacing', 'tableLayout', 'captionSide'
]);

export const IGNORED = new Set([
  'userSelect', 'WebkitUserSelect', 'touchAction', 'WebkitTapHighlightColor',
  'WebkitFontSmoothing', 'MozOsxFontSmoothing', 'appearance', 'WebkitAppearance',
  'colorScheme', 'caretColor', 'willChange', 'backfaceVisibility',
  'contain', 'containIntrinsicSize', 'contentVisibility', 'fontVariant',
  'fontStretch', 'textRendering', 'imageRendering', 'overscrollBehavior',
  'overscrollBehaviorX', 'overscrollBehaviorY', 'scrollbarWidth', 'scrollbarColor',
  'scrollBehavior', 'WebkitOverflowScrolling', 'textSizeAdjust', 'WebkitTextSizeAdjust',
  'printColorAdjust', 'colorAdjust', 'userDrag', 'WebkitUserDrag', 'hyphens', 'tabSize',
  'whiteSpaceCollapse', 'MozAppearance', 'textWrapMode', 'baselineShift'
]);

export const DEFERRED = new Set([
  // Grid and advanced layout that this round does not implement.
  // (grid-template-areas / grid-area / grid-auto-flow / place-* moved to IMPLEMENTED.)
  // Inline/text features the canvas painter does not model yet.
  'WebkitBoxOrient',
  'listStylePosition', 'listStyleImage',
  'backgroundOrigin',
  'resize', 'zoom'
]);

/**
 * Motion declarations are compiled into metadata, never into layout geometry.
 * The runtime reads the longhands (animationName / animationDuration / ... /
 * transitionProperty / ...) from the computed style produced by resolveComputedStyle.
 */
export const ANIMATION_PROPS = new Set([
  'animation', 'animationName', 'animationDuration', 'animationDelay', 'animationTimingFunction',
  'animationIterationCount', 'animationDirection', 'animationFillMode', 'animationPlayState'
]);

export const TRANSITION_PROPS = new Set([
  'transition', 'transitionProperty', 'transitionDuration', 'transitionDelay', 'transitionTimingFunction'
]);

export const MOTION_PROPS = new Set([...ANIMATION_PROPS, ...TRANSITION_PROPS]);

/**
 * Longhands of the two motion shorthands and their CSS initial values.
 *
 * A shorthand may declare a comma-separated list of animations/transitions.
 * The runtime splits each longhand with splitCssList() and pairs the values by
 * index, so every longhand must carry exactly one item per entry — omissions
 * are padded with these initial values instead of being left blank.
 * Kept here (next to the property sets) so the compiler and any inspector use
 * the same field order and defaults.
 */
export const ANIMATION_LONGHANDS = [
  'animationName', 'animationDuration', 'animationDelay', 'animationTimingFunction',
  'animationIterationCount', 'animationDirection', 'animationFillMode', 'animationPlayState'
];

export const ANIMATION_INITIAL_VALUES = {
  animationName: 'none',
  animationDuration: '0s',
  animationDelay: '0s',
  animationTimingFunction: 'ease',
  animationIterationCount: '1',
  animationDirection: 'normal',
  animationFillMode: 'none',
  animationPlayState: 'running'
};

export const TRANSITION_LONGHANDS = [
  'transitionProperty', 'transitionDuration', 'transitionTimingFunction', 'transitionDelay'
];

export const TRANSITION_INITIAL_VALUES = {
  transitionProperty: 'all',
  transitionDuration: '0s',
  transitionTimingFunction: 'ease',
  transitionDelay: '0s'
};

export const SUPPORTED = new Set([...IMPLEMENTED, ...IGNORED]);

/** @returns {'custom'|'implemented'|'ignored'|'motion'|'deferred'|'unsupported'} */
export function classify(key) {
  const name = String(key);
  if (name.startsWith('--')) return 'custom';
  if (IMPLEMENTED.has(name)) return 'implemented';
  if (IGNORED.has(name)) return 'ignored';
  if (MOTION_PROPS.has(name)) return 'motion';
  if (DEFERRED.has(name)) return 'deferred';
  return 'unsupported';
}

/** Border side shorthands -> side longhand suffix. */
export const BORDER_SIDES = {
  borderTop: 'Top', borderRight: 'Right', borderBottom: 'Bottom', borderLeft: 'Left'
};

/** Logical box shorthands -> physical side longhands (LTR only). */
export const LOGICAL_SIDES = {
  paddingInline: ['paddingLeft', 'paddingRight'],
  paddingBlock: ['paddingTop', 'paddingBottom'],
  marginInline: ['marginLeft', 'marginRight'],
  marginBlock: ['marginTop', 'marginBottom'],
  insetInline: ['left', 'right'],
  insetBlock: ['top', 'bottom']
};

export default {
  IMPLEMENTED, IGNORED, DEFERRED, MOTION_PROPS, ANIMATION_PROPS, TRANSITION_PROPS,
  ANIMATION_LONGHANDS, ANIMATION_INITIAL_VALUES, TRANSITION_LONGHANDS, TRANSITION_INITIAL_VALUES,
  SUPPORTED, classify, BORDER_SIDES, LOGICAL_SIDES
};
