export const ABLATION_STYLE_ID = '__perfAblationStyle';

/**
 * Style-tag ablation for real-DOM pages (the synthetic fixture, native arm).
 * Typora pages ignore runtime <style> because the cascade is compiled at build
 * time, so use inlineTransformVariant() there.
 *
 * Verify reads the injected stylesheet back AND, when rectSelector is given,
 * compares rendered DOMRect geometry before/after to prove the rule moved
 * real boxes (style bytes alone are not engagement evidence).
 */
export function cssAblation(cssText, options = {}) {
  const rectSelector = options.rectSelector || '';
  const minShiftPx = Number(options.minShiftPx) || 4;
  const maxEls = Math.max(1, Math.min(80, Number(options.maxEls) || 24));
  const settleMs = Math.max(0, Number(options.settleMs) || 0);
  return {
    apply: async (page) => {
      await page.evaluate(({ id, css, rectSelector, maxEls }) => {
        const doc = () => (globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.document) || document;
        const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }; };
        const els = rectSelector ? Array.from(doc().querySelectorAll(rectSelector)).slice(0, maxEls) : [];
        globalThis.__perfAblationBefore = els.map(rectOf);
        let el = document.getElementById(id);
        if (!el) { el = document.createElement('style'); el.id = id; (document.head || document.documentElement).appendChild(el); }
        el.textContent = css;
      }, { id: ABLATION_STYLE_ID, css: cssText, rectSelector, maxEls });
      if (rectSelector && settleMs > 0) await page.waitForTimeout(settleMs);
    },
    verify: async (page) => page.evaluate(({ id, rectSelector, minShiftPx, maxEls }) => {
      const doc = () => (globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.document) || document;
      let el = null;
      try { el = document.getElementById(id); } catch (e) { el = null; }
      const styleBytes = el && el.textContent ? el.textContent.length : 0;
      const base = { styleBytes, styleId: id };
      if (!rectSelector) return { engaged: styleBytes > 0, readback: base };
      const els = Array.from(doc().querySelectorAll(rectSelector)).slice(0, maxEls);
      const after = els.map((e2) => { const r = e2.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }; });
      const before = Array.isArray(globalThis.__perfAblationBefore) ? globalThis.__perfAblationBefore : [];
      let maxShiftPx = 0;
      const n = Math.min(before.length, after.length);
      for (let i = 0; i < n; i++) maxShiftPx = Math.max(maxShiftPx, Math.abs(after[i].x - before[i].x), Math.abs(after[i].y - before[i].y));
      let computedTransform = '';
      try {
        const cs = els[0] && typeof getComputedStyle === 'function' ? getComputedStyle(els[0]) : null;
        computedTransform = cs ? String(cs.transform || (cs.getPropertyValue ? cs.getPropertyValue('transform') : '') || '') : '';
      } catch (e) { computedTransform = ''; }
      const engaged = styleBytes > 0 && n > 0 && maxShiftPx >= minShiftPx;
      return {
        engaged,
        readback: {
          ...base, rectSelector, matched: els.length, compared: n,
          maxShiftPx: +maxShiftPx.toFixed(2), minShiftPx, computedTransform,
          sampleBefore: before.slice(0, 2), sampleAfter: after.slice(0, 2)
        }
      };
    }, { id: ABLATION_STYLE_ID, rectSelector, minShiftPx, maxEls }).catch(() => ({ engaged: false, readback: {} }))
  };
}

/**
 * Inline-style ablation that works on Typora pages too: writes `transform`
 * directly through each matched element's style object (the shim cascade
 * honors runtime inline writes and invalidates computed style), disables the
 * CSS transition first so the rect moves immediately, then reads the rendered
 * DOMRects back to prove the displacement landed on real geometry.
 */
