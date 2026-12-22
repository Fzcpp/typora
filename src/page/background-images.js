/**
 * 线上页面 → renderer 的 background-image 纹理接线。
 *
 * renderer.drawBackgrounds() 只按 url 查 renderer 的 backgroundImages 表：查不到就整层
 * 不画。黄金对拍路径（src/render-golden.js）自己预解码并注入了这张表，线上启动路径以前
 * 没有，于是卡槽 `.filled` / `.park-slot` 的内联 data URL 图案全部丢失（只剩砖块底色）。
 *
 * 这里补上这条接线：
 *  - 首屏：从编译树 + 活树收集 `backgroundImage` 里的 `url(...)`，解码成纹理；
 *  - 运行时：帧循环里增量扫描新出现的 URL（入槽图案等），解码完成后请求一次重绘。
 *
 * `setBackgroundImages` 是**整表替换**：增量必须先合进同一张 map 再整表回填，
 * 否则先解码好的条目会被覆盖掉。URL 全程去重，同图案的 16 种 data URL 只建一次纹理。
 */

const URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]+))\s*\)/g;

/** 从一条样式串里取出所有 url(...)，按出现顺序。三种引号写法分开处理。 */
export function urlsOfBackground(style) {
  if (!style) return [];
  const text = String(style.backgroundImage || "");
  if (!text.includes("url(")) return [];
  const urls = [];
  for (const match of text.matchAll(URL_RE)) {
    const url = String(match[1] != null ? match[1] : (match[2] != null ? match[2] : match[3]) || "").trim();
    if (url) urls.push(url);
  }
  return urls;
}

/**
 * 运行时内联样式里的背景图 URL（background / backgroundImage 与 --* 自定义属性）。
 * 卡槽/暂存区图标直接写 style.backgroundImage，写法可能是 url(...) 简写；
 * 自定义属性里的 url 会被后代 background: var(--x) 解析出来，也一并登记。
 * 返回 null 表示没有 url，避免给绝大多数无背景图节点分配数组。
 */
function inlineUrlsOf(node) {
  const style = node && node.style;
  if (!style) return null;
  const values = style._values && typeof style._values === "object" ? style._values : null;
  if (!values) {
    let out = null;
    for (const key of ["background", "backgroundImage"]) {
      const value = style[key];
      if (typeof value !== "string" || !value.includes("url(")) continue;
      for (const url of urlsOfBackground({ backgroundImage: value })) {
        if (!out) out = [];
        out.push(url);
      }
    }
    return out;
  }
  let out = null;
  for (const key of Object.keys(values)) {
    if (key !== "background" && key !== "backgroundImage" && key !== "background-image" && !key.startsWith("--")) continue;
    const value = values[key];
    if (typeof value !== "string" || !value.includes("url(")) continue;
    for (const url of urlsOfBackground({ backgroundImage: value })) {
      if (!out) out = [];
      out.push(url);
    }
  }
  return out;
}

// 编译样式里是否存在「能产出 url(...) 的背景声明」。
// 只看 background/backgroundImage 与 --* 自定义属性：纯色/渐变（含 color-mix/var 到颜色）不算；
// 一旦存在，root 级联变化可能让任意后代换出新的背景图 URL，root 源帧必须保守整树重扫；
// 若不存在（如皇室战争样式全为纯色/渐变），新 URL 只可能来自运行时内联样式，源节点内联扫描即可覆盖。
const COMPILED_URL_CAPABILITY_CACHE = new WeakMap();
function styleHasUrlBackground(style, depth = 0) {
  if (!style || typeof style !== "object" || depth > 4) return false;
  if (Array.isArray(style)) {
    for (const item of style) if (styleHasUrlBackground(item, depth + 1)) return true;
    return false;
  }
  for (const key of Object.keys(style)) {
    const value = style[key];
    if (typeof value === "string") {
      if (key !== "background" && key !== "backgroundImage" && key !== "background-image" && !key.startsWith("--")) continue;
      if (value.includes("url(")) return true;
    } else if (value && typeof value === "object") {
      if (styleHasUrlBackground(value, depth + 1)) return true;
    }
  }
  return false;
}
function cssUrlCapabilityOf(compiled) {
  if (!compiled || typeof compiled !== "object") return null;
  const checkRules = (rules) => {
    if (!Array.isArray(rules)) return false;
    for (const rule of rules) {
      if (!rule || typeof rule !== "object") continue;
      if (styleHasUrlBackground(rule.style) || styleHasUrlBackground(rule.vars)) return true;
    }
    return false;
  };
  if (checkRules(compiled.rules) || checkRules(compiled.pseudoRules)) return true;
  if (styleHasUrlBackground(compiled.variables) || styleHasUrlBackground(compiled.dynamicVariables)) return true;
  const keyframes = compiled.keyframes;
  if (keyframes && typeof keyframes === "object") {
    for (const name of Object.keys(keyframes)) {
      const frames = keyframes[name];
      if (!Array.isArray(frames)) continue;
      for (const frame of frames) if (frame && styleHasUrlBackground(frame.style)) return true;
    }
  }
  return false;
}

