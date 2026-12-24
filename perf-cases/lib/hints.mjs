function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

export function buildHints(aggregates, profileSummary) {
  const hints = [];
  const list = Array.isArray(aggregates) ? aggregates : [];
  for (const a of list) {
    const sid = a.scenarioId || a.id || '?';
    const eng = a.engine || {};
    const avg = eng.avg || {};
    const kinds = eng.layoutKindCounts || {};
    const nonNone = Number(eng.nonNoneLayoutFrames) || 0;
    const total = Number(eng.frameCount) || 0;
    if (total > 0 && nonNone > 0 && (sid.includes('scroll'))) {
      hints.push({ scenarioId: sid, ruleId: 'scroll-layout-non-none', severity: 'medium', kind: 'heuristic-hint', evidence: { nonNoneLayoutFrames: nonNone, frameCount: total, layoutKindCounts: kinds }, suspectedArea: 'compat dirty propagation / scroll offset write path (tree.js markScrollOffsetDirty)', suggestedNextStep: 'check whether pure scroll marks layout in this trace; compare with no-backdrop variant' });
    }
    const rb = num(avg.runBuilds);
    if (rb !== null && rb > 0.2 && sid.includes('scroll')) {
      hints.push({ scenarioId: sid, ruleId: 'scroll-runbuilds-high', severity: 'medium', kind: 'heuristic-hint', evidence: { runBuildsAvg: rb }, suspectedArea: 'scene.js segment cache (buildRun / dropRunsContaining)', suggestedNextStep: 'compare runBuilds vs no-backdrop baseline; inspect segment invalidation on scroll' });
    }
    const cm = num(avg.collectMs);
    const items = num(avg.itemsCount);
    if (cm !== null && cm > 4) {
      hints.push({ scenarioId: sid, ruleId: 'collect-high', severity: 'info', kind: 'heuristic-hint', evidence: { collectMsAvg: cm, itemsAvg: items }, suspectedArea: 'scene.js collect / viewport culling', suggestedNextStep: 'check collect item count vs visible cards; look at culling margin and subtree walk' });
    }
    const invalid = Number(a.invalidSampleCount) || 0;
    if (invalid > 0) {
      hints.push({ scenarioId: sid, ruleId: 'invalid-samples-present', severity: 'high', kind: 'heuristic-hint', evidence: { invalidSampleCount: invalid }, suspectedArea: 'test harness engagement/workload checks', suggestedNextStep: 'fix ablation verify or trace travel before trusting wall-clock numbers' });
    }
  }
  const hasBackdropPair = list.some(a => String(a.scenarioId || '').includes('backdrop'));
  if (hasBackdropPair) {
    const drawAvg = list.map(a => num(a.engine && a.engine.avg && a.engine.avg.drawCalls)).filter(v => v !== null);
    const hi = drawAvg.length ? Math.max(...drawAvg) : null;
    if (hi !== null && hi > 20) hints.push({ scenarioId: '*', ruleId: 'backdrop-pair-flat-draw-high', severity: 'info', kind: 'heuristic-hint', evidence: { drawCallsMaxAvg: hi }, suspectedArea: 'renderer per-element draw batches', suggestedNextStep: 'compare backdrop on/off pair medians; if flat, cost is draw batching not blur' });
  }
  if (profileSummary) {
    for (const row of (profileSummary.topSelf || []).slice(0, 20)) {
      if (row.pct > 15) hints.push({ scenarioId: '*', ruleId: 'cpu-self-hot', severity: 'medium', kind: 'heuristic-hint', evidence: { fn: row.fn, pct: row.pct }, suspectedArea: 'profile hot function: ' + row.fn, suggestedNextStep: 'open --profile output and inspect callers of this function' });
    }
    for (const e of (profileSummary.topEdges || []).slice(0, 15)) {
      if (/buildRun|WebGL|ShadowMap|render/i.test(e.edge)) hints.push({ scenarioId: '*', ruleId: 'cpu-edge-hot', severity: 'info', kind: 'heuristic-hint', evidence: { edge: e.edge, distinctCallSites: e.distinctCallSites }, suspectedArea: 'call edge: ' + e.edge, suggestedNextStep: 'trace this edge in scene/renderer code' });
    }
  }
  return hints;
}
