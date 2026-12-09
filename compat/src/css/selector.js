/**
 * Selector helpers for the build-time compiler: normalisation, specificity
 * triples and pseudo-element splitting.
 *
 * Specificity is the CSS standard triple [id, class, tag]; it is computed once
 * at build time so the runtime only compares arrays.
 */

const PSEUDO_ELEMENT_RE = /::?(before|after|marker|placeholder|selection|first-line|first-letter)\b/i;

/** Collapse whitespace and normalise combinators. */
export function normalizeSelector(selector) {
  return String(selector)
    .trim()
    .replace(/\s*([>+~])\s*/g, ' $1 ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitSelectorList(text) {
  const parts = [];
  let depth = 0;
  let buffer = '';
  for (const char of String(text)) {
    if (char === '(' || char === '[') depth++;
    else if (char === ')' || char === ']') depth = Math.max(0, depth - 1);
    if (char === ',' && depth === 0) { parts.push(buffer.trim()); buffer = ''; continue; }
    buffer += char;
  }
  if (buffer.trim()) parts.push(buffer.trim());
  return parts.filter(Boolean);
}

export { splitSelectorList };

/** Remove a pseudo-element from a selector. */
export function splitPseudoElement(selector) {
  const text = normalizeSelector(selector);
  const match = PSEUDO_ELEMENT_RE.exec(text);
  if (!match) return { selector: text, pseudo: null };
  const pseudo = '::' + match[1].toLowerCase();
  const base = normalizeSelector(text.slice(0, match.index) + ' ' + text.slice(match.index + match[0].length));
  if (base) return { selector: base, pseudo };
  // Any other pseudo-element (`::-webkit-scrollbar`, `::part(x)`, ...) is not an
  // element we can match. Dropping it here keeps rules like
  // `*::-webkit-scrollbar { width: 10px; height: 10px }` out of the ordinary rule
  // list, where they resized every box on the page to 10x10.
  const generic = /::[a-zA-Z-]+(?:\([^)]*\))?/.exec(text);
  if (!generic) return { selector: text, pseudo: null };
  const stripped = normalizeSelector(text.slice(0, generic.index) + ' ' + text.slice(generic.index + generic[0].length));
  return { selector: stripped || '*', pseudo: generic[0].toLowerCase() };
}

function addSpec(target, other) {
  target[0] += other[0];
  target[1] += other[1];
  target[2] += other[2];
  return target;
}

/** Standard specificity triple [id, class, tag]. */
export function specificityOf(selector) {
  const text = String(selector ?? '').replace(/"[^"]*"|'[^']*'/g, '""');
  const spec = [0, 0, 0];
  let working = text;
  // Pseudo-elements count as tags.
  working = working.replace(/::[a-z-]+(?:\([^)]*\))?/gi, () => {
    spec[2] += 1;
    return ' ';
  });
  // :not()/:is()/:has() take the specificity of their strongest argument.
  working = working.replace(/:(not|is|matches|has)\(([^)]*)\)/gi, (_, __, inner) => {
    let best = [0, 0, 0];
    for (const part of splitSelectorList(inner)) {
      const candidate = specificityOf(part);
      if (compareSpecificity(candidate, best) > 0) best = candidate;
    }
    addSpec(spec, best);
    return ' ';
  });
  // :where() contributes nothing.
  working = working.replace(/:where\([^)]*\)/gi, ' ');
  spec[0] += (working.match(/#[\w-]+/g) || []).length;
  spec[1] += (working.match(/\.[\w-]+/g) || []).length;
  spec[1] += (working.match(/\[[^\]]*\]/g) || []).length;
  spec[1] += (working.match(/:([\w-]+)(\([^)]*\))?/g) || []).length;
  const tags = working
    .replace(/#[\w-]+|\.[\w-]+|\[[^\]]*\]|:([\w-]+)(\([^)]*\))?/g, ' ')
    .match(/(?:^|[\s>+~])([a-z][\w-]*)/gi) || [];
  spec[2] += tags.length;
  return spec;
}

/** Negative when a sorts before b, positive when a wins the cascade. */
export function compareSpecificity(a = [0, 0, 0], b = [0, 0, 0]) {
  return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
}

/** Full cascade comparison: !important, specificity, then source order. */
export function compareCascade(a, b) {
  const importantA = a.important ? 1 : 0;
  const importantB = b.important ? 1 : 0;
  if (importantA !== importantB) return importantA - importantB;
  const spec = compareSpecificity(a.specificity || [0, 0, 0], b.specificity || [0, 0, 0]);
  if (spec) return spec;
  return (a.order ?? 0) - (b.order ?? 0);
}

export default { normalizeSelector, splitPseudoElement, specificityOf, compareSpecificity, compareCascade, splitSelectorList };
