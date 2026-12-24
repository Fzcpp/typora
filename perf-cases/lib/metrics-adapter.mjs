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
    const out = { hasTypora: false, source: 'none', frames: [], official: null };
    try {
      const t = globalThis.__typora;
      out.hasTypora = !!t;
      const official = globalThis.__typoraMetrics;
      if (official && typeof official.snapshot === 'function') {
        try { out.official = official.snapshot(); out.source = '__typoraMetrics.snapshot'; } catch (e) { out.official = { error: String(e && e.message || e) }; }
      }
      const probe = window.__perfFrameProbe;
      if (probe && typeof probe.take === 'function') out.frames = probe.take();
      if (!out.frames.length && t && t.lastFrame) out.frames = [t.lastFrame];
      if (out.source === 'none' && out.frames.length) out.source = 'lastFrame-rAF-probe';
    } catch (e) { out.error = String(e && e.message || e); }
    return out;
  }).catch(() => ({ hasTypora: false, source: 'none', frames: [], official: null }));
}

export async function startMetricsProbe(page) {
  await page.evaluate((src) => { try { (0, eval)(src); } catch (e) {} }, metricsProbeSource()).catch(() => {});
}
