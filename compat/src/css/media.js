/**
 * Media-query evaluation shared by the build-time compiler (viewport is
 * frozen) and the DOM shim (matchMedia evaluates the live viewport).
 */

const FEATURES = new Set([
  'width', 'min-width', 'max-width', 'height', 'min-height', 'max-height',
  'orientation', 'prefers-reduced-motion', 'prefers-color-scheme', 'pointer', 'hover',
  'aspect-ratio', 'min-aspect-ratio', 'max-aspect-ratio', 'resolution'
]);

/**
 * @param {string} query
 * @param {{viewport?:{width?:number,height?:number}, reducedMotion?:boolean, colorScheme?:string, pointerCoarse?:boolean, devicePixelRatio?:number}} options
 */
export function mediaMatches(query, options = {}) {
  const viewport = options.viewport || {};
  const width = viewport.width ?? viewport.windowWidth ?? viewport.screenWidth;
  const height = viewport.height ?? viewport.windowHeight ?? viewport.screenHeight;
  return String(query).split(',').some((part) => {
    const text = part.trim().toLowerCase();
    if (!text) return false;
    const negated = /^not\b/.test(text);
    if (/\bprint\b/.test(text)) return false;
    const conditions = text.match(/\(([^)]+)\)/g) || [];
    if (!conditions.length) return !negated; // all / screen
    const result = conditions.every((condition) => {
      const match = /^\(\s*([\w-]+)\s*:\s*([^)]+)\)$/.exec(condition);
      if (!match) return false;
      const feature = match[1];
      const value = match[2].trim();
      if (!FEATURES.has(feature)) return false;
      if (feature === 'max-width') return width != null && width <= parseFloat(value);
      if (feature === 'min-width') return width != null && width >= parseFloat(value);
      if (feature === 'width') return width != null && Math.abs(width - parseFloat(value)) < 0.5;
      if (feature === 'max-height') return height != null && height <= parseFloat(value);
      if (feature === 'min-height') return height != null && height >= parseFloat(value);
      if (feature === 'height') return height != null && Math.abs(height - parseFloat(value)) < 0.5;
      if (feature === 'orientation') return width != null && height != null
        && (value === 'portrait' ? height >= width : width > height);
      if (feature === 'prefers-reduced-motion') {
        return (options.reducedMotion ? 'reduce' : 'no-preference') === value;
      }
      if (feature === 'prefers-color-scheme') return (options.colorScheme || 'light') === value;
      if (feature === 'pointer') return (options.pointerCoarse ? 'coarse' : 'fine') === value;
      if (feature === 'hover') return (options.pointerCoarse ? 'none' : 'hover') === value;
      if (feature === 'aspect-ratio' || feature === 'min-aspect-ratio' || feature === 'max-aspect-ratio') {
        if (width == null || height == null || !height) return false;
        const ratio = width / height;
        const parts = String(value).split('/').map((n) => parseFloat(n));
        const target = parts.length > 1 ? parts[0] / parts[1] : parts[0];
        if (!Number.isFinite(target)) return false;
        if (feature === 'min-aspect-ratio') return ratio >= target - 1e-6;
        if (feature === 'max-aspect-ratio') return ratio <= target + 1e-6;
        return Math.abs(ratio - target) < 1e-6;
      }
      if (feature === 'resolution') {
        const dppx = /dppx$/.test(value) ? parseFloat(value) : /dpi$/.test(value) ? parseFloat(value) / 96 : parseFloat(value);
        return Math.abs((options.devicePixelRatio || 1) - dppx) < 0.01;
      }
      return false;
    });
    return negated ? !result : result;
  });
}

export default { mediaMatches };
