export function metricsProbeSource() {
  return [
    'window.__perfFrameProbe = (function(){',
    '  if (window.__perfFrameProbe) return window.__perfFrameProbe;',
    '  var frames = []; var seen = new WeakSet();',
    '  var active = true;',
    '  function appOf(){ return globalThis.__typora || null; }',
    '  function tick(){',
    '    if (!active) return;',
    '    try {',
    '      var app = appOf();',
    '      var f = app && app.lastFrame;',
    '      if (f && !seen.has(f)) { seen.add(f); frames.push(pick(f)); }',
    '    } catch(e) {}',
    '    requestAnimationFrame(tick);',
    '  }',
    '  function num(v){ var n = Number(v); return Number.isFinite(n) ? n : 0; }',
    '  function pick(f){',
    '    return {',
    '      frameMs: num(f.frameMs), layoutMs: num(f.layoutMs), collectMs: num(f.collectMs),',
    '      paintMs: num(f.paintMs), drawMs: num(f.drawMs), layoutKind: String(f.layoutKind || "none"),',
    '      runBuilds: num(f.runBuilds), drawCalls: num(f.drawCalls), segCount: num(f.segCount),',
    '      itemsCount: num(f.items), textsCount: num(f.texts), drawnCount: num(f.drawn),',
    '      backdropN: num(f.diagBackdropN), backdropMs: num(f.diagBackdropMs),',
    '      glyphsMs: num(f.diagGlyphsMs), drawItemMs: num(f.diagDrawItemMs), buildRunMs: num(f.diagBuildRunMs),',
    '      layerMs: num(f.diagLayerMs), rendererDrawMs: num(f.diagRendererDrawMs), canvasMs: num(f.diagCanvasMs),',
    '      presentMs: num(f.diagPresentMs), liveCount: num(f.liveCount), syncLayoutMs: num(f.syncLayoutMs),',
    '      layoutWho: String(f.layoutWho || "").slice(0, 80)',
    '    };',
    '  }',
    '  requestAnimationFrame(tick);',
    '  return {',
    '    take: function(){ var out = frames.slice(); frames.length = 0; return out; },',
    '    peek: function(){ return frames.slice(); },',
    '    stop: function(){ active = false; },',
    '    hasApp: function(){ return !!appOf(); }',
    '  };',
    '})();'
  ].join('\n');
}

