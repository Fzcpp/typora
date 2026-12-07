/**
 * typora 启动链路 v0（T0 空壳）。
 *
 * 只做一件事：读 compiled.json，把文档背景铺到 WebGL2 画布。
 * 不做布局、不做绘制；T1 的 gl2 基座从这里接管。
 *
 * 失败要显式：拿不到 WebGL2 就抛错，不静默退回 canvas2d。
 */
import { bodyBackground, parseColor } from "./background.js";

// compiled.json 在页面目录，不在 src/：必须相对 document.baseURI 解析。
const compiledUrl = new URL("./compiled.json", document.baseURI);
const response = await fetch(compiledUrl);
if (!response.ok) throw new Error("[typora] 读取 compiled.json 失败: HTTP " + response.status);
const compiled = await response.json();
const viewport = compiled.viewport || { width: window.innerWidth, height: window.innerHeight };

const canvas = document.createElement("canvas");
canvas.width = Math.max(1, Math.round(viewport.width));
canvas.height = Math.max(1, Math.round(viewport.height));
canvas.style.width = canvas.width + "px";
canvas.style.height = canvas.height + "px";
canvas.style.display = "block";
document.body.appendChild(canvas);

const gl = canvas.getContext("webgl2", {
  alpha: false,
  antialias: false,
  depth: false,
  stencil: false,
  premultipliedAlpha: false,
  preserveDrawingBuffer: true
});
if (!gl) throw new Error("[typora] WebGL2 不可用");

const raw = bodyBackground(compiled);
const [r, g, b] = parseColor(raw);
gl.viewport(0, 0, canvas.width, canvas.height);
gl.clearColor(r, g, b, 1);
gl.clear(gl.COLOR_BUFFER_BIT);

globalThis.__typora = {
  engine: "typora",
  version: 0,
  mode: "shell",
  compiled,
  canvas,
  gl,
  background: raw
};