/** 遍历任意形态的树，收集全部背景图 URL（Set 去重）。编译节点用 `children`，UINode 用 `_children`。 */
function collectUrls(root, readStyle) {
  const out = new Set();
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    // 文本节点没有背景图；别把空样式袋交给读取器（级联解析可能对它没意义）。
    if (node.nodeType === 3 || node.tagName === "#text") return;
    for (const url of urlsOfBackground(readStyle(node))) out.add(url);
    const kids = node._children || node.children;
    if (!Array.isArray(kids)) return;
    for (const kid of kids) walk(kid);
  };
  walk(root);
  return out;
}

/**
 * @param {object} options
 * @param {object} options.renderer            renderer（需有 createTexture / setBackgroundImages）
 * @param {(node)=>object} options.readStyle   默认的样式读取器（取 backgroundImage 用）
 * @param {(url:string)=>void} options.onTextureReady  新纹理就绪时的重绘回调
 */
export function createBackgroundImageRegistry({ renderer, readStyle = () => ({}), onTextureReady } = {}) {
  let currentRenderer = renderer;
  // 编译样式能力：true=样式规则可能产出背景图 URL；false=只可能来自运行时内联；未知=false+known=false。
  let cssUrlCapableKnown = false;
  let cssUrlCapable = false;
  const applyScanOptions = (options) => {
    if (!options || typeof options !== "object") return;
    if (options.cssUrlCapable === true || options.cssUrlCapable === false) {
      cssUrlCapableKnown = true;
      cssUrlCapable = options.cssUrlCapable === true;
      return;
    }
    const compiled = options.compiled;
    if (!compiled || typeof compiled !== "object") return;
    let capable = COMPILED_URL_CAPABILITY_CACHE.get(compiled);
    if (capable === undefined) {
      const computed = cssUrlCapabilityOf(compiled);
      if (computed === null) return;
      capable = computed;
      COMPILED_URL_CAPABILITY_CACHE.set(compiled, capable);
    }
    cssUrlCapableKnown = true;
    cssUrlCapable = capable;
  };
  // 交给 renderer 的那张表：原地增改，每次回填同一张 Map，绝不新填一张覆盖旧条目。
  const images = new Map();
  const pending = new Set();
  const failed = new Set();

  const ready = (url, image, knownSrc) => {
    const natural = [image.naturalWidth, image.naturalHeight];
    images.set(url, { texture: currentRenderer.createTexture(image, { src: knownSrc }), natural });
    // setBackgroundImages 是整表替换：把合并后的同一张 Map 整表回填，旧条目不会丢。
    currentRenderer.setBackgroundImages(images);
    if (typeof onTextureReady === "function") onTextureReady(url);
  };

  /** 注册单个 URL；已就绪/正在解码/解码失败都跳过。返回是否新建了解码任务。 */
  const register = (url) => {
    if (!url || images.has(url) || pending.has(url) || failed.has(url)) return false;
    pending.add(url);
    const image = new Image();
    // wx 相对路径先解析成 base64 data URL（含 SVG data URL 归一化）。
    const resolveImageSrc = globalThis.__typoraResolveImageSrc;
    const loadSrc = typeof resolveImageSrc === "function" ? resolveImageSrc(url) : url;
    image.src = loadSrc;
    const finish = (ok) => {
      pending.delete(url);
      if (!ok || !image.naturalWidth) { failed.add(url); return; }
      try { ready(url, image, loadSrc); } catch { failed.add(url); }
    };
    if (typeof image.decode === "function") {
      image.decode().then(() => finish(true), () => finish(false));
    } else {
      image.onload = () => finish(true);
      image.onerror = () => finish(false);
    }
    return true;
  };

  return {
    /** 增量扫描：把树里尚未注册的 URL 排进解码队列，返回本次新建的任务数。 */
    scan(root, styleReader = readStyle, options = null) {
      applyScanOptions(options);
      let scheduled = 0;
      for (const url of collectUrls(root, styleReader)) if (register(url)) scheduled += 1;
      return scheduled;
    },
    /**
     * 帧内增量扫描：只看本帧的脏节点，不重读整棵树的样式。
     * 源列表完整（Round16 peekPaintSources）且编译样式没有 url 能力背景声明时：
     * 只扫脏源节点自己的内联 URL（background/backgroundImage/--*），root 自身是源也不再整树重扫；
     * 因为样式规则无法产出 url(...)，非源节点不会凭空得到新的背景图 URL。
     * 编译样式含 url 能力背景或能力未知时保留基线：root 为源整树重扫，其余走源列表。
     * 回退开关 __typoraDisableBackgroundSourceScan=true 时 boot 传 sources=null，走基线整树/全源路径。
     */
    scanDirty(root, styleReader = readStyle, sources = null, options = null) {
      applyScanOptions(options);
      const probe = globalThis.__typoraBackgroundScanProbe;
      if (probe) probe.frames = (probe.frames || 0) + 1;
      let scheduled = 0;
      const visitSource = (node) => {
        if (!node || node.nodeType === 3 || node._paintSource !== true) return;
        // 运行时背景图几乎都是内联写进去的（卡槽/暂存区图标）；_inlineBackground
        // 由 Style setter 维护，避免为每个节点读一次 style Proxy。
        if (node._inlineBackground === true) {
          const inline = node.style ? node.style.backgroundImage : "";
          if (typeof inline === "string" && inline.includes("url(")) {
            for (const url of urlsOfBackground({ backgroundImage: inline })) {
              if (register(url)) scheduled += 1;
            }
          }
        }
        if (node._styleSource === true) {
          if (probe) probe.styleReads = (probe.styleReads || 0) + 1;
          for (const url of urlsOfBackground(styleReader(node))) {
            if (register(url)) scheduled += 1;
          }
        }
      };
      const scanSourceListFast = () => {
        if (probe) {
          probe.sourceFrames = (probe.sourceFrames || 0) + 1;
          probe.sourceNodes = (probe.sourceNodes || 0) + sources.length;
        }
        let visited = 0;
        let rootVisited = false;
        const visitInline = (node) => {
          if (probe) probe.inlineScans = (probe.inlineScans || 0) + 1;
          const inlineUrls = inlineUrlsOf(node);
          if (!inlineUrls) return;
          for (const url of inlineUrls) if (register(url)) scheduled += 1;
        };
        for (const node of sources) {
          if (!node || node.nodeType === 3 || node._paintSource !== true) continue;
          if (node === root) rootVisited = true;
          let attached = node;
          while (attached && attached !== root) attached = attached.parentElement;
          if (attached !== root) continue;
          visited += 1;
          visitInline(node);
        }
        if (!rootVisited && root && root._paintSource === true) {
          visited += 1;
          visitInline(root);
        }
        if (probe) probe.sourceVisited = (probe.sourceVisited || 0) + visited;
        return scheduled;
      };
      // 源列表完整且编译样式确认「无 url 能力背景声明」：只扫变化源（含 root 自身），跳过整树/全源 resolve。
      if (Array.isArray(sources) && cssUrlCapableKnown && cssUrlCapable === false) {
        if (root._paintSource === true) {
          if (probe) probe.rootSourceFrames = (probe.rootSourceFrames || 0) + 1;
        }
        return scanSourceListFast();
      }
      // body 自己是源 = 根变量/根字号变化（html 的脏会转发到 body）：
      // 后代 backgroundImage 可能由 var()/祖先选择器换出 url，保守整树重扫。
      if (root._paintSource === true) {
        if (probe) probe.rootFullFrames = (probe.rootFullFrames || 0) + 1;
        for (const url of collectUrls(root, styleReader)) if (register(url)) scheduled += 1;
        return scheduled;
      }
      // 帧级源列表（boot 在 layout 前 peek 后传入）：只处理脏源，跳过全树扫描。
      if (Array.isArray(sources)) {
        if (probe) {
          probe.sourceFrames = (probe.sourceFrames || 0) + 1;
          probe.sourceNodes = (probe.sourceNodes || 0) + sources.length;
        }
        for (const node of sources) {
          if (!node || node.nodeType === 3) continue;
          let attached = node;
          while (attached && attached !== root) attached = attached.parentElement;
          if (attached !== root) continue;
          visitSource(node);
        }
        return scheduled;
      }
      const walk = (node) => {
        if (probe) probe.scannedNodes = (probe.scannedNodes || 0) + 1;
        if (!node || node.nodeType === 3) return;
        visitSource(node);
        const kids = node._children || node.children;
        if (!Array.isArray(kids)) return;
        for (const kid of kids) walk(kid);
      };
      walk(root);
      return scheduled;
    },
    /**
     * resize 换了 renderer：整表回填。createRectRenderer 用的是同一个 gl 上下文，
     * 之前 createTexture 出来的纹理对象仍有效，所以只回填 map，不重复解码/上传。
     */
    attachRenderer(next) {
      currentRenderer = next;
      next.setBackgroundImages(images);
    },
    get size() { return images.size; },
    get urls() { return [...images.keys()]; },
    get pending() { return [...pending]; },
    /** 调试/smoke：每项的原始像素尺寸，便于确认纹理不是 0×0。 */
    get entries() { return [...images.entries()].map(([url, entry]) => ({ url, natural: entry.natural })); }
  };
}

export default createBackgroundImageRegistry;
