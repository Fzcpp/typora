function labelOf(fn) {
  if (!fn) return '(unknown)';
  const name = fn.functionName || fn.name || '(anonymous)';
  const url = String(fn.url || '');
  let base = '';
  if (url) { const parts = url.split(/[\\/]/); base = parts[parts.length - 1] || ''; }
  const line = typeof fn.lineNumber === 'number' && fn.lineNumber >= 0 ? ':' + (fn.lineNumber + 1) : '';
  return name + (base ? ' @' + base + line : line);
}

export function summarizeCpuProfile(profile) {
  const nodes = Array.isArray(profile && profile.nodes) ? profile.nodes : [];
  const samples = Array.isArray(profile && profile.samples) ? profile.samples : [];
  const deltas = Array.isArray(profile && profile.timeDeltas) ? profile.timeDeltas : [];
  const byId = new Map(nodes.map(n => [n.id, n]));
  // CDP CPU profiles link the tree through parent.children (there is no node.parent),
  // so the parent map has to be derived from the children arrays.
  const parentById = new Map();
  for (const n of nodes) for (const cid of (n.children || [])) parentById.set(cid, n.id);
  const self = new Map();
  const totalUs = deltas.reduce((a, b) => a + (Number(b) || 0), 0);
  for (let i = 0; i < samples.length; i++) {
    const id = samples[i];
    const us = Number(deltas[i]) || 0;
    self.set(id, (self.get(id) || 0) + us);
  }
  const topSelf = [...self.entries()].map(([id, us]) => ({ fn: labelOf(byId.get(id) && byId.get(id).callFrame), selfUs: us, pct: totalUs ? +(100 * us / totalUs).toFixed(2) : 0 })).sort((a, b) => b.selfUs - a.selfUs).slice(0, 20);
  const edgeCount = new Map();
  for (const n of nodes) {
    const pid = parentById.get(n.id);
    const parent = pid != null ? byId.get(pid) : null;
    const child = n.callFrame;
    if (!parent || !parent.callFrame || !child) continue;
    const key = labelOf(parent.callFrame) + ' ==> ' + labelOf(child);
    edgeCount.set(key, (edgeCount.get(key) || 0) + 1);
  }
  const topEdges = [...edgeCount.entries()].map(([edge, count]) => ({ edge, distinctCallSites: count })).sort((a, b) => b.distinctCallSites - a.distinctCallSites).slice(0, 15);
  const inclusiveUs = new Map();
  for (const [id, us] of self.entries()) {
    let curId = id;
    const guard = new Set();
    while (curId != null && !guard.has(curId)) {
      guard.add(curId);
      inclusiveUs.set(curId, (inclusiveUs.get(curId) || 0) + us);
      curId = parentById.get(curId);
    }
  }
  const topInclusive = [...inclusiveUs.entries()].map(([id, us]) => ({ fn: labelOf(byId.get(id) && byId.get(id).callFrame), inclusiveUs: us, pct: totalUs ? +(100 * us / totalUs).toFixed(2) : 0 })).sort((a, b) => b.inclusiveUs - a.inclusiveUs).slice(0, 15);
  return { totalUs, sampleCount: samples.length, nodeCount: nodes.length, topSelf, topInclusive, topEdges };
}
