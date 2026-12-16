#!/usr/bin/env node
/**
 * 动态渲染/缓存对拍：动画继承与回退、字形批次/局部上传、阴影缓存、渐变缓存。
 * 同一夹具分别在 Chrome 原版与 Typora 适配页中执行相同变更并逐帧比对。
 * 只添加测试，不修复引擎；失败时保留 out/dynamic-check 截图与 JSON。
 */
import { parseDynamicArgs, runDynamicSuite, pageHelpers } from './lib/dynamic-harness.mjs';

const { only, verbose } = parseDynamicArgs();
const { setText, setClass, toggleClass, setStyle } = pageHelpers;

const scenarios = [
  {
    id: 'animation-color-inheritance',
    fixture: 'dynamic-animation-color',
    regions: ['#anim-parent', '#anim-child', '#anim-own', '#anim-current', '#anim-bg'],
    maxRegionRatio: 0.05,
    rects: ['#anim-parent', '#anim-child', '#anim-own', '#anim-current', '#anim-bg'],
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableAnimatedRenderStyleFastPath'] }
    ],
    steps: [],
  },
  {
    id: 'animation-fallback-properties',
    fixture: 'dynamic-animation-fallback',
    regions: ['#anim-width', '#anim-shadow'],
    maxRegionRatio: 0.06,
    rects: ['#anim-width', '#anim-shadow'],
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableAnimatedRenderStyleFastPath'] }
    ],
    steps: [],
  },
  {
    id: 'glyph-new-tint-upload',
    fixture: 'dynamic-glyph',
    regions: ['#glyph-swap', '#glyph-append'],
    rects: ['#glyph-swap', '#glyph-append'],
    maxRegionRatio: 0.12,
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableGlyphBatch', '__typoraDisableGlyphAtlasPartialUpload'] }
    ],
    async before({ page }) {
      await page.evaluate(() => {
        globalThis.__typoraGlyphBatchProbe = {};
        globalThis.__typoraGlyphUploadProbe = {};
      });
    },
    steps: [
      { name: 'glyph-swap', run: async ({ page }) => {
        await setText(page, '#glyph-swap', '更新字形 8888');
        await setStyle(page, '#glyph-swap', 'color', '#ffd166');
      } },
      { name: 'append-new-glyphs', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          const host = doc.querySelector('#glyph-append');
          const line = doc.createElement('div'); line.className = 'glyph-added';
          line.textContent = '新字符 ABC 123'; line.style.color = '#7dd3fc';
          host.appendChild(line);
        });
      } },
      { name: 'append-more-glyphs', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          const host = doc.querySelector('#glyph-append');
          const line = doc.createElement('div'); line.className = 'glyph-added';
          line.textContent = '更多 HELLO 456'; line.style.color = '#f472b6';
          host.appendChild(line);
        });
      } },
      { name: 'recolor-existing', run: async ({ page }) => {
        await setStyle(page, '#glyph-append', 'color', '#34d399');
      } }
    ],
    async verify({ page }) {
      const out = await page.evaluate(() => ({
        batch: globalThis.__typoraGlyphBatchProbe || {},
        upload: globalThis.__typoraGlyphUploadProbe || {}
      }));
      const errors = [];
      if (!(out.batch.batches > 0 || out.batch.batchedQuads > 0)) errors.push('字形实例化批次没有命中: ' + JSON.stringify(out.batch));
      if (!(out.upload.region > 0 || out.upload.full > 0)) errors.push('字形图集上传没有命中: ' + JSON.stringify(out.upload));
      return errors;
    },
  },
  {
    id: 'shadow-translate-cache',
    fixture: 'dynamic-shadow',
    regions: ['#shadow-box', '#shadow-rot'],
    rects: ['#shadow-box', '#shadow-rot'],
    maxRegionRatio: 0.05,
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableShadowTranslationCache', '__typoraDisableShadowScissorClear'] }
    ],
    steps: [
      { name: 'translate-1', run: async ({ page }) => { await setStyle(page, '#shadow-box', 'transform', 'translate(30px, 20px)'); } },
      { name: 'translate-2', run: async ({ page }) => { await setStyle(page, '#shadow-box', 'transform', 'translate(120px, 80px)'); } },
      { name: 'translate-3', run: async ({ page }) => { await setStyle(page, '#shadow-box', 'transform', 'translate(10px, 140px)'); } },
      { name: 'translate-back', run: async ({ page }) => { await setStyle(page, '#shadow-box', 'transform', 'translate(0px, 0px)'); } }
    ],
  },
  {
    id: 'shadow-transform-fallback',
    fixture: 'dynamic-shadow',
    regions: ['#shadow-rot'],
    rects: ['#shadow-rot'],
    maxRegionRatio: 0.05,
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableShadowTranslationCache', '__typoraDisableShadowScissorClear'] }
    ],
    steps: [
      { name: 'rotate-scale', run: async ({ page }) => { await setStyle(page, '#shadow-rot', 'transform', 'rotate(20deg) scale(1.1)'); } },
      { name: 'rotate-other', run: async ({ page }) => { await setStyle(page, '#shadow-rot', 'transform', 'rotate(-12deg) scale(0.9)'); } },
      { name: 'rotate-back', run: async ({ page }) => { await setStyle(page, '#shadow-rot', 'transform', 'rotate(8deg)'); } }
    ],
  },
  {
    id: 'gradient-var-change',
    fixture: 'dynamic-gradient',
    regions: ['#grad-box'],
    rects: ['#grad-box'],
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableGradientSpecCache'] }
    ],
    steps: [
      { name: 'var-g1', run: async ({ page }) => { await setStyle(page, '#grad-box', '--g1', '#22c55e'); } },
      { name: 'var-g2', run: async ({ page }) => { await setStyle(page, '#grad-box', '--g2', '#f43f5e'); } },
      { name: 'var-back', run: async ({ page }) => {
        await setStyle(page, '#grad-box', '--g1', '#ff7a00'); await setStyle(page, '#grad-box', '--g2', '#6b5cff');
      } }
    ],
  },
  {
    id: 'gradient-class-change',
    fixture: 'dynamic-gradient',
    regions: ['#grad-box'],
    rects: ['#grad-box'],
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableGradientSpecCache'] }
    ],
    steps: [
      { name: 'class-alt', run: async ({ page }) => { await toggleClass(page, '#grad-box', 'alt', true); } },
      { name: 'class-back', run: async ({ page }) => { await toggleClass(page, '#grad-box', 'alt', false); } }
    ],
  },
  {
    id: 'renderer-first-frame-gradient',
    fixture: 'dynamic-gradient',
    regions: ['#grad-box'],
    rects: ['#grad-box'],
    arms: [
      { name: 'fast', initScripts: ['globalThis.__typoraShaderProbe = {};'] },
      { name: 'no-deferred', flags: ['__typoraDisableDeferredRenderer'], initScripts: ['globalThis.__typoraShaderProbe = {};'] },
      { name: 'no-khr', initScripts: ['globalThis.__typoraShaderProbe = {}; (() => { for (const name of ["WebGL2RenderingContext", "WebGLRenderingContext"]) { const C = globalThis[name]; if (!C || !C.prototype) continue; const orig = C.prototype.getExtension; C.prototype.getExtension = function(ext) { if (ext === "KHR_parallel_shader_compile") return null; return orig.call(this, ext); }; } })();'] }
    ],
    steps: [],
    async verify({ page }) {
      const out = await page.evaluate(() => {
        const probe = globalThis.__typoraShaderProbe || {};
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
        return { probe, khr: !!(gl && gl.getExtension && gl.getExtension('KHR_parallel_shader_compile')) };
      });
      if (out.khr && out.probe.parallel !== true) return ['KHR 可用但首帧没有走并行 shader 编译: ' + JSON.stringify(out.probe)];
      return [];
    },
  },
  {
    id: 'renderer-first-frame-shadow',
    fixture: 'dynamic-shadow',
    regions: ['#shadow-box', '#shadow-rot'],
    rects: ['#shadow-box', '#shadow-rot'],
    maxRegionRatio: 0.05,
    arms: [
      { name: 'fast', initScripts: ['globalThis.__typoraShaderProbe = {};'] },
      { name: 'no-deferred', flags: ['__typoraDisableDeferredRenderer'], initScripts: ['globalThis.__typoraShaderProbe = {};'] },
      { name: 'no-khr', initScripts: ['globalThis.__typoraShaderProbe = {}; (() => { for (const name of ["WebGL2RenderingContext", "WebGLRenderingContext"]) { const C = globalThis[name]; if (!C || !C.prototype) continue; const orig = C.prototype.getExtension; C.prototype.getExtension = function(ext) { if (ext === "KHR_parallel_shader_compile") return null; return orig.call(this, ext); }; } })();'] }
    ],
    steps: [],
  },
  {
    id: 'pseudo-negative-z-controls',
    fixture: 'dynamic-pseudo',
    regions: ['#direct', '#nested', '#panel'],
    rects: ['#direct', '#nested', '#panel'],
    maxRegionRatio: 0.05,
    arms: [{ name: 'fast' }],
    steps: [
      { name: 'toggle-alt', run: async ({ page }) => { await toggleClass(page, '#nested', 'alt', true); } },
      { name: 'toggle-back', run: async ({ page }) => { await toggleClass(page, '#nested', 'alt', false); } }
    ],
  },
];

const failed = await runDynamicSuite({ toolName: 'dynamic-render', scenarios, only, verbose });
process.exit(failed ? 1 : 0);
