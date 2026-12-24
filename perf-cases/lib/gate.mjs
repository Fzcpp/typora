const VALID_OPS = new Set(['<=', '<', '>=', '>', '==']);

function walkPath(root, segments) {
  let cur = root;
  for (const seg of segments) {
    if (!seg || cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[seg];
  }
  return cur;
}

export function resolveMetricValue(sample, metricPath) {
  if (!sample || typeof sample !== 'object' || typeof metricPath !== 'string') return undefined;
  const p = metricPath.trim();
  if (!p) return undefined;
  if (p === 'workload') return sample.workload;
  if (p.startsWith('workload.')) return walkPath(sample.workload, p.slice('workload.'.length).split('.'));
  if (p === 'metrics') return sample.metrics;
  if (p.startsWith('metrics.')) return walkPath(sample.metrics, p.slice('metrics.'.length).split('.'));
  return walkPath(sample.metrics, p.split('.'));
}

export function compareWithOp(value, op, limit) {
  switch (op) {
    case '<=': return value <= limit;
    case '<': return value < limit;
    case '>=': return value >= limit;
    case '>': return value > limit;
    case '==': return value === limit;
    default: return false;
  }
}

function medianSorted(vals) {
  const s = [...vals].sort((a, b) => a - b);
  const n = s.length;
  if (!n) return null;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function normalizeAggregate(b) {
  const a = b.aggregate;
  if (a === undefined || a === null || a === 'per-sample' || a === 'sample') return 'per-sample';
  if (a === 'median') return 'median';
  return null;
}

function serializeBadValue(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

export function evaluateBudget(b, samples) {
  const input = b && typeof b === 'object' ? b : {};
  const scenarioFilter = input.scenario === undefined || input.scenario === null ? '*' : input.scenario;
  const variantFilter = input.variant === undefined ? null : input.variant;
  const metric = typeof input.metric === 'string' ? input.metric.trim() : '';
  const aggregate = normalizeAggregate(input);
  const skipNative = input.skipNative !== undefined ? !!input.skipNative : metric.startsWith('engine.');
  const base = {
    scenario: scenarioFilter,
    variant: variantFilter,
    metric: input.metric ?? null,
    op: input.op ?? null,
    limit: input.limit ?? null,
    aggregate: aggregate || input.aggregate,
    allowNull: input.allowNull === true,
    skipNative
  };
  const failConfig = (reason) => ({ ...base, matched: 0, evaluated: 0, passedCount: 0, failed: 1, skippedNull: 0, ok: false, reason });

  if (!VALID_OPS.has(input.op)) return failConfig('unknownOp');
  if (typeof input.limit !== 'number' || !Number.isFinite(input.limit)) return failConfig('invalidLimit');
  if (!metric) return failConfig('invalidMetric');
  if (!aggregate) return failConfig('unknownAggregate');
  if (variantFilter !== null && !(typeof variantFilter === 'string' || (Array.isArray(variantFilter) && variantFilter.every(v => typeof v === 'string')))) {
    return failConfig('invalidVariantFilter');
  }

  const list = Array.isArray(samples) ? samples : [];
  const matching = list.filter(s => {
    if (!s || !s.valid || s.expectInvalid) return false;
    if (!(scenarioFilter === '*' || s.scenarioId === scenarioFilter)) return false;
    if (variantFilter !== null) {
      if (typeof variantFilter === 'string') { if (s.variant !== variantFilter) return false; }
      else if (!variantFilter.includes(s.variant)) return false;
    }
    if (skipNative && s.arm === 'native') return false;
    return true;
  });
  const matched = matching.length;
  if (matched === 0) return { ...base, matched: 0, evaluated: 0, passedCount: 0, failed: 1, skippedNull: 0, ok: false, reason: 'noSamplesEvaluated' };

  if (aggregate === 'median') {
    const finiteVals = [];
    const unresolved = [];
    let skippedNull = 0;
    for (const s of matching) {
      const v = resolveMetricValue(s, metric);
      if (typeof v === 'number' && Number.isFinite(v)) finiteVals.push(v);
      else if (input.allowNull === true) skippedNull++;
      else unresolved.push({ scenarioId: s.scenarioId, variant: s.variant, arm: s.arm, viewport: s.viewport || null, trial: s.trial ?? null, value: serializeBadValue(v), reason: 'unresolvedMetric' });
    }
    const median = finiteVals.length ? medianSorted(finiteVals) : null;
    let ok = false;
    let failed = 0;
    let reason = null;
    if (unresolved.length > 0) {
      ok = false; failed = unresolved.length; reason = 'unresolvedMetric';
    } else if (!finiteVals.length) {
      ok = false; failed = 1; reason = 'noFiniteValues';
    } else if (compareWithOp(median, input.op, input.limit)) {
      ok = true; failed = 0; reason = null;
    } else {
      ok = false; failed = 1; reason = 'budgetExceeded';
    }
    return { ...base, median, finiteCount: finiteVals.length, matched, evaluated: matched, passedCount: ok ? 1 : 0, failed, skippedNull, ok, reason, failures: unresolved.slice(0, 20) };
  }

  const failures = [];
  let passedCount = 0;
  let skippedNull = 0;
  for (const s of matching) {
    const v = resolveMetricValue(s, metric);
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      if (input.allowNull === true) { skippedNull++; continue; }
      failures.push({ scenarioId: s.scenarioId, variant: s.variant, arm: s.arm, viewport: s.viewport || null, trial: s.trial ?? null, value: serializeBadValue(v), reason: 'unresolvedMetric' });
      continue;
    }
    if (compareWithOp(v, input.op, input.limit)) passedCount++;
    else failures.push({ scenarioId: s.scenarioId, variant: s.variant, arm: s.arm, viewport: s.viewport || null, trial: s.trial ?? null, value: v, reason: 'budgetExceeded' });
  }
  const failed = failures.length;
  const hasUnresolved = failures.some(f => f.reason === 'unresolvedMetric');
  const hasExceeded = failures.some(f => f.reason === 'budgetExceeded');
  const ok = failed === 0;
  const reason = ok ? null : (hasUnresolved && hasExceeded ? 'unresolvedMetricAndBudgetExceeded' : hasUnresolved ? 'unresolvedMetric' : 'budgetExceeded');
  return { ...base, matched, evaluated: matched, passedCount, failed, skippedNull, ok, reason, failures: failures.slice(0, 20) };
}

export function evaluateRenderGate(samples, renderChecks) {
  const list = Array.isArray(samples) ? samples : [];
  const rcList = Array.isArray(renderChecks) ? renderChecks : [];
  const groups = new Map();
  for (const s of list) {
    if (!s || s.scenarioId === undefined) continue;
    const scenarioId = String(s.scenarioId);
    const variant = String(s.variant);
    const key = scenarioId + '|' + variant;
    if (!groups.has(key)) groups.set(key, { scenarioId, variant, expectRenderRegression: false, hasInvalidNonExpect: false, expectInvalid: !!s.expectInvalid });
    const g = groups.get(key);
    if (s.expectRenderRegression === true) g.expectRenderRegression = true;
    if (!s.expectInvalid && !s.valid) g.hasInvalidNonExpect = true;
  }
  const renderToothFailures = [];
  const unexpectedRenderSuspect = [];
  for (const g of groups.values()) {
    if (g.hasInvalidNonExpect) continue;
    const matching = rcList.filter(rc => rc && typeof rc.pair === 'string' && rc.pair.startsWith(g.scenarioId + '|') && rc.variantVsBase && rc.variantVsBase.variant === g.variant);
    if (g.expectRenderRegression) {
      const suspects = matching.filter(rc => rc.renderRegressionSuspect === true);
      if (!matching.length || suspects.length !== matching.length) {
        renderToothFailures.push({
          scenarioId: g.scenarioId, variant: g.variant, expectRenderRegression: true,
          matchedCount: matching.length, suspectCount: suspects.length,
          reason: matching.length ? 'notAllRenderChecksSuspect' : 'noMatchingRenderChecks',
          pairs: matching.map(rc => rc.pair)
        });
      }
    } else {
      const bad = matching.filter(rc => rc.renderRegressionSuspect === true);
      if (bad.length) {
        unexpectedRenderSuspect.push({
          scenarioId: g.scenarioId, variant: g.variant, expectRenderRegression: false,
          matchedCount: matching.length, suspectCount: bad.length,
          reason: 'unexpectedRenderRegressionSuspect',
          pairs: [...new Set(bad.map(rc => rc.pair))]
        });
      }
    }
  }
  return { renderToothFailures, unexpectedRenderSuspect };
}

export function computeWindowValid(t) {
  if (!t || typeof t !== 'object') return false;
  return t.exclusiveRequested === true
    && !t.fatalError
    && t.preSlotsBeforeLock === 0
    && t.preChromeCount === 0
    && t.lockHeldThroughout === true
    && t.lockReleased === true
    && t.postChromeCount === 0
    && t.openContextsAfterClose === 0;
}

export function evaluateGate(input = {}) {
  const enabled = input.enabled !== false;
  const budgetsInput = input.budgets;
  const budgetList = Array.isArray(budgetsInput) ? budgetsInput : (budgetsInput && Array.isArray(budgetsInput.budgets) ? budgetsInput.budgets : []);
  const confirmed = budgetList.filter(b => b && b.confirmed === true);
  const base = {
    status: confirmed.length ? 'checked' : 'no-confirmed-budgets',
    confirmedCount: confirmed.length,
    failed: 0,
    negativeControlsRejected: 0,
    budgetChecks: [],
    unexpectedInvalid: [],
    negativeControlUnexpectedlyValid: [],
    renderToothFailures: [],
    unexpectedRenderSuspect: [],
    renderSuspectFailures: [],
    messages: []
  };
  if (!enabled) return { ...base, status: 'not-run', confirmedCount: confirmed.length };

  const samples = Array.isArray(input.samples) ? input.samples : [];
  const renderChecks = Array.isArray(input.renderChecks) ? input.renderChecks : [];
  const unexpectedInvalid = [];
  const negativeControlUnexpectedlyValid = [];
  const messages = [];
  let negativeControlsRejected = 0;

  for (const s of samples) {
    if (!s) continue;
    if (s.expectInvalid) {
      if (s.valid) {
        negativeControlUnexpectedlyValid.push({ scenarioId: s.scenarioId, variant: s.variant, arm: s.arm, viewport: s.viewport || null, reason: 'negativeControlUnexpectedlyValid' });
        messages.push('[perf-cases][gate] FAIL negative-control unexpectedly valid ' + s.scenarioId + ' ' + s.variant);
      } else {
        negativeControlsRejected++;
        messages.push('[perf-cases][gate] OK negative-control rejected ' + s.scenarioId + ' ' + s.variant + ' (' + (s.invalidReasons || []).join(',') + ')');
      }
    } else if (!s.valid || s.functionalOk === false) {
      unexpectedInvalid.push({ scenarioId: s.scenarioId, variant: s.variant, arm: s.arm, viewport: s.viewport || null, valid: !!s.valid, functionalOk: s.functionalOk ?? null, invalidReasons: s.invalidReasons || [], reason: !s.valid ? 'invalidSample' : 'functionalOkFalse' });
      messages.push('[perf-cases][gate] FAIL invalid ' + s.scenarioId + ' ' + s.variant + ' valid=' + s.valid + ' functionalOk=' + s.functionalOk + ' ' + (s.invalidReasons || []).join(','));
    }
  }

  const budgetChecks = confirmed.map(b => evaluateBudget(b, samples));
  for (const bc of budgetChecks) {
    if (bc.ok) messages.push('[perf-cases][gate] OK budget ' + bc.scenario + ' ' + bc.metric + ' ' + bc.op + ' ' + bc.limit + ' evaluated=' + bc.evaluated);
    else messages.push('[perf-cases][gate] FAIL budget ' + bc.scenario + ' variant=' + JSON.stringify(bc.variant) + ' ' + bc.metric + ' ' + bc.op + ' ' + bc.limit + ' reason=' + bc.reason + ' failed=' + bc.failed + ' evaluated=' + bc.evaluated);
  }

  const { renderToothFailures, unexpectedRenderSuspect } = evaluateRenderGate(samples, renderChecks);
  for (const f of renderToothFailures) messages.push('[perf-cases][gate] FAIL render-tooth ' + f.scenarioId + ' ' + f.variant + ' reason=' + f.reason + ' matched=' + f.matchedCount + ' suspects=' + f.suspectCount);
  for (const f of unexpectedRenderSuspect) messages.push('[perf-cases][gate] FAIL unexpected-render-suspect ' + f.scenarioId + ' ' + f.variant + ' suspects=' + f.suspectCount);

  const failed = unexpectedInvalid.length
    + negativeControlUnexpectedlyValid.length
    + budgetChecks.reduce((sum, bc) => sum + bc.failed, 0)
    + renderToothFailures.length
    + unexpectedRenderSuspect.length;

  return {
    ...base,
    failed,
    negativeControlsRejected,
    budgetChecks,
    unexpectedInvalid,
    negativeControlUnexpectedlyValid,
    renderToothFailures,
    unexpectedRenderSuspect,
    renderSuspectFailures: [...renderToothFailures, ...unexpectedRenderSuspect],
    messages
  };
}
