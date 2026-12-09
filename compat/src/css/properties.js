/**
 * Property classification for the build-time compiler.
 *
 * IMPLEMENTED - the runtime can paint or lay it out.
 * IGNORED     - accepted as a no-op because it has no effect on canvas output.
 * DEFERRED    - a real feature this round does not implement; it is reported
 *               as deferred instead of "unknown", so the build log stays
 *               honest without drowning in grid/animation noise.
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
  'gridTemplateColumns', 'gridTemplateRows', 'gridColumn', 'gridRow',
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
  'textShadow', 'textIndent', 'textOverflow',
  'textDecoration', 'textDecorationLine', 'textDecorationColor', 'textDecorationStyle',
  'textDecorationThickness', 'textUnderlineOffset', 'WebkitTextStroke', 'textStroke',
  // getComputedStyle 只给长属性，简写在 Chrome 里读不到。
  'WebkitTextStrokeWidth', 'WebkitTextStrokeColor', 'whiteSpace', 'direction',
  // vertical-align decides where an atomic inline box sits in its line box.
  'verticalAlign',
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
  'listStyleType', 'listStyle'
]);

export const IGNORED = new Set([
  'userSelect', 'WebkitUserSelect', 'touchAction', 'WebkitTapHighlightColor',
  'WebkitFontSmoothing', 'MozOsxFontSmoothing', 'appearance', 'WebkitAppearance',
  'colorScheme', 'accentColor', 'caretColor', 'willChange', 'backfaceVisibility',
  'contain', 'containIntrinsicSize', 'contentVisibility', 'fontVariant', 'fontVariantNumeric',
  'fontStretch', 'fontKerning', 'textRendering', 'imageRendering', 'overscrollBehavior',
  'overscrollBehaviorX', 'overscrollBehaviorY', 'scrollbarWidth', 'scrollbarColor',
  'scrollBehavior', 'WebkitOverflowScrolling', 'textSizeAdjust', 'WebkitTextSizeAdjust',
  'printColorAdjust', 'colorAdjust', 'userDrag', 'WebkitUserDrag', 'hyphens', 'tabSize',
  'whiteSpaceCollapse', 'MozAppearance', 'textWrapMode', 'baselineShift'
]);

export const DEFERRED = new Set([
  // Grid and advanced layout that this round does not implement.
  'gridTemplateAreas', 'gridArea',
  'gridAutoFlow', 'gridAutoRows', 'gridAutoColumns', 'placeContent', 'placeSelf',
  // Motion is explicitly out of scope for this round.
  'animation', 'animationName', 'animationDuration', 'animationDelay', 'animationTimingFunction',
  'animationIterationCount', 'animationDirection', 'animationFillMode', 'animationPlayState',
  'transition', 'transitionProperty', 'transitionDuration', 'transitionDelay', 'transitionTimingFunction',
  // Inline/text features the canvas painter does not model yet.
  'WebkitBoxOrient',
  'WebkitTextFillColor', 'textFillColor',
  'listStylePosition', 'listStyleImage',
  'backgroundOrigin',
  // Inline SVG presentation attributes.
  'fill', 'fillOpacity', 'fillRule', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin',
  'strokeDasharray', 'strokeDashoffset', 'strokeOpacity', 'clipRule',
  // Tables, masks and multi-column layouts.
  'borderCollapse', 'borderSpacing', 'tableLayout', 'captionSide',
  'mask', 'WebkitMask', 'maskImage', 'WebkitMaskImage', 'maskSize', 'maskPosition', 'maskRepeat',
  'columns', 'columnCount', 'columnWidth', 'columnRule', 'columnFill', 'columnSpan',
  'resize', 'zoom'
]);

export const SUPPORTED = new Set([...IMPLEMENTED, ...IGNORED]);

/** @returns {'custom'|'implemented'|'ignored'|'deferred'|'unsupported'} */
export function classify(key) {
  const name = String(key);
  if (name.startsWith('--')) return 'custom';
  if (IMPLEMENTED.has(name)) return 'implemented';
  if (IGNORED.has(name)) return 'ignored';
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

export default { IMPLEMENTED, IGNORED, DEFERRED, SUPPORTED, classify, BORDER_SIDES, LOGICAL_SIDES };