export function inlineTransformVariant(selector, transformValue, options = {}) {
  const minShiftPx = Number(options.minShiftPx) || 4;
  const maxEls = Math.max(1, Math.min(80, Number(options.maxEls) || 24));
  const stateKey = '__perfInlineTransformState';
  return {
    apply: async (page) => {
      await page.evaluate(({ selector, transformValue, stateKey, maxEls }) => {
        const doc = () => (globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.document) || document;
        const els = Array.from(doc().querySelectorAll(selector)).slice(0, maxEls);
        const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }; };
        const before = els.map(rectOf);
        for (const el of els) {
          try { el.style.setProperty('transition', 'none'); } catch (e) {}
          try { el.style.setProperty('transform', transformValue); } catch (e) {}
        }
        globalThis[stateKey] = { selector, transformValue, before, afterApply: els.map(rectOf), matched: els.length };
      }, { selector, transformValue, stateKey, maxEls });
    },
    verify: async (page) => page.evaluate(({ stateKey, minShiftPx, maxEls }) => {
      const st = globalThis[stateKey];
      if (!st) return { engaged: false, readback: { reason: 'not-applied' } };
      const doc = () => (globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.document) || document;
      const els = Array.from(doc().querySelectorAll(st.selector)).slice(0, maxEls);
      const after = els.map((el) => { const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }; });
      let maxShiftPx = 0;
      const n = Math.min(st.before.length, after.length);
      for (let i = 0; i < n; i++) maxShiftPx = Math.max(maxShiftPx, Math.abs(after[i].x - st.before[i].x), Math.abs(after[i].y - st.before[i].y));
      let maxApplyShiftPx = 0;
      const k = Math.min(st.before.length, (st.afterApply || []).length);
      for (let i = 0; i < k; i++) maxApplyShiftPx = Math.max(maxApplyShiftPx, Math.abs(st.afterApply[i].x - st.before[i].x), Math.abs(st.afterApply[i].y - st.before[i].y));
      const computedTransform = [];
      for (const el of els.slice(0, 3)) {
        let t = '';
        try { const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null; t = cs ? String(cs.transform || (cs.getPropertyValue ? cs.getPropertyValue('transform') : '') || '') : ''; } catch (e) { t = ''; }
        if (!t) { try { t = String(el.style && el.style.transform || ''); } catch (e) { t = ''; } }
        computedTransform.push(t);
      }
      const engaged = n > 0 && maxShiftPx >= minShiftPx;
      return {
        engaged,
        readback: {
          selector: st.selector, transformValue: st.transformValue,
          matched: st.matched, compared: n, maxShiftPx: +maxShiftPx.toFixed(2), minShiftPx,
          afterApplyShiftPx: +maxApplyShiftPx.toFixed(2),
          computedTransform, sampleBefore: st.before.slice(0, 2), sampleAfter: after.slice(0, 2)
        }
      };
    }, { stateKey, minShiftPx, maxEls }).catch(() => ({ engaged: false, readback: {} }))
  };
}

export function flagAblation(flagName) {
  return {
    apply: async (page) => { await page.evaluate((name) => { globalThis[name] = true; }, flagName); },
    verify: async (page) => page.evaluate((name) => ({ engaged: globalThis[name] === true, readback: { [name]: globalThis[name] === true } }), flagName).catch(() => ({ engaged: false, readback: {} }))
  };
}

export function pauseGameRafVariant() {
  return {
    apply: async (page) => {
      await page.evaluate(() => {
        if (globalThis.__perfPauseGameRafInstalled) return;
        globalThis.__perfPauseGameRafInstalled = true;
        globalThis.__perfDroppedGameRaf = 0;
        const orig = globalThis.requestAnimationFrame;
        globalThis.__perfOrigRaf = orig;
        globalThis.requestAnimationFrame = function (cb) {
          if (globalThis.__perfPauseGameRaf === true) { globalThis.__perfDroppedGameRaf = (globalThis.__perfDroppedGameRaf || 0) + 1; return 0; }
          return orig.call(this, cb);
        };
        globalThis.__perfPauseGameRaf = true;
      });
    },
    verify: async (page) => page.evaluate(() => ({ engaged: globalThis.__perfPauseGameRaf === true, readback: { dropped: globalThis.__perfDroppedGameRaf || 0, pauseFlag: globalThis.__perfPauseGameRaf === true } })).catch(() => ({ engaged: false, readback: {} }))
  };
}

export function fakeVariant() {
  return {
    expectInvalid: true,
    invalidNote: 'negative-control: fake switch never engages',
    apply: async () => {},
    verify: async () => ({ engaged: false, readback: { claimed: 'no-backdrop', actual: 'not-applied' } })
  };
}
