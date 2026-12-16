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
    scan(root, styleReader = readStyle) {
      let scheduled = 0;
      for (const url of collectUrls(root, styleReader)) if (register(url)) scheduled += 1;
      return scheduled;
    },
    /**
     * 帧内增量扫描：只看本帧的脏节点，不重读整棵树的样式。
     * 背景图只会在样式变化时变；一个新出现的 URL 必然带着 _paintSource。
     */
    scanDirty(root, styleReader = readStyle, sources = null) {
      const probe = globalThis.__typoraBackgroundScanProbe;
      if (probe) probe.frames = (probe.frames || 0) + 1;
      let scheduled = 0;
      // body 自己是源 = 根变量/根字号变化（html 的脏会转发到 body）：
      // 后代的 backgroundImage 可能由 var() 计算出来，必须整树重扫一次。
      if (root._paintSource === true) {
        if (probe) probe.rootFullFrames = (probe.rootFullFrames || 0) + 1;
        for (const url of collectUrls(root, styleReader)) if (register(url)) scheduled += 1;
        return scheduled;
      }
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
          for (const url of urlsOfBackground(styleReader(node))) {
            if (register(url)) scheduled += 1;
          }
        }
      };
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