function finiteOrNull(v) {
  if (v === null || v === undefined || typeof v === 'boolean' || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function meanOf(vals) {
  const xs = vals.filter(Number.isFinite);
  return xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(4) : null;
}
function pctOf(vals, q) {
  const xs = vals.filter(Number.isFinite).sort((a, b) => a - b);
  if (!xs.length) return null;
  return +xs[Math.min(xs.length - 1, Math.floor(xs.length * q))].toFixed(4);
}
function sumOf(vals) {
  const xs = vals.filter(Number.isFinite);
  return xs.length ? +xs.reduce((a, b) => a + b, 0).toFixed(4) : null;
}

export function summarizeFrames(frames) {
  const list = Array.isArray(frames) ? frames : [];
  const col = (k) => list.map(f => finiteOrNull(f && f[k]));
  const kinds = {};
  for (const f of list) { const k = String((f && f.layoutKind) || 'none'); kinds[k] = (kinds[k] || 0) + 1; }
  return {
    source: list.length ? 'lastFrame-rAF-probe' : 'none',
    frameCount: list.length,
    avg: {
      frameMs: meanOf(col('frameMs')), layoutMs: meanOf(col('layoutMs')), collectMs: meanOf(col('collectMs')),
      paintMs: meanOf(col('paintMs')), drawMs: meanOf(col('drawMs')), backdropMs: meanOf(col('backdropMs')),
      runBuilds: meanOf(col('runBuilds')), drawCalls: meanOf(col('drawCalls')),
      segCount: meanOf(col('segCount')), itemsCount: meanOf(col('itemsCount')),
      layerMs: meanOf(col('layerMs')), buildRunMs: meanOf(col('buildRunMs'))
    },
    p95: { frameMs: pctOf(col('frameMs'), 0.95), collectMs: pctOf(col('collectMs'), 0.95), drawMs: pctOf(col('drawMs'), 0.95), layoutMs: pctOf(col('layoutMs'), 0.95) },
    sum: { runBuilds: sumOf(col('runBuilds')), backdropN: sumOf(col('backdropN')), backdropMs: sumOf(col('backdropMs')) },
    layoutKindCounts: kinds,
    nonNoneLayoutFrames: list.filter(f => String((f && f.layoutKind) || 'none') !== 'none').length
  };
}

export async function collectEngineMetrics(page) {
  return page.evaluate(() => {
    const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
    const numOrNull = (v) => {
      if (v === null || v === undefined || typeof v === 'boolean' || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const meanOf = (vals) => {
      const xs = vals.filter((v) => typeof v === 'number' && Number.isFinite(v));
      return xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(4) : null;
    };
    const summaryOnly = (snap) => {
      if (!snap || typeof snap !== 'object') return null;
      const o = {};
      for (const k of ['schemaVersion', 'active', 'label', 'capacity', 'recordedFrames', 'overwrittenFrames', 'summary', 'layoutKindCounts', 'topLayoutWho', 'topLayoutSources']) {
        if (snap[k] !== undefined) o[k] = snap[k];
      }
      return o;
    };
    const mapOfficialSlot = (s) => ({
      frameMs: num(s && s.frameMs),
      layoutMs: num(s && s.layoutMs),
      collectMs: num(s && s.collectMs),
      paintMs: num(s && s.paintMs),
      drawMs: num(s && s.drawMs),
      layoutKind: String((s && s.layoutKind) || 'none'),
      runBuilds: num(s && s.runBuilds),
      drawCalls: num(s && s.diagDrawCalls),
      backdropMs: num(s && s.diagBackdropMs),
      backdropN: num(s && s.diagBackdropN),
      glyphsMs: num(s && s.diagGlyphsMs),
      drawItemMs: num(s && s.diagDrawItemMs),
      buildRunMs: num(s && s.diagBuildRunMs),
      layerMs: num(s && s.diagLayerMs),
      rendererDrawMs: num(s && s.diagRendererDrawMs),
      canvasMs: num(s && s.diagCanvasMs),
      presentMs: num(s && s.diagPresentMs),
      liveCount: num(s && s.liveCount),
      syncLayoutMs: num(s && s.syncLayoutMs),
      layoutWho: String((s && s.layoutWho) || '').slice(0, 80)
    });
    const crossCheckOf = (officialMeanRaw, probeFrames) => {
      const officialFrameMsMean = numOrNull(officialMeanRaw);
      const probeFrameMsMean = meanOf(probeFrames.map((f) => numOrNull(f && f.frameMs)));
      const deltaPct = (officialFrameMsMean !== null && probeFrameMsMean !== null && officialFrameMsMean !== 0)
        ? +(((probeFrameMsMean - officialFrameMsMean) / officialFrameMsMean) * 100).toFixed(2)
        : null;
      return { officialFrameMsMean, probeFrameMsMean, probeFrameCount: probeFrames.length, deltaPct };
    };
    const probeApi = () => {
      try { return (typeof window !== 'undefined' && window.__perfFrameProbe) || globalThis.__perfFrameProbe || null; } catch (e) { return null; }
    };

    const out = { hasTypora: false, source: 'none', frames: [], official: null };
    try {
      const t = globalThis.__typora;
      out.hasTypora = !!t;
      const probe = probeApi();
      const probeFrames = (probe && typeof probe.take === 'function') ? (probe.take() || []) : [];
      const official = globalThis.__typoraMetrics;
      const hasOfficialApi = !!(official && typeof official.snapshot === 'function');
      const officialActive = hasOfficialApi && (typeof official.isActive !== 'function' || !!official.isActive());

      if (officialActive) {
        let snap = null;
        let stopError = null;
        try {
          snap = (typeof official.stop === 'function') ? official.stop({ includeFrames: true }) : official.snapshot({ includeFrames: true });
        } catch (e) {
          stopError = String((e && e.message) || e);
          try { snap = official.snapshot({ includeFrames: true }); } catch (e2) { snap = null; }
        }
        out.official = summaryOnly(snap);
        if (snap) {
          const officialFrames = Array.isArray(snap.frames) ? snap.frames : [];
          out.source = '__typoraMetrics';
          out.frames = officialFrames.map(mapOfficialSlot);
          if (stopError) out.officialNote = 'stop-fallback-snapshot:' + stopError;
          out.crossCheck = crossCheckOf(snap.summary && snap.summary.frameMs ? snap.summary.frameMs.mean : null, probeFrames);
        } else {
          out.source = 'lastFrame-rAF-probe';
          out.officialNote = 'collect-error:' + (stopError || 'empty-snapshot');
          out.frames = probeFrames;
          if (!out.frames.length && t && t.lastFrame) out.frames = [t.lastFrame];
          out.crossCheck = crossCheckOf(null, probeFrames);
        }
      } else if (hasOfficialApi) {
        let snap = null;
        try { snap = official.snapshot(); } catch (e) { out.officialError = String((e && e.message) || e); }
        out.source = 'lastFrame-rAF-probe';
        out.officialNote = 'present-but-inactive';
        out.official = summaryOnly(snap);
        out.frames = probeFrames;
        if (!out.frames.length && t && t.lastFrame) out.frames = [t.lastFrame];
        out.crossCheck = crossCheckOf(snap && snap.summary && snap.summary.frameMs ? snap.summary.frameMs.mean : null, probeFrames);
      } else {
        out.source = 'lastFrame-rAF-probe';
        out.frames = probeFrames;
        if (!out.frames.length && t && t.lastFrame) out.frames = [t.lastFrame];
      }
    } catch (e) {
      out.error = String(e && e.message || e);
      try {
        const probe = probeApi();
        if (!out.frames.length && probe && typeof probe.take === 'function') out.frames = probe.take() || [];
        if (!out.frames.length && globalThis.__typora && globalThis.__typora.lastFrame) out.frames = [globalThis.__typora.lastFrame];
        if (out.source !== '__typoraMetrics') out.source = 'lastFrame-rAF-probe';
      } catch (e2) {}
    }
    return out;
  }).catch(() => ({ hasTypora: false, source: 'lastFrame-rAF-probe', frames: [], official: null }));
}

export async function startMetricsProbe(page) {
  const status = await page.evaluate((src) => {
    let probeInstalled = false;
    try { (0, eval)(src); } catch (e) {}
    try { probeInstalled = !!(window.__perfFrameProbe && typeof window.__perfFrameProbe.take === 'function'); } catch (e) { probeInstalled = false; }
    let officialStarted = false;
    try {
      const official = globalThis.__typoraMetrics;
      if (official && typeof official.start === 'function') {
        official.start('perf-cases', { capacity: 2000 });
        officialStarted = typeof official.isActive !== 'function' || !!official.isActive();
      }
    } catch (e) { officialStarted = false; }
    return { probeInstalled, officialStarted };
  }, metricsProbeSource()).catch(() => ({ probeInstalled: false, officialStarted: false }));
  return status || { probeInstalled: false, officialStarted: false };
}
