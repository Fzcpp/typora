import { parseColor, parseColorAlpha } from "../background.js";

const ZERO_RADII = [[0, 0], [0, 0], [0, 0], [0, 0]];
const WHITE = [1, 1, 1, 1];
// CSS matrix(a,b,c,d,e,f)；单位阵是 [1,0,0, 1,0,0]，不是 [1,0,0, 0,1,0]。
const IDENTITY_TRANSFORM = { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] };
// opacity 缺省/非法按 1：空串或 auto 被 parseFloat 成 NaN 时会把整片画没。
const clampOpacity = (value) => {
  const number = Number.parseFloat(String(value == null ? 1 : value));
  if (!Number.isFinite(number)) return 1;
  return number < 0 ? 0 : (number > 1 ? 1 : number);
};

/**
 * gl2 渲染器 v1。
 *
 * 矩形 / 圆角（圆形 SDF，椭圆 8x8 采样）/ 四边实线虚线边框 / 外阴影（FBO 可分离模糊：小 σ 高斯、大 σ 三次盒式）。
 * 坐标是 CSS px（视口左上原点），转换成 clip space。
 */

const VERTEX = [
  "#version 300 es",
  "in vec2 a_pos;",
  "uniform vec4 u_rect;",
  "uniform vec2 u_size;",
  "uniform vec2 u_canvas;",
  "uniform mat3 u_matrix;",
  "uniform vec2 u_origin;",
  "out vec2 v_pos;",
  "vec2 applyTransform(vec2 p) {",
  "  vec2 q = p - u_origin;",
  "  return u_origin + (u_matrix * vec3(q, 1.0)).xy;",
  "}",
  "void main() {",
  "  vec2 p = mix(u_rect.xy, u_rect.zw, a_pos);",
  "  p = applyTransform(p);",
  "  v_pos = (a_pos - 0.5) * u_size;",
  "  gl_Position = vec4(p.x / u_canvas.x * 2.0 - 1.0, 1.0 - p.y / u_canvas.y * 2.0, 0.0, 1.0);",
  "}"
].join("\n");

const FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform vec4 u_color;",
  "uniform float u_opacity;",
  "uniform float u_covPow;",
  "uniform vec2 u_size;",
  "uniform vec2 u_r0;",
  "uniform vec2 u_r1;",
  "uniform vec2 u_r2;",
  "uniform vec2 u_r3;",
  "uniform float u_hasRadius;",
  "in vec2 v_pos;",
  "out vec4 outColor;",
  "vec2 cornerRadius(vec2 p) {",
  "  if (p.x >= 0.0) return p.y >= 0.0 ? u_r2 : u_r1;",
  "  return p.y >= 0.0 ? u_r3 : u_r0;",
  "}",
  "float insideRounded(vec2 p) {",
  "  vec2 b = u_size * 0.5;",
  "  vec2 r = min(cornerRadius(p), b);",
  "  vec2 e = abs(p) - b;",
  "  if (e.x <= -r.x || e.y <= -r.y) return step(max(e.x, e.y), 0.0);",
  "  vec2 q = e + r;",
  "  if (abs(r.x - r.y) < 0.001) {",
  "    float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r.x;",
  "    return clamp(0.5 - d, 0.0, 1.0);",
  "  }",
  "  vec2 t = q / max(r, vec2(0.0001));",
  "  float d = (length(t) - 1.0) * min(r.x, r.y);",
  "  return clamp(0.5 - d, 0.0, 1.0);",
  "}",
  "void main() {",
  "  float a = 1.0;",
  "  if (u_hasRadius > 0.5) {",
  "    a = insideRounded(v_pos);",
  "  }",
  "  if (a <= 0.0) discard;",
  // 擦除路径用 >1 的指数压低边缘部分覆盖（c=1 仍为 1，不会在边框盒内漏光）。
  "  if (u_covPow != 1.0) a = pow(a, u_covPow);",
  "  outColor = vec4(u_color.rgb, u_color.a * a * u_opacity);",
  "}"
].join("\n");

const INSET_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform vec4 u_color;",
  "uniform float u_opacity;",
  "uniform vec2 u_size;",
  "uniform vec2 u_ro0;",
  "uniform vec2 u_ro1;",
  "uniform vec2 u_ro2;",
  "uniform vec2 u_ro3;",
  "uniform vec2 u_holeOffset;",
  "uniform vec2 u_holeSize;",
  "uniform vec2 u_rh0;",
  "uniform vec2 u_rh1;",
  "uniform vec2 u_rh2;",
  "uniform vec2 u_rh3;",
  // 虚线：沿边框中线（外环内缩半个边框宽）的周长参数切段，角区计入弧长，相位连续。
  "uniform float u_dashOn;",
  "uniform vec4 u_dash;",      // x 段长 / y 周期 / z 保留 / w 相位
  "uniform vec2 u_pathHalf;",  // 中线圆角盒的半宽半高
  "uniform vec2 u_pathCenter;",
  "uniform vec2 u_pathRadius;",
  "in vec2 v_pos;",
  "out vec4 outColor;",
  "vec2 cornerRadius(vec2 p, vec2 r0, vec2 r1, vec2 r2, vec2 r3) {",
  "  if (p.x >= 0.0) return p.y >= 0.0 ? r2 : r1;",
  "  return p.y >= 0.0 ? r3 : r0;",
  "}",
  "float rounded(vec2 p, vec2 size, vec2 r0, vec2 r1, vec2 r2, vec2 r3) {",
  "  vec2 b = size * 0.5;",
  "  vec2 r = min(cornerRadius(p, r0, r1, r2, r3), b);",
  "  vec2 e = abs(p) - b;",
  // 直边走与曲线分支相同的半像素覆盖：硬 step() 会让半像素 y 上的 1px 圆角环整行
  // coverage = 0 被 discard（俯视按钮缺上边）。clamp(0.5 - d, 0, 1) 保留边缘抗锯齿，
  // 整数对齐的盒子仍逐像素等价（边缘正好落在两个像素中心之间）。
  "  if (e.x <= -r.x || e.y <= -r.y) return clamp(0.5 - max(e.x, e.y), 0.0, 1.0);",
  "  vec2 q = e + r;",
  "  if (abs(r.x - r.y) < 0.001) {",
  "    float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r.x;",
  "    return clamp(0.5 - d, 0.0, 1.0);",
  "  }",
  "  vec2 t = q / max(r, vec2(0.0001));",
  "  float d = (length(t) - 1.0) * min(r.x, r.y);",
  "  return clamp(0.5 - d, 0.0, 1.0);",
  "}",
  // 片元在边框中线圆角路径上的弧长参数。t=0 是左上圆角在顶边的切点，顺时针推进。
  "float dashCoverage(vec2 pos) {",
  "  const float Q = 1.57079632679;",
  "  vec2 p = pos - u_pathCenter;",
  "  vec2 r = max(u_pathRadius, vec2(0.0));",
  "  vec2 s = max(u_pathHalf - r, vec2(0.0));",
  "  float top = 2.0 * s.x;",
  "  float side = 2.0 * s.y;",
  "  float arc = Q * (r.x + r.y) * 0.5;",
  "  bool east = p.x > 0.0;",
  "  bool south = p.y > 0.0;",
  "  float t = 0.0;",
  "  if (abs(p.x) <= s.x + 0.0001) {",
  "    t = south ? (top + arc + side + arc + (s.x - p.x)) : (p.x + s.x);",
  "  } else if (abs(p.y) <= s.y + 0.0001) {",
  "    t = east ? (top + arc + (p.y + s.y))",
  "            : (top + arc + side + arc + top + arc + (s.y - p.y));",
  "  } else {",
  "    vec2 c = vec2(east ? s.x : -s.x, south ? s.y : -s.y);",
  "    vec2 n = vec2((p.x - c.x) / max(r.x, 0.0001), (p.y - c.y) / max(r.y, 0.0001));",
  "    float ang = atan(n.y, n.x);",
  "    if (east && !south) t = top + (ang + Q) / Q * arc;",
  "    else if (east && south) t = top + arc + side + ang / Q * arc;",
  "    else if (!east && south) t = top + arc + side + arc + top + (ang - Q) / Q * arc;",
  "    else { if (ang < 0.0) ang += 6.28318530718; t = top + arc + side + arc + top + arc + side + (ang - 3.14159265359) / Q * arc; }",
  "  }",
  "  float d = mod(t + u_dash.w, u_dash.y);",
  "  return clamp(d + 0.5, 0.0, 1.0) * clamp(u_dash.x - d + 0.5, 0.0, 1.0);",
  "}",
  "void main() {",
  "  float outer = rounded(v_pos, u_size, u_ro0, u_ro1, u_ro2, u_ro3);",
  "  float hole = rounded(v_pos - u_holeOffset, u_holeSize, u_rh0, u_rh1, u_rh2, u_rh3);",
  "  float a = outer * (1.0 - hole);",
  "  if (u_dashOn > 0.5) a *= dashCoverage(v_pos);",
  "  if (a <= 0.0) discard;",
  "  outColor = vec4(u_color.rgb, u_color.a * a * u_opacity);",
  "}"
].join("\n");

// 字形批次：同一图集、同一 tint 的多个 quad 合成一次实例化 drawArrays。
// 逐实例携带矩形/tint/clamp，逐顶点仍走原来的 4 顶点 TRIANGLE_STRIP，
// 三角剖分和混合顺序都与逐 quad fillTexture 完全一致。
const GLYPH_BATCH_VERTEX = [
  "#version 300 es",
  "in vec2 a_pos;",
  "in vec4 a_rect;",
  "in vec4 a_uvRect;",
  "in vec4 a_clamp;",
  "uniform mat3 u_matrix;",
  "uniform vec2 u_origin;",
  "uniform vec2 u_canvas;",
  "out vec2 v_uv;",
  "out vec4 v_uvRect;",
  "out vec4 v_clamp;",
  "vec2 applyTransform(vec2 p) {",
  "  vec2 q = p - u_origin;",
  "  return u_origin + (u_matrix * vec3(q, 1.0)).xy;",
  "}",
  "void main() {",
  "  vec2 p = mix(a_rect.xy, a_rect.zw, a_pos);",
  "  p = applyTransform(p);",
  "  v_uv = a_pos;",
  "  v_uvRect = a_uvRect;",
  "  v_clamp = a_clamp;",
  "  gl_Position = vec4(p.x / u_canvas.x * 2.0 - 1.0, 1.0 - p.y / u_canvas.y * 2.0, 0.0, 1.0);",
  "}"
].join("\n");
const GLYPH_BATCH_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "uniform float u_opacity;",
  "uniform vec2 u_texSize;",
  "uniform vec4 u_tint;",
  "in vec2 v_uv;",
  "in vec4 v_uvRect;",
  "in vec4 v_clamp;",
  "out vec4 outColor;",
  "void main() {",
  "  vec2 texel = clamp((v_uvRect.xy + v_uv * v_uvRect.zw) * u_texSize, v_clamp.xy, v_clamp.zw);",
  "  vec4 sampled = texture(u_tex, texel / u_texSize);",
  "  outColor = vec4(sampled.rgb * u_tint.rgb, sampled.a * u_tint.a * u_opacity);",
  "}"
].join("\n");
const TEXTURE_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "uniform float u_opacity;",
  "uniform vec4 u_uv;",
  "uniform vec2 u_size;",
  "uniform vec2 u_texSize;",
  "uniform vec4 u_clamp;",
  "uniform vec4 u_tint;",
  "in vec2 v_pos;",
  "out vec4 outColor;",
  "void main() {",
  "  vec2 uv = (v_pos + u_size * 0.5) / u_size;",
  // Chrome 的 drawImageRect 把采样钳在源矩形边界上：裁切边不会混入矩形外的纹素。
  // 这里在纹素坐标里钳位（纹素 i 覆盖 [i, i+1]，中心 i+0.5），与 Skia 的 src-rect 钳位一致。
  "  vec2 texel = clamp((u_uv.xy + uv * u_uv.zw) * u_texSize, u_clamp.xy, u_clamp.zw);",
  "  vec4 sampled = texture(u_tex, texel / u_texSize);",
  "  outColor = vec4(sampled.rgb * u_tint.rgb, sampled.a * u_tint.a * u_opacity);",
  "}"
].join("\n");
// backdrop-filter：把当前画面当背景，做两趟可分离高斯再贴回去。
// Chrome 的 CSS blur(r) 用 sigma = r/2。
const BACKDROP_VERTEX = [
  "#version 300 es",
  "in vec2 a_pos;",
  "out vec2 v_uv;",
  "void main() {",
  "  v_uv = a_pos;",
  "  vec2 p = a_pos * 2.0 - 1.0;",
  "  gl_Position = vec4(p.x, p.y, 0.0, 1.0);",
  "}"
].join("\n");

// 三次盒式：Chrome/Skia 的 CSS blur 不是精确高斯，是三次盒式近似。硬边上两者的
// 过渡形状差约 1px（左边缘高频能量我们 2.72 对原版 1.98），所以按 Skia 的做法来。
const BOX_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "uniform vec2 u_step;",
  "uniform vec4 u_uvClamp;",
  "uniform int u_radius;",
  "in vec2 v_uv;",
  "out vec4 outColor;",
  "void main() {",
  "  vec4 sum = vec4(0.0);",
  "  float count = 0.0;",
  "  for (int i = -u_radius; i <= u_radius; i++) {",
  "    sum += texture(u_tex, clamp(v_uv + u_step * float(i), u_uvClamp.xy, u_uvClamp.zw));",
  "    count += 1.0;",
  "  }",
  "  outColor = sum / count;",
  "}",
].join("\n");

// WebGL1 版本：GLSL ES 1.00 要求循环上界是常量，把 u_radius 换成固定 ±BOX_MAX
// 加条件守卫；JS 侧在 GL1 下把半径钳到 BOX_MAX，核略窄但语义不变。
const BOX_TAP_MAX = 16;
const BOX_FRAGMENT_GL1 = [
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "uniform vec2 u_step;",
  "uniform vec4 u_uvClamp;",
  "uniform int u_radius;",
  "varying vec2 v_uv;",
  "void main() {",
  "  vec4 sum = vec4(0.0);",
  "  float count = 0.0;",
  `  for (int i = -${BOX_TAP_MAX}; i <= ${BOX_TAP_MAX}; i++) {`,
  "    if (i >= -u_radius && i <= u_radius) {",
  "      sum += texture2D(u_tex, clamp(v_uv + u_step * float(i), u_uvClamp.xy, u_uvClamp.zw));",
  "      count += 1.0;",
  "    }",
  "  }",
  "  gl_FragColor = sum / max(count, 1.0);",
  "}"
].join("\n");

const BACKDROP_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "uniform vec2 u_step;",
  "uniform float u_sigma;",
  "in vec2 v_uv;",
  "out vec4 outColor;",
  "void main() {",
  "  vec4 sum = vec4(0.0);",
  "  float total = 0.0;",
  "  for (int i = -21; i <= 21; i++) {",
  "    float w = exp(-float(i * i) / (2.0 * u_sigma * u_sigma));",
  "    sum += texture(u_tex, v_uv + u_step * float(i)) * w;",
  "    total += w;",
  "  }",
  "  outColor = sum / total;",
  "}"
].join("\n");

// background-clip:text：字形 alpha 当遮罩，颜色按屏空间从「背景 FBO」里取。
// FBO 里是预乘结果，这里先反预乘再交给直通 alpha 混合，避免二次乘 alpha。
const TEXTCLIP_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "uniform sampler2D u_paint;",
  "uniform vec4 u_uv;",
  "uniform vec2 u_size;",
  // 顶点阶段用 u_canvas（逻辑尺寸）映射位置；背景 FBO 是物理尺寸，这里单独用 u_paintSize 采样。
  "uniform vec2 u_paintSize;",
  "uniform float u_opacity;",
  "in vec2 v_pos;",
  "out vec4 outColor;",
  "void main() {",
  "  vec2 uv = (v_pos + u_size * 0.5) / u_size;",
  // 图集 alpha 是 canvas 光栅的 gamma 膨胀值（实测 act ≈ 线性覆盖率^0.46，全程幂律一致）；
  // Chrome 的 clip:text 走线性覆盖（不允许 LCD/gamma 文字）。不校正的话边缘像素系统性偏重，
  // 墨重在纯色/渐变两种背景上都虚高约 15%。
  "  float mask = pow(texture(u_tex, u_uv.xy + uv * u_uv.zw).a, 2.2);",
  "  vec4 paint = texture(u_paint, gl_FragCoord.xy / u_paintSize);",
  "  float alpha = paint.a > 0.0001 ? paint.a : 0.0;",
  "  vec3 straight = alpha > 0.0 ? paint.rgb / alpha : vec3(0.0);",
  "  outColor = vec4(straight, alpha * mask * u_opacity);",
  "}"
].join("\n");

const GRADIENT_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform vec2 u_size;",
  "uniform vec2 u_r0;",
  "uniform vec2 u_r1;",
  "uniform vec2 u_r2;",
  "uniform vec2 u_r3;",
  "uniform float u_hasRadius;",
  "uniform float u_opacity;",
  "uniform int u_kind;",
  "uniform vec2 u_dir;",
  "uniform vec2 u_tOrigin;",
  "uniform vec2 u_gradBox;",
  "uniform float u_len;",
  "uniform vec2 u_center;",
  "uniform vec2 u_radii;",
  "uniform float u_repeat;",
  "uniform vec4 u_stops[8];",
  "uniform float u_pos[8];",
  "uniform int u_count;",
  "in vec2 v_pos;",
  "out vec4 outColor;",
  "vec2 cornerRadius(vec2 p) {",
  "  if (p.x >= 0.0) return p.y >= 0.0 ? u_r2 : u_r1;",
  "  return p.y >= 0.0 ? u_r3 : u_r0;",
  "}",
  "float insideRounded(vec2 p) {",
  "  vec2 b = u_size * 0.5;",
  "  vec2 r = min(cornerRadius(p), b);",
  "  vec2 e = abs(p) - b;",
  "  if (e.x <= -r.x || e.y <= -r.y) return step(max(e.x, e.y), 0.0);",
  "  vec2 q = e + r;",
  "  if (abs(r.x - r.y) < 0.001) {",
  "    float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r.x;",
  "    return clamp(0.5 - d, 0.0, 1.0);",
  "  }",
  "  vec2 t = q / max(r, vec2(0.0001));",
  "  float d = (length(t) - 1.0) * min(r.x, r.y);",
  "  return clamp(0.5 - d, 0.0, 1.0);",
  "}",
  // 局部变量不要叫 outColor：GLSL1 降级时那个名字会被映射成 gl_FragColor。
  "vec4 mixPremul(vec4 a, vec4 b, float f) {",
  "  vec4 premul;",
  "  premul.a = mix(a.a, b.a, f);",
  "  premul.rgb = mix(a.rgb * a.a, b.rgb * b.a, f) / max(premul.a, 0.0001);",
  "  return premul;",
  "}",
  "vec4 sampleStops(float t) {",
  "  vec4 c0 = u_stops[0];",
  "  float p0 = u_pos[0];",
  "  if (t <= p0) return c0;",
  // 循环体用 if 守卫而不是 break：GLSL ES 1.00 的循环禁止 break，
  // 写成常量上界 + 条件块两种 GLSL 都能编译。
  "  for (int i = 1; i < 8; i++) {",
  "    if (i < u_count) {",
  "      float p1 = u_pos[i];",
  "      if (t <= p1) {",
  "        float f = (p1 > p0) ? (t - p0) / (p1 - p0) : 0.0;",
  "        return mixPremul(c0, u_stops[i], f);",
  "      }",
  "      c0 = u_stops[i];",
  "      p0 = p1;",
  "    }",
  "  }",
  "  return c0;",
  "}",
  "void main() {",
  "  float t;",
  "  if (u_kind == 2) {",
  // radial 的参考盒是 background-origin（默认 padding box）：v_pos 相对绘制盒中心，
  // u_tOrigin 是 origin 盒中心相对绘制盒中心的偏移，u_gradBox 是 origin 盒尺寸。
  "    vec2 local = v_pos + u_tOrigin + u_gradBox * 0.5;",
  "    vec2 d = (local - u_center) / max(u_radii, vec2(0.001));",
  "    t = length(d);",
  "  } else {",
  // CSS 渐变线穿过 background-origin（默认 padding box）的中心，长度按那个盒算；
  // 画出来的矩形是 background-clip（默认 border box）。两者边框不等宽时中心不重合，
  // 必须把 v_pos 平移到 origin 中心再投影，否则 repeating 的相位会偏一个边框宽。
  "    t = dot(v_pos + u_tOrigin, u_dir) + u_len * 0.5;",
  "    if (u_kind == 1) t = mod(t, max(u_repeat, 0.001));",
  "  }",
  "  vec4 color = sampleStops(t);",
  "  float a = color.a;",
  "  if (u_hasRadius > 0.5) {",
  "    a = insideRounded(v_pos) * color.a;",
  "  }",
  "  if (a <= 0.0) discard;",
  "  outColor = vec4(color.rgb, a * u_opacity);",
  "}"
].join("\n");

// 阴影缓存贴回：屏幕空间 1:1 拷贝一块已模糊好的阴影区域。
// FBO 纹理行 0 在 GL 底部，而这里按屏幕 y 向下的矩形贴，所以 v 要翻转。
// u_uv 是 a_pos 到纹理的归一化映射（默认 [0,1,1,0] 即整张纹理上下翻转；阴影缓存/图层
// 纹理都只对应自己的 region）。backdrop 整屏快照用 u_screenUv=1 按片元屏幕坐标取样，
// 配合 u_matrix/u_origin 把目标矩形按元素世界变换摆放，避免整屏压进矩形（缩略图）与
// 父级 translateX(-50%) 时贴错位置。
// 不走 fillTexture：那条路径会按 crop 做纹素钳位，负的 v 跨度会被夹成一条线。
const SHADOW_BLIT_VERTEX = [
  "#version 300 es",
  "in vec2 a_pos;",
  "uniform vec4 u_rect;",
  "uniform vec2 u_canvas;",
  "uniform mat3 u_matrix;",
  "uniform vec2 u_origin;",
  "out vec2 v_uv;",
  "vec2 applyTransform(vec2 p) {",
  "  vec2 q = p - u_origin;",
  "  return u_origin + (u_matrix * vec3(q, 1.0)).xy;",
  "}",
  "void main() {",
  "  v_uv = a_pos;",
  "  vec2 p = mix(u_rect.xy, u_rect.zw, a_pos);",
  "  p = applyTransform(p);",
  "  gl_Position = vec4(p.x / u_canvas.x * 2.0 - 1.0, 1.0 - p.y / u_canvas.y * 2.0, 0.0, 1.0);",
  "}"
].join("\n");

const SHADOW_BLIT_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "uniform vec4 u_uv;",
  "uniform float u_opacity;",
  "uniform float u_screenUv;",
  "uniform vec2 u_canvas;",
  "in vec2 v_uv;",
  "out vec4 outColor;",
  "void main() {",
  // 阴影缓存/图层纹理贴回：按 u_uv 在 a_pos 里取（默认 [0,1,1,0] 即整张纹理上下翻转）。
  // backdrop 快照覆盖整屏：按片元屏幕位置（gl_FragCoord / u_canvas，GL 行序）取样，
  // 变换后的元素也能取到自己背后的像素；整屏压进元素矩形会变成“缩略图”。
  "  vec2 uv = mix(mix(u_uv.xy, u_uv.zw, v_uv), gl_FragCoord.xy / u_canvas, u_screenUv);",
  "  vec4 sampled = texture(u_tex, uv);",
  "  if (sampled.a <= 0.0) discard;",
  "  outColor = vec4(sampled.rgb, sampled.a * u_opacity);",
  "}"
].join("\n");

const POLY_VERTEX = [
  "#version 300 es",
  "in vec2 a_pos;",
  "uniform vec2 u_p0;",
  "uniform vec2 u_p1;",
  "uniform vec2 u_p2;",
  "uniform vec2 u_p3;",
  "uniform vec2 u_canvas;",
  "uniform mat3 u_matrix;",
  "uniform vec2 u_origin;",
  "vec2 applyTransform(vec2 p) {",
  "  vec2 q = p - u_origin;",
  "  return u_origin + (u_matrix * vec3(q, 1.0)).xy;",
  "}",
  "void main() {",
  "  vec2 top = mix(u_p0, u_p1, a_pos.x);",
  "  vec2 bottom = mix(u_p3, u_p2, a_pos.x);",
  "  vec2 p = applyTransform(mix(top, bottom, a_pos.y));",
  "  gl_Position = vec4(p.x / u_canvas.x * 2.0 - 1.0, 1.0 - p.y / u_canvas.y * 2.0, 0.0, 1.0);",
  "}"
].join("\n");

const POLY_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform vec4 u_color;",
  "out vec4 outColor;",
  "void main() { outColor = u_color; }"
].join("\n");

const FULLSCREEN_VERTEX = [
  "#version 300 es",
  "in vec2 a_pos;",
  "out vec2 v_uv;",
  "void main() {",
  "  v_uv = a_pos;",
  "  gl_Position = vec4(a_pos * 2.0 - 1.0, 0.0, 1.0);",
  "}"
].join("\n");

const COMPOSITE_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "in vec2 v_uv;",
  "out vec4 outColor;",
  "void main() { outColor = texture(u_tex, v_uv); }"
].join("\n");

// opacity 组的整帧合成：组 FBO 里已经是预乘色，整组只在这里乘一次 alpha。
const GROUP_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "uniform float u_opacity;",
  "in vec2 v_uv;",
  "out vec4 outColor;",
  "void main() {",
  "  vec4 src = texture(u_tex, v_uv);",
  "  outColor = vec4(src.rgb * u_opacity, src.a * u_opacity);",
  "}"
].join("\n");

// mask 组的整帧合成：组内容已是预乘色，再乘遮罩 alpha（alpha 模式）。
// 采样坐标从屏幕 CSS 坐标经逆世界矩阵回到元素布局空间，再落到遮罩 tile 上。
const MASK_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "uniform sampler2D u_mask;",
  "uniform mat3 u_inv;",
  "uniform vec4 u_rect;",
  "uniform vec2 u_canvas;",
  "uniform float u_repeat;",
  "uniform float u_luminance;",
  "in vec2 v_uv;",
  "out vec4 outColor;",
  "void main() {",
  "  vec2 css = vec2(v_uv.x * u_canvas.x, (1.0 - v_uv.y) * u_canvas.y);",
  "  vec3 local = u_inv * vec3(css, 1.0);",
  "  vec2 muv = (local.xy - u_rect.xy) / u_rect.zw;",
  "  float m = 1.0;",
  "  if (u_repeat > 0.5) { muv = fract(muv); }",
  "  else if (muv.x < 0.0 || muv.x > 1.0 || muv.y < 0.0 || muv.y > 1.0) { m = 0.0; }",
  "  if (m > 0.0) {",
  "    vec4 mk = texture(u_mask, muv);",
  "    m = u_luminance > 0.5 ? mk.a * dot(mk.rgb, vec3(0.2126, 0.7152, 0.0722)) : mk.a;",
  "  }",
  "  vec4 src = texture(u_tex, v_uv);",
  "  outColor = vec4(src.rgb * m, src.a * m);",
  "}"
].join("\n");

// CSS filter 颜色函数链 + clip-path 基础形状合成：元素先画进独立 FBO（预乘 RGBA），
// 这里逐像素反预乘 → 按链顺序应用 3x3+offset 颜色矩阵（函数间 clamp）→ 乘形状覆盖率 → 预乘写回。
// clip-path 覆盖率在元素世界变换逆矩阵回到布局坐标后求值，circle/inset-round/ellipse 用解析 SDF。
const EFFECT_FRAGMENT = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_tex;",
  "uniform vec2 u_canvas;",
  "uniform mat3 u_inv;",
  "uniform vec4 u_rect;",
  "uniform int u_clipType;",
  "uniform vec4 u_clipA;",
  "uniform vec4 u_clipB;",
  "uniform vec4 u_clipEdges[16];",
  "uniform int u_clipEdgeCount;",
  "uniform int u_opCount;",
  "uniform float u_filterAlpha;",
  "uniform vec4 u_op0[8];",
  "uniform vec4 u_op1[8];",
  "uniform vec4 u_op2[8];",
  "in vec2 v_uv;",
  "out vec4 outColor;",
  "float roundedCoverage(vec2 p, vec2 size, float radius) {",
  "  vec2 halfSize = size * 0.5;",
  "  float r = min(max(radius, 0.0), min(halfSize.x, halfSize.y));",
  "  vec2 e = abs(p - halfSize) - halfSize;",
  "  if (e.x <= -r || e.y <= -r) return clamp(0.5 - max(e.x, e.y), 0.0, 1.0);",
  "  vec2 q = e + vec2(r);",
  "  float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;",
  "  return clamp(0.5 - d, 0.0, 1.0);",
  "}",
  "void main() {",
  "  vec4 src = texture(u_tex, v_uv);",
  "  float alpha = src.a;",
  "  vec3 color = alpha > 0.0001 ? src.rgb / alpha : vec3(0.0);",
  "  for (int i = 0; i < 8; i++) {",
  "    if (i < u_opCount) {",
  "      vec4 r0 = u_op0[i];",
  "      vec4 r1 = u_op1[i];",
  "      vec4 r2 = u_op2[i];",
  "      vec3 next = vec3(dot(r0.xyz, color) + r0.w, dot(r1.xyz, color) + r1.w, dot(r2.xyz, color) + r2.w);",
  "      color = clamp(next, vec3(0.0), vec3(1.0));",
  "    }",
  "  }",
  "  float cover = 1.0;",
  "  if (u_clipType > 0) {",
  "    vec2 css = vec2(v_uv.x * u_canvas.x, (1.0 - v_uv.y) * u_canvas.y);",
  "    vec2 local = (u_inv * vec3(css, 1.0)).xy - u_rect.xy;",
  "    if (u_clipType == 1) {",
  "      float d = length(local - u_clipA.xy) - u_clipA.z;",
  "      cover = clamp(0.5 - d, 0.0, 1.0);",
  "    } else if (u_clipType == 2) {",
  "      vec2 size = vec2(u_rect.z - u_clipA.x - u_clipA.z, u_rect.w - u_clipA.y - u_clipA.w);",
  "      if (size.x <= 0.0 || size.y <= 0.0) cover = 0.0;",
  "      else cover = roundedCoverage(local - u_clipA.xy, size, u_clipB.x);",
  "    } else if (u_clipType == 3) {",
  "      vec2 q = (local - u_clipA.xy) / max(u_clipA.zw, vec2(0.0001));",
  "      float d = (length(q) - 1.0) * min(u_clipA.z, u_clipA.w);",
  "      cover = clamp(0.5 - d, 0.0, 1.0);",
  "    } else if (u_clipType == 4) {",
  "      bool inside = false;",
  "      float nearest = 1e9;",
  "      for (int i = 0; i < 16; i++) {",
  "        if (i < u_clipEdgeCount) {",
  "          vec2 a = u_clipEdges[i].xy;",
  "          vec2 b = u_clipEdges[i].zw;",
  "          vec2 pa = local - a;",
  "          vec2 ba = b - a;",
  "          float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0);",
  "          nearest = min(nearest, length(pa - ba * h));",
  "          if ((a.y > local.y) != (b.y > local.y)) {",
  "            float crossX = (b.x - a.x) * (local.y - a.y) / (b.y - a.y) + a.x;",
  "            if (local.x < crossX) inside = !inside;",
  "          }",
  "        }",
  "      }",
  "      float signedDist = inside ? nearest : -nearest;",
  "      cover = clamp(0.5 + signedDist, 0.0, 1.0);",
  "    }",
  "  }",
  "  float finalAlpha = alpha * u_filterAlpha * cover;",
  "  outColor = vec4(color * finalAlpha, finalAlpha);",
  "}"
].join("\n");

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error("[typora] shader 编译失败: " + gl.getShaderInfoLog(shader));
  }
  return shader;
}

// 同一个 shader 源码会挂在多个 program 上（VERTEX 被 5 个程序复用、FULLSCREEN_VERTEX
// 被 3 个复用）。按「类型 + 源码」缓存 shader 对象，少编译 6~8 次——
// 首屏 shader 编译实测约 100ms，是启动里最大的一块。
const shaderCache = new WeakMap();
function compiledShader(gl, type, source) {
  let perGl = shaderCache.get(gl);
  if (!perGl) {
    perGl = new Map();
    shaderCache.set(gl, perGl);
  }
  const key = type + "\u0000" + source;
  const cached = perGl.get(key);
  if (cached) return cached;
  const shader = compile(gl, type, source);
  perGl.set(key, shader);
  return shader;
}

/**
 * GLSL ES 3.00 → 1.00 转换。
 *
 * 微信小游戏主流只有 WebGL1（GLSL ES 1.00），而浏览器走 WebGL2。两套 shader 分支
 * 会长期漂移，所以源码只维护一份 3.00 写法，编译前统一降级：
 *   in/out → attribute/varying、outColor → gl_FragColor、texture → texture2D。
 * WebGL2 也接受 1.00 shader，所以两个上下文走同一份转换结果。
 */
function toGLSL1(source, stage) {
  let text = String(source).replace(/^#version 300 es\s*\n?/, "");
  if (stage === "vertex") {
    text = text.replace(/\bin\s+vec/g, "attribute vec").replace(/\bout\s+vec/g, "varying vec");
  } else {
    text = text.replace(/\bin\s+vec/g, "varying vec");
    text = text.replace(/\bout\s+vec4\s+outColor\s*;\s*\n?/g, "");
    text = text.replace(/\boutColor\b/g, "gl_FragColor");
  }
  // `texture(` 只在采样调用里出现；`u_texture` 这类标识符有词边界保护。
  text = text.replace(/\btexture\s*\(/g, "texture2D(");
  return text;
}

function program(gl, vertexSource, fragmentSource, fragmentSourceGL1 = null) {
  // WebGL2 保留 3.00 源（动态循环更省），WebGL1 用降级源。
  const isGL2Context = typeof gl.blitFramebuffer === "function" && typeof gl.renderbufferStorageMultisample === "function";
  const vertex = isGL2Context ? vertexSource : toGLSL1(vertexSource, "vertex");
  const fragment = isGL2Context
    ? fragmentSource
    : (fragmentSourceGL1 || toGLSL1(fragmentSource, "fragment"));
  const result = gl.createProgram();
  gl.attachShader(result, compiledShader(gl, gl.VERTEX_SHADER, vertex));
  gl.attachShader(result, compiledShader(gl, gl.FRAGMENT_SHADER, fragment));
  gl.linkProgram(result);
  if (!gl.getProgramParameter(result, gl.LINK_STATUS)) {
    throw new Error("[typora] program 链接失败: " + gl.getProgramInfoLog(result));
  }
  return result;
}

const EAGER_PROGRAM_SPECS = [
  [VERTEX, FRAGMENT],
  [POLY_VERTEX, POLY_FRAGMENT],
  [VERTEX, INSET_FRAGMENT],
  [VERTEX, TEXTURE_FRAGMENT],
  [VERTEX, GRADIENT_FRAGMENT],
  [FULLSCREEN_VERTEX, COMPOSITE_FRAGMENT],
  [SHADOW_BLIT_VERTEX, SHADOW_BLIT_FRAGMENT]
];
// 同一 gl 的 eager program 批次：先 kick（只提交编译/link），等真正创建 renderer
// 时再统一 wait。这样编译可与游戏脚本、首屏布局重叠；dispose 时清空。
const eagerProgramBatches = new WeakMap();
const nowMs = () => (typeof performance !== "undefined" && performance && typeof performance.now === "function") ? performance.now() : Date.now();
function parallelShaderCompile(gl) {
  return typeof gl.getExtension === "function" ? gl.getExtension("KHR_parallel_shader_compile") : null;
}
function startProgramBatch(gl, specs) {
  const startedAt = nowMs();
  const parallel = parallelShaderCompile(gl);
  if (!parallel) {
    return {
      programs: specs.map(([vertexSource, fragmentSource, fragmentSourceGL1]) => program(gl, vertexSource, fragmentSource, fragmentSourceGL1)),
      freshlyCompiled: [], ready: true, parallel: false, kickedAt: startedAt
    };
  }
  const isGL2Context = typeof gl.blitFramebuffer === "function" && typeof gl.renderbufferStorageMultisample === "function";
  let perGl = shaderCache.get(gl);
  if (!perGl) {
    perGl = new Map();
    shaderCache.set(gl, perGl);
  }
  const freshlyCompiled = [];
  const shaderFor = (type, source) => {
    const key = type + "\u0000" + source;
    let shader = perGl.get(key);
    if (!shader) {
      shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      perGl.set(key, shader);
      freshlyCompiled.push(shader);
    }
    return shader;
  };
  const entries = [];
  for (const [vertexSource, fragmentSource, fragmentSourceGL1] of specs) {
    const vertex = isGL2Context ? vertexSource : toGLSL1(vertexSource, "vertex");
    const fragment = isGL2Context ? fragmentSource : (fragmentSourceGL1 || toGLSL1(fragmentSource, "fragment"));
    const result = gl.createProgram();
    gl.attachShader(result, shaderFor(gl.VERTEX_SHADER, vertex));
    gl.attachShader(result, shaderFor(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(result);
    entries.push(result);
  }
  const completion = parallel.COMPLETION_STATUS_KHR || 0x91B1;
  return { programs: entries, freshlyCompiled, completion, ready: false, parallel: true, kickedAt: startedAt };
}
function waitProgramBatch(gl, batch) {
  if (batch.ready) return batch.programs;
  const completion = batch.completion;
  const entries = batch.programs;
  let pending = true;
  while (pending) {
    if (typeof gl.isContextLost === "function" && gl.isContextLost()) throw new Error("[typora] 上下文丢失，program 链接中断");
    pending = false;
    for (const result of entries) {
      if (!gl.getProgramParameter(result, completion)) { pending = true; break; }
    }
  }
  for (const shader of batch.freshlyCompiled) {
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error("[typora] shader 编译失败: " + gl.getShaderInfoLog(shader));
    }
  }
  for (const result of entries) {
    if (!gl.getProgramParameter(result, gl.LINK_STATUS)) {
      throw new Error("[typora] program 链接失败: " + gl.getProgramInfoLog(result));
    }
  }
  batch.ready = true;
  return entries;
}
/** 在启动早期只提交 eager program 的编译/link；没有并行编译扩展时不做任何事。 */
export function kickRendererPrograms(gl) {
  if (!gl) return null;
  trackGlObjects(gl);
  const existing = eagerProgramBatches.get(gl);
  if (existing) return existing;
  if (!parallelShaderCompile(gl)) return null;
  const submitStartAt = nowMs();
  const batch = startProgramBatch(gl, EAGER_PROGRAM_SPECS);
  batch.submitMs = +(nowMs() - submitStartAt).toFixed(2);
  batch.kickedAt = nowMs();
  batch.kickedEarly = true;
  eagerProgramBatches.set(gl, batch);
  // 不 flush 时编译命令可能停在命令缓冲里，直到 ensure 查询状态才送到 GPU/驱动，
  // 导致这段时间被 JS 主线程占满却没有后台编译进展；flush 只提交不等结果。
  try { if (typeof gl.flush === "function") gl.flush(); } catch { /* 失败时保持原等待语义 */ }
  return batch;
}
function waitRendererPrograms(gl) {
  let batch = eagerProgramBatches.get(gl);
  if (!batch) {
    const submitStartAt = nowMs();
    batch = startProgramBatch(gl, EAGER_PROGRAM_SPECS);
    batch.submitMs = +(nowMs() - submitStartAt).toFixed(2);
    batch.kickedAt = nowMs();
    batch.kickedEarly = false;
    eagerProgramBatches.set(gl, batch);
  }
  if (!batch.ready) {
    const waitStartAt = nowMs();
    waitProgramBatch(gl, batch);
    const waitEndAt = nowMs();
    const probe = globalThis.__typoraShaderProbe;
    if (probe) {
      probe.kickAt = batch.kickedAt;
      probe.submitMs = batch.submitMs || 0;
      probe.waitStartAt = waitStartAt;
      probe.waitEndAt = waitEndAt;
      probe.waitMs = +(waitEndAt - waitStartAt).toFixed(2);
      probe.overlapMs = batch.kickedEarly ? +(waitStartAt - batch.kickedAt).toFixed(2) : 0;
      probe.kickedEarly = batch.kickedEarly === true;
      probe.parallel = batch.parallel === true;
      probe.programs = batch.programs.length;
    }
  }
  return batch.programs;
}

export function isTransparent(color) {
  const text = String(color || "").trim().toLowerCase();
  if (!text || text === "transparent") return true;
  const match = /^rgba\(([^)]+)\)$/.exec(text);
  if (match) {
    const parts = match[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    if (parts.length === 4 && parts[3] === 0) return true;
  }
  return false;
}

// Chrome 的 outset 边框斜边颜色（Blink BoxBorderPainter::CalculateInsetOutsetColor）：
// 顶/左取 Light（极暗色 Light 两次），底/右取 Dark（极暗色先 Light）；
// 过亮（相对亮度 > rgb(235)）的顶/左保持原色。回退开关由调用方跳过变换。
const OUTSET_DARK_LUMINANCE = Math.fround(0.014443844); // rgb(32,32,32) 相对亮度
const OUTSET_LIGHT_LUMINANCE = Math.fround(0.83077); // rgb(235,235,235) 相对亮度
const quantizeColor8Bit = (value) => Math.trunc(Math.fround(Math.fround(value) * Math.fround(255.9999847412109375))) / 255;
const lightenColor = (rgb) => {
  const r = Math.fround(rgb[0]);
  const g = Math.fround(rgb[1]);
  const b = Math.fround(rgb[2]);
  const max = Math.max(r, g, b);
  if (max === 0) return [84 / 255, 84 / 255, 84 / 255];
  const factor = Math.fround(Math.min(1, Math.fround(max + Math.fround(0.33))) / max);
  return [quantizeColor8Bit(r * factor), quantizeColor8Bit(g * factor), quantizeColor8Bit(b * factor)];
};
const darkenColor = (rgb) => {
  const r = Math.fround(rgb[0]);
  const g = Math.fround(rgb[1]);
  const b = Math.fround(rgb[2]);
  const max = Math.max(r, g, b);
  const factor = max === 0 ? 0 : Math.fround(Math.max(0, Math.fround(max - Math.fround(0.33))) / max);
  return [quantizeColor8Bit(r * factor), quantizeColor8Bit(g * factor), quantizeColor8Bit(b * factor)];
};
const relativeLuminance = (rgb) => {
  const linearize = (channel) => {
    const value = Math.fround(channel);
    return value <= Math.fround(0.04045)
      ? Math.fround(value / Math.fround(12.92))
      : Math.fround(Math.pow(Math.fround(Math.fround(value + Math.fround(0.055)) / Math.fround(1.055)), Math.fround(2.4)));
  };
  return Math.fround(
    Math.fround(Math.fround(Math.fround(0.2126) * linearize(rgb[0]))
      + Math.fround(Math.fround(0.7152) * linearize(rgb[1])))
    + Math.fround(Math.fround(0.0722) * linearize(rgb[2]))
  );
};
const outsetSideColor = (rgba, darken) => {
  const rgb = [rgba[0], rgba[1], rgba[2]];
  const luminance = relativeLuminance(rgb);
  let tint;
  if (luminance <= OUTSET_DARK_LUMINANCE) {
    const once = lightenColor(rgb);
    tint = darken ? once : lightenColor(once);
  } else if (darken) {
    tint = darkenColor(rgb);
  } else {
    tint = luminance > OUTSET_LIGHT_LUMINANCE ? rgb : lightenColor(rgb);
  }
  return [tint[0], tint[1], tint[2], rgba[3]];
};

/**
 * dashed / dotted 的段长与「猜测间距」：段长 Chrome 固定为 2×边框宽（dotted 为 1×），
 * 间距才是沿路径摊开的那一维。#16/#100 的根因就是把间距也钉成 1×宽度。
 */
function dashPattern(width, lineStyle) {
  const unit = Math.max(1, width);
  if (lineStyle === "dotted") return [unit, unit];
  return [unit * 2, unit];
}

/**
 * 按路径长度算真实的虚线布局：段长不变，间距 = (长度 - 段数×段长) / 间隙数。
 * open=true 用于一条直边（首尾都封口，间隙数 = 段数-1，#16 的 760px 分隔线）；
 * open=false 用于闭合周长（角区已计入，间隙数 = 段数，#100 的圆角槽）。
 */
function dashLayout(length, width, lineStyle, open) {
  const [dashLen, guessedGap] = dashPattern(width, lineStyle);
  const count = Math.max(1, Math.round(length / (dashLen + guessedGap)) + (open ? 1 : 0));
  const gaps = open ? count - 1 : count;
  const gap = gaps > 0 ? Math.max(0, (length - count * dashLen) / gaps) : 0;
  return { dashLen, gap, period: dashLen + gap, count };
}

/** 顶层逗号切分，括号内的逗号不切。 */
function splitTopLevel(value) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const ch of String(value)) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function angleOf(text) {
  const deg = /(-?[\d.]+)deg/.exec(text);
  if (deg) return (Number(deg[1]) * Math.PI) / 180;
  if (/to\s+right/.test(text)) return Math.PI / 2;
  if (/to\s+bottom/.test(text)) return Math.PI;
  if (/to\s+left/.test(text)) return (Math.PI * 3) / 2;
  return 0;
}

function parseGradientStops(parts, total, radial) {
  // 停止点里颜色可以写成函数、#hex、transparent；位置可以有**两个**（`#2d6cdf 0 8px`
  // 是「同一个颜色占 0→8px」，Chrome 会把它展开成两个停止点）。原来的实现只取第一个
  // token，双位置被吞掉，`transparent` 也被当成不透明黑。
  // 颜色必须用带括号的正则取：`rgb(45, 108, 223)` 内部有空格，按空格切会把颜色切碎。
  const COLOR_RE = /(rgba?\([^)]*\)|hsla?\([^)]*\)|#[0-9a-fA-F]{3,8}|\btransparent\b|\bcurrentcolor\b)/i;
  const raw = [];
  for (const part of parts) {
    const colorMatch = COLOR_RE.exec(part);
    const colorToken = colorMatch ? colorMatch[1] : null;
    const color = colorToken ? parseColorAlpha(colorToken) : [0, 0, 0, 1];
    const rest = colorToken ? part.replace(colorToken, " ") : part;
    const tokens = rest.split(/\s+/).filter(Boolean);
    raw.push({ color, tokens });
  }
  const toPosition = (token) => {
    if (token == null) return null;
    const number = Number.parseFloat(token);
    if (!Number.isFinite(number)) return null;
    return token.endsWith("%") ? (number / 100) * total : number;
  };
  // 双位置展开成两个停止点；单位置/无位置照旧。
  const result = [];
  for (const stop of raw) {
    const positions = stop.tokens.map(toPosition).filter((value) => value != null);
    if (positions.length >= 2) {
      result.push({ color: stop.color, pos: positions[0] });
      result.push({ color: stop.color, pos: positions[1] });
    } else {
      result.push({ color: stop.color, pos: positions.length ? positions[0] : null });
    }
  }
  if (result[0].pos == null) result[0].pos = 0;
  if (result[result.length - 1].pos == null) result[result.length - 1].pos = total;
  for (let index = 1; index < result.length - 1; index += 1) {
    if (result[index].pos != null) continue;
    let next = index;
    while (next < result.length && result[next].pos == null) next += 1;
    const before = result[index - 1].pos;
    const after = next < result.length ? result[next].pos : total;
    for (let fill = index; fill < next; fill += 1) {
      result[fill].pos = before + ((after - before) * (fill - index + 1)) / (next - index + 1);
    }
    index = next;
  }
  return result;
}

function parseLinear(parts, w, h, repeating) {
  const first = /deg|to\s+(top|right|bottom|left)/.test(parts[0]) ? parts[0] : "180deg";
  const rest = /deg|to\s+(top|right|bottom|left)/.test(parts[0]) ? parts.slice(1) : parts;
  const angle = angleOf(first);
  const dir = [Math.sin(angle), -Math.cos(angle)];
  const len = Math.abs(w * dir[0]) + Math.abs(h * dir[1]);
  const stops = parseGradientStops(rest, len, false);
  if (stops.length < 2 || len <= 0) return null;
  const repeat = repeating ? Math.max(...stops.map((stop) => stop.pos)) : 0;
  return { kind: repeating ? 1 : 0, dir, len, center: [0, 0], radii: [1, 1], repeat, stops };
}

function radialLength(token, size) {
  const text = String(token == null ? "" : token).trim().toLowerCase();
  if (!text) return null;
  const match = /^(-?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return match[2] === "%" ? (value / 100) * size : value;
}

function radialPosition(text, w, h) {
  const tokens = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [w * 0.5, h * 0.5];
  const resolveX = (token) => {
    const key = token.toLowerCase();
    if (key === "left") return 0;
    if (key === "right") return w;
    if (key === "center") return w * 0.5;
    return radialLength(token, w);
  };
  const resolveY = (token) => {
    const key = token.toLowerCase();
    if (key === "top") return 0;
    if (key === "bottom") return h;
    if (key === "center") return h * 0.5;
    return radialLength(token, h);
  };
  const isVertical = (token) => /^(top|bottom)$/i.test(token);
  const isHorizontal = (token) => /^(left|right)$/i.test(token);
  if (tokens.length === 1) {
    const key = tokens[0].toLowerCase();
    if (isVertical(key)) return [w * 0.5, resolveY(key)];
    const x = resolveX(key);
    return [x == null ? w * 0.5 : x, h * 0.5];
  }
  let first = tokens[0];
  let second = tokens[1];
  if (isVertical(first) && (isHorizontal(second) || second.toLowerCase() === "center")) {
    [first, second] = [second, first];
  }
  let x = resolveX(first);
  let y = resolveY(second);
  if (x == null && isHorizontal(second)) {
    x = resolveX(second);
    y = resolveY(first);
  }
  return [x == null ? w * 0.5 : x, y == null ? h * 0.5 : y];
}

function radialCornerRadii(cx, cy, w, h, circle, farthest) {
  let best = farthest ? -Infinity : Infinity;
  let chosen = [w, h];
  for (const corner of [[0, 0], [w, 0], [0, h], [w, h]]) {
    const distance = Math.hypot(corner[0] - cx, corner[1] - cy);
    if (farthest ? distance > best : distance < best) { best = distance; chosen = corner; }
  }
  if (circle) return [(best === -Infinity ? 0 : Math.max(0, best)), (best === -Infinity ? 0 : Math.max(0, best))];
  // farthest-corner/closest-corner：椭圆必须穿过目标角。Chrome 用 rx = √2·|dx|、ry = √2·|dy|，
  // 不是按盒子宽高比缩放；按宽高比算会在渐变中段偏亮。
  const dx = Math.abs(chosen[0] - cx);
  const dy = Math.abs(chosen[1] - cy);
  const fallback = best === -Infinity ? 0 : Math.max(0, best);
  return [dx > 0 ? dx * Math.SQRT2 : fallback, dy > 0 ? dy * Math.SQRT2 : fallback];
}

function parseRadialLegacy(parts, w, h) {
  const copy = parts.slice();
  const descriptor = /at\s|circle|ellipse/.test(copy[0]) ? copy.shift() : "";
  const at = /at\s+([\d.]+)%\s+([\d.]+)%/.exec(descriptor);
  const cx = at ? (Number(at[1]) / 100) * w : w / 2;
  const cy = at ? (Number(at[2]) / 100) * h : h / 2;
  const circle = /circle/.test(descriptor);
  let rx;
  let ry;
  if (circle) {
    rx = 0;
    for (const [x, y] of [[0, 0], [w, 0], [0, h], [w, h]]) {
      rx = Math.max(rx, Math.hypot(x - cx, y - cy));
    }
    ry = rx;
  } else {
    let farthest = [w, h];
    let best = -1;
    for (const corner of [[0, 0], [w, 0], [0, h], [w, h]]) {
      const distance = Math.hypot(corner[0] - cx, corner[1] - cy);
      if (distance > best) { best = distance; farthest = corner; }
    }
    const dx = Math.abs(farthest[0] - cx);
    const dy = Math.abs(farthest[1] - cy);
    rx = dx > 0 ? dx * Math.SQRT2 : best;
    ry = dy > 0 ? dy * Math.SQRT2 : best;
  }
  const stops = parseGradientStops(copy, 1, true);
  if (stops.length < 2 || rx <= 0 || ry <= 0) return null;
  return { kind: 2, dir: [0, 1], len: 1, center: [cx, cy], radii: [rx, ry], repeat: 0, stops };
}

function parseRadial(parts, w, h) {
  if (globalThis.__typoraDisableRadialGradientSizePosition === true) return parseRadialLegacy(parts, w, h);
  const copy = parts.slice();
  const first = String(copy[0] == null ? "" : copy[0]).trim();
  // 描述符可以只含位置（at ...）、形状、尺寸关键字或显式长度/百分比；颜色停止点以颜色开头。
  const descriptorLike = /\bat\s/i.test(first)
    || /^(?:circle|ellipse|closest-side|closest-corner|farthest-side|farthest-corner)(?:\s|$)/i.test(first)
    || /^-?(?:\d+\.?\d*|\.\d+)(?:px|%)?(?:\s+-?(?:\d+\.?\d*|\.\d+)(?:px|%)?)?(?:\s+at\s|$)/i.test(first);
  const descriptor = descriptorLike ? copy.shift() : "";
  let shape = null;
  let sizeText = descriptor.trim();
  const atMatch = /\bat\s+([\s\S]+)$/i.exec(sizeText);
  let positionText = "";
  if (atMatch) {
    positionText = atMatch[1].trim();
    sizeText = sizeText.slice(0, atMatch.index).trim();
  }
  const sizeTokens = [];
  let sizeKeyword = null;
  for (const token of sizeText.split(/\s+/).filter(Boolean)) {
    const key = token.toLowerCase();
    if (key === "circle" || key === "ellipse") { shape = key; continue; }
    if (key === "closest-side" || key === "closest-corner" || key === "farthest-side" || key === "farthest-corner") {
      sizeKeyword = key;
      continue;
    }
    sizeTokens.push(token);
  }
  const [cx, cy] = radialPosition(positionText, w, h);
  let circle = shape === "circle";
  let rx;
  let ry;
  if (sizeKeyword) {
    if (sizeKeyword === "closest-side" || sizeKeyword === "farthest-side") {
      const pick = sizeKeyword === "closest-side" ? Math.min : Math.max;
      if (circle) {
        const radius = Math.max(0, pick(cx, w - cx, cy, h - cy));
        rx = radius; ry = radius;
      } else {
        rx = Math.max(0, pick(cx, w - cx));
        ry = Math.max(0, pick(cy, h - cy));
      }
    } else {
      const corner = radialCornerRadii(cx, cy, w, h, circle, sizeKeyword === "farthest-corner");
      rx = corner[0]; ry = corner[1];
    }
  } else {
    const parsed = sizeTokens.map((token, index) => radialLength(token, index === 0 ? w : h));
    const valid = sizeTokens.length > 0 && parsed.every((value) => value != null);
    if (valid && parsed.length >= 2) {
      circle = false;
      rx = Math.max(0, parsed[0]);
      ry = Math.max(0, parsed[1]);
    } else if (valid && parsed.length === 1) {
      circle = true;
      rx = Math.max(0, parsed[0]);
      ry = rx;
    } else {
      const corner = radialCornerRadii(cx, cy, w, h, circle, true);
      rx = corner[0]; ry = corner[1];
    }
  }
  const stops = parseGradientStops(copy, 1, true);
  if (stops.length < 2 || !(rx > 0) || !(ry > 0)) return null;
  return { kind: 2, dir: [0, 1], len: 1, center: [cx, cy], radii: [rx, ry], box: [w, h], repeat: 0, stops };
}

/** 供单测/诊断：解析单个 radial-gradient(...) 为渲染 spec（中心/半径/参考盒/停靠点）。 */
export function parseRadialGradient(value, width, height) {
  const match = /^radial-gradient\(([\s\S]*)\)$/i.exec(String(value == null ? "" : value).trim());
  if (!match) return null;
  const parts = splitTopLevel(match[1]);
  if (parts.length < 2) return null;
  return parseRadial(parts, Number(width) || 0, Number(height) || 0);
}

function parseGradients(value, rect) {
  const text = String(value || "").trim();
  if (!text || text === "none") return [];
  return splitTopLevel(text).map((layer) => {
    const match = /^(repeating-linear-gradient|linear-gradient|radial-gradient)\(([\s\S]*)\)$/.exec(layer.trim());
    if (!match) return null;
    const parts = splitTopLevel(match[2]);
    if (parts.length < 2) return null;
    if (match[1] === "radial-gradient") return parseRadial(parts, rect[2], rect[3]);
    return parseLinear(parts, rect[2], rect[3], match[1].startsWith("repeating"));
  }).filter(Boolean);
}

function backgroundBoxRaw(rect, style, key = "backgroundClip") {
  if (key === "backgroundOrigin") {
    const mode = String(style.backgroundOrigin || "padding-box").split(",")[0].trim();
    const border = (name) => Number.parseFloat(style[name]) || 0;
    const pad = (name) => Number.parseFloat(style[name]) || 0;
    let l = border("borderLeftWidth");
    let t = border("borderTopWidth");
    let r = border("borderRightWidth");
    let b = border("borderBottomWidth");
    if (mode === "content-box") {
      l += pad("paddingLeft"); t += pad("paddingTop"); r += pad("paddingRight"); b += pad("paddingBottom");
    }
    if (mode === "border-box") { l = 0; t = 0; r = 0; b = 0; }
    return [rect[0] + l, rect[1] + t, Math.max(0, rect[2] - l - r), Math.max(0, rect[3] - t - b)];
  }
  // 两套盒：绘制用 background-clip（默认 border-box），size/position 用 background-origin
  // （默认 padding-box）。混用会让百分比定位整体偏一个边框宽度（background-sizing 的 #t2 差 1px）。
  const clip = String(style.backgroundClip || "border-box").split(",")[0].trim();
  const inset = (name) => Number.parseFloat(style[name]) || 0;
  let left = 0;
  let top = 0;
  let right = 0;
  let bottom = 0;
  if (clip === "padding-box" || clip === "content-box") {
    left += inset("borderLeftWidth");
    top += inset("borderTopWidth");
    right += inset("borderRightWidth");
    bottom += inset("borderBottomWidth");
  }
  if (clip === "content-box") {
    left += inset("paddingLeft");
    top += inset("paddingTop");
    right += inset("paddingRight");
    bottom += inset("paddingBottom");
  }
  return [
    rect[0] + left,
    rect[1] + top,
    Math.max(0, rect[2] - left - right),
    Math.max(0, rect[3] - top - bottom)
  ];
}

function backgroundSize(size, rect) {
  const parts = String(size || "auto").trim().split(/\s+/);
  const one = (token, base) => {
    if (!token || token === "auto") return base;
    if (token.endsWith("%")) return ((Number.parseFloat(token) || 0) / 100) * base;
    const px = Number.parseFloat(token);
    return Number.isFinite(px) ? px : base;
  };
  if (parts[0] === "cover" || parts[0] === "contain") return [rect[2], rect[3]];
  return [one(parts[0], rect[2]), one(parts[1], rect[3])];
}

function backgroundOffset(position, freeX, freeY) {
  const tokens = String(position || "0% 0%").trim().split(/\s+/);
  const axis = (token, free, fallback) => {
    if (!token) return free * fallback;
    if (token === "left" || token === "top") return 0;
    if (token === "center") return free * 0.5;
    if (token === "right" || token === "bottom") return free;
    if (token.endsWith("%")) return (free * (Number.parseFloat(token) || 0)) / 100;
    return Number.parseFloat(token) || 0;
  };
  return [axis(tokens[0], freeX, 0), axis(tokens[1] || "center", freeY, 0.5)];
}

function backgroundTiles(rect, size, position, repeat) {
  const [tileW, tileH] = backgroundSize(size, rect);
  if (tileW <= 0 || tileH <= 0) return [];
  const [offsetX, offsetY] = backgroundOffset(position, rect[2] - tileW, rect[3] - tileH);
  if (repeat === "no-repeat") return [[rect[0] + offsetX, rect[1] + offsetY, tileW, tileH]];
  const repeatX = repeat !== "repeat-y";
  const repeatY = repeat !== "repeat-x";
  const modulo = (value, base) => ((value % base) + base) % base;
  const startX = repeatX ? rect[0] + modulo(offsetX, tileW) - tileW : rect[0] + offsetX;
  const startY = repeatY ? rect[1] + modulo(offsetY, tileH) - tileH : rect[1] + offsetY;
  const tiles = [];
  for (let y = startY; y < rect[1] + rect[3]; y += repeatY ? tileH : rect[3] + tileH) {
    for (let x = startX; x < rect[0] + rect[2]; x += repeatX ? tileW : rect[2] + tileW) {
      tiles.push([x, y, tileW, tileH]);
    }
    if (!repeatY) break;
  }
  return tiles;
}

const SHADOW_COLOR_RE = /(rgba?\([^)]*\)|hsla?\([^)]*\)|#[0-9a-fA-F]{3,8}|\bcurrentcolor\b)/i;
// 判定路径（runtime 表）吃 Chrome 计算值：color-mix() 展开成 color(srgb r g b / a)。
// 不识别 color() 时颜色退回不透明黑，颜色里的数字还会被当成长度（#160）。
const SHADOW_COLOR_FUNCTION_RE = /(color\([^)]*\)|rgba?\([^)]*\)|hsla?\([^)]*\)|#[0-9a-fA-F]{3,8}|\bcurrentcolor\b)/i;

export function parseShadow(text, currentColor) {
  const source = String(text || "");
  // currentColor 在这里兜底：编译器/兼容层若原样烘出字面量，也要用本节点的 color
  // 解析，而不是退回不透明黑（#67 的真黑点是黑色阴影盖住绿色核心）。
  // 回退开关：__typoraDisableShadowColorFunction=true 恢复旧解析（不认 color()）。
  const colorPattern = globalThis.__typoraDisableShadowColorFunction === true ? SHADOW_COLOR_RE : SHADOW_COLOR_FUNCTION_RE;
  const colorMatch = colorPattern.exec(source);
  let color = colorMatch ? colorMatch[1] : "rgb(0, 0, 0)";
  if (/^currentcolor$/i.test(color)) color = currentColor || "rgb(0, 0, 0)";
  const inset = /\binset\b/.test(source);
  const rest = source.replace(colorMatch ? colorMatch[0] : "", "").replace(/\binset\b/g, "").trim();
  const lengths = rest.split(/\s+/).map((value) => Number.parseFloat(value)).filter(Number.isFinite);
  const [ox = 0, oy = 0, blur = 0, spread = 0] = lengths;
  return { color, ox, oy, blur, spread, inset };
}

export function parseShadows(value, currentColor) {
  const text = String(value || "").trim();
  if (!text || text === "none") return [];
  return splitTopLevel(text).map((part) => parseShadow(part, currentColor));
}

/**
 * 三次盒式的三档半径（Kovesi 的经典拟合法）：三个同尺寸盒式叠加去逼近标准差 σ。
 * w 是盒式宽度（tap 数），方差 (w²-1)/12，宽度取奇数；返回的是半径 (w-1)/2。
 */
function boxRadiiFor(sigma) {
  const count = 3;
  const ideal = Math.sqrt((12 * sigma * sigma) / count + 1);
  let small = Math.floor(ideal);
  if (small % 2 === 0) small -= 1;
  if (small < 1) small = 1;
  const large = small + 2;
  const mixedIdeal = (12 * sigma * sigma - count * small * small - 4 * count * small - 3 * count) / (-4 * small - 4);
  const mixed = Math.round(mixedIdeal);
  const radii = [];
  for (let index = 0; index < count; index += 1) radii.push(((index < mixed ? small : large) - 1) / 2);
  return radii.map((value) => Math.max(1, Math.round(value)));
}

const BOX_IDENTITY_CLAMP = Object.freeze([0, 0, 1, 1]);

/**
 * backdrop-filter 元素的世界空间边框盒（CSS 逻辑像素、屏幕 top-down [x0, y0, x1, y1]）。
 * 变换与 origin 合成公式与 backdropBlur 的 clipWorld 及 blitShadow 的 applyTransform 完全一致。
 */
export function computeBackdropWorldBounds(rect, transform = null) {
  const x = Number(rect && rect[0]) || 0;
  const y = Number(rect && rect[1]) || 0;
  const w = Math.max(0, Number(rect && rect[2]) || 0);
  const h = Math.max(0, Number(rect && rect[3]) || 0);
  const m = (transform && transform.matrix) || [1, 0, 0, 1, 0, 0];
  const o = (transform && transform.origin) || [0, 0];
  const m0 = Number(m[0]) || 0, m1 = Number(m[1]) || 0, m2 = Number(m[2]) || 0, m3 = Number(m[3]) || 0;
  const ox = Number(o[0]) || 0, oy = Number(o[1]) || 0;
  const e = (Number(m[4]) || 0) + ox - (m0 * ox + m2 * oy);
  const f = (Number(m[5]) || 0) + oy - (m1 * ox + m3 * oy);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    const px = x + u * w, py = y + v * h;
    const qx = m0 * px + m2 * py + e;
    const qy = m1 * px + m3 * py + f;
    if (qx < x0) x0 = qx;
    if (qx > x1) x1 = qx;
    if (qy < y0) y0 = qy;
    if (qy > y1) y1 = qy;
  }
  if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return [0, 0, 1, 1];
  return [x0, y0, x1, y1];
}

/**
 * backdrop-filter 源采样裁剪与 UV clamp 区间（纯函数，供渲染器与无 GL 单测共用）。
 * Chrome/Skia 的 backdrop blur 只把「元素边框盒内的 backdrop 像素」作为模糊源，并在该边界做 clamp-to-edge
 * （Skia Blur 的 kClamp 语义）；外侧背景像素不得渗入边缘内侧的模糊平均。
 * 返回物理像素边界（sx/syTop 为屏幕 top-down 整数起点，sw/sh 保证 >=1 且不越出画布）以及该边界在
 * 半分辨率乒乓纹理（blurW×blurH，GL 底起行坐标）上覆盖的纹素下标区间 [L..R]×[Lb..Rb] 与对应 texel 中心 UV
 * clampUv = [uLo, vLo, uHi, vHi]。盒式核的每次采样 UV 夹在 [uLo,uHi]/[vLo,vHi] 内时，所有落在区间外的采样
 * 都精确命中边界 texel 中心 (L 或 R)，等价于把半分辨率模糊限制在该子区间并对边缘 texel 做 CLAMP_TO_EDGE。
 */
export function computeBackdropCropSample(rect, transform = null, viewportWidth, viewportHeight, scale = 1) {
  const ps = Math.min(3, Math.max(1, Number(scale) || 1));
  const vw = Number(viewportWidth) || 0;
  const vh = Number(viewportHeight) || 0;
  const pw = Math.max(1, Math.round(vw * ps));
  const ph = Math.max(1, Math.round(vh * ps));
  const blurW = Math.max(1, Math.ceil(vw / 2));
  const blurH = Math.max(1, Math.ceil(vh / 2));
  const [x0, y0, x1, y1] = computeBackdropWorldBounds(rect, transform);
  const sx = Math.min(Math.max(0, Math.round(x0 * ps)), pw - 1);
  const ex = Math.min(Math.max(sx + 1, Math.round(x1 * ps)), pw);
  const sw = ex - sx;
  const syTop = Math.min(Math.max(0, Math.round(y0 * ps)), ph - 1);
  const ey = Math.min(Math.max(syTop + 1, Math.round(y1 * ps)), ph);
  const sh = ey - syTop;
  const syGl = ph - ey;
  const clampIdx = (v, hi) => Math.min(hi, Math.max(0, v));
  const L = clampIdx(Math.floor((sx * blurW) / pw), blurW - 1);
  const R = Math.max(L, clampIdx(Math.ceil(((sx + sw) * blurW) / pw) - 1, blurW - 1));
  const Lb = clampIdx(Math.floor((syGl * blurH) / ph), blurH - 1);
  const Rb = Math.max(Lb, clampIdx(Math.ceil(((syGl + sh) * blurH) / ph) - 1, blurH - 1));
  return {
    sx, syTop, sw, sh, L, R, Lb, Rb,
    clampUv: [(L + 0.5) / blurW, (Lb + 0.5) / blurH, (R + 0.5) / blurW, (Rb + 0.5) / blurH]
  };
}
// ---- GL 对象记账（同进程切换回收用）----
// 渲染器与直绘模式下的 three 共用同一上下文；切换游戏（boot stop）时必须把本代在该
// 上下文上建的所有纹理/缓冲/程序/FBO 删掉，否则每切一次漏一轮显存。createRectRenderer
// 初始化时给上下文的 create*/delete* 装透明记账包装（同一上下文只装一次，模块级注册表），
// dispose 时按原始方法逐个删除并还原方法本身。装不上（只读宿主对象）时静默跳过该方法。
const GL_OBJECT_PAIRS = [
  ['createTexture', 'deleteTexture', 'texture'],
  ['createBuffer', 'deleteBuffer', 'buffer'],
  ['createProgram', 'deleteProgram', 'program'],
  ['createShader', 'deleteShader', 'shader'],
  ['createFramebuffer', 'deleteFramebuffer', 'framebuffer'],
  ['createRenderbuffer', 'deleteRenderbuffer', 'renderbuffer'],
  ['createVertexArray', 'deleteVertexArray', 'vertexArray'],
  ['createQuery', 'deleteQuery', 'query']
];
const glObjectTrackers = new WeakMap();
function installGlMethod(gl, name, patched) {
  try { Object.defineProperty(gl, name, { value: patched, writable: true, configurable: true }); } catch { /* 继续试赋值 */ }
  if (gl[name] === patched) return true;
  try { gl[name] = patched; } catch { /* 只读方法保持原样 */ }
  return gl[name] === patched;
}
function trackGlObjects(gl) {
  if (!gl || glObjectTrackers.has(gl)) return glObjectTrackers.get(gl) || null;
  const sets = {};
  const originals = {};
  let wrappedAny = false;
  for (const [createName, deleteName, key] of GL_OBJECT_PAIRS) {
    if (typeof gl[createName] !== 'function') continue;
    const rawCreate = gl[createName];
    const rawDelete = typeof gl[deleteName] === 'function' ? gl[deleteName] : null;
    sets[key] = new Set();
    originals[createName] = rawCreate;
    if (rawDelete) originals[deleteName] = rawDelete;
    const trackedCreate = function (...args) {
      const obj = rawCreate.apply(gl, args);
      if (obj) sets[key].add(obj);
      return obj;
    };
    if (!installGlMethod(gl, createName, trackedCreate)) continue;
    wrappedAny = true;
    if (rawDelete) {
      const trackedDelete = function (...args) {
        if (args[0]) sets[key].delete(args[0]);
        return rawDelete.apply(gl, args);
      };
      installGlMethod(gl, deleteName, trackedDelete);
    }
  }
  const state = wrappedAny ? { sets, originals } : null;
  if (state) glObjectTrackers.set(gl, state);
  return state;
}
function disposeGlObjects(gl) {
  const state = gl ? glObjectTrackers.get(gl) : null;
  if (!state) return 0;
  glObjectTrackers.delete(gl);
  // shaderCache 以 gl 为键缓存已编译 shader 对象：对象已被删除，缓存必须同步清，
  // 否则下一代 boot 会拿着已删句柄去 attachShader（链接报 No compiled shaders）。
  shaderCache.delete(gl);
  eagerProgramBatches.delete(gl);
  let disposed = 0;
  for (const [createName, deleteName, key] of GL_OBJECT_PAIRS) {
    const rawDelete = state.originals[deleteName];
    const set = state.sets[key];
    if (rawDelete && set) {
      for (const obj of set) {
        try { rawDelete.call(gl, obj); disposed += 1; } catch { /* 已由持有者释放 */ }
      }
    }
    if (set) set.clear();
  }
  for (const name of Object.keys(state.originals)) {
    installGlMethod(gl, name, state.originals[name]);
  }
  return disposed;
}

/**
 * 延迟到首次真正访问 renderer API 时才创建完整 renderer。启动早期可以先
 * kickRendererPrograms(gl) 提交 shader 编译，随后这段时间可与游戏脚本/首屏布局重叠。
 * 常用无状态属性（texBase/gpuMs/setDirectPresent/dispose）在未 ensure 前也能安全读取。
 */
export function createDeferredRectRenderer(gl, width, height, options = {}) {
  kickRendererPrograms(gl);
  let texBaseHint = 0;
  try {
    const maxTexUnits = gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) || 16;
    texBaseHint = maxTexUnits >= 10 ? 8 : 0;
  } catch { /* 读取失败时回退 0 */ }
  let real = null;
  let directPresent = !!options.directPresent;
  const ensure = () => {
    if (real) return real;
    real = createRectRenderer(gl, width, height, { ...options, directPresent });
    return real;
  };
  const dispose = () => {
    if (real) {
      const disposed = real.dispose();
      real = null;
      return disposed;
    }
    try { return disposeGlObjects(gl); } finally { eagerProgramBatches.delete(gl); }
  };
  return new Proxy({}, {
    get(_target, prop) {
      if (prop === "setDirectPresent") return (value) => { directPresent = !!value; if (real) real.setDirectPresent(value); };
      if (prop === "dispose") return dispose;
      if (prop === "gpuMs") return real ? real.gpuMs : 0;
      if (prop === "texBase") return real ? real.texBase : texBaseHint;
      if (prop === "then") return undefined;
      const renderer = ensure();
      return renderer[prop];
    },
    set(_target, prop, value) {
      const renderer = ensure();
      renderer[prop] = value;
      return true;
    }
  });
}

// ---- CSS filter / clip-path（GL 路径） -----------------------------------------
// 颜色滤镜函数在 sRGB 空间按仿射矩阵顺序作用，函数之间要 clamp（hue-rotate 后 saturate 的中间值
// 会超过 1）；JS 侧只编译每步独立的 3x3+offset，shader 逐级应用。
const FILTER_MAX_OPS = 8;
const CSS_LUMA = [0.213, 0.715, 0.072];

const clampUnit = (value) => Math.min(1, Math.max(0, value));

const parseFilterAmount = (raw, fallback = 1) => {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) return fallback;
  const value = Number.parseFloat(text);
  if (!Number.isFinite(value)) return fallback;
  return text.endsWith("%") ? value / 100 : value;
};

const parseFilterAngle = (raw) => {
  const text = String(raw == null ? "" : raw).trim().toLowerCase();
  const match = /^(-?[\d.]+)\s*(deg|rad|grad|turn)?$/.exec(text);
  if (!match) return 0;
  const value = Number(match[1]) || 0;
  const unit = match[2] || "deg";
  if (unit === "rad") return value * 180 / Math.PI;
  if (unit === "grad") return value * 0.9;
  if (unit === "turn") return value * 360;
  return value;
};

const filterMatrixFor = (name, raw) => {
  const zero = [0, 0, 0];
  if (name === "brightness") {
    const a = Math.max(0, parseFilterAmount(raw, 1));
    return { matrix: [[a, 0, 0], [0, a, 0], [0, 0, a]], offset: zero };
  }
  if (name === "contrast") {
    const a = Math.max(0, parseFilterAmount(raw, 1));
    const b = 0.5 - 0.5 * a;
    return { matrix: [[a, 0, 0], [0, a, 0], [0, 0, a]], offset: [b, b, b] };
  }
  if (name === "grayscale") {
    const a = clampUnit(parseFilterAmount(raw, 1));
    const l = CSS_LUMA;
    return {
      matrix: [
        [l[0] * a + (1 - a), l[1] * a, l[2] * a],
        [l[0] * a, l[1] * a + (1 - a), l[2] * a],
        [l[0] * a, l[1] * a, l[2] * a + (1 - a)]
      ],
      offset: zero
    };
  }
  if (name === "sepia") {
    const a = clampUnit(parseFilterAmount(raw, 1));
    const s = [[0.393, 0.769, 0.189], [0.349, 0.686, 0.168], [0.272, 0.534, 0.131]];
    return {
      matrix: s.map((row, r) => row.map((value, c) => value * a + (r === c ? 1 - a : 0))),
      offset: zero
    };
  }
  if (name === "saturate") {
    const s = Math.max(0, parseFilterAmount(raw, 1));
    const l = CSS_LUMA;
    return {
      matrix: [
        [l[0] + 0.787 * s, l[1] - 0.715 * s, l[2] - 0.072 * s],
        [l[0] - 0.213 * s, l[1] + 0.285 * s, l[2] - 0.072 * s],
        [l[0] - 0.213 * s, l[1] - 0.715 * s, l[2] + 0.928 * s]
      ],
      offset: zero
    };
  }
  if (name === "hue-rotate") {
    const angle = parseFilterAngle(raw) * Math.PI / 180;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    return {
      matrix: [
        [0.213 + cos * 0.787 - sin * 0.213, 0.715 - cos * 0.715 - sin * 0.715, 0.072 - cos * 0.072 + sin * 0.928],
        [0.213 - cos * 0.213 + sin * 0.143, 0.715 + cos * 0.285 + sin * 0.140, 0.072 - cos * 0.072 - sin * 0.283],
        [0.213 - cos * 0.213 - sin * 0.787, 0.715 - cos * 0.715 + sin * 0.715, 0.072 + cos * 0.928 + sin * 0.072]
      ],
      offset: zero
    };
  }
  if (name === "invert") {
    const a = clampUnit(parseFilterAmount(raw, 1));
    const diag = 1 - a;
    return { matrix: [[diag, 0, 0], [0, diag, 0], [0, 0, diag]], offset: [a, a, a] };
  }
  return null;
};

/** 解析 CSS filter 链（颜色函数 + opacity；blur/drop-shadow/url 暂不实现，记入 unsupported）。 */
export function parseCssFilterChain(value) {
  const text = String(value == null ? "" : value).trim();
  if (!text || text === "none") return null;
  const items = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /[\s,]/.test(text[index])) index += 1;
    const match = /^([a-zA-Z-]+)\(/.exec(text.slice(index));
    if (!match) break;
    const name = match[1].toLowerCase();
    let depth = 1;
    let cursor = index + match[0].length;
    const start = cursor;
    while (cursor < text.length && depth > 0) {
      if (text[cursor] === "(") depth += 1;
      else if (text[cursor] === ")") depth -= 1;
      if (depth > 0) cursor += 1;
    }
    if (depth !== 0) break;
    items.push({ name, raw: text.slice(start, cursor).trim() });
    index = cursor + 1;
  }
  if (!items.length) return null;
  const steps = [];
  const unsupported = [];
  let alpha = 1;
  for (const item of items) {
    if (item.name === "opacity") {
      alpha *= clampUnit(parseFilterAmount(item.raw, 1));
      continue;
    }
    if (item.name === "blur" || item.name === "drop-shadow" || item.name === "url" || item.name === "backdrop-filter") {
      unsupported.push(item.name);
      continue;
    }
    const step = filterMatrixFor(item.name, item.raw);
    if (!step) { unsupported.push(item.name); continue; }
    if (steps.length >= FILTER_MAX_OPS) { unsupported.push("chain>8"); continue; }
    steps.push(step);
  }
  return { steps, alpha, unsupported, active: steps.length > 0 || Math.abs(alpha - 1) > 1e-9 };
}

const resolveClipLength = (token, size) => {
  const text = String(token == null ? "" : token).trim().toLowerCase();
  if (!text) return 0;
  const value = Number.parseFloat(text);
  if (!Number.isFinite(value)) return 0;
  return text.endsWith("%") ? (value / 100) * size : value;
};

const CLIP_MAX_EDGES = 16;

// polygon() 的坐标 token：空白/逗号在顶层分隔，calc(...) 内部的空格保留。
const splitClipTokens = (text) => {
  const tokens = [];
  let depth = 0;
  let current = "";
  for (const ch of String(text || "")) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === "," || /\s/.test(ch))) {
      if (current) { tokens.push(current); current = ""; }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
};

// clip-path 坐标：px / % / calc(百分比 ± 长度) 的线性组合，无法解析返回 null。
const resolveClipCoordinate = (token, size) => {
  const text = String(token == null ? "" : token).trim().toLowerCase();
  if (!text) return null;
  if (!text.startsWith("calc(") || !text.endsWith(")")) {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(%|px)?$/.test(text)) return null;
    return resolveClipLength(text, size);
  }
  const inner = text.slice(5, -1).trim();
  if (!inner) return null;
  const re = /([+-]?)\s*((?:\d+\.?\d*|\.\d+))(%|px)?\s*/g;
  let total = 0;
  let cursor = 0;
  let match;
  while ((match = re.exec(inner))) {
    if (match.index !== cursor) return null;
    const value = Number.parseFloat(match[2]);
    if (!Number.isFinite(value)) return null;
    const unit = match[3] || "px";
    if (unit !== "%" && unit !== "px") return null;
    const resolved = unit === "%" ? (value / 100) * size : value;
    total += match[1] === "-" ? -resolved : resolved;
    cursor = re.lastIndex;
  }
  if (cursor !== inner.length) return null;
  return total;
};

const clipPosition = (text, w, h) => {
  const tokens = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [w * 0.5, h * 0.5];
  const keyword = (token, axis) => {
    const key = token.toLowerCase();
    if (key === "center") return (axis === "x" ? w : h) * 0.5;
    if (axis === "x" && key === "left") return 0;
    if (axis === "x" && key === "right") return w;
    if (axis === "y" && key === "top") return 0;
    if (axis === "y" && key === "bottom") return h;
    return null;
  };
  let x = null;
  let y = null;
  for (const token of tokens.slice(0, 2)) {
    if (x == null) {
      const vx = keyword(token, "x");
      if (vx != null) { x = vx; continue; }
    }
    if (y == null && /^(top|bottom)$/i.test(token)) { y = keyword(token, "y"); continue; }
    if (x == null) x = resolveClipLength(token, w);
    else if (y == null) y = resolveClipLength(token, h);
  }
  return [x == null ? w * 0.5 : x, y == null ? h * 0.5 : y];
};

const circleRadius = (token, cx, cy, w, h) => {
  const text = String(token == null ? "" : token).trim().toLowerCase();
  const closest = Math.min(cx, cy, w - cx, h - cy);
  const farthest = Math.max(cx, cy, w - cx, h - cy);
  if (!text || text === "closest-side") return Math.max(0, closest);
  if (text === "farthest-side") return Math.max(0, farthest);
  if (text.endsWith("%")) {
    const pct = Number.parseFloat(text);
    return Math.max(0, (Number.isFinite(pct) ? pct : 50) / 100 * Math.hypot(w, h) / Math.SQRT2);
  }
  const value = Number.parseFloat(text);
  return Number.isFinite(value) ? Math.max(0, value) : Math.max(0, closest);
};

const ellipseRadii = (raw, cx, cy, w, h) => {
  const tokens = String(raw == null ? "" : raw).trim().split(/\s+/).filter(Boolean);
  const resolve = (token, size, near, far) => {
    const text = String(token == null ? "" : token).trim().toLowerCase();
    if (!text || text === "closest-side") return Math.max(0, near);
    if (text === "farthest-side") return Math.max(0, far);
    if (text.endsWith("%")) {
      const pct = Number.parseFloat(text);
      return Math.max(0, (Number.isFinite(pct) ? pct : 50) / 100 * size);
    }
    const value = Number.parseFloat(text);
    return Number.isFinite(value) ? Math.max(0, value) : Math.max(0, near);
  };
  const nearX = Math.min(cx, w - cx);
  const farX = Math.max(cx, w - cx);
  const nearY = Math.min(cy, h - cy);
  const farY = Math.max(cy, h - cy);
  if (!tokens.length) return [resolve("", w, nearX, farX), resolve("", h, nearY, farY)];
  return [
    resolve(tokens[0], w, nearX, farX),
    resolve(tokens[1] != null ? tokens[1] : tokens[0], h, nearY, farY)
  ];
};

/**
 * 解析 clip-path 基础形状（circle/inset(+round)/ellipse/polygon）为 shader 参数。
 * 返回 { type: 1|2|3, a, b } 或 { type: 4, edges, edgeCount }；none 返回 null；不支持的形状返回 { type: 0, unsupported }。
 */
export function parseCssClipPath(value, width, height) {
  const text = String(value == null ? "" : value).trim();
  if (!text || text === "none") return null;
  const w = Math.max(0, Number(width) || 0);
  const h = Math.max(0, Number(height) || 0);
  const fn = /^([a-z-]+)\(([\s\S]*)\)$/i.exec(text);
  if (!fn) return { type: 0, unsupported: "invalid" };
  const name = fn[1].toLowerCase();
  let body = fn[2].trim();
  if (name === "inset") {
    const roundAt = body.search(/\s+round\s+/i);
    let roundRaw = "";
    if (roundAt >= 0) {
      roundRaw = body.slice(roundAt).replace(/^\s+round\s+/i, "").trim();
      body = body.slice(0, roundAt).trim();
    }
    const tokens = body.split(/\s+/).filter(Boolean);
    const top = tokens[0] != null ? tokens[0] : "0";
    const right = tokens[1] != null ? tokens[1] : top;
    const bottom = tokens[2] != null ? tokens[2] : top;
    const left = tokens[3] != null ? tokens[3] : right;
    let radius = 0;
    if (roundRaw) {
      if (roundRaw.includes("/")) return { type: 0, unsupported: "inset-elliptical-round" };
      const first = roundRaw.split(/\s+/)[0];
      radius = Math.max(0, resolveClipLength(first, Math.min(w, h)));
    }
    return {
      type: 2,
      a: [resolveClipLength(left, w), resolveClipLength(top, h), resolveClipLength(right, w), resolveClipLength(bottom, h)],
      b: [radius, 0, 0, 0]
    };
  }
  if (name === "circle" || name === "ellipse") {
    const atMatch = /\s+at\s+/i.exec(body);
    const radiusPart = atMatch ? body.slice(0, atMatch.index).trim() : body;
    const positionPart = atMatch ? body.slice(atMatch.index + atMatch[0].length).trim() : "";
    const [cx, cy] = clipPosition(positionPart, w, h);
    if (name === "circle") {
      const radius = circleRadius(radiusPart || "closest-side", cx, cy, w, h);
      return { type: 1, a: [cx, cy, radius, 0], b: [0, 0, 0, 0] };
    }
    const [rx, ry] = ellipseRadii(radiusPart, cx, cy, w, h);
    return { type: 3, a: [cx, cy, rx, ry], b: [0, 0, 0, 0] };
  }
  if (name === "polygon") {
    let body = fn[2].trim();
    const rule = /^(nonzero|evenodd)\s*,/i.exec(body);
    if (rule) body = body.slice(rule[0].length).trim();
    const tokens = splitClipTokens(body);
    if (tokens.length < 6 || tokens.length % 2 !== 0) return { type: 0, unsupported: "polygon-invalid" };
    const count = tokens.length / 2;
    if (count > CLIP_MAX_EDGES) return { type: 0, unsupported: "polygon>16" };
    const points = [];
    for (let index = 0; index < tokens.length; index += 2) {
      const x = resolveClipCoordinate(tokens[index], w);
      const y = resolveClipCoordinate(tokens[index + 1], h);
      if (x == null || y == null) return { type: 0, unsupported: "polygon-length" };
      points.push([x, y]);
    }
    const edges = [];
    for (let index = 0; index < count; index += 1) {
      const a = points[index];
      const b = points[(index + 1) % count];
      edges.push(a[0], a[1], b[0], b[1]);
    }
    return { type: 4, edges, edgeCount: count };
  }
  if (name === "path" || name === "url" || name === "rect" || name === "xywh") {
    return { type: 0, unsupported: name };
  }
  return { type: 0, unsupported: name };
}

/**
 * 把 renderer 裁剪链展开成 stencil 形状：每个祖先 overflow 圆角条目占一级；
 * 若该条目同时带 clip-path: inset(... round ...)，再追加一级内缩圆角矩形，
 * 多级 stencil 等值测试即求两者交集（#156 both 帧 .kid 漏裁 inset 环带）。
 * 自身元素不重复进链：clip-path 已由元素级 effect shader 合成。
 */
export function clipStencilShapes(clips, activeStyle = null) {
  if (globalThis.__typoraDisableDrawStyleCache !== true) return clipStencilShapesCached(clips, activeStyle);
  return clipStencilShapesLegacy(clips, activeStyle);
}

function clipStencilShapesLegacy(clips, activeStyle = null) {
  const shapes = [];
  if (!clips || !clips.length) return shapes;
  // 回退开关：__typoraDisableClipPathChain=true 恢复旧行为（只按 overflow 圆角裁）。
  const effectsDisabled = globalThis.__typoraDisableCssEffects === true
    || globalThis.__typoraDisableClipPathChain === true;
  for (const clip of clips) {
    if (!clip || !clip.rect) continue;
    // clipPathOnly 条目来自无 overflow 的祖先：只展开 clipPath 形状，不引入圆角裁剪。
    if (!clip.clipPathOnly) {
      shapes.push({
        rect: clip.rect,
        radii: radiusOf(clip.style || {}, clip.rect),
        world: clip.world
      });
    }
    if (effectsDisabled || !clip.style) continue;
    if (activeStyle && clip.style === activeStyle) continue;
    const raw = clip.style.clipPath;
    if (!raw || raw === "none") continue;
    const parsed = parseCssClipPath(raw, clip.rect[2], clip.rect[3]);
    if (!parsed || parsed.type !== 2) continue;
    const [left, top, right, bottom] = parsed.a;
    const width = clip.rect[2] - left - right;
    const height = clip.rect[3] - top - bottom;
    const radius = Math.max(0, parsed.b[0] || 0);
    shapes.push({
      rect: [clip.rect[0] + left, clip.rect[1] + top, width, height],
      radii: [[radius, radius], [radius, radius], [radius, radius], [radius, radius]],
      world: clip.world
    });
  }
  return shapes;
}

const cssEffectOf = (style, rect) => {
  if (globalThis.__typoraDisableCssEffects === true) return null;
  if (!style || !rect) return null;
  const filter = style.filter && style.filter !== "none" ? parseCssFilterChain(style.filter) : null;
  const clip = style.clipPath && style.clipPath !== "none" ? parseCssClipPath(style.clipPath, rect[2], rect[3]) : null;
  const filterActive = !!(filter && filter.active);
  const clipActive = !!(clip && clip.type > 0);
  if (!filterActive && !clipActive) return null;
  return {
    filter: filterActive ? filter : null,
    clip: clipActive ? clip : null
  };
};

// ---- R2a：绘制样式解析缓存（按 style 对象身份 WeakMap + 字段快照/metricsRev/flags 校验） ----
// 缓存对象本身不含 GL 状态；style 原地变异、class 切换（新 style 对象）、metricsRev 变化或
// 解析相关开关变化都会让 entry 失效重算。__typoraDisableDrawStyleCache=true 时全部回退原始逐次解析。
const drawStyleCache = new WeakMap();
const DRAW_STYLE_SNAPSHOT_FIELDS = [
  "borderRadius", "borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius",
  "boxShadow", "color", "filter", "clipPath",
  "backgroundImage", "backgroundSize", "backgroundPosition", "backgroundRepeat", "backgroundClip", "backgroundOrigin", "backgroundColor",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  "borderTopStyle", "borderRightStyle", "borderBottomStyle", "borderLeftStyle",
  "borderTopColor", "borderRightColor", "borderBottomColor", "borderLeftColor", "borderCollapse",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft"
];

function bumpDrawStyleProbe(key) {
  const probe = globalThis.__typoraDrawStyleCacheProbe;
  if (probe && typeof probe === "object") probe[key] = (probe[key] || 0) + 1;
}

function currentDrawStyleMetricsRev() {
  const controller = globalThis.__typoraV2MetricsRevision;
  if (controller && typeof controller === "object" && controller.metricsRev != null) {
    const rev = Number(controller.metricsRev);
    if (Number.isFinite(rev) && rev >= 0) return Math.trunc(rev) >>> 0;
  }
  const direct = Number(globalThis.__typoraMetricsRev);
  return Number.isFinite(direct) && direct >= 0 ? Math.trunc(direct) >>> 0 : 0;
}

function currentDrawStyleFlags() {
  return (globalThis.__typoraDisableCssEffects === true ? 1 : 0)
    | (globalThis.__typoraDisableShadowColorFunction === true ? 2 : 0)
    | (globalThis.__typoraDisableClipPathChain === true ? 4 : 0);
}

function captureDrawStyleSnapshot(style) {
  const snapshot = {};
  for (let index = 0; index < DRAW_STYLE_SNAPSHOT_FIELDS.length; index += 1) {
    const key = DRAW_STYLE_SNAPSHOT_FIELDS[index];
    snapshot[key] = style[key];
  }
  return snapshot;
}

function drawStyleSnapshotMatches(snapshot, style) {
  for (let index = 0; index < DRAW_STYLE_SNAPSHOT_FIELDS.length; index += 1) {
    const key = DRAW_STYLE_SNAPSHOT_FIELDS[index];
    if (snapshot[key] !== style[key]) return false;
  }
  return true;
}

function styleEntryOf(style) {
  if (!style || typeof style !== "object") return null;
  const metricsRev = currentDrawStyleMetricsRev();
  const flags = currentDrawStyleFlags();
  let entry = drawStyleCache.get(style);
  if (entry && entry.metricsRev === metricsRev && entry.flags === flags && drawStyleSnapshotMatches(entry.snapshot, style)) {
    bumpDrawStyleProbe("styleHits");
    return entry;
  }
  entry = {
    metricsRev,
    flags,
    snapshot: captureDrawStyleSnapshot(style),
    radii: null,
    shadows: null,
    tint: null,
    effects: null,
    background: null,
    border: null
  };
  drawStyleCache.set(style, entry);
  bumpDrawStyleProbe("styleMisses");
  return entry;
}

function shadowsForStyle(style, entry = undefined) {
  if (globalThis.__typoraDisableDrawStyleCache === true) {
    bumpDrawStyleProbe("bypass");
    return parseShadows(style.boxShadow, style.color);
  }
  if (entry === undefined) entry = styleEntryOf(style);
  if (!entry) return parseShadows(style.boxShadow, style.color);
  if (entry.shadows) {
    bumpDrawStyleProbe("shadowsHits");
    return entry.shadows;
  }
  const parsed = parseShadows(style.boxShadow, style.color);
  const shadows = parsed.map((shadow) => ({ ...shadow, tint: parseColorAlpha(shadow.color) }));
  entry.shadows = shadows;
  bumpDrawStyleProbe("shadowsMisses");
  return shadows;
}

function tintForStyle(style, entry = undefined) {
  if (globalThis.__typoraDisableDrawStyleCache === true) {
    bumpDrawStyleProbe("bypass");
    return parseColorAlpha(style.backgroundColor);
  }
  if (entry === undefined) entry = styleEntryOf(style);
  if (!entry) return parseColorAlpha(style.backgroundColor);
  if (entry.tint) {
    bumpDrawStyleProbe("tintHits");
    return entry.tint;
  }
  entry.tint = parseColorAlpha(style.backgroundColor);
  bumpDrawStyleProbe("tintMisses");
  return entry.tint;
}

function effectForStyle(style, rect, entry = undefined) {
  if (globalThis.__typoraDisableDrawStyleCache === true) {
    bumpDrawStyleProbe("bypass");
    return cssEffectOf(style, rect);
  }
  if (!style || !rect) return null;
  if (globalThis.__typoraDisableCssEffects === true) return null;
  const filterRaw = style.filter;
  const clipRaw = style.clipPath;
  if ((!filterRaw || filterRaw === "none") && (!clipRaw || clipRaw === "none")) return null;
  if (entry === undefined) entry = styleEntryOf(style);
  if (!entry) return cssEffectOf(style, rect);
  const key = rect[2] + "x" + rect[3];
  let effects = entry.effects;
  if (effects && effects.has(key)) {
    bumpDrawStyleProbe("effectHits");
    return effects.get(key);
  }
  const effect = cssEffectOf(style, rect);
  if (!effects || effects.size >= 32) {
    effects = new Map();
    entry.effects = effects;
  }
  effects.set(key, effect);
  bumpDrawStyleProbe("effectMisses");
  return effect;
}

function parseBackgroundData(style) {
  const images = splitTopLevel(style.backgroundImage || "");
  const sizes = splitTopLevel(style.backgroundSize || "auto");
  const positions = splitTopLevel(style.backgroundPosition || "0% 0%");
  const repeats = splitTopLevel(style.backgroundRepeat || "repeat");
  const layers = new Array(images.length);
  for (let index = 0; index < images.length; index += 1) {
    layers[index] = {
      image: images[index],
      size: sizes[index] || "auto",
      position: positions[index] || "0% 0%",
      repeat: repeats[index] || "repeat"
    };
  }
  const inset = (name) => Number.parseFloat(style[name]) || 0;
  return {
    clipText: String(style.backgroundClip || "").includes("text"),
    clipMode: String(style.backgroundClip || "border-box").split(",")[0].trim(),
    originMode: String(style.backgroundOrigin || "padding-box").split(",")[0].trim(),
    border: [inset("borderLeftWidth"), inset("borderTopWidth"), inset("borderRightWidth"), inset("borderBottomWidth")],
    padding: [inset("paddingLeft"), inset("paddingTop"), inset("paddingRight"), inset("paddingBottom")],
    layers
  };
}

function backgroundDataFromEntry(style, entry) {
  if (entry.background) {
    bumpDrawStyleProbe("backgroundHits");
    return entry.background;
  }
  const data = parseBackgroundData(style);
  entry.background = data;
  bumpDrawStyleProbe("backgroundMisses");
  return data;
}

function backgroundDataForStyle(style, entry = undefined) {
  if (entry === undefined) entry = styleEntryOf(style);
  if (!entry) return parseBackgroundData(style);
  return backgroundDataFromEntry(style, entry);
}


function parseBorderInfo(style) {
  const collapseHalf = String(style.borderCollapse || "") === "collapse";
  const widthOf = (name) => {
    const value = Number.parseFloat(style[name]) || 0;
    return collapseHalf ? value / 2 : value;
  };
  const widths = [widthOf("borderTopWidth"), widthOf("borderRightWidth"), widthOf("borderBottomWidth"), widthOf("borderLeftWidth")];
  const styles = [style.borderTopStyle, style.borderRightStyle, style.borderBottomStyle, style.borderLeftStyle];
  const colors = [style.borderTopColor, style.borderRightColor, style.borderBottomColor, style.borderLeftColor];
  const solidFlags = widths.map((width, index) => width > 0
    && styles[index] !== "none" && styles[index] !== "hidden" && !isTransparent(colors[index]));
  const rawTints = colors.map((color) => parseColorAlpha(color));
  return {
    widths,
    styles,
    colors,
    solidFlags,
    anySolid: solidFlags.some(Boolean),
    uniformWidth: widths.every((value) => value === widths[0]),
    uniformColor: colors.every((value) => value === colors[0]),
    allSolid: styles.every((value) => value === "solid"),
    rawTints,
    outsetTints: null
  };
}

function borderInfoForStyle(style, entry = undefined) {
  if (entry === undefined) entry = styleEntryOf(style);
  if (!entry) return parseBorderInfo(style);
  if (entry.border) {
    bumpDrawStyleProbe("borderHits");
    return entry.border;
  }
  entry.border = parseBorderInfo(style);
  bumpDrawStyleProbe("borderMisses");
  return entry.border;
}

function backgroundBoxFromData(rect, data, key = "backgroundClip") {
  if (key === "backgroundOrigin") {
    let left = data.border[0];
    let top = data.border[1];
    let right = data.border[2];
    let bottom = data.border[3];
    if (data.originMode === "content-box") {
      left += data.padding[0]; top += data.padding[1]; right += data.padding[2]; bottom += data.padding[3];
    }
    if (data.originMode === "border-box") { left = 0; top = 0; right = 0; bottom = 0; }
    return [rect[0] + left, rect[1] + top, Math.max(0, rect[2] - left - right), Math.max(0, rect[3] - top - bottom)];
  }
  let left = 0;
  let top = 0;
  let right = 0;
  let bottom = 0;
  if (data.clipMode === "padding-box" || data.clipMode === "content-box") {
    left += data.border[0]; top += data.border[1]; right += data.border[2]; bottom += data.border[3];
  }
  if (data.clipMode === "content-box") {
    left += data.padding[0]; top += data.padding[1]; right += data.padding[2]; bottom += data.padding[3];
  }
  return [rect[0] + left, rect[1] + top, Math.max(0, rect[2] - left - right), Math.max(0, rect[3] - top - bottom)];
}

function backgroundBox(rect, style, key = "backgroundClip", entry = undefined) {
  if (globalThis.__typoraDisableDrawStyleCache === true) return backgroundBoxRaw(rect, style, key);
  if (entry === undefined) entry = styleEntryOf(style);
  if (!entry) return backgroundBoxRaw(rect, style, key);
  return backgroundBoxFromData(rect, backgroundDataFromEntry(style, entry), key);
}

const clipShapesCache = new WeakMap();

function clipShapesForClip(clip) {
  if (!clip || !clip.rect) return null;
  const rect = clip.rect;
  const style = clip.style || null;
  const clipPathOnly = clip.clipPathOnly === true;
  const effectsDisabled = globalThis.__typoraDisableCssEffects === true
    || globalThis.__typoraDisableClipPathChain === true;
  const metricsRev = currentDrawStyleMetricsRev();
  const clipPathRaw = style ? style.clipPath : undefined;
  const cached = clipShapesCache.get(clip);
  if (cached && cached.clipPathOnly === clipPathOnly && cached.effectsDisabled === effectsDisabled
    && cached.metricsRev === metricsRev && cached.rectRef === rect && cached.world === clip.world
    && cached.r0 === rect[0] && cached.r1 === rect[1] && cached.r2 === rect[2] && cached.r3 === rect[3]
    && cached.stylePresent === !!style && cached.clipPathRaw === clipPathRaw
    && cached.borderRadius === (style ? style.borderRadius : undefined)
    && cached.borderTopLeftRadius === (style ? style.borderTopLeftRadius : undefined)
    && cached.borderTopRightRadius === (style ? style.borderTopRightRadius : undefined)
    && cached.borderBottomRightRadius === (style ? style.borderBottomRightRadius : undefined)
    && cached.borderBottomLeftRadius === (style ? style.borderBottomLeftRadius : undefined)) {
    bumpDrawStyleProbe("clipHits");
    return cached;
  }
  let radiusShape = null;
  if (!clipPathOnly) {
    radiusShape = {
      rect,
      radii: style ? radiusOf(style, rect) : ZERO_RADII,
      world: clip.world
    };
  }
  let clipShape = null;
  if (!effectsDisabled && style && clipPathRaw && clipPathRaw !== "none") {
    const parsed = parseCssClipPath(clipPathRaw, rect[2], rect[3]);
    if (parsed && parsed.type === 2) {
      const [left, top, right, bottom] = parsed.a;
      const width = rect[2] - left - right;
      const height = rect[3] - top - bottom;
      const radius = Math.max(0, parsed.b[0] || 0);
      clipShape = {
        rect: [rect[0] + left, rect[1] + top, width, height],
        radii: [[radius, radius], [radius, radius], [radius, radius], [radius, radius]],
        world: clip.world
      };
    }
  }
  const result = {
    clipPathOnly, effectsDisabled, metricsRev, rectRef: rect, world: clip.world,
    r0: rect[0], r1: rect[1], r2: rect[2], r3: rect[3], stylePresent: !!style, clipPathRaw,
    borderRadius: style ? style.borderRadius : undefined,
    borderTopLeftRadius: style ? style.borderTopLeftRadius : undefined,
    borderTopRightRadius: style ? style.borderTopRightRadius : undefined,
    borderBottomRightRadius: style ? style.borderBottomRightRadius : undefined,
    borderBottomLeftRadius: style ? style.borderBottomLeftRadius : undefined,
    radiusShape, clipShape
  };
  clipShapesCache.set(clip, result);
  bumpDrawStyleProbe("clipMisses");
  return result;
}

function clipStencilShapesCached(clips, activeStyle = null) {
  const shapes = [];
  if (!clips || !clips.length) return shapes;
  const effectsDisabled = globalThis.__typoraDisableCssEffects === true
    || globalThis.__typoraDisableClipPathChain === true;
  for (const clip of clips) {
    if (!clip || !clip.rect) continue;
    const data = clipShapesForClip(clip);
    if (!data) continue;
    if (!clip.clipPathOnly && data.radiusShape) shapes.push(data.radiusShape);
    if (!effectsDisabled && clip.style && clip.style !== activeStyle && data.clipShape) shapes.push(data.clipShape);
  }
  return shapes;
}

const affineInverse3 = (transform) => {
  const matrix = (transform && transform.matrix) || [1, 0, 0, 1, 0, 0];
  const origin = (transform && transform.origin) || [0, 0];
  const a = Number(matrix[0]) || 0;
  const b = Number(matrix[1]) || 0;
  const c = Number(matrix[2]) || 0;
  const d = Number(matrix[3]) || 0;
  const ox = Number(origin[0]) || 0;
  const oy = Number(origin[1]) || 0;
  const e = (Number(matrix[4]) || 0) + ox - (a * ox + c * oy);
  const f = (Number(matrix[5]) || 0) + oy - (b * ox + d * oy);
  const det = a * d - b * c;
  if (!det || !Number.isFinite(det)) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const ia = d / det;
  const ib = -b / det;
  const ic = -c / det;
  const id = a / det;
  const ie = -(ia * e + ic * f);
  const iff = -(ib * e + id * f);
  return [ia, ib, 0, ic, id, 0, ie, iff, 1];
};

export function createRectRenderer(gl, width, height, options = {}) {
  trackGlObjects(gl);
  // 直绘合成（directPresent）：屏幕画布的默认帧缓冲里已有游戏画面（three 直接
  // 画在同上下文的上屏画布上），本帧 UI 画进离屏 FBO 后以预乘混合叠加呈现，
  // 省掉整张游戏画布纹理上传。清屏须透明、present 走混合四边形而非整屏 blit。
  // 物理分辨率超采样：着色器仍在逻辑坐标里算（u_canvas 传逻辑宽高），像素面（FBO/viewport/
  // blit/scissor/拷贝）按 PS 放大——真机 DPR>1 时文字与图标不再被拉糊。PS=1 时与旧行为完全一致。
  const PS = Math.min(3, Math.max(1, Number(options.scale) || 1));
  const PW = Math.max(1, Math.round(width * PS));
  const PH = Math.max(1, Math.round(height * PS));
  let directPresent = !!(options && options.directPresent);
  // 图层模式下颜色按预乘累积、alpha 必须用独立因子 (ONE, 1-srcA)。很多绘制分支
  // 会中途重设 blendFunc（阴影、组合成、裁剪），所以统一走这个 setter，否则
  // 图层的 alpha 会被再乘一次 srcA（.72 变成 .52，贴回后整片偏亮）。
  let layerMode = false;
  const applyBlend = () => {
    // 图层与直绘（directPresent）目标都会被当预乘纹理再合成：RGB 按 SRC_ALPHA 预乘的同时，
    // alpha 必须累加真实覆盖率（ONE, ONE_MINUS_SRC_ALPHA）。普通 blendFunc 会把 alpha 算成
    // srcA² + dstA(1-srcA)：直绘模式下 live 图元（如皇战 .elixir-bar 的 i 半透明底）alpha 偏低、
    // 场景透出过多，而 scoped 布局帧全静态走段图层却是正确 alpha——半透明底框因此每秒闪一次。
    // 回退开关：__typoraDisableDirectPremultBlend=true 恢复旧混合。
    if (layerMode || (directPresent && globalThis.__typoraDisableDirectPremultBlend !== true)) {
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    } else {
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    }
  };
  // 纹理单元分配：typora 最多同时用 2 个单元。直绘共用上下文时避开 three
  // 当前材质/阴影使用的低单元；设备 GL 层可能把绑定对象读成 null，快照恢复
  // 不把这些不可信的 null 写回。单元总数不足时退回 0 基址走旧恢复路径。
  const maxTexUnits = gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) || 16;
  // 基址取 8：部分设备 GL 层对高编号单元处理异常（钳制/回绕会把高单元绑定落到
  // 低单元污染 three 的槽位）；8 号在本游戏 three 的单元用量（map+shadow 共 2 个）之上。
  const TEX_BASE = maxTexUnits >= 10 ? 8 : 0;

  // 可选 GPU 计时（WebGL2 EXT_disjoint_timer_query_webgl2）。只做诊断，
  // 没有扩展时零开销；lastFrame.gpuMs 用于区分 CPU 还是 GPU 先撞墙。
  const gpuTimer = typeof gl.getQueryParameter === "function"
    ? gl.getExtension("EXT_disjoint_timer_query_webgl2")
    : null;
  let activeGpuQuery = null;
  let lastGpuMs = 0;
  const pendingGpuQueries = [];
  const pollGpuQueries = () => {
    if (!gpuTimer) return;
    const disjoint = gl.getParameter(gpuTimer.GPU_DISJOINT_EXT);
    for (let index = pendingGpuQueries.length - 1; index >= 0; index -= 1) {
      const query = pendingGpuQueries[index];
      if (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) continue;
      if (!disjoint) lastGpuMs = gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;
      gl.deleteQuery(query);
      pendingGpuQueries.splice(index, 1);
    }
  };
  // 自有 VAO：全部顶点属性设置都落进这只 VAO，与游戏（three）的 VAO 互不干扰。
  // 直绘共用上下文时这是第一道隔离：typora 再也不会改动 three 的 VAO 内容，
  // 也不依赖快照把 VERTEX_ARRAY_BINDING 读准（部分驱动读数可疑）。
  const vao = typeof gl.createVertexArray === 'function' && typeof gl.bindVertexArray === 'function' ? gl.createVertexArray() : null;
  if (vao) gl.bindVertexArray(vao);
  const gpuBegin = () => {
    if (vao) gl.bindVertexArray(vao);
    if (!gpuTimer || activeGpuQuery || pendingGpuQueries.length > 3) return;
    activeGpuQuery = gl.createQuery();
    gl.beginQuery(gpuTimer.TIME_ELAPSED_EXT, activeGpuQuery);
  };
  const gpuEnd = () => {
    if (!gpuTimer || !activeGpuQuery) return;
    gl.endQuery(gpuTimer.TIME_ELAPSED_EXT);
    pendingGpuQueries.push(activeGpuQuery);
    activeGpuQuery = null;
    pollGpuQueries();
  };

  // 启动期 7 个常用 program 一起提交链接，再用 KHR_parallel_shader_compile 等完成；
  // 避免逐个 program() 同步卡在 shader/link 编译上。
  const [
    shader, polyShader, insetShader, texProgram, gradProgram, compositeProgram, shadowBlitProgram
  ] = waitRendererPrograms(gl);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(shader, "a_pos");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  const rectLoc = gl.getUniformLocation(shader, "u_rect");
  const rectMatrix = gl.getUniformLocation(shader, "u_matrix");
  const rectOrigin = gl.getUniformLocation(shader, "u_origin");
  const rectCanvas = gl.getUniformLocation(shader, "u_canvas");
  const colorLoc = gl.getUniformLocation(shader, "u_color");
  const rectOpacity = gl.getUniformLocation(shader, "u_opacity");
  const rectCovPow = gl.getUniformLocation(shader, "u_covPow");
  const sizeLoc = gl.getUniformLocation(shader, "u_size");
  const radiusLocs = [0, 1, 2, 3].map((index) => gl.getUniformLocation(shader, "u_r" + index));
  const hasRadiusLoc = gl.getUniformLocation(shader, "u_hasRadius");
  gl.useProgram(shader);
  gl.enable(gl.BLEND);
  applyBlend();

  const polyColor = gl.getUniformLocation(polyShader, "u_color");
  const polyMatrix = gl.getUniformLocation(polyShader, "u_matrix");
  const polyOrigin = gl.getUniformLocation(polyShader, "u_origin");
  const polyCanvas = gl.getUniformLocation(polyShader, "u_canvas");
  const polyPoints = [0, 1, 2, 3].map((index) => gl.getUniformLocation(polyShader, "u_p" + index));
  const polyPos = gl.getAttribLocation(polyShader, "a_pos");

  const insetRect = gl.getUniformLocation(insetShader, "u_rect");
  const insetColor = gl.getUniformLocation(insetShader, "u_color");
  const insetOpacity = gl.getUniformLocation(insetShader, "u_opacity");
  const insetSize = gl.getUniformLocation(insetShader, "u_size");
  const insetOuterLocs = [0, 1, 2, 3].map((index) => gl.getUniformLocation(insetShader, "u_ro" + index));
  const insetHoleOffset = gl.getUniformLocation(insetShader, "u_holeOffset");
  const insetHoleSize = gl.getUniformLocation(insetShader, "u_holeSize");
  const insetHoleLocs = [0, 1, 2, 3].map((index) => gl.getUniformLocation(insetShader, "u_rh" + index));
  const insetDashOn = gl.getUniformLocation(insetShader, "u_dashOn");
  const insetDash = gl.getUniformLocation(insetShader, "u_dash");
  const insetPathHalf = gl.getUniformLocation(insetShader, "u_pathHalf");
  const insetPathCenter = gl.getUniformLocation(insetShader, "u_pathCenter");
  const insetPathRadius = gl.getUniformLocation(insetShader, "u_pathRadius");
  const insetPos = gl.getAttribLocation(insetShader, "a_pos");
  const insetMatrix = gl.getUniformLocation(insetShader, "u_matrix");
  const insetOrigin = gl.getUniformLocation(insetShader, "u_origin");
  const insetCanvas = gl.getUniformLocation(insetShader, "u_canvas");


  /* ---------------- backdrop-filter: blur ---------------- */
  // 模糊程序（backdrop-filter 与 box-shadow 大半径）分开惰性链接：首屏只用其中
  // 一个时不替另一个付 shader 编译。uniform 位置在各自首次创建时缓存。
  let boxState = null;
  const ensureBoxProgram = () => {
    if (boxState) return boxState;
    const boxProgram = program(gl, BACKDROP_VERTEX, BOX_FRAGMENT, BOX_FRAGMENT_GL1);
    boxState = {
      boxProgram,
      boxPos: gl.getAttribLocation(boxProgram, "a_pos"),
      boxTexLoc: gl.getUniformLocation(boxProgram, "u_tex"),
      boxStepLoc: gl.getUniformLocation(boxProgram, "u_step"),
      boxUvClampLoc: gl.getUniformLocation(boxProgram, "u_uvClamp"),
      boxRadiusLoc: gl.getUniformLocation(boxProgram, "u_radius")
    };
    return boxState;
  };
  let backdropState = null;
  const ensureBackdropProgram = () => {
    if (backdropState) return backdropState;
    const backdropProgram = program(gl, BACKDROP_VERTEX, BACKDROP_FRAGMENT);
    backdropState = {
      backdropProgram,
      backdropTexLoc: gl.getUniformLocation(backdropProgram, "u_tex"),
      backdropStepLoc: gl.getUniformLocation(backdropProgram, "u_step"),
      backdropSigmaLoc: gl.getUniformLocation(backdropProgram, "u_sigma"),
      backdropPos: gl.getAttribLocation(backdropProgram, "a_pos")
    };
    return backdropState;
  };
  const backdropBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, backdropBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  // 目标尺寸由调用方给物理像素（默认全屏 PW×PH）；backdrop 链单独用逻辑半分辨率：
  // 模糊结果天生柔和，按物理分辨率做 7 趟全屏模糊是纯浪费（真机皇战帧率杀手）。
  const makeScreenTarget = (targetW = PW, targetH = PH) => {
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, targetW, targetH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  };
  const snapTexture = makeScreenTarget();
  // backdrop 模糊在半分辨率上做：6 趟全屏模糊的填充率直接降到 1/4，
  // 低端 GPU 上这是每帧最大的一笔开销；合成时再 LINEAR 放大回目标矩形。
  const blurW = Math.max(1, Math.ceil(width / 2));
  const blurH = Math.max(1, Math.ceil(height / 2));
  const backdropA = makeScreenTarget(blurW, blurH);
  const backdropB = makeScreenTarget(blurW, blurH);
  const backdropFbo = gl.createFramebuffer();
  let snapshotPixels = null;
  // 同帧去重：整帧快照每帧只取一次；同半径模糊链的结果同帧复用（单条缓存：A/B 是各半径链
  // 共用的乒乓目标，多条缓存会互相覆盖）。present() 递增代次，跨帧自动失效。
  // 起因：水果忍者 HUD 三块同半径 backdrop-filter 每帧各做一遍整帧快照+7 趟模糊，实测 ~170ms/帧。
  let backdropGen = 0;
  let backdropSnapGen = -1;
  let backdropCache = null; // { gen, key, source }
  let backdropTotalMs = 0; // 累计 backdropBlur 耗时（诊断；scene 取帧内差值）
  // B5c：单调 GPU 写代次（每次 draw/clear 自增），resolvedSerials 记录各 MSAA 目标最近 resolve 时的代次。
  let gpuWriteSerial = 0;
  const resolvedSerials = new WeakMap();

  const backdropPass = (source, target, stepX, stepY, sigma) => {
    const { backdropProgram, backdropTexLoc, backdropStepLoc, backdropSigmaLoc, backdropPos } = ensureBackdropProgram();
    gl.bindFramebuffer(gl.FRAMEBUFFER, backdropFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
    gl.viewport(0, 0, PW, PH);
    gl.disable(gl.BLEND);
    gl.useProgram(backdropProgram);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.uniform1i(backdropTexLoc, TEX_BASE);
    gl.uniform2f(backdropStepLoc, stepX / width, stepY / height);
    gl.uniform1f(backdropSigmaLoc, Math.max(0.5, sigma));
    gl.bindBuffer(gl.ARRAY_BUFFER, backdropBuffer);
    gl.enableVertexAttribArray(backdropPos);
    gl.vertexAttribPointer(backdropPos, 2, gl.FLOAT, false, 0, 0);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disableVertexAttribArray(backdropPos);
    bindDrawTarget();
    gl.enable(gl.BLEND);
    applyBlend();
  };

  // 一趟盒式（1D）。半径单位是像素。uvClamp 为采样 UV 夹取区间 [uLo, vLo, uHi, vHi]，默认 (0,0,1,1) 与 CLAMP_TO_EDGE 等价。
  const boxPass = (source, target, stepX, stepY, radius, targetW = width, targetH = height, uvClamp = null) => {
    const { boxProgram, boxTexLoc, boxStepLoc, boxUvClampLoc, boxRadiusLoc, boxPos } = ensureBoxProgram();
    gl.bindFramebuffer(gl.FRAMEBUFFER, backdropFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
    gl.viewport(0, 0, targetW, targetH);
    gl.disable(gl.BLEND);
    gl.useProgram(boxProgram);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.uniform1i(boxTexLoc, TEX_BASE);
    gl.uniform2f(boxStepLoc, stepX / targetW, stepY / targetH);
    const uvC = uvClamp || BOX_IDENTITY_CLAMP;
    gl.uniform4f(boxUvClampLoc, uvC[0], uvC[1], uvC[2], uvC[3]);
    gl.uniform1i(boxRadiusLoc, isGL2 ? radius : Math.min(radius, BOX_TAP_MAX));
    gl.bindBuffer(gl.ARRAY_BUFFER, backdropBuffer);
    gl.enableVertexAttribArray(boxPos);
    gl.vertexAttribPointer(boxPos, 2, gl.FLOAT, false, 0, 0);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disableVertexAttribArray(boxPos);
    bindDrawTarget();
    gl.enable(gl.BLEND);
    applyBlend();
  };

  /**
   * 三次盒式的三档半径（Kovesi 的经典拟合法）：用三个同尺寸的盒式叠加去逼近高斯，
   * @param {number[]} rect 目标盒子 [x, y, w, h]
   * @param {number} radius CSS blur(r)，sigma = r / 2
   * @param {object} style 用于圆角裁剪
   */
  const backdropBlur = (rect, radius, style, elementTransform = null, snapshotTarget = null) => {
    if (!(radius > 0) || !rect || rect[2] <= 0 || rect[3] <= 0) return false;
    // 前一项遗留的未闭合组需先合回主目标，否则快照会采到组内未合成内容；
    // 但本元素正打开的组链在 draw() 同步后才建立（U7），此处 flushGroups 会关掉它——
    // 故只在 legacy 直接调用路径（组外预贴）且调用方未进入组链同步时安全，正常路径由
    // syncChain 维护组链、U6 的 flushGroups 在 beginLayer/captureLayer 等切换点负责清残留。
    const startedAt = nowMs();
    // CSS Filter Effects 的 blur(<length>) 里那个长度就是**标准差**（box-shadow 的 blur 才是 r/2）。
    // 用 r/2 时实测模糊只有 Chrome 的一半：场景带高频能量 1.34 对 0.92，左边沿 4.48 对 1.98
    // （原版自己关掉 backdrop-filter 是 2.37 / 10.57，作为「完全没模糊」的基准）。
    const sigma = radius;
    const cacheKey = Math.round(sigma * 2) / 2;
    // 回退开关：__typoraDisableBackdropEdgeClamp=true 恢复旧的「整屏快照模糊后再裁元素矩形」行为；
    // 旧回退开关 __typoraDisableBackdropRectUv=true 也一并走旧路径以保持其整屏 UV 语义。
    const edgeClampOn = globalThis.__typoraDisableBackdropEdgeClamp !== true
      && globalThis.__typoraDisableBackdropRectUv !== true;
    const activeTransform = globalThis.__typoraDisableBackdropTransform === true
      ? null
      : (elementTransform || currentTransform);
    // 整帧快照：GPU 侧 copyTexSubImage2D（同帧只取一次）。只在 backdropSnapGen !== backdropGen 时拷贝，
    // 与原全屏路径的触发条件完全一致（缓存命中时快照本来就已是当前代）。
    if (backdropSnapGen !== backdropGen) {
      const snapTarget = snapshotTarget || mainTarget;
      let snapFramebuffer = sceneTarget.framebuffer;
      if (snapTarget === mainTarget) {
        resolveScene();
        snapFramebuffer = sceneTarget.framebuffer;
      } else if (snapTarget && snapTarget.resolveFramebuffer) {
        resolveGroupTarget(snapTarget);
        snapFramebuffer = snapTarget.resolveFramebuffer;
      } else {
        snapFramebuffer = snapTarget.framebuffer;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, snapFramebuffer);
      gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
      gl.bindTexture(gl.TEXTURE_2D, snapTexture);
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, PW, PH);
      backdropSnapGen = backdropGen;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, drawTarget.framebuffer);
    let source = null;
    if (edgeClampOn) {
      // Chrome/Skia backdrop blur 的源只取「元素边框盒内的 backdrop 像素」，并在该边界 clamp-to-edge（Skia Blur kClamp）。
      // 在原半分辨率乒乓目标 backdropA/B 上做同一组三档可分离盒式模糊，但每趟核采样的 UV 都夹在元素边框盒
      // 对应的半分辨率 texel 中心区间 u_uvClamp 内：框外采样精确落到边界 texel 中心，框外像素不进模糊核。
      // 与旧的「同帧同半径共享全屏模糊缓存」互斥（缓存仅在下方回退分支读写），且贴回在返回前同步完成。
      const info = computeBackdropCropSample(rect, activeTransform, width, height, PS);
      let chainSource = snapTexture;
      let target = backdropA;
      boxPass(chainSource, target, 0, 0, 0, blurW, blurH, info.clampUv);
      chainSource = target;
      target = backdropB;
      for (const boxRadius of boxRadiiFor(sigma / 2)) {
        const boxR = Math.max(1, boxRadius);
        boxPass(chainSource, target, 1, 0, boxR, blurW, blurH, info.clampUv);
        chainSource = target;
        target = target === backdropA ? backdropB : backdropA;
        boxPass(chainSource, target, 0, 1, boxR, blurW, blurH, info.clampUv);
        chainSource = target;
        target = target === backdropA ? backdropB : backdropA;
      }
      source = chainSource;
    } else if (backdropCache && backdropCache.gen === backdropGen && backdropCache.key === cacheKey) {
      source = backdropCache.source;
    } else {
      // 原全屏模糊链（回退路径逐字保留）。
      let chainSource = snapTexture;
      let target = backdropA;
      boxPass(chainSource, target, 0, 0, 0, blurW, blurH);
      chainSource = target;
      target = backdropB;
      for (const boxRadius of boxRadiiFor(sigma / 2)) {
        const boxR = Math.max(1, boxRadius);
        boxPass(chainSource, target, 1, 0, boxR, blurW, blurH);
        chainSource = target;
        target = target === backdropA ? backdropB : backdropA;
        boxPass(chainSource, target, 0, 1, boxR, blurW, blurH);
        chainSource = target;
        target = target === backdropA ? backdropB : backdropA;
      }
      source = chainSource;
      backdropCache = { gen: backdropGen, key: cacheKey, source };
    }
    // 合成：快照纹理覆盖整屏（0..1），backdrop 贴回用片元屏幕坐标取快照（screenUv），
    // 并按元素世界变换定位/裁剪——否则父级 translateX(-50%) 会把模糊图贴到未变换的
    // 布局坐标（空技能槽右侧多出一排缩略图），整屏压进元素矩形又是“缩略图”。
    // 不做 fillTexture 的纹素钳位——那条路径对负的 v 跨度会把采样夹成一条线。
    // 上面最后一趟 boxPass 把 backdropFbo 留在绑定状态，这里必须先切回绘制目标。
    bindDrawTarget();
    gl.enable(gl.BLEND);
    applyBlend();
    // 裁剪：保留调用方已有的祖先裁剪链，再叠加元素自己的圆角；结束后恢复，
    // 否则 draw() 里后续的背景/边框/文字会丢失裁剪或清掉模板状态。
    const savedClips = lastClips;
    // 回退开关：
    // - __typoraDisableBackdropTransform=true：忽略元素变换，按未变换布局矩形贴回（旧错位）。
    // - __typoraDisableBackdropRectUv=true：恢复整张纹理 a_pos 映射（整屏压进矩形，并走旧全屏模糊路径）。
    // - __typoraDisableBackdropEdgeClamp=true：回退旧的整屏快照模糊路径（不再做边框盒 UV clamp）。
    let clipWorld = null;
    if (activeTransform) {
      const m = activeTransform.matrix;
      const o = activeTransform.origin || [0, 0];
      clipWorld = [
        m[0], m[1], m[2], m[3],
        m[4] + o[0] - m[0] * o[0] - m[2] * o[1],
        m[5] + o[1] - m[1] * o[0] - m[3] * o[1]
      ];
    }
    const ownClip = activeTransform ? { rect, style, world: clipWorld } : { rect, style };
    setClip(savedClips ? savedClips.concat([ownClip]) : [ownClip]);
    blitShadow(rect, source, 1, {
      uvRect: [0, 1, 1, 0],
      screenUv: globalThis.__typoraDisableBackdropRectUv !== true,
      transform: activeTransform
    });
    if (savedClips) setClip(savedClips);
    else setClip(null);
    backdropTotalMs += nowMs() - startedAt;
    return true;
  };
  const texRect = gl.getUniformLocation(texProgram, "u_rect");
  const texSize = gl.getUniformLocation(texProgram, "u_size");
  const texUv = gl.getUniformLocation(texProgram, "u_uv");
  const texSampler = gl.getUniformLocation(texProgram, "u_tex");
  const texOpacity = gl.getUniformLocation(texProgram, "u_opacity");
  const texTexSize = gl.getUniformLocation(texProgram, "u_texSize");
  const texClampRect = gl.getUniformLocation(texProgram, "u_clamp");
  const texTint = gl.getUniformLocation(texProgram, "u_tint");
  const texPos = gl.getAttribLocation(texProgram, "a_pos");
  const texMatrix = gl.getUniformLocation(texProgram, "u_matrix");
  const texOrigin = gl.getUniformLocation(texProgram, "u_origin");
  const texCanvas = gl.getUniformLocation(texProgram, "u_canvas");

  // 纹理的实际像素尺寸可能与调用方给的 natural（逻辑源尺寸）不同：SVG 会先按放大倍率
  // 重新光栅化。fillTexture 的钳位/采样要按实际纹素算，crop 仍按逻辑尺寸传入。
  const textureSizes = new WeakMap();
  const SVG_RASTER_SCALE = 5;
  // compat canvas 节点 / wx-globals 包装画布都不是真画布对象：texImage2D 只认
  // 真画布/图片/ImageData，传节点对象在浏览器直接抛错、在部分真机 GL 实现上
  // 静默得到空纹理（文字图集全消失、盒子与场景却正常）。与 compat 侧
  // unwrapSource 同一套解包语义，在纹理入口统一做。
  const unwrapTextureSource = (image) => {
    if (!image || typeof image !== "object") return image;
    const ref = image.attrs && image.attrs.canvasRef;
    if (ref) return ref;
    if (image.__raw) return image.__raw;
    if (image._source) return image._source;
    return image;
  };
  const createTexture = (image, options = {}) => {
    let source = image;
    // callers 知道解码前的 URL（scene 的 entry.src / background registry 的已解析 URL）时
    // 优先用它的副本；wx 图片对象常只有 src setter、回读为空，不能拿 image.src 判定 SVG。
    const knownSrc = options && options.src != null ? String(options.src) : '';
    // SVG 只按固有 40x40 解码，cover 放大 5 倍后 Chrome 是按目标尺寸重画矢量的；
    // 直接放大 40x40 位图会把 1px 抗锯齿边糊成 5px 渐变。提前按 5 倍光栅化，
    // 色带与圆边就落在和原版一致的整像素上。
    if (/^data:image\/svg\+xml/i.test(knownSrc || String(image && image.src || "")) && image.naturalWidth) {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth * SVG_RASTER_SCALE;
      canvas.height = image.naturalHeight * SVG_RASTER_SCALE;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      source = canvas;
    }
    source = unwrapTextureSource(source);
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    textureSizes.set(texture, { pixels: [source.width || 1, source.height || 1] });
    return texture;
  };

  // 每帧重传：游戏自己的 canvas（three 的 #stage）每帧都在变，只上传一次会冻在第一帧。
  const updateTexture = (texture, image) => {
    image = unwrapTextureSource(image);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    // 字形图集会按需从 1024 翻倍到 2048：纹素尺寸变了，采样钳位必须跟着更新，
    // 否则 fillTexture 还按旧尺寸换算纹素坐标，字形会整体错位。
    textureSizes.set(texture, { pixels: [image.width || 1, image.height || 1] });
  };

  // 局部更新纹理子矩形（源 canvas 与目标坐标都用像素；UNPACK_SKIP 让 WebGL2 从源偏移裁剪）。
  // 调用方负责在 reset/扩容时走 updateTexture 全量路径。
  const updateTextureRegion = (texture, image, rect) => {
    if (!rect || !(rect[2] > 0) || !(rect[3] > 0)) return;
    image = unwrapTextureSource(image);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, rect[0]);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, rect[1]);
    try {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, rect[0], rect[1], rect[2], rect[3], gl.RGBA, gl.UNSIGNED_BYTE, image);
    } finally {
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    }
    const meta = textureSizes.get(texture);
    if (!meta || meta.pixels[0] !== image.width || meta.pixels[1] !== image.height) {
      textureSizes.set(texture, { pixels: [image.width || 1, image.height || 1] });
    }
  };

  // natural：源图的逻辑尺寸；clampRect：允许采样的源区间 [x0, y0, x1, y1]（边界，非中心）。
  // SVG 纹理按更高倍率光栅化后，纹素坐标要同比放大，crop 的语义仍保持逻辑尺寸。
  const fillTexture = (rect, texture, uv, options) => {
    const logical = (options && options.natural) || [1, 1];
    const meta = textureSizes.get(texture);
    const size = meta ? meta.pixels : logical;
    const scaleX = logical[0] ? size[0] / logical[0] : 1;
    const scaleY = logical[1] ? size[1] / logical[1] : 1;
    const sourceCrop = (options && options.clampRect) || [
      uv[0] * logical[0], uv[1] * logical[1],
      (uv[0] + uv[2]) * logical[0], (uv[1] + uv[3]) * logical[1]
    ];
    const crop = [
      sourceCrop[0] * scaleX, sourceCrop[1] * scaleY,
      sourceCrop[2] * scaleX, sourceCrop[3] * scaleY
    ];
    const clampMinX = Math.min(crop[0] + 0.5, crop[2] - 0.5);
    const clampMinY = Math.min(crop[1] + 0.5, crop[3] - 0.5);
    const clampMaxX = Math.max(crop[2] - 0.5, crop[0] + 0.5);
    const clampMaxY = Math.max(crop[3] - 0.5, crop[1] + 0.5);
    gl.useProgram(texProgram);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(texPos);
    gl.vertexAttribPointer(texPos, 2, gl.FLOAT, false, 0, 0);
    gl.uniform4f(texRect, ...frame(rect));
    gl.uniform2f(texCanvas, width, height);
    applyMatrix(texMatrix, texOrigin);
    gl.uniform2f(texSize, rect[2], rect[3]);
    gl.uniform4f(texUv, uv[0], uv[1], uv[2], uv[3]);
    gl.uniform2f(texTexSize, size[0], size[1]);
    gl.uniform4f(texClampRect, clampMinX, clampMinY, clampMaxX, clampMaxY);
    const tint = (options && options.tint) || WHITE;
    gl.uniform4f(texTint, tint[0], tint[1], tint[2], tint.length > 3 ? tint[3] : 1);
    gl.uniform1f(texOpacity, currentOpacity);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(texSampler, TEX_BASE);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  // 惰性创建字形批次资源：只有真正出现多字形文本时才编译这个小 shader，
  // 不在启动期给 7 个常用 program 再加一份同步编译成本。
  let glyphBatchState = null;
  let glyphBatchUnavailable = false;
  const ensureGlyphBatch = () => {
    if (glyphBatchState) return glyphBatchState;
    if (glyphBatchUnavailable) return null;
    if (!vao || typeof gl.drawArraysInstanced !== "function" || typeof gl.vertexAttribDivisor !== "function") {
      glyphBatchUnavailable = true;
      return null;
    }
    const glyphProgram = program(gl, GLYPH_BATCH_VERTEX, GLYPH_BATCH_FRAGMENT);
    const posLoc = gl.getAttribLocation(glyphProgram, "a_pos");
    const rectLoc = gl.getAttribLocation(glyphProgram, "a_rect");
    const uvLoc = gl.getAttribLocation(glyphProgram, "a_uvRect");
    const clampLoc = gl.getAttribLocation(glyphProgram, "a_clamp");
    const instanceBuffer = gl.createBuffer();
    const batchVao = gl.createVertexArray();
    gl.bindVertexArray(batchVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
    const STRIDE = 12 * 4;
    gl.enableVertexAttribArray(rectLoc);
    gl.vertexAttribPointer(rectLoc, 4, gl.FLOAT, false, STRIDE, 0);
    gl.vertexAttribDivisor(rectLoc, 1);
    gl.enableVertexAttribArray(uvLoc);
    gl.vertexAttribPointer(uvLoc, 4, gl.FLOAT, false, STRIDE, 16);
    gl.vertexAttribDivisor(uvLoc, 1);
    gl.enableVertexAttribArray(clampLoc);
    gl.vertexAttribPointer(clampLoc, 4, gl.FLOAT, false, STRIDE, 32);
    gl.vertexAttribDivisor(clampLoc, 1);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    glyphBatchState = {
      program: glyphProgram,
      vao: batchVao,
      buffer: instanceBuffer,
      capacity: 0,
      scratch: new Float32Array(0),
      sampler: gl.getUniformLocation(glyphProgram, "u_tex"),
      opacity: gl.getUniformLocation(glyphProgram, "u_opacity"),
      texSize: gl.getUniformLocation(glyphProgram, "u_texSize"),
      tint: gl.getUniformLocation(glyphProgram, "u_tint"),
      matrix: gl.getUniformLocation(glyphProgram, "u_matrix"),
      origin: gl.getUniformLocation(glyphProgram, "u_origin"),
      canvas: gl.getUniformLocation(glyphProgram, "u_canvas")
    };
    return glyphBatchState;
  };

  // 同图集、同 tint 的字形 quad 走一个实例化 draw call；单字形或无实例化能力时
  // 保留原来的逐 quad fillTexture。返回是否真的走了批次路径（测试/A-B 可观察）。
  const fillTextureQuads = (quads, texture) => {
    if (!quads || !quads.length) return false;
    const probe = globalThis.__typoraGlyphBatchProbe;
    const drawFallback = () => {
      for (const quad of quads) {
        fillTexture(quad.rect, texture, quad.uv, { tint: quad.color });
      }
    };
    const state = quads.length >= 2 && globalThis.__typoraDisableGlyphBatch !== true
      ? ensureGlyphBatch()
      : null;
    if (!state) {
      if (probe) {
        probe.fallbackCalls = (probe.fallbackCalls || 0) + 1;
        probe.fallbackQuads = (probe.fallbackQuads || 0) + quads.length;
      }
      drawFallback();
      return false;
    }
    const tint = quads[0].color || WHITE;
    for (let index = 1; index < quads.length; index += 1) {
      const color = quads[index].color || WHITE;
      if (color[0] !== tint[0] || color[1] !== tint[1] || color[2] !== tint[2] || (color[3] ?? 1) !== (tint[3] ?? 1)) {
        drawFallback();
        return false;
      }
    }
    const meta = textureSizes.get(texture);
    const texW = meta ? meta.pixels[0] : 1;
    const texH = meta ? meta.pixels[1] : 1;
    const need = quads.length * 12;
    if (state.scratch.length < need) state.scratch = new Float32Array(Math.max(need, state.scratch.length * 2));
    const data = state.scratch;
    let offset = 0;
    for (const quad of quads) {
      const rect = quad.rect;
      const uv = quad.uv;
      const x0 = rect[0];
      const y0 = rect[1];
      const x1 = x0 + rect[2];
      const y1 = y0 + rect[3];
      data[offset++] = x0;
      data[offset++] = y0;
      data[offset++] = x1;
      data[offset++] = y1;
      data[offset++] = uv[0];
      data[offset++] = uv[1];
      data[offset++] = uv[2];
      data[offset++] = uv[3];
      const cx0 = uv[0] * texW;
      const cy0 = uv[1] * texH;
      const cx1 = (uv[0] + uv[2]) * texW;
      const cy1 = (uv[1] + uv[3]) * texH;
      data[offset++] = Math.min(cx0 + 0.5, cx1 - 0.5);
      data[offset++] = Math.min(cy0 + 0.5, cy1 - 0.5);
      data[offset++] = Math.max(cx1 - 0.5, cx0 + 0.5);
      data[offset++] = Math.max(cy1 - 0.5, cy0 + 0.5);
    }
    gl.bindVertexArray(state.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, state.buffer);
    if (need > state.capacity) {
      state.capacity = Math.max(need, state.capacity * 2, 256);
      gl.bufferData(gl.ARRAY_BUFFER, state.capacity * 4, gl.DYNAMIC_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.subarray(0, need));
    gl.useProgram(state.program);
    gl.uniform2f(state.canvas, width, height);
    applyMatrix(state.matrix, state.origin);
    gl.uniform2f(state.texSize, texW, texH);
    gl.uniform4f(state.tint, tint[0], tint[1], tint[2], tint.length > 3 ? tint[3] : 1);
    gl.uniform1f(state.opacity, currentOpacity);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(state.sampler, TEX_BASE);
    gpuWriteSerial += 1; gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, quads.length);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    if (probe) {
      probe.batches = (probe.batches || 0) + 1;
      probe.batchedQuads = (probe.batchedQuads || 0) + quads.length;
    }
    return true;
  };
  const gradRect = gl.getUniformLocation(gradProgram, "u_rect");
  const gradSize = gl.getUniformLocation(gradProgram, "u_size");
  const gradBox = gl.getUniformLocation(gradProgram, "u_gradBox");
  const gradKind = gl.getUniformLocation(gradProgram, "u_kind");
  const gradDir = gl.getUniformLocation(gradProgram, "u_dir");
  const gradOriginOffset = gl.getUniformLocation(gradProgram, "u_tOrigin");
  const gradLen = gl.getUniformLocation(gradProgram, "u_len");
  const gradCenter = gl.getUniformLocation(gradProgram, "u_center");
  const gradRadii = gl.getUniformLocation(gradProgram, "u_radii");
  const gradRepeat = gl.getUniformLocation(gradProgram, "u_repeat");
  const gradOpacity = gl.getUniformLocation(gradProgram, "u_opacity");
  const gradStops = gl.getUniformLocation(gradProgram, "u_stops[0]");
  const gradPositions = gl.getUniformLocation(gradProgram, "u_pos[0]");
  const gradCount = gl.getUniformLocation(gradProgram, "u_count");
  const gradHasRadius = gl.getUniformLocation(gradProgram, "u_hasRadius");
  const gradRadiusLocs = [0, 1, 2, 3].map((index) => gl.getUniformLocation(gradProgram, "u_r" + index));
  const gradPosAttr = gl.getAttribLocation(gradProgram, "a_pos");
  const gradMatrix = gl.getUniformLocation(gradProgram, "u_matrix");
  const gradOrigin = gl.getUniformLocation(gradProgram, "u_origin");
  const gradCanvas = gl.getUniformLocation(gradProgram, "u_canvas");
  // 渐变 uniform 上传用可复用 scratch，避免每个渐变每帧分配两个 TypedArray。
  const gradColorScratch = new Float32Array(32);
  const gradPositionScratch = new Float32Array(8);

  const fillGradient = (rect, radii, spec, originOffset = null) => {
    if (!spec || !spec.stops.length) return;
    gl.useProgram(gradProgram);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(gradPosAttr);
    gl.vertexAttribPointer(gradPosAttr, 2, gl.FLOAT, false, 0, 0);
    gl.uniform4f(gradRect, ...frame(rect));
    gl.uniform2f(gradCanvas, width, height);
    applyMatrix(gradMatrix, gradOrigin);
    gl.uniform2f(gradSize, rect[2], rect[3]);
    const gradBoxSize = spec.box || [rect[2], rect[3]];
    gl.uniform2f(gradBox, gradBoxSize[0], gradBoxSize[1]);
    gl.uniform1i(gradKind, spec.kind);
    gl.uniform2f(gradDir, spec.dir[0], spec.dir[1]);
    const offset = originOffset || spec.offset || [0, 0];
    gl.uniform2f(gradOriginOffset, offset[0], offset[1]);
    gl.uniform1f(gradLen, spec.len);
    gl.uniform2f(gradCenter, spec.center[0], spec.center[1]);
    gl.uniform2f(gradRadii, spec.radii[0], spec.radii[1]);
    gl.uniform1f(gradRepeat, spec.repeat || 0);
    gl.uniform1f(gradOpacity, currentOpacity);
    const stops = spec.stops;
    const count = Math.min(stops.length, 8);
    for (let index = 0; index < count; index += 1) {
      gradColorScratch.set(stops[index].color, index * 4);
      gradPositionScratch[index] = stops[index].pos;
    }
    gl.uniform4fv(gradStops, gradColorScratch);
    gl.uniform1fv(gradPositions, gradPositionScratch);
    gl.uniform1i(gradCount, count);
    for (let index = 0; index < 4; index += 1) {
      gl.uniform2f(gradRadiusLocs[index], radii[index][0], radii[index][1]);
    }
    gl.uniform1f(gradHasRadius, radii.some((radius) => radius[0] > 0 || radius[1] > 0) ? 1 : 0);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  const fullscreen = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, fullscreen);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);

  const compositeTex = gl.getUniformLocation(compositeProgram, "u_tex");
  const compositePos = gl.getAttribLocation(compositeProgram, "a_pos");

  const makeTarget = (validate = true, targetW = PW, targetH = PH) => {
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, targetW, targetH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    // RGBA/UNSIGNED_BYTE 纹理挂 COLOR_ATTACHMENT0 在 WebGL1/2 规范里保证完整。
    // 启动时仍校验主目标；组目标（validate=false）不再逐次校验：Chrome/SwiftShader
    // 上首个组目标的完整性检查会触发 ~280ms 校验停顿（实测加在所有目标上都可复现）。
    if (validate && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error("[typora] 阴影 FBO 不完整");
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { texture, framebuffer };
  };
  const targetA = makeTarget();
  const targetB = makeTarget();
  const textTarget = makeTarget();
  // 整帧离屏目标：所有绘制先进这里，帧末 present() 一次性贴到默认帧缓冲。
  //
  // 为什么要有它：backdrop-filter 需要「当前已经画好的画面」做快照。以前从默认帧缓冲
  // 只能 readPixels（整帧回读 + 上传，实测 7.4ms/帧，GPU 同步等待）——首页的 .screen
  // 覆盖全屏，于是每帧都要付这笔钱。画进 RGBA8 FBO 之后，快照是 copyTexSubImage2D，
  // GPU 侧拷贝，同一个页面空闲帧从 15.6ms 降到 8.5ms。
  const sceneTarget = makeTarget();
  // 整帧离屏目标必须带 stencil：setClip 的圆角 / overflow 裁剪就是往 stencil 里叠层数的。
  // makeTarget 只挂了 COLOR_ATTACHMENT0，没有 stencil 时裁剪会**静默失效**：
  // 圆角外的内容照画，表面上「没报错、像素差也不大」，但那是错的。
  const sceneStencil = gl.createRenderbuffer();
  gl.bindRenderbuffer(gl.RENDERBUFFER, sceneStencil);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_STENCIL, PW, PH);
  gl.bindFramebuffer(gl.FRAMEBUFFER, sceneTarget.framebuffer);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, sceneStencil);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error("[typora] 整帧 FBO 带 stencil 后不完整");
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindRenderbuffer(gl.RENDERBUFFER, null);
  // 帧末 1:1 贴回屏幕：NEAREST 才是逐像素拷贝，LINEAR 会给整幅加一档重采样模糊。
  gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
  gl.bindTexture(gl.TEXTURE_2D, sceneTarget.texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

  // #17/#56：整帧必须画在多重采样目标上，否则 rotate/skew 的斜边在单采样 FBO 里
  // 被二值判决成台阶——默认帧缓冲的 antialias 救不到它（最后一次全屏四边形
  // 每个像素 100% 覆盖，resolve 拿不到图元边缘覆盖率）。
  // 颜色与 stencil 都必须是多重采样附件（同一 FBO 的附件 sample 数必须一致）。
  // WebGL1（微信小游戏）没有多重采样渲染缓冲，也没有 blitFramebuffer：
  // 直接画进单采样 sceneTarget，present 用全屏四边形贴回。圆角/虚线的解析覆盖率
  // 仍然有效，只是旋转直边少了 MSAA 的 1px 过渡。
  const isGL2 = typeof gl.blitFramebuffer === "function"
    && typeof gl.renderbufferStorageMultisample === "function";
  const msaaSamples = isGL2
    ? Math.min(4, gl.getParameter(gl.SAMPLES) || 1, gl.getParameter(gl.MAX_SAMPLES) || 1)
    : 1;
  const makeMsaaTarget = () => {
    if (!isGL2 || msaaSamples <= 1) return sceneTarget;
    const framebuffer = gl.createFramebuffer();
    const color = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, color);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, msaaSamples, gl.RGBA8, PW, PH);
    const stencil = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, stencil);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, msaaSamples, gl.DEPTH24_STENCIL8, PW, PH);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, stencil);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    if (!ok) return sceneTarget;
    return { framebuffer, color, stencil };
  };
  const mainTarget = makeMsaaTarget();
  // MSAA → 单采样纹理：只 blit 颜色（WebGL2 不允许不同采样数之间 blit stencil）。
  const resolveScene = () => {
    if (mainTarget === sceneTarget) return;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, mainTarget.framebuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, sceneTarget.framebuffer);
    gl.blitFramebuffer(0, 0, PW, PH, 0, 0, PW, PH, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };

  // background-clip:text 是冷门路径（首帧基本用不到）：惰性编译，别让首屏为它付
  // 一次 shader 编译 + 9 次 uniform 查询。整个程序+位置在第一次用时建一次。
  let textClip = null;
  const ensureTextClip = () => {
    if (textClip) return textClip;
    const programHandle = program(gl, VERTEX, TEXTCLIP_FRAGMENT);
    textClip = {
      program: programHandle,
      pos: gl.getAttribLocation(programHandle, "a_pos"),
      rect: gl.getUniformLocation(programHandle, "u_rect"),
      size: gl.getUniformLocation(programHandle, "u_size"),
      uv: gl.getUniformLocation(programHandle, "u_uv"),
      canvas: gl.getUniformLocation(programHandle, "u_canvas"),
      paintSize: gl.getUniformLocation(programHandle, "u_paintSize"),
      opacity: gl.getUniformLocation(programHandle, "u_opacity"),
      mask: gl.getUniformLocation(programHandle, "u_tex"),
      paint: gl.getUniformLocation(programHandle, "u_paint"),
      matrix: gl.getUniformLocation(programHandle, "u_matrix"),
      origin: gl.getUniformLocation(programHandle, "u_origin")
    };
    return textClip;
  };

  const fillTextureClipped = (rect, mask, uv, paint) => {
    // 前面画背景 FBO / 合成可能把 blend 留在预乘模式（ONE），这里输出直通 alpha，
    // 必须先按当前图层模式重置，否则边缘像素按全色叠加、墨重虚高约两成。
    applyBlend();
    const tc = ensureTextClip();
    const { pos: tcPos, rect: tcRect, canvas: tcCanvas, matrix: tcMatrix, origin: tcOrigin, paintSize: tcPaintSize } = tc;
    const { size: tcSize, uv: tcUv, opacity: tcOpacity, mask: tcMask, paint: tcPaint } = tc;
    gl.useProgram(tc.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(tcPos);
    gl.vertexAttribPointer(tcPos, 2, gl.FLOAT, false, 0, 0);
    gl.uniform4f(tcRect, ...frame(rect));
    // u_canvas 走逻辑尺寸（顶点位置映射，与其他绘制一致）；背景 FBO 采样单独用物理尺寸。
    gl.uniform2f(tcCanvas, width, height);
    gl.uniform2f(tcPaintSize, PW, PH);
    applyMatrix(tcMatrix, tcOrigin);
    gl.uniform2f(tcSize, rect[2], rect[3]);
    gl.uniform4f(tcUv, uv[0], uv[1], uv[2], uv[3]);
    gl.uniform1f(tcOpacity, currentOpacity);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, mask);
    gl.uniform1i(tcMask, TEX_BASE);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE + 1);
    gl.bindTexture(gl.TEXTURE_2D, paint);
    gl.uniform1i(tcPaint, TEX_BASE + 1);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
  };

  // u_rect 现在是 CSS 坐标 [x0, y0, x1, y1]，矩阵与 viewport 换算都在顶点着色器里。
  const frame = (rect) => [rect[0], rect[1], rect[0] + rect[2], rect[1] + rect[3]];
  // Chrome 对轴对齐矩形做像素吸附：分数边界 round 到整像素。MSAA 打开后不吸附
  // 会在边界产生半覆盖（table-layout 的分界线、list-markers 的圆点都差 1px）。
  const snapFrame = (rect) => [
    Math.round(rect[0]), Math.round(rect[1]),
    Math.round(rect[0] + rect[2]), Math.round(rect[1] + rect[3])
  ];

  let currentTransform = IDENTITY_TRANSFORM;
  let currentOpacity = 1;
  // 擦除阴影内沿时压低边缘的部分覆盖；其余绘制恒为 1。
  let coveragePow = 1;
  // 每个图元都要填一次矩阵：复用同一块 Float32Array，避免每帧上千次分配（GC 曾占 4%）。
  const matrixScratch = new Float32Array(9);
  const applyMatrix = (matrixLoc, originLoc) => {
    const m = currentTransform.matrix;
    matrixScratch[0] = m[0]; matrixScratch[1] = m[1]; matrixScratch[2] = 0;
    matrixScratch[3] = m[2]; matrixScratch[4] = m[3]; matrixScratch[5] = 0;
    matrixScratch[6] = m[4]; matrixScratch[7] = m[5]; matrixScratch[8] = 1;
    gl.uniformMatrix3fv(matrixLoc, false, matrixScratch);
    gl.uniform2f(originLoc, currentTransform.origin[0], currentTransform.origin[1]);
  };

  const fill = (rect, color, radii = ZERO_RADII, alpha = 1) => {
    if (!rect || rect[2] <= 0 || rect[3] <= 0) return;
    gl.useProgram(shader);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    const [r, g, b] = color;
    // 只有无变换（单位阵）时才吸附；变换过的盒子保持分数边界（旋转后吸附反而错）。
    const m = currentTransform.matrix;
    const axisAligned = m[1] === 0 && m[2] === 0 && m[0] === 1 && m[3] === 1;
    // 真圆（50% 半径 = min(w,h)/2）按**原始分数边界**画：Chrome 对圆不吸附，
    // round 会把 91.4975 压到 91、让边缘像素掉在圆外（list-markers 差 1px）。
    const half = Math.min(rect[2], rect[3]) / 2;
    const isCircle = radii.some((radius) => radius[0] >= half - 0.01 && radius[1] >= half - 0.01);
    // 真圆（50% 半径）按原始分数边界 + 取整的直径：Chrome 的圆点边缘像素吸附到整
    // 像素，白色核心与参考只差几个边缘像素；用 round 会把 91.4975 压到 91、
    // 让右下的边界像素整列掉在圆外（list-markers 的横纵各差 1px）。
    // 但左上 round + 右下 ceil 在「分数顶边 + 整数尺寸」时会拉出 10px 的盒装 9px 的
    // 圆（#67 的橘点 [16,58.296875,9,9]），圆被纵向拉长。只在盒尺寸与直径不一致
    // 时按直径回拉右下边界，留 list-markers 的 round+ceil 口径不动。
    const circleW = Math.ceil(rect[2]);
    const circleH = Math.ceil(rect[3]);
    let box = isCircle && axisAligned
      ? [Math.round(rect[0]), Math.round(rect[1]), Math.ceil(rect[0] + rect[2]), Math.ceil(rect[1] + rect[3])]
      : (axisAligned ? snapFrame(rect) : frame(rect));
    if (isCircle && axisAligned && (box[2] - box[0] !== circleW || box[3] - box[1] !== circleH)) {
      box = [box[0], box[1], box[0] + circleW, box[1] + circleH];
    }
    gl.uniform4f(rectLoc, ...box);
    gl.uniform2f(rectCanvas, width, height);
    applyMatrix(rectMatrix, rectOrigin);
    gl.uniform2f(sizeLoc, isCircle ? circleW : (box[2] - box[0]), isCircle ? circleH : (box[3] - box[1]));
    for (let index = 0; index < 4; index += 1) {
      gl.uniform2f(radiusLocs[index], radii[index][0], radii[index][1]);
    }
    gl.uniform1f(hasRadiusLoc, radii.some((radius) => radius[0] > 0 || radius[1] > 0) ? 1 : 0);
    gl.uniform4f(colorLoc, r, g, b, alpha);
    gl.uniform1f(rectOpacity, currentOpacity);
    gl.uniform1f(rectCovPow, coveragePow);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  const border = (rect, style, styleEntry = undefined) => {
    const [x, y, w, h] = rect;
    const borderCacheOn = globalThis.__typoraDisableDrawStyleCache !== true;
    const borderInfo = borderCacheOn ? borderInfoForStyle(style, styleEntry) : null;
    let top, bottom, left, right, radii, styles, colors, widths, solid, uniformWidth, uniformColor, allSolid, tintOf;
    if (borderInfo) {
      if (!borderInfo.anySolid) return;
      widths = borderInfo.widths;
      top = widths[0]; right = widths[1]; bottom = widths[2]; left = widths[3];
      styles = borderInfo.styles;
      colors = borderInfo.colors;
      radii = radiusOf(style, rect, styleEntry);
      uniformWidth = borderInfo.uniformWidth;
      uniformColor = borderInfo.uniformColor;
      allSolid = borderInfo.allSolid;
      solid = (index) => borderInfo.solidFlags[index];
      // outset 的四边按 Chrome bevel 规则取色；回退开关关闭时保持旧的直接取原边框色。
      tintOf = (index) => {
        const rgba = borderInfo.rawTints[index];
        if (styles[index] !== "outset" || globalThis.__typoraDisableOutsetBorder === true) return rgba;
        if (!borderInfo.outsetTints) borderInfo.outsetTints = [];
        return borderInfo.outsetTints[index] || (borderInfo.outsetTints[index] = outsetSideColor(rgba, index === 1 || index === 2));
      };
    } else {
      // border-collapse：边框居中于格线，每格只画自己那半（邻格画另一半），
      // 全边画会让共享边双倍宽/双倍 alpha（table-spans 墨重超限）。borderCollapse 是继承属性。
      const collapseHalf = String(style.borderCollapse || "") === "collapse";
      const bw = (name) => {
        const value = Number.parseFloat(style[name]) || 0;
        return collapseHalf ? value / 2 : value;
      };
      top = bw("borderTopWidth");
      bottom = bw("borderBottomWidth");
      left = bw("borderLeftWidth");
      right = bw("borderRightWidth");
      radii = radiusOf(style, rect, styleEntry);
      styles = [style.borderTopStyle, style.borderRightStyle, style.borderBottomStyle, style.borderLeftStyle];
      colors = [style.borderTopColor, style.borderRightColor, style.borderBottomColor, style.borderLeftColor];
      widths = [top, right, bottom, left];
      solid = (index) => widths[index] > 0 && styles[index] !== "none" && styles[index] !== "hidden" && !isTransparent(colors[index]);
      uniformWidth = widths.every((value) => value === widths[0]);
      uniformColor = colors.every((value) => value === colors[0]);
      allSolid = styles.every((value) => value === "solid");
      tintOf = (index) => {
        const rgba = parseColorAlpha(colors[index]);
        if (styles[index] !== "outset" || globalThis.__typoraDisableOutsetBorder === true) return rgba;
        return outsetSideColor(rgba, index === 1 || index === 2);
      };
    }

    // 四边等宽等色的圆角边框 = 外层圆角环，内孔半径减掉线宽。
    if (radii.some((value) => value[0] > 0 || value[1] > 0) && uniformWidth && uniformColor && allSolid && solid(0)) {
      const tint = tintOf(0);
      // Chrome 把 1px 边框吸附到整像素；insetFill() 用的是未吸附的 frame(rect)，
      // 半像素边界就会摊成两行半色（#101/#83/#96）。只在**这条快路径**吸附：
      // insetFill() 还服务内阴影/背景/非均匀边框，全局吸附会回归。
      const m = currentTransform.matrix;
      const axisAligned = m[1] === 0 && m[2] === 0 && m[0] === 1 && m[3] === 1;
      const ringRect = axisAligned
        ? (() => { const f = snapFrame(rect); return [f[0], f[1], f[2] - f[0], f[3] - f[1]]; })()
        : rect;
      insetFill(ringRect, tint, radii, { spread: top, ox: 0, oy: 0 });
      return;
    }

    // 圆角 + 各边不等宽：颜色与线型一致时仍画「外圆角环、内孔按边内缩」，角上不退化。
    if (radii.some((value) => value[0] > 0 || value[1] > 0) && uniformColor && allSolid && solid(0)) {
      insetFill(rect, tintOf(0), radii, { spread: 0, ox: 0, oy: 0, insets: { left, top, right, bottom } });
      return;
    }

    // 圆角 + 非实线 / 各边不一致：沿「外圆角环减内孔」按虚线周期切段。
    // scissor 只截取环的输出区域，不动 stencil / 裁剪链；圆角与 alpha 都不丢。
    // 零宽边框（如 .glyph / .mark 只有 border-radius）不是这一支的活：下面四个
    // ring() 会拿 currentColor 画出内外同半径的 0.25 alpha 弧（#93）。
    if (!widths.some((_, index) => solid(index))) return;
    if (radii.some((value) => value[0] > 0 || value[1] > 0)) {
      const m = currentTransform.matrix;
      const axisAligned = m[1] === 0 && m[2] === 0 && m[0] === 1 && m[3] === 1;
      if (!axisAligned) {
        // 变换过的盒子不能按 CSS 坐标下 scissor，退回按边画（至少保住颜色 alpha）。
        if (solid(0)) fill([x, y, w, top], tintOf(0));
        if (solid(1)) fill([x + w - right, y, right, h], tintOf(1));
        if (solid(2)) fill([x, y + h - bottom, w, bottom], tintOf(2));
        if (solid(3)) fill([x, y, left, h], tintOf(3));
        return;
      }
      const paintWidths = widths.map((width, index) => (solid(index) ? width : 0));
      const insets = {
        left: paintWidths[3], top: paintWidths[0],
        right: paintWidths[1], bottom: paintWidths[2]
      };
      // 同色虚线：把弧长计入周长，沿中线路径连续切段；角区不再整块画实心，
      // 四边也不再各自从切线相位归零（#100）。
      if (uniformColor && (styles.every((style) => style === "dashed") || styles.every((style) => style === "dotted"))) {
        const lineStyle = styles[0];
        const insetX = (paintWidths[3] + paintWidths[1]) / 4;
        const insetY = (paintWidths[0] + paintWidths[2]) / 4;
        const pathWidth = w - (paintWidths[3] + paintWidths[1]) / 2;
        const pathHeight = h - (paintWidths[0] + paintWidths[2]) / 2;
        const radius = [
          Math.max(0, (radii[0][0] + radii[1][0] + radii[2][0] + radii[3][0]) / 4) - insetX,
          Math.max(0, (radii[0][1] + radii[1][1] + radii[2][1] + radii[3][1]) / 4) - insetY
        ];
        const half = [pathWidth / 2, pathHeight / 2];
        const straightX = Math.max(0, half[0] - Math.max(0, radius[0]));
        const straightY = Math.max(0, half[1] - Math.max(0, radius[1]));
        const arc = (Math.PI / 2) * (Math.max(0, radius[0]) + Math.max(0, radius[1])) / 2;
        const perimeter = 4 * (straightX + straightY) + 4 * arc;
        const layout = dashLayout(perimeter, Math.max(1, paintWidths[0]), lineStyle, false);
        insetFill(rect, tintOf(0), radii, {
          spread: 0, ox: 0, oy: 0, insets,
          dash: {
            dashLen: layout.dashLen, period: layout.period, phase: 0,
            half, radius: [Math.max(0, radius[0]), Math.max(0, radius[1])],
            center: [
              x + paintWidths[3] / 2 + pathWidth / 2 - (x + w / 2),
              y + paintWidths[0] / 2 + pathHeight / 2 - (y + h / 2)
            ]
          }
        });
        return;
      }
      const savedScissor = gl.getParameter(gl.SCISSOR_TEST);
      const savedBox = Array.from(gl.getParameter(gl.SCISSOR_BOX));
      gl.enable(gl.SCISSOR_TEST);
      const ring = (index, sx, sy, sw, sh) => {
        if (!solid(index) || paintWidths[index] <= 0) return;
        const tint = tintOf(index);
        if (tint[3] <= 0 || sw <= 0 || sh <= 0) return;
        const x0 = Math.max(0, Math.floor(sx));
        const y0 = Math.max(0, Math.floor(sy));
        const x1 = Math.min(width, Math.ceil(sx + sw));
        const y1 = Math.min(height, Math.ceil(sy + sh));
        if (x1 <= x0 || y1 <= y0) return;
        if (drawTarget && drawTarget._layerShift) {
          const s = shiftedScissorBox(drawTarget, x0, y0, x1, y1);
          gl.scissor(s[0], s[1], s[2], s[3]);
        } else {
          gl.scissor(x0 * PS, PH - y1 * PS, (x1 - x0) * PS, (y1 - y0) * PS);
        }
        insetFill(rect, tint, radii, { spread: 0, ox: 0, oy: 0, insets });
      };
      // 四个圆角区整块画：虚线在角上按周长只有 1~2 段，实画可避免断角。
      ring(0, x, y, radii[0][0], radii[0][1]);
      ring(0, x + w - radii[1][0], y, radii[1][0], radii[1][1]);
      ring(2, x, y + h - radii[3][1], radii[3][0], radii[3][1]);
      ring(2, x + w - radii[2][0], y + h - radii[2][1], radii[2][0], radii[2][1]);
      // 四边直段从圆角切线之后起算，避免与角区重复描画。
      const spans = [
        [0, x + radii[0][0], x + w - radii[1][0], true],
        [1, y + radii[1][1], y + h - radii[2][1], false],
        [2, x + radii[3][0], x + w - radii[2][0], true],
        [3, y + radii[0][1], y + h - radii[3][1], false]
      ];
      for (const [index, start, end, horizontal] of spans) {
        if (!solid(index) || end <= start) continue;
        const thickness = paintWidths[index];
        const [unitDash, unitGap] = dashPattern(thickness, styles[index]);
        const dashed = styles[index] === "dashed" || styles[index] === "dotted";
        const dashLength = dashed ? unitDash : end - start;
        const gapLength = dashed ? unitGap : 0;
        const cross = horizontal
          ? (index === 0 ? y : y + h - thickness)
          : (index === 1 ? x + w - thickness : x);
        for (let offset = 0; offset < end - start; offset += dashLength + gapLength) {
          const from = Math.round(start + offset);
          const to = Math.round(Math.min(start + offset + dashLength, end));
          if (to <= from) continue;
          if (horizontal) ring(index, from, cross, to - from, thickness);
          else ring(index, cross, from, thickness, to - from);
        }
      }
      if (savedScissor) gl.scissor(...savedBox);
      else gl.disable(gl.SCISSOR_TEST);
      return;
    }

    const side = (index, points) => {
      if (!solid(index)) return;
      if (styles[index] === "dashed" || styles[index] === "dotted") {
        const rx = Math.min(...points.map((point) => point[0]));
        const ry = Math.min(...points.map((point) => point[1]));
        const rw = Math.max(...points.map((point) => point[0])) - rx;
        const rh = Math.max(...points.map((point) => point[1])) - ry;
        const width = widths[index];
        const horizontal = index === 0 || index === 2;
        const length = horizontal ? rw : rh;
        const rgba = tintOf(index);
        const tint = [rgba[0], rgba[1], rgba[2]];
        // 段长锁死 2×宽度，间距按边长摊成小数：760px/3px = 85×6px + 84×2.976px。
        // 旧的「固定 9px 周期 + 逐段 round」在长边上累积出 2px 相位漂移（#16）。
        const layout = dashLayout(length, width, styles[index], true);
        const along = horizontal ? rx : ry;
        const drawSpan = (from, to, coverage) => {
          if (to <= from || coverage <= 0) return;
          const alpha = rgba[3] * Math.min(1, coverage);
          if (alpha <= 0) return;
          if (horizontal) fill([along + from, ry, to - from, rh], tint, ZERO_RADII, alpha);
          else fill([rx, along + from, rw, to - from], tint, ZERO_RADII, alpha);
        };
        for (let segment = 0; segment < layout.count; segment += 1) {
          // Chrome 的虚线相位落在半像素上（首段从 -0.5 开始，正好被边框盒裁掉左边），
          // 这样长边上的段端才会出现参考图里那些 7px 的抗锯齿段。
          const from = segment * layout.period - 0.13;
          const to = Math.min(from + layout.dashLen, length);
          if (to <= from) continue;
          let run = null;
          for (let pixel = Math.max(0, Math.floor(from)); pixel < Math.min(length, Math.ceil(to)); pixel += 1) {
            const coverage = Math.min(pixel + 1, to) - Math.max(pixel, from);
            if (coverage >= 0.999) {
              if (run == null) run = pixel;
            } else {
              if (run != null) { drawSpan(run, pixel, 1); run = null; }
              drawSpan(pixel, pixel + 1, coverage);
            }
          }
          if (run != null) drawSpan(run, Math.ceil(to), 1);
        }
        return;
      }
      fillPoly(points, tintOf(index));
    };

    // CSS 2.1：每条边是梯形，角上沿内外角点的连线斜接。
    side(0, [[x, y], [x + w, y], [x + w - right, y + top], [x + left, y + top]]);
    side(1, [[x + w, y], [x + w, y + h], [x + w - right, y + h - bottom], [x + w - right, y + top]]);
    side(2, [[x + w, y + h], [x, y + h], [x + left, y + h - bottom], [x + w - right, y + h - bottom]]);
    side(3, [[x, y + h], [x, y], [x + left, y + top], [x + left, y + h - bottom]]);
  };

  // 阴影模糊的屏幕包围盒（变换后的四个角点）与 scissor。
  const screenBounds = (rect) => {
    const m = currentTransform.matrix;
    const o = currentTransform.origin;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const qx = rect[0] + u * rect[2] - o[0];
      const qy = rect[1] + v * rect[3] - o[1];
      const px = o[0] + m[0] * qx + m[2] * qy + m[4];
      const py = o[1] + m[1] * qx + m[3] * qy + m[5];
      x0 = Math.min(x0, px);
      y0 = Math.min(y0, py);
      x1 = Math.max(x1, px);
      y1 = Math.max(y1, py);
    }
    return [x0, y0, x1, y1];
  };

  const scissorBounds = (bounds, marginX, marginY) => {
    const x0 = Math.max(0, Math.floor(bounds[0] - marginX));
    const y0 = Math.max(0, Math.floor(bounds[1] - marginY));
    const x1 = Math.min(width, Math.ceil(bounds[2] + marginX));
    const y1 = Math.min(height, Math.ceil(bounds[3] + marginY));
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(x0 * PS, PH - y1 * PS, Math.max(0, x1 - x0) * PS, Math.max(0, y1 - y0) * PS);
  };

  const shadowBlurPass = (source, destination, axis, pass, sigma) => {
    const state = pass.box ? ensureBoxProgram() : ensureBackdropProgram();
    gl.bindFramebuffer(gl.FRAMEBUFFER, destination);
    gl.viewport(0, 0, PW, PH);
    gl.disable(gl.BLEND);
    const shaderProgram = pass.box ? state.boxProgram : state.backdropProgram;
    const position = pass.box ? state.boxPos : state.backdropPos;
    gl.useProgram(shaderProgram);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, source);
    if (pass.box) {
      gl.uniform1i(state.boxTexLoc, TEX_BASE);
      gl.uniform2f(state.boxStepLoc, axis === "x" ? 1 / width : 0, axis === "y" ? 1 / height : 0);
      gl.uniform4f(state.boxUvClampLoc, 0, 0, 1, 1);
      gl.uniform1i(state.boxRadiusLoc, pass.reach);
    } else {
      gl.uniform1i(state.backdropTexLoc, TEX_BASE);
      gl.uniform2f(state.backdropStepLoc, axis === "x" ? 1 / width : 0, axis === "y" ? 1 / height : 0);
      gl.uniform1f(state.backdropSigmaLoc, sigma);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, backdropBuffer);
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disableVertexAttribArray(position);
  };

  // 外阴影模糊：sigma = blur / 2。小 sigma 用 1px 间距的高斯，大 sigma 用三次盒式
  // （Skia 对 CSS blur 的近似，backdrop-filter 走的是同一条路）。
  // 早先是 9 抽头高斯、抽头间距 blur/4：blur=70 时抽头隔 17.5px，等于把硬边形状叠成 9 份副本，
  // 阴影成了一道道台阶（#90 实测行间跳变 4.5，Chrome 是 0.9 以内的平滑渐变）。
  // 每趟只写「上一趟有效区 - 本趟半径」，读到的都是上一趟真正写过的纹素；走完剩下的
  // 形状外扩 reach 正好是模糊的支撑集，scissor 留在这里给擦除与合成用。
  const blurShadow = (shape, sigma) => {
    const passes = [];
    if (sigma < 2) {
      const taps = Math.max(1, Math.ceil(sigma * 3));
      passes.push({ axis: "x", box: false, reach: taps }, { axis: "y", box: false, reach: taps });
    } else {
      for (const radius of boxRadiiFor(sigma)) {
        passes.push({ axis: "x", box: true, reach: radius }, { axis: "y", box: true, reach: radius });
      }
    }
    const bounds = screenBounds(shape);
    const reach = (axis) => passes.reduce((sum, pass) => sum + (pass.axis === axis ? pass.reach : 0), 0);
    let marginX = reach("x") * 2;
    let marginY = reach("y") * 2;
    let read = targetA.texture;
    let write = targetB;
    for (const pass of passes) {
      if (pass.axis === "x") marginX -= pass.reach;
      else marginY -= pass.reach;
      scissorBounds(bounds, marginX, marginY);
      shadowBlurPass(read, write.framebuffer, pass.axis, pass, sigma);
      const nextRead = write.texture;
      write = read === targetA.texture ? targetA : targetB;
      read = nextRead;
    }
    // 趟数恒为偶数，结果落在 targetA。
  };

  // ---- 祖先 opacity 的整组语义 ----------------------------------------------------
  // 以前每个子树节点都把自己的 opacity 乘一遍：卡片背景 .4、上面文字再 .4，
  // 结果是「背景的 .4 又从文字底下透出来」，墨重比原版高 52%。
  // CSS 是把整棵子树画进透明缓冲，再按祖先 opacity 一次性合成。这里按相同口径：
  // 遇到带 ancestorOpacity 的绘制就切到组 FBO（组内元素只乘自己的 opacity），
  // 组结束时整张 FBO 只乘一次 alpha 合回父缓冲。
  // 透明度组合成同样冷门（只有 opacity<1 的子树才用到）：惰性编译。
  let group = null;
  const ensureGroupProgram = () => {
    if (group) return group;
    const programHandle = program(gl, FULLSCREEN_VERTEX, GROUP_FRAGMENT);
    group = {
      program: programHandle,
      tex: gl.getUniformLocation(programHandle, "u_tex"),
      alpha: gl.getUniformLocation(programHandle, "u_opacity"),
      pos: gl.getAttribLocation(programHandle, "a_pos")
    };
    return group;
  };
  // 组目标与主目标同规格走多重采样（#128）：组里栅格化的斜边若是单采样，
  // 全屏合成到主 MSAA 目标时每像素满覆盖，台阶被原样固化、救不回来。
  // 结构与 makeMsaaTarget 一致（颜色 + 深度模板同采样数），另加 resolveFramebuffer
  // 作 blit 落点；采样 .texture 前必须先 resolveGroupTarget。
  const makeGroupTarget = (targetW = PW, targetH = PH) => {
    const resolved = makeTarget(false, targetW, targetH);
    // 组目标与主目标使用同一套附件格式：主目标的 MSAA FBO 启动时已校验通过，
    // 组目标不再重复 checkFramebufferStatus（SwiftShader 上该同步校验约 280ms）；
    // 主目标回退到 sceneTarget 时组目标也走单采样 stencil 路径。
    if (!isGL2 || msaaSamples <= 1 || mainTarget === sceneTarget) {
      const stencil = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, stencil);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_STENCIL, targetW, targetH);
      gl.bindFramebuffer(gl.FRAMEBUFFER, resolved.framebuffer);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, stencil);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      return { texture: resolved.texture, framebuffer: resolved.framebuffer, resolveFramebuffer: resolved.framebuffer, msaa: false, _tw: targetW, _th: targetH, _stencilRb: stencil };
    }
    const framebuffer = gl.createFramebuffer();
    const color = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, color);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, msaaSamples, gl.RGBA8, targetW, targetH);
    const stencil = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, stencil);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, msaaSamples, gl.DEPTH24_STENCIL8, targetW, targetH);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, stencil);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    return { texture: resolved.texture, framebuffer, resolveFramebuffer: resolved.framebuffer, msaa: true, _tw: targetW, _th: targetH, _colorRb: color, _stencilRb: stencil };
  };
  // B5a：尺寸化 run 离屏目标池复用尺寸变化时完整释放旧附件（FBO / 颜色与模板 renderbuffer / resolve 纹理），防泄漏。
  const disposeGroupTarget = (target) => {
    if (!target) return;
    if (target.resolveFramebuffer && target.resolveFramebuffer !== target.framebuffer) gl.deleteFramebuffer(target.resolveFramebuffer);
    if (target.framebuffer) gl.deleteFramebuffer(target.framebuffer);
    if (target._colorRb && typeof gl.deleteRenderbuffer === "function") gl.deleteRenderbuffer(target._colorRb);
    if (target._stencilRb && typeof gl.deleteRenderbuffer === "function") gl.deleteRenderbuffer(target._stencilRb);
    if (target.texture && typeof gl.deleteTexture === "function") gl.deleteTexture(target.texture);
    resolvedSerials.delete(target);
  };
  const resolveGroupTarget = (target) => {
    if (!target || !target.msaa) return;
    const tw = target._tw || PW;
    const th = target._th || PH;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target.framebuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target.resolveFramebuffer);
    gl.blitFramebuffer(0, 0, tw, th, 0, 0, tw, th, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    resolvedSerials.set(target, gpuWriteSerial);
  };
  const groupTargets = [];
  const groups = [];
  let drawTarget = mainTarget;
  // 只有 beginRunLayer 使用的 _layerShift 目标才带平移 viewport；普通目标走原 gl.viewport(0, 0, PW, PH)。
  const bindTargetViewport = (target) => {
    if (target && target._layerShift) gl.viewport(target._layerVx || 0, target._layerVy || 0, PW, PH);
    else gl.viewport(0, 0, PW, PH);
  };
  // 页逻辑坐标裁剪矩形 [x0, y0, x1, y1] → _layerShift 目标的设备窗口 scissor（外扩取整，不裁掉抗锯齿/阴影）。
  const shiftedScissorBox = (target, x0, y0, x1, y1) => {
    const tw = target._tw || PW;
    const th = target._th || PH;
    const originX = target._layerOriginX || 0;
    const bottom = target._layerBottomLine !== undefined ? target._layerBottomLine : PH;
    const wx0 = Math.max(0, Math.floor(x0 * PS) - originX);
    const wx1 = Math.min(tw, Math.ceil(x1 * PS) - originX);
    const wy0 = Math.max(0, bottom - Math.ceil(y1 * PS));
    const wy1 = Math.min(th, bottom - Math.floor(y0 * PS));
    return [wx0, wy0, Math.max(0, wx1 - wx0), Math.max(0, wy1 - wy0)];
  };
  const bindDrawTarget = () => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, drawTarget.framebuffer);
    bindTargetViewport(drawTarget);
  };
  let maskProgram = null;
  const ensureMaskProgram = () => {
    if (maskProgram) return maskProgram;
    const programHandle = program(gl, FULLSCREEN_VERTEX, MASK_FRAGMENT);
    maskProgram = {
      program: programHandle,
      tex: gl.getUniformLocation(programHandle, "u_tex"),
      mask: gl.getUniformLocation(programHandle, "u_mask"),
      inv: gl.getUniformLocation(programHandle, "u_inv"),
      rect: gl.getUniformLocation(programHandle, "u_rect"),
      canvas: gl.getUniformLocation(programHandle, "u_canvas"),
      repeat: gl.getUniformLocation(programHandle, "u_repeat"),
      luminance: gl.getUniformLocation(programHandle, "u_luminance"),
      pos: gl.getAttribLocation(programHandle, "a_pos")
    };
    return maskProgram;
  };
  let whiteFallback = null;
  const whiteTexture = () => {
    if (whiteFallback) return whiteFallback;
    whiteFallback = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, whiteFallback);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return whiteFallback;
  };
  const compositeGroup = (texture, alpha, region) => {
    clipStencilReady = false;
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.SCISSOR_TEST);
    if (region) {
      gl.enable(gl.SCISSOR_TEST);
      if (drawTarget && drawTarget._layerShift) {
        const s = shiftedScissorBox(drawTarget, region[0], region[1], region[2], region[3]);
        gl.scissor(s[0], s[1], s[2], s[3]);
      } else {
        gl.scissor(region[0] * PS, PH - region[3] * PS, (region[2] - region[0]) * PS, (region[3] - region[1]) * PS);
      }
    }
    bindDrawTarget();
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const groupState = ensureGroupProgram();
    gl.useProgram(groupState.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, fullscreen);
    gl.enableVertexAttribArray(groupState.pos);
    gl.vertexAttribPointer(groupState.pos, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(groupState.tex, TEX_BASE);
    gl.uniform1f(groupState.alpha, alpha);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    applyBlend();
    if (region) gl.disable(gl.SCISSOR_TEST);
  };
  // ---- CSS filter / clip-path：元素级离屏 FBO 包装 --------------------------------
  // 只对带效果的少数元素启用：元素照常画进独立 FBO，再用 EFFECT_FRAGMENT 按链应用颜色矩阵 +
  // 形状覆盖率合回原目标。惰性编译；无 filter/clipPath 时零成本。
  let effectProgram = null;
  let effectTarget = null;
  const ensureEffectProgram = () => {
    if (effectProgram) return effectProgram;
    const programHandle = program(gl, FULLSCREEN_VERTEX, EFFECT_FRAGMENT);
    const opLoc = (name) => gl.getUniformLocation(programHandle, name + "[0]");
    effectProgram = {
      program: programHandle,
      tex: gl.getUniformLocation(programHandle, "u_tex"),
      canvas: gl.getUniformLocation(programHandle, "u_canvas"),
      inv: gl.getUniformLocation(programHandle, "u_inv"),
      rect: gl.getUniformLocation(programHandle, "u_rect"),
      clipType: gl.getUniformLocation(programHandle, "u_clipType"),
      clipA: gl.getUniformLocation(programHandle, "u_clipA"),
      clipB: gl.getUniformLocation(programHandle, "u_clipB"),
      clipEdgeCount: gl.getUniformLocation(programHandle, "u_clipEdgeCount"),
      clipEdges: opLoc("u_clipEdges"),
      opCount: gl.getUniformLocation(programHandle, "u_opCount"),
      filterAlpha: gl.getUniformLocation(programHandle, "u_filterAlpha"),
      op0: opLoc("u_op0"),
      op1: opLoc("u_op1"),
      op2: opLoc("u_op2"),
      pos: gl.getAttribLocation(programHandle, "a_pos")
    };
    return effectProgram;
  };
  const effectOpsScratch = {
    op0: new Float32Array(FILTER_MAX_OPS * 4),
    op1: new Float32Array(FILTER_MAX_OPS * 4),
    op2: new Float32Array(FILTER_MAX_OPS * 4)
  };
  const effectEdgesScratch = new Float32Array(CLIP_MAX_EDGES * 4);
  const ensureEffectTarget = () => {
    if (!effectTarget) effectTarget = makeGroupTarget();
    return effectTarget;
  };
  const compositeEffect = (effect, rect, target, dest) => {
    resolveGroupTarget(target);
    const state = ensureEffectProgram();
    const filter = effect.filter;
    const steps = filter ? filter.steps : [];
    const scratch = effectOpsScratch;
    scratch.op0.fill(0);
    scratch.op1.fill(0);
    scratch.op2.fill(0);
    for (let index = 0; index < steps.length && index < FILTER_MAX_OPS; index += 1) {
      const step = steps[index];
      const at = index * 4;
      scratch.op0[at] = step.matrix[0][0]; scratch.op0[at + 1] = step.matrix[0][1]; scratch.op0[at + 2] = step.matrix[0][2]; scratch.op0[at + 3] = step.offset[0];
      scratch.op1[at] = step.matrix[1][0]; scratch.op1[at + 1] = step.matrix[1][1]; scratch.op1[at + 2] = step.matrix[1][2]; scratch.op1[at + 3] = step.offset[1];
      scratch.op2[at] = step.matrix[2][0]; scratch.op2[at + 1] = step.matrix[2][1]; scratch.op2[at + 2] = step.matrix[2][2]; scratch.op2[at + 3] = step.offset[2];
    }
    const clip = effect.clip;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dest.framebuffer);
    bindTargetViewport(dest);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(state.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, fullscreen);
    gl.enableVertexAttribArray(state.pos);
    gl.vertexAttribPointer(state.pos, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, target.texture);
    gl.uniform1i(state.tex, TEX_BASE);
    gl.uniform2f(state.canvas, width, height);
    gl.uniformMatrix3fv(state.inv, false, affineInverse3(currentTransform));
    gl.uniform4f(state.rect, rect[0], rect[1], rect[2], rect[3]);
    gl.uniform1i(state.clipType, clip ? clip.type : 0);
    const clipA = (clip && clip.a) || [0, 0, 0, 0];
    const clipB = (clip && clip.b) || [0, 0, 0, 0];
    gl.uniform4f(state.clipA, clipA[0], clipA[1], clipA[2], clipA[3]);
    gl.uniform4f(state.clipB, clipB[0], clipB[1], clipB[2], clipB[3]);
    const polyEdges = clip && clip.type === 4 ? clip.edges : null;
    if (polyEdges) effectEdgesScratch.set(polyEdges);
    gl.uniform4fv(state.clipEdges, effectEdgesScratch);
    gl.uniform1i(state.clipEdgeCount, polyEdges ? clip.edgeCount : 0);
    gl.uniform1i(state.opCount, Math.min(steps.length, FILTER_MAX_OPS));
    gl.uniform1f(state.filterAlpha, filter ? filter.alpha : 1);
    gl.uniform4fv(state.op0, scratch.op0);
    gl.uniform4fv(state.op1, scratch.op1);
    gl.uniform4fv(state.op2, scratch.op2);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    clipStencilReady = false;
  };
  // 统一组栈：opacity 级别与 mask 级别同栈，按场景侧给的链（节点身份）同步开合。
  // opacity 级别的 alpha 按「绝对值 / 最近的 opacity 父级绝对值」算，mask 级别不参与该除法；
  // 两者都是乘法合成，嵌套顺序由栈的先入后出天然保证。
  const pushLevel = (entry) => {
    const depth = groups.length;
    const target = groupTargets[depth] || (groupTargets[depth] = makeGroupTarget());
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, PW, PH);
    gl.clearColor(0, 0, 0, 0);
    gpuWriteSerial += 1;
    clipStencilEpoch += 1; gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    clipStencilReady = false;
    const level = { ...entry, target, baseTarget: drawTarget };
    if (entry.kind === "opacity") {
      let parent = 1;
      for (let k = groups.length - 1; k >= 0; k--) {
        if (groups[k].kind === "opacity") { parent = groups[k].value; break; }
      }
      level.alpha = parent > 0 ? entry.value / parent : entry.value;
    }
    groups.push(level);
    drawTarget = target;
  };
  const compositeMask = (level) => {
    clipStencilReady = false;
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.SCISSOR_TEST);
    bindDrawTarget();
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const state = ensureMaskProgram();
    gl.useProgram(state.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, fullscreen);
    gl.enableVertexAttribArray(state.pos);
    gl.vertexAttribPointer(state.pos, 2, gl.FLOAT, false, 0, 0);
    const mask = level.mask || {};
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, level.target.texture);
    gl.uniform1i(state.tex, TEX_BASE);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE + 1);
    gl.bindTexture(gl.TEXTURE_2D, mask.texture || whiteTexture());
    gl.uniform1i(state.mask, TEX_BASE + 1);
    gl.uniformMatrix3fv(state.inv, false, mask.inv || [1, 0, 0, 0, 1, 0, 0, 0, 1]);
    const rect = mask.rect || [0, 0, 1, 1];
    gl.uniform4f(state.rect, rect[0], rect[1], Math.max(1e-4, rect[2]), Math.max(1e-4, rect[3]));
    gl.uniform2f(state.canvas, width, height);
    gl.uniform1f(state.repeat, mask.repeat ? 1 : 0);
    gl.uniform1f(state.luminance, mask.luminance ? 1 : 0);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    applyBlend();
  };
  const popLevel = () => {
    const level = groups.pop();
    if (!level) return;
    drawTarget = level.baseTarget || mainTarget;
    resolveGroupTarget(level.target);
    if (level.kind === "mask") compositeMask(level);
    else compositeGroup(level.target.texture, level.alpha);
  };
  const syncChain = (chain) => {
    let i = 0;
    while (i < groups.length && i < chain.length && groups[i].key === chain[i].key) i++;
    while (groups.length > i) popLevel();
    for (; i < chain.length; i++) pushLevel(chain[i]);
  };
  // 旧 ancestorOpacity 口径（判定出图路径）：单级别链按值同步，与原来的开合栈等价。
  const syncGroups = (ancestor) => {
    const want = clampOpacity(ancestor);
    syncChain(want < 1 ? [{ kind: "opacity", key: "op:" + want.toFixed(6), value: want }] : []);
  };

  // 元素自身的 opacity<1：背景/边框/文字必须先在同一个组里合成，再整组乘一次 alpha。
  // 以前 currentOpacity 被逐图元乘，禁用按钮的文字因此偏亮偏蓝（#65）。
  // 判定出图把同一个元素拆成「盒阶段 + 文字阶段」两趟，组要跨两趟存活，
  // 所以按元素盒缓存，而不是用上面那个随祖先透明度开合的 syncGroups 栈。
  const ownGroups = new Map();
  const ownGroupOrder = [];
  // 每帧新建全屏 FBO 会持续分配纹理/渲染缓冲：按序号池化复用，帧末只清引用。
  const ownGroupPool = [];
  const sealOwnGroup = (group) => {
    if (!group) return;
    drawTarget = group.baseTarget;
    resolveGroupTarget(group.target);
    compositeGroup(group.target.texture, group.baseAbsolute > 0 ? group.absolute / group.baseAbsolute : group.absolute, group.region);
    ownGroups.delete(group.key);
    const index = ownGroupOrder.indexOf(group);
    if (index >= 0) ownGroupOrder.splice(index, 1);
  };
  const sealAllOwnGroups = () => {
    for (const group of [...ownGroupOrder]) sealOwnGroup(group);
  };
  // 把仍开着的 ownGroup 与组栈冲刷回各自 baseTarget，恢复 drawTarget。
  // 图层/backdrop 切换绘制目标前必须调用：否则组内残留项会被带到图层 FBO，
  // 或图层内容被画进还开着的组里（打砖块 hover 的 .mode-card::after opacity 组）。
  const flushGroups = () => {
    sealAllOwnGroups();
    while (groups.length) popLevel();
  };

  const composite = (texture) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, drawTarget.framebuffer);
    bindTargetViewport(drawTarget);
    gl.enable(gl.BLEND);
    applyBlend();
    gl.useProgram(compositeProgram);
    gl.bindBuffer(gl.ARRAY_BUFFER, fullscreen);
    gl.enableVertexAttribArray(compositePos);
    gl.vertexAttribPointer(compositePos, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(compositeTex, TEX_BASE);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  const fillPoly = (points, color) => {
    gl.useProgram(polyShader);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(polyPos);
    gl.vertexAttribPointer(polyPos, 2, gl.FLOAT, false, 0, 0);
    for (let index = 0; index < 4; index += 1) {
      gl.uniform2f(polyPoints[index], points[index][0], points[index][1]);
    }
    gl.uniform2f(polyCanvas, width, height);
    applyMatrix(polyMatrix, polyOrigin);
    // parseColorAlpha 返回 4 元组（含量化 alpha）；固定写 1 会把 rgba() 边框画成不透明
    gl.uniform4f(polyColor, color[0], color[1], color[2], color[3] ?? 1);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  const insetFill = (rect, color, radii, shadow) => {
    const spread = shadow.spread || 0;
    // insets：各边内缩可以不同（圆角 + 各边不等宽的边框）。内孔圆角按对应两条边减，
    // 与 Chrome 的内边圆角一致（不然角上会露一条直线）。
    const insets = shadow.insets || null;
    const left = insets ? insets.left : spread;
    const top = insets ? insets.top : spread;
    const right = insets ? insets.right : spread;
    const bottom = insets ? insets.bottom : spread;
    const holeW = Math.max(0, rect[2] - left - right);
    const holeH = Math.max(0, rect[3] - top - bottom);
    const holeRadii = insets
      ? [
        [Math.max(0, radii[0][0] - left), Math.max(0, radii[0][1] - top)],
        [Math.max(0, radii[1][0] - right), Math.max(0, radii[1][1] - top)],
        [Math.max(0, radii[2][0] - right), Math.max(0, radii[2][1] - bottom)],
        [Math.max(0, radii[3][0] - left), Math.max(0, radii[3][1] - bottom)]
      ]
      : radii.map((radius) => [Math.max(0, radius[0] - spread), Math.max(0, radius[1] - spread)]);
    gl.useProgram(insetShader);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(insetPos);
    gl.vertexAttribPointer(insetPos, 2, gl.FLOAT, false, 0, 0);
    gl.uniform4f(insetRect, ...frame(rect));
    gl.uniform2f(insetCanvas, width, height);
    applyMatrix(insetMatrix, insetOrigin);
    gl.uniform2f(insetSize, rect[2], rect[3]);
    for (let index = 0; index < 4; index += 1) {
      gl.uniform2f(insetOuterLocs[index], radii[index][0], radii[index][1]);
      gl.uniform2f(insetHoleLocs[index], holeRadii[index][0], holeRadii[index][1]);
    }
    // 着色器里的 hole 是**居中**坐标：偏移要减出中心，不是左上角。
    // 传左上角会让「上 1px、下 2px」的边框把 2px 推到上边（kbd 的极向反了）。
    gl.uniform2f(insetHoleOffset, insets ? (left - right) / 2 : shadow.ox, insets ? (top - bottom) / 2 : shadow.oy);
    gl.uniform2f(insetHoleSize, holeW, holeH);
    const dash = shadow.dash || null;
    gl.uniform1f(insetDashOn, dash ? 1 : 0);
    if (dash) {
      gl.uniform4f(insetDash, dash.dashLen, dash.period, 0, dash.phase || 0);
      gl.uniform2f(insetPathHalf, dash.half[0], dash.half[1]);
      gl.uniform2f(insetPathCenter, dash.center[0], dash.center[1]);
      gl.uniform2f(insetPathRadius, dash.radius[0], dash.radius[1]);
    }
    gl.uniform4f(insetColor, color[0], color[1], color[2], color[3]);
    gl.uniform1f(insetOpacity, currentOpacity);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  // 模糊支撑集（每侧外扩多少像素）：blurShadow 的各趟 reach 之和。
  const shadowReach = (sigma) => {
    if (sigma < 2) return Math.max(1, Math.ceil(sigma * 3));
    return boxRadiiFor(sigma).reduce((sum, radius) => sum + radius, 0);
  };

  // ---- 阴影缓存 --------------------------------------------------------------------
  // 关卡内 41 个元素带 box-shadow。旧路径每个阴影都要 clear + fill + 6 趟模糊 + 擦除 +
  // 合成，一帧几百次 FBO 绑定/绘制，实测把 20ms 的预算顶到 40ms（掉到 25fps）。
  // 阴影只由「盒子几何 + 圆角 + 颜色/模糊/spread/偏移 + 变换」决定，与帧内容无关，
  // 所以渲染一次后把支撑集裁出来缓存；命中时只贴一张小纹理。
  const shadowBlitRect = gl.getUniformLocation(shadowBlitProgram, "u_rect");
  const shadowBlitCanvas = gl.getUniformLocation(shadowBlitProgram, "u_canvas");
  const shadowBlitTex = gl.getUniformLocation(shadowBlitProgram, "u_tex");
  const shadowBlitUv = gl.getUniformLocation(shadowBlitProgram, "u_uv");
  const shadowBlitOpacity = gl.getUniformLocation(shadowBlitProgram, "u_opacity");
  const shadowBlitMatrix = gl.getUniformLocation(shadowBlitProgram, "u_matrix");
  const shadowBlitOrigin = gl.getUniformLocation(shadowBlitProgram, "u_origin");
  const shadowBlitScreenUv = gl.getUniformLocation(shadowBlitProgram, "u_screenUv");
  const shadowBlitPos = gl.getAttribLocation(shadowBlitProgram, "a_pos");
  const blitMatrixScratch = new Float32Array(9);
  const shadowCache = new Map();
  const SHADOW_CACHE_MAX = 512;
  const dropShadowEntry = (key) => {
    const stale = shadowCache.get(key);
    if (!stale) return;
    if (stale.texture) gl.deleteTexture(stale.texture);
    shadowCache.delete(key);
  };
  // T| 开头是纯平移复用条目，F| 开头是完整矩阵条目；共享 512 条上限，淘汰时一起删纹理。
  const storeShadowEntry = (key, entry) => {
    while (shadowCache.size >= SHADOW_CACHE_MAX) dropShadowEntry(shadowCache.keys().next().value);
    shadowCache.set(key, entry);
  };

  // options（仅 backdrop 传）：{ uvRect, screenUv, transform }
  // - 默认（阴影缓存/图层）：identity 变换 + u_uv 的 a_pos 映射（默认整张纹理上下翻转）。
  // - screenUv=true：片元按屏幕坐标取快照；transform=元素世界变换（内部换成物理像素矩阵）。
  const blitShadow = (region, texture, opacity, options = null) => {
    const savedTransform = currentTransform;
    // 缓存纹理是**屏幕空间**的：贴回时不能再乘元素变换。
    currentTransform = IDENTITY_TRANSFORM;
    gl.useProgram(shadowBlitProgram);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(shadowBlitPos);
    gl.vertexAttribPointer(shadowBlitPos, 2, gl.FLOAT, false, 0, 0);
    gl.uniform4f(shadowBlitRect, region[0] * PS, region[1] * PS, (region[0] + region[2]) * PS, (region[1] + region[3]) * PS);
    // u_rect 已按物理像素放大（region * PS），u_canvas 必须同步为物理尺寸，否则贴图被二次放大。
    gl.uniform2f(shadowBlitCanvas, PW, PH);
    const transform = options && options.transform ? options.transform : null;
    if (transform) {
      const m = transform.matrix;
      const o = transform.origin || [0, 0];
      blitMatrixScratch[0] = m[0]; blitMatrixScratch[1] = m[1]; blitMatrixScratch[2] = 0;
      blitMatrixScratch[3] = m[2]; blitMatrixScratch[4] = m[3]; blitMatrixScratch[5] = 0;
      blitMatrixScratch[6] = m[4] * PS; blitMatrixScratch[7] = m[5] * PS; blitMatrixScratch[8] = 1;
      gl.uniformMatrix3fv(shadowBlitMatrix, false, blitMatrixScratch);
      gl.uniform2f(shadowBlitOrigin, o[0] * PS, o[1] * PS);
    } else {
      blitMatrixScratch[0] = 1; blitMatrixScratch[1] = 0; blitMatrixScratch[2] = 0;
      blitMatrixScratch[3] = 0; blitMatrixScratch[4] = 1; blitMatrixScratch[5] = 0;
      blitMatrixScratch[6] = 0; blitMatrixScratch[7] = 0; blitMatrixScratch[8] = 1;
      gl.uniformMatrix3fv(shadowBlitMatrix, false, blitMatrixScratch);
      gl.uniform2f(shadowBlitOrigin, 0, 0);
    }
    gl.uniform1f(shadowBlitScreenUv, options && options.screenUv ? 1 : 0);
    const uvRect = (options && options.uvRect) || [0, 1, 1, 0];
    gl.uniform4f(shadowBlitUv, uvRect[0], uvRect[1], uvRect[2], uvRect[3]);
    gl.uniform1f(shadowBlitOpacity, opacity);
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(shadowBlitTex, TEX_BASE);
    gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    currentTransform = savedTransform;
  };

  const drawShadow = (rect, radii, shadow) => {
    if (shadow.inset) return;
    const tint = shadow.tint || parseColorAlpha(shadow.color);
    if (tint[3] <= 0) return;
    const spread = shadow.spread;
    const srect = [
      rect[0] + shadow.ox - spread,
      rect[1] + shadow.oy - spread,
      Math.max(0, rect[2] + spread * 2),
      Math.max(0, rect[3] + spread * 2)
    ];
    const sradii = radii.map((radius) => [Math.max(0, radius[0] + spread), Math.max(0, radius[1] + spread)]);
    const m = currentTransform.matrix;
    const o = currentTransform.origin;
    const localKey = rect.join(",") + "|" + radii.join(";") + "|" + shadow.color + "|" + shadow.blur
      + "|" + spread + "|" + shadow.ox + "|" + shadow.oy;
    const fullKey = "F|" + localKey + "|" + m.join(",") + "|" + o.join(",");
    const translateKey = "T|" + localKey;
    // 纯平移变换不改变阴影形状与模糊核，只是整体位移；按平移向量复用同一张缓存纹理，
    // 动画 transform 不再每帧把这张阴影重新 clear/fill/blur/copy。其余矩阵继续按完整键缓存。
    const translationOnly = globalThis.__typoraDisableShadowTranslationCache !== true
      && m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1;
    let entry = null;
    let drawRegion = null;
    if (translationOnly) {
      const cached = shadowCache.get(translateKey);
      if (cached) {
        const dx = m[4] - cached.tx;
        const dy = m[5] - cached.ty;
        entry = cached;
        drawRegion = [cached.region[0] + dx, cached.region[1] + dy, cached.region[2], cached.region[3]];
      }
    }
    if (!entry) {
      const exact = shadowCache.get(fullKey);
      if (exact) {
        entry = exact;
        drawRegion = exact.region;
      }
    }
    if (!entry) {
      // 支撑集在视口边缘被裁掉的平移阴影以前无法写入 T 缓存（每帧重跑 6 趟模糊）。
      // 把渲染坐标系整体平移到支撑集左上角（整数 px，保持与像素网格对齐），在
      // targetA 内完整渲染后再贴回原屏幕区域；仅在 PS 整数时启用，避免分数像素缩放
      // 改变抗锯齿结果。
      let shadowShift = null;
      let savedShadowTransform = null;
      if (translationOnly
        && globalThis.__typoraDisableShadowLocalCapture !== true
        && Number.isInteger(PS)) {
        const preReach = shadow.blur > 0 ? shadowReach(shadow.blur / 2) : 0;
        const preBounds = screenBounds(srect);
        const rx0 = Math.floor(preBounds[0] - preReach - 1);
        const ry0 = Math.floor(preBounds[1] - preReach - 1);
        const rx1 = Math.ceil(preBounds[2] + preReach + 1);
        const ry1 = Math.ceil(preBounds[3] + preReach + 1);
        const sw = rx1 - rx0;
        const sh = ry1 - ry0;
        const clipped = rx0 < 0 || ry0 < 0 || rx1 > width || ry1 > height;
        if (clipped && sw > 0 && sh > 0 && sw <= width && sh <= height) {
          savedShadowTransform = currentTransform;
          const baseMatrix = currentTransform.matrix;
          currentTransform = {
            matrix: [baseMatrix[0], baseMatrix[1], baseMatrix[2], baseMatrix[3], baseMatrix[4] - rx0, baseMatrix[5] - ry0],
            origin: currentTransform.origin
          };
          shadowShift = [rx0, ry0];
        }
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, targetA.framebuffer);
      gl.viewport(0, 0, PW, PH);
      gl.disable(gl.BLEND);
      gl.clearColor(tint[0], tint[1], tint[2], 0);
      // 只清当前阴影的支撑集（shape 包围盒 + blur reach），不再每个 cache miss 清整张
      // targetA。命中缓存时不会走到这里；支撑集外的旧纹素既不会被 blur 读也不会被 copy。
      const clearReach = shadow.blur > 0 ? shadowReach(shadow.blur / 2) : 0;
      const clearBounds = screenBounds(srect);
      const clearX0 = Math.max(0, Math.floor(clearBounds[0] - clearReach - 1));
      const clearY0 = Math.max(0, Math.floor(clearBounds[1] - clearReach - 1));
      const clearX1 = Math.min(width, Math.ceil(clearBounds[2] + clearReach + 1));
      const clearY1 = Math.min(height, Math.ceil(clearBounds[3] + clearReach + 1));
      const scissorClear = globalThis.__typoraDisableShadowScissorClear !== true
        && clearX1 > clearX0 && clearY1 > clearY0 && !gl.isEnabled(gl.SCISSOR_TEST);
      if (scissorClear) {
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(clearX0 * PS, PH - clearY1 * PS, (clearX1 - clearX0) * PS, (clearY1 - clearY0) * PS);
      }
      gpuWriteSerial += 1; gl.clear(gl.COLOR_BUFFER_BIT);
      if (scissorClear) gl.disable(gl.SCISSOR_TEST);
      fill(srect, [tint[0], tint[1], tint[2]], sradii, tint[3]);
      if (shadow.blur > 0) blurShadow(srect, shadow.blur / 2);
      // CSS 背景与边框：外阴影只画在**边框盒之外**，在内侧被边框盒裁掉。
      // 不裁的话，半透明背景会把暗阴影透上来（羊了个羊的面板背景是 92% 不透明渐变，
      // 面板内部实测被压暗 (5,6,4)）。
      gl.bindFramebuffer(gl.FRAMEBUFFER, targetA.framebuffer);
      gl.viewport(0, 0, PW, PH);
      gl.enable(gl.BLEND);
      // 按边框盒的覆盖率擦除，而不是二值清零：ZERO/ZERO 会把着色器算出的半像素
      // 覆盖整颗丢掉，外阴影的无模糊 spread 内沿就成了硬台阶（#28）。
      gl.blendFuncSeparate(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
      const savedEraseOpacity = currentOpacity;
      currentOpacity = 1; // 擦除只看几何覆盖率，不跟随元素自身的 alpha
      coveragePow = 4;
      fill(rect, [0, 0, 0], radii, 1);
      coveragePow = 1;
      currentOpacity = savedEraseOpacity;
      // blurShadow 留下的 scissor 只覆盖模糊的支撑集，擦除做完要关掉。
      if (shadow.blur > 0) gl.disable(gl.SCISSOR_TEST);

      // 把支撑集裁进一张小纹理：阴影只可能落在「spread 盒 + 模糊支撑」里。
      const reach = shadow.blur > 0 ? shadowReach(shadow.blur / 2) : 0;
      const bounds = screenBounds(srect);
      const rawX0 = Math.floor(bounds[0] - reach - 1);
      const rawY0 = Math.floor(bounds[1] - reach - 1);
      const rawX1 = Math.ceil(bounds[2] + reach + 1);
      const rawY1 = Math.ceil(bounds[3] + reach + 1);
      const x0 = Math.max(0, rawX0);
      const y0 = Math.max(0, rawY0);
      const x1 = Math.min(width, rawX1);
      const y1 = Math.min(height, rawY1);
      const unclipped = rawX0 >= 0 && rawY0 >= 0 && rawX1 <= width && rawY1 <= height;
      const rw = Math.max(1, x1 - x0);
      const rh = Math.max(1, y1 - y0);
      const texture = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, rw * PS, rh * PS, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      // copyTexSubImage2D 用 GL 的左下原点：屏幕 y0..y1 对应 GL 行 (height-y1)..(height-y0)。
      gl.bindFramebuffer(gl.FRAMEBUFFER, targetA.framebuffer);
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, x0 * PS, PH - y1 * PS, rw * PS, rh * PS);
      if (savedShadowTransform) currentTransform = savedShadowTransform;
      entry = { texture, region: shadowShift ? [shadowShift[0], shadowShift[1], rw, rh] : [x0, y0, rw, rh] };
      if (translationOnly && unclipped) {
        // 记录生成时的平移量；后续纯平移帧只做 GPU 纹理平移，不再走模糊链。
        entry.tx = m[4];
        entry.ty = m[5];
        storeShadowEntry(translateKey, entry);
      } else {
        storeShadowEntry(fullKey, entry);
      }
      drawRegion = entry.region;
    }
    bindDrawTarget();
    gl.enable(gl.BLEND);
    applyBlend();
    blitShadow(drawRegion, entry.texture, currentOpacity);
  };

  // ---- 静态 UI 图层 ----------------------------------------------------------------
  // 只有 <canvas>（3D 场景）在动时，canvas 之后的 UI 每帧仍要重画几十个盒子。
  // 把它们画进一张离屏纹理、之后每帧只贴一次，弱机（CPU 降频）才有 50fps 余量。
  // 组缓冲用「颜色预乘、alpha 独立累积」的混合，贴回时用预乘 over，数学上与直接绘制等价。
  const layerPools = [];
  let layerTarget = null;
  let layerBaseTarget = null;
  const beginLayer = (slot = 0) => {
    const layerProbe = globalThis.__typoraRunLayerProbe;
    const probeOn = !!(layerProbe && typeof layerProbe === "object");
    const probeStart = probeOn ? performance.now() : 0;
    // 先闭合上一项遗留的组并回到主目标，再记录 layerBaseTarget，避免把组目标当基线。
    flushGroups();
    const probeFlushed = probeOn ? performance.now() : 0;
    layerTarget = layerPools[slot] || (layerPools[slot] = makeGroupTarget());
    gl.bindFramebuffer(gl.FRAMEBUFFER, layerTarget.framebuffer);
    gl.viewport(0, 0, PW, PH);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.clearColor(0, 0, 0, 0);
    const probeClearStart = probeOn ? performance.now() : 0;
    gpuWriteSerial += 1;
    clipStencilEpoch += 1; gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    const probeCleared = probeOn ? performance.now() : 0;
    layerBaseTarget = drawTarget;
    drawTarget = layerTarget;
    lastClips = null;
    lastClipTarget = null;
    gl.enable(gl.BLEND);
    layerMode = true;
    applyBlend();
    if (probeOn) {
      const probeEnd = performance.now();
      layerProbe.beginCalls = (layerProbe.beginCalls || 0) + 1;
      layerProbe.beginMs = (layerProbe.beginMs || 0) + (probeEnd - probeStart);
      layerProbe.beginFlushMs = (layerProbe.beginFlushMs || 0) + (probeFlushed - probeStart);
      layerProbe.beginClearMs = (layerProbe.beginClearMs || 0) + (probeCleared - probeClearStart);
      layerProbe.beginSetupMs = (layerProbe.beginSetupMs || 0) + ((probeClearStart - probeFlushed) + (probeEnd - probeCleared));
      layerProbe.beginPixels = (layerProbe.beginPixels || 0) + PW * PH;
    }
  };
  // B5a：run 专用区域尺寸离屏层（默认关闭路径仍用 beginLayer(0)，互不影响池）。
  // 附件按 32 物理像素桶向上取整复用；页面 [x, y, w, h] 经负偏移 viewport 映射到目标局部区域。
  // 注：viewport 以页 y=ry+rh 为 FBO 底边对齐（GL 左下原点），captureLayer 从对应源偏移拷出同一区域。
  const runLayerPools = new Map(); // key "slot:WxH"（桶像素）-> target；上限 8 桶，LRU 淘汰即完整释放
  const RUN_LAYER_POOL_MAX = 8;
  const beginRunLayer = (region, slot = 0) => {
    const regionArr = Array.isArray(region) ? region : [0, 0, width, height];
    const [rx, ry, rw, rh] = regionArr;
    if (!(rw > 0 && rh > 0)) return beginLayer(slot);
    flushGroups();
    const needW = Math.max(1, Math.round(rw * PS));
    const needH = Math.max(1, Math.round(rh * PS));
    const allocW = Math.min(PW, Math.max(32, Math.ceil(needW / 32) * 32));
    const allocH = Math.min(PH, Math.max(32, Math.ceil(needH / 32) * 32));
    const poolKey = slot + ':' + allocW + 'x' + allocH;
    let target = runLayerPools.get(poolKey) || null;
    if (target) {
      // 命中桶：移到 Map 末尾作为最近使用，不重建附件。
      runLayerPools.delete(poolKey);
      runLayerPools.set(poolKey, target);
    } else {
      target = makeGroupTarget(allocW, allocH);
      runLayerPools.set(poolKey, target);
      const ap = globalThis.__typoraRunLayerAllocProbe;
      if (ap && typeof ap === "object") {
        ap.allocated = (ap.allocated || 0) + 1;
        ap.allocPixels = (ap.allocPixels || 0) + allocW * allocH;
        ap.allocBytes = (ap.allocBytes || 0) + allocW * allocH * 4;
      }
      while (runLayerPools.size > RUN_LAYER_POOL_MAX) {
        const oldestKey = runLayerPools.keys().next().value;
        const old = runLayerPools.get(oldestKey);
        runLayerPools.delete(oldestKey);
        disposeGroupTarget(old);
        if (ap && typeof ap === "object") ap.disposed = (ap.disposed || 0) + 1;
      }
    }
    target._layerShift = true;
    target._layerOriginX = Math.round(rx * PS);
    target._layerBottomLine = Math.round((ry + rh) * PS);
    target._layerVx = -target._layerOriginX;
    target._layerVy = target._layerBottomLine - PH;
    layerTarget = target;
    gl.bindFramebuffer(gl.FRAMEBUFFER, layerTarget.framebuffer);
    bindTargetViewport(layerTarget);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.clearColor(0, 0, 0, 0);
    gpuWriteSerial += 1;
    clipStencilEpoch += 1; gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    layerBaseTarget = drawTarget;
    drawTarget = layerTarget;
    lastClips = null;
    lastClipTarget = null;
    clipStencilReady = false;
    gl.enable(gl.BLEND);
    layerMode = true;
    applyBlend();
    return layerTarget;
  };
  const endLayer = () => {
    const layerProbe = globalThis.__typoraRunLayerProbe;
    const probeOn = !!(layerProbe && typeof layerProbe === "object");
    const probeStart = probeOn ? performance.now() : 0;
    layerMode = false;
    drawTarget = layerBaseTarget || mainTarget;
    bindDrawTarget();
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.SCISSOR_TEST);
    lastClips = null;
    lastClipTarget = null;
    gl.enable(gl.BLEND);
    applyBlend();
    const probeResolveStart = probeOn ? performance.now() : 0;
    // B5c：若自上次 resolveGroupTarget(layerTarget) 后无任何 draw/clear（如 buildRun 已在 captureLayer 里 resolve 并拷走像素），
    // 目标内容未变，跳过这次全屏 MSAA resolve，并保持与 resolveGroupTarget 尾部相同的 FRAMEBUFFER(null) 绑定。
    // 回退开关 __typoraDisableEndLayerResolveDedup=true 恢复原行为。所有组/FBO/混合/stencil 恢复职责保持不变。
    let endResolveSkipped = false;
    if (layerTarget) {
      if (layerTarget.msaa && globalThis.__typoraDisableEndLayerResolveDedup !== true && resolvedSerials.get(layerTarget) === gpuWriteSerial) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        endResolveSkipped = true;
      } else {
        resolveGroupTarget(layerTarget);
      }
    }
    if (probeOn) {
      const probeEnd = performance.now();
      layerProbe.endCalls = (layerProbe.endCalls || 0) + 1;
      layerProbe.endMs = (layerProbe.endMs || 0) + (probeEnd - probeStart);
      layerProbe.endResolveMs = (layerProbe.endResolveMs || 0) + (probeEnd - probeResolveStart);
      if (endResolveSkipped) layerProbe.endResolveSkipped = (layerProbe.endResolveSkipped || 0) + 1;
    }
    return layerTarget ? layerTarget.texture : null;
  };
  // 把当前图层里的一个屏幕矩形拷成独立小纹理：段与段之间只差几十像素，
  // 存整屏 RGBA 太浪费（1440×900 一张 5MB，11 段就 57MB）。
  const captureLayer = (region, reuse) => {
    const layerProbe = globalThis.__typoraRunLayerProbe;
    const probeOn = !!(layerProbe && typeof layerProbe === "object");
    const probeStart = probeOn ? performance.now() : 0;
    if (!layerTarget) return null;
    // 捕获前先把组栈/ownGroup 冲刷进图层：段尾若还有开着的 opacity/mask 组，
    // 内容还留在组 FBO 里，直接拷图层会把段尾元素吞掉（mask 最后一行整行消失）。
    flushGroups();
    const probeFlushed = probeOn ? performance.now() : 0;
    gl.bindFramebuffer(gl.FRAMEBUFFER, layerTarget.framebuffer);
    const [x, y, w, h] = region;
    if (!(w > 0 && h > 0)) return null;
    let texture = reuse || null;
    const probeCreateStart = probeOn ? performance.now() : 0;
    if (!texture || texture.__w !== Math.round(w * PS) || texture.__h !== Math.round(h * PS)) {
      if (texture) gl.deleteTexture(texture);
      texture = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, Math.round(w * PS), Math.round(h * PS), 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      // 1:1 挪纹理：NEAREST 才不会引入一次额外滤波。
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      texture.__w = Math.round(w * PS);
      texture.__h = Math.round(h * PS);
      if (probeOn) layerProbe.captureTextureCreates = (layerProbe.captureTextureCreates || 0) + 1;
    }
    const probeCreateEnd = probeOn ? performance.now() : 0;
    gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // 多采样 FBO 不能直接 copyTexSubImage：先 resolve 到单采样落点再拷。
    const probeResolveStart = probeOn ? performance.now() : 0;
    resolveGroupTarget(layerTarget);
    const probeResolved = probeOn ? performance.now() : 0;
    gl.bindFramebuffer(gl.FRAMEBUFFER, layerTarget.resolveFramebuffer || layerTarget.framebuffer);
    // copyTexSubImage2D 用左下原点：屏幕 y 对应 GL 行 (height - y - h)；区域尺寸层映射在目标底部偏移 0。
    if (layerTarget._layerShift) {
      const srcX = Math.round(x * PS) - (layerTarget._layerOriginX || 0);
      const srcY = (layerTarget._layerBottomLine || PH) - Math.round((y + h) * PS);
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, srcX, srcY, Math.round(w * PS), Math.round(h * PS));
    } else {
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, Math.round(x * PS), Math.round(PH - (y + h) * PS), Math.round(w * PS), Math.round(h * PS));
    }
    const probeCopied = probeOn ? performance.now() : 0;
    gl.bindFramebuffer(gl.FRAMEBUFFER, drawTarget.framebuffer);
    if (probeOn) {
      const probeEnd = performance.now();
      layerProbe.captureCalls = (layerProbe.captureCalls || 0) + 1;
      layerProbe.captureMs = (layerProbe.captureMs || 0) + (probeEnd - probeStart);
      layerProbe.captureFlushMs = (layerProbe.captureFlushMs || 0) + (probeFlushed - probeStart);
      layerProbe.captureTextureMs = (layerProbe.captureTextureMs || 0) + (probeCreateEnd - probeCreateStart);
      layerProbe.captureResolveMs = (layerProbe.captureResolveMs || 0) + (probeResolved - probeResolveStart);
      layerProbe.captureCopyMs = (layerProbe.captureCopyMs || 0) + (probeCopied - probeResolved);
      layerProbe.captureRegionPixels = (layerProbe.captureRegionPixels || 0) + w * h;
      layerProbe.captureFullPixels = (layerProbe.captureFullPixels || 0) + (layerTarget._layerShift ? (layerTarget._tw || PW) * (layerTarget._th || PH) : PW * PH);
    }
    return texture;
  };

  const drawLayer = (texture, region) => {
    if (!texture) return;
    // 缓存段命中的帧前面可能紧跟一个带 opacity/mask 的 live 项（组仍开着）：
    // 先合回主目标，段纹理才能贴到屏幕而不是贴进组 FBO。
    flushGroups();
    clipStencilReady = false;
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.SCISSOR_TEST);
    bindDrawTarget();
    gl.enable(gl.BLEND);
    // 图层是预乘色：源因子 ONE，不能再乘一次 alpha。
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    blitShadow(region || [0, 0, width, height], texture, 1);
    applyBlend();
  };

  // 圆角裁剪：stencil 里逐层 INCR，绘制时只放行 stencil == 层数 的像素。
  const setScissor = (rect) => {
    if (!rect) { gl.disable(gl.SCISSOR_TEST); return; }
    const m = currentTransform.matrix;
    const o = currentTransform.origin;
    const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, v]) => {
      const px = rect[0] + u * rect[2];
      const py = rect[1] + v * rect[3];
      const qx = px - o[0];
      const qy = py - o[1];
      return [o[0] + m[0] * qx + m[2] * qy + m[4], o[1] + m[1] * qx + m[3] * qy + m[5]];
    });
    const minX = Math.min(...corners.map((point) => point[0]));
    const maxX = Math.max(...corners.map((point) => point[0]));
    const minY = Math.min(...corners.map((point) => point[1]));
    const maxY = Math.max(...corners.map((point) => point[1]));
    gl.enable(gl.SCISSOR_TEST);
    // WebGL 的 scissor 原点在左下：先裁到画布，再翻转 y。
    const x0 = Math.max(0, Math.floor(minX));
    const y0 = Math.max(0, Math.floor(minY));
    const x1 = Math.min(width, Math.ceil(maxX));
    const y1 = Math.min(height, Math.ceil(maxY));
    if (drawTarget && drawTarget._layerShift) {
      const s = shiftedScissorBox(drawTarget, x0, y0, x1, y1);
      gl.scissor(s[0], s[1], s[2], s[3]);
    } else {
      gl.scissor(x0 * PS, PH - y1 * PS, Math.max(0, x1 - x0) * PS, Math.max(0, y1 - y0) * PS);
    }
  };

  // 记住最近一次调用方设的裁剪链：draw() 里可能因为 opacity 组切换 FBO，
  // 新目标的 stencil 是空的，需要用同一份裁剪链重放一次。
  let lastClips = null;
  // 当前 draw() 正在绘制的元素样式：自身 clip-path 由效果 shader 统一应用，
  // 避免在自身文字趟的 stencil 里重复乘一次覆盖率。
  let activeDrawStyle = null;
  let lastClipTarget = null;
  // 仅当 drawTarget 的 stencil 里确实装着 lastClips 且 STENCIL_TEST 已开启时为 true；
  // 清 stencil、切目标、合成组关闭 STENCIL_TEST 时置回 false。
  let clipStencilReady = false;
  // B5c：stencil 内容/绑定破坏代次。在全部 5 处 COLOR+STENCIL clear、setClip 自身 STENCIL clear 与 present() 处递增；
  // 普通绘制全程 stencilOp(KEEP,KEEP,KEEP)（本文件仅 setClip 内修改 stencilOp/stencilFunc），不写 stencil。
  let clipStencilEpoch = 0;
  let lastClipStencilEpoch = -1;
  let lastStencilShapesSnapshot = null;
  const numListEq = (a, b) => {
    if (a == null || b == null) return a === b;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
    return true;
  };
  const snapshotStencilShapes = (shapes) => shapes.map((shape) => ({
    rect: shape && shape.rect ? Array.from(shape.rect) : null,
    radii: shape && shape.radii ? shape.radii.map((r) => (Array.isArray(r) ? [r[0], r[1]] : r)) : null,
    world: shape && shape.world ? Array.from(shape.world) : null,
  }));
  const matchStencilShapesSnapshot = (shapes, snap) => {
    if (!snap || !shapes || shapes.length !== snap.length) return false;
    for (let i = 0; i < shapes.length; i += 1) {
      const shape = shapes[i];
      const snapShape = snap[i];
      if (!shape || !snapShape) { if (shape !== snapShape) return false; continue; }
      if (!numListEq(shape.rect, snapShape.rect) || !numListEq(shape.world, snapShape.world)) return false;
      const ra = shape.radii;
      const rb = snapShape.radii;
      if (ra == null || rb == null) { if (ra !== rb) return false; continue; }
      if (ra.length !== rb.length) return false;
      for (let r = 0; r < ra.length; r += 1) {
        const xa = ra[r], xb = rb[r];
        if (Array.isArray(xa) || Array.isArray(xb)) { if (!numListEq(xa, xb)) return false; }
        else if (xa !== xb) return false;
      }
    }
    return true;
  };
  const setClip = (clips) => {
    const probe = globalThis.__typoraSetClipProbe;
    const probeOn = !!(probe && typeof probe === "object");
    if (probeOn) probe.calls = (probe.calls || 0) + 1;
    const nonEmpty = !!(clips && clips.length);
    // B5c 快路径判据（全部满足才跳过 clearStencil 与模板重画）：
    // 1) 回退开关 __typoraDisableSetClipFastpath 未开；2) 非空 clips；3) clipStencilReady；
    // 4) 同一 clips 数组引用且同一 drawTarget；5) clipStencilEpoch 与上次画 stencil 时一致；
    // 6) 当前 activeDrawStyle 下展开的 shapes 数值与快照完全一致（覆盖原地改 rect/world、activeDrawStyle 变化）。
    if (nonEmpty
      && globalThis.__typoraDisableSetClipFastpath !== true
      && clipStencilReady
      && lastClips === clips
      && lastClipTarget === drawTarget
      && clipStencilEpoch === lastClipStencilEpoch) {
      const shapesNow = clipStencilShapes(clips, activeDrawStyle);
      if (matchStencilShapesSnapshot(shapesNow, lastStencilShapesSnapshot)) {
        // 不画任何图元、不清 stencil；仅把 GL 状态置成与全量 setClip 收尾完全一致。
        gl.enable(gl.STENCIL_TEST);
        gl.stencilFunc(gl.EQUAL, shapesNow.length, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
        gl.colorMask(true, true, true, true);
        gl.enable(gl.BLEND);
        if (probeOn) probe.hits = (probe.hits || 0) + 1;
        return;
      }
    }
    lastClips = nonEmpty ? clips : null;
    lastClipTarget = drawTarget;
    if (!nonEmpty) {
      clipStencilReady = false;
      lastClipStencilEpoch = -1;
      lastStencilShapesSnapshot = null;
      if (probeOn) probe.emptyClips = (probe.emptyClips || 0) + 1;
      gl.disable(gl.STENCIL_TEST);
      return;
    }
    const savedTransform = currentTransform;
    currentTransform = IDENTITY_TRANSFORM;
    gpuWriteSerial += 1;
    clipStencilEpoch += 1;
    gl.enable(gl.STENCIL_TEST);
    gl.clearStencil(0);
    gl.clear(gl.STENCIL_BUFFER_BIT);
    gl.colorMask(false, false, false, false);
    gl.disable(gl.BLEND);
    const shapes = clipStencilShapes(clips, activeDrawStyle);
    for (let index = 0; index < shapes.length; index += 1) {
      gl.stencilFunc(gl.EQUAL, index, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
      const shape = shapes[index];
      currentTransform = shape.world ? { matrix: shape.world, origin: [0, 0] } : IDENTITY_TRANSFORM;
      fill(shape.rect, [1, 1, 1], shape.radii, 1);
    }
    gl.colorMask(true, true, true, true);
    gl.enable(gl.BLEND);
    gl.stencilFunc(gl.EQUAL, shapes.length, 0xff);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    currentTransform = savedTransform;
    clipStencilReady = true;
    lastClipStencilEpoch = clipStencilEpoch;
    lastStencilShapesSnapshot = snapshotStencilShapes(shapes);
    if (probeOn) {
      probe.misses = (probe.misses || 0) + 1;
      probe.clearStencil = (probe.clearStencil || 0) + 1;
      probe.templateShapesDrawn = (probe.templateShapesDrawn || 0) + shapes.length;
    }
  };

  // background-image: url(...) 的纹理。图片必须由调用方预解码（渲染是同步的），
  // 这里只按 url 查表；查不到就当作这一层没画。
  let backgroundImages = new Map();
  const setBackgroundImages = (images) => { backgroundImages = images || new Map(); };
  // B5a（只读）：段缓存稳定性开关用来判断某背景图纹理解码/替换是否改变，默认关闭路径不调用。
  const backgroundTextureToken = (url) => {
    const entry = backgroundImages && backgroundImages.get(url);
    if (!entry) return "";
    const nat = entry.natural || [];
    return (entry.texture ? "T" : "0") + ":" + (nat[0] || 0) + "x" + (nat[1] || 0);
  };

  /** background-size 的单个轴：auto 用源图尺寸，百分比按定位区域。 */
  const sizeAxisFor = (token, area, auto) => {
    const text = String(token == null ? "auto" : token).trim().toLowerCase();
    if (!text || text === "auto") return auto;
    const number = Number.parseFloat(text);
    if (!Number.isFinite(number)) return auto;
    return text.endsWith("%") ? (area * number) / 100 : number;
  };

  /** background-position 的单个轴：百分比按 (区域 - 尺寸) 的 CSS 规则。 */
  const positionAxisFor = (token, area, size) => {
    const text = String(token == null ? "" : token).trim().toLowerCase();
    if (!text) return 0;
    if (text === "left" || text === "top") return 0;
    if (text === "center") return (area - size) / 2;
    if (text === "right" || text === "bottom") return area - size;
    const number = Number.parseFloat(text);
    if (!Number.isFinite(number)) return 0;
    return text.endsWith("%") ? ((area - size) * number) / 100 : number;
  };

  /** 一个图片背景层：cover/contain/auto + position + repeat，按圆角裁剪。 */
  const drawImageLayer = (rect, radii, style, url, size, position, repeat, styleEntry = undefined) => {
    const entry = backgroundImages.get(url);
    if (!entry) return false;
    const originRect = backgroundBox(rect, style, "backgroundOrigin", styleEntry);
    const [naturalW, naturalH] = entry.natural;
    const keyword = String(size || "auto").trim().toLowerCase();
    let tileW = naturalW;
    let tileH = naturalH;
    if (keyword === "cover" || keyword === "contain") {
      const scale = keyword === "cover"
        ? Math.max(originRect[2] / naturalW, originRect[3] / naturalH)
        : Math.min(originRect[2] / naturalW, originRect[3] / naturalH);
      tileW = naturalW * scale;
      tileH = naturalH * scale;
    } else if (keyword !== "auto") {
      const parts = keyword.split(/\s+/);
      tileW = sizeAxisFor(parts[0], originRect[2], naturalW);
      tileH = parts[1] == null ? tileW * (naturalH / naturalW) : sizeAxisFor(parts[1], originRect[3], naturalH);
    }
    if (!(tileW > 0) || !(tileH > 0)) return false;
    const positionParts = String(position || "0% 0%").trim().split(/\s+/);
    const offsets = [
      positionAxisFor(positionParts[0], originRect[2], tileW),
      positionAxisFor(positionParts[1] != null ? positionParts[1] : "center", originRect[3], tileH)
    ];
    const repeatText = String(repeat || "repeat").trim().toLowerCase();
    const tiles = [];
    if (repeatText === "no-repeat") {
      // cover/contain 把图片放大到定位区之外再居中裁切；Chrome 的 drawImageRect 会把
      // 采样钳在裁出来的 source rect 内。只给整张图做边界钳位时，边缘像素仍会双线性
      // 混进被裁掉的那条色带（cover 的 40x40 图放大 5 倍后，上下各裁 40px）。
      // 用定位区与 tile 的交集算 source rect，让第一行/最后一行只取裁切内的纹素。
      const tileX = originRect[0] + offsets[0];
      const tileY = originRect[1] + offsets[1];
      const sx0 = Math.max(0, ((originRect[0] - tileX) / tileW) * naturalW);
      const sy0 = Math.max(0, ((originRect[1] - tileY) / tileH) * naturalH);
      const sx1 = Math.min(naturalW, ((originRect[0] + originRect[2] - tileX) / tileW) * naturalW);
      const sy1 = Math.min(naturalH, ((originRect[1] + originRect[3] - tileY) / tileH) * naturalH);
      if (sx1 > sx0 && sy1 > sy0) tiles.push({ offset: offsets, crop: [sx0, sy0, sx1, sy1] });
      else tiles.push({ offset: offsets, crop: null });
    } else {
      const along = repeatText !== "repeat-y";
      const across = repeatText !== "repeat-x";
      const startX = along ? offsets[0] - Math.ceil(offsets[0] / tileW) * tileW : offsets[0];
      const startY = across ? offsets[1] - Math.ceil(offsets[1] / tileH) * tileH : offsets[1];
      for (let y = startY; y < originRect[3]; y += tileH) {
        if (y + tileH <= 0) continue;
        for (let x = startX; x < originRect[2]; x += tileW) {
          if (x + tileW <= 0) continue;
          tiles.push([x, y]);
          if (!along) break;
        }
        if (!across) break;
      }
    }
    const clipStyle = { borderRadius: style.borderRadius };
    // 纹理四边形按 currentTransform 画（祖先的 translate/rotate/scale 已经合成进来），
    // stencil 蒙版必须用同一个矩阵，否则像卡槽这样被 translateX(-50%) 移过的元素，
    // 蒙版留在布局盒位置、纹理画在视觉位置，图片层会被整个裁掉。
    setClip([{ rect, style: clipStyle, world: currentTransform.matrix }]);
    for (const tile of tiles) {
      const [x, y] = Array.isArray(tile) ? tile : tile.offset;
      const crop = Array.isArray(tile) ? null : tile.crop;
      fillTexture(
        [originRect[0] + x, originRect[1] + y, tileW, tileH],
        entry.texture,
        [0, 0, 1, 1],
        { natural: [naturalW, naturalH], clampRect: crop || undefined }
      );
    }
    setClip(null);
    return true;
  };

  // 渐变解析只依赖背景原文和背景盒尺寸；稳态每帧重画同一卡片时直接复用解析结果。
  // 上限 256 条，避免长页面/多动画产生无界缓存。
  const gradientSpecCache = new Map();
  const cachedGradientSpec = (image, w, h) => {
    if (globalThis.__typoraDisableGradientSpecCache === true) return parseGradients(image, [0, 0, w, h])[0];
    const key = w + "x" + h + "|" + image;
    const probe = globalThis.__typoraGradientCacheProbe;
    if (gradientSpecCache.has(key)) {
      if (probe && typeof probe === 'object') probe.hits = (probe.hits || 0) + 1;
      return gradientSpecCache.get(key);
    }
    if (probe && typeof probe === 'object') probe.misses = (probe.misses || 0) + 1;
    const spec = parseGradients(image, [0, 0, w, h])[0] || null;
    if (gradientSpecCache.size >= 256) gradientSpecCache.delete(gradientSpecCache.keys().next().value);
    gradientSpecCache.set(key, spec);
    return spec;
  };

  const drawBackgroundsRaw = (rect, radii, style, force) => {
    // background-clip:text 需要字形遮罩（T2）；现在画整盒会把标题变成一条渐变块。
    if (!force && String(style.backgroundClip || "").includes("text")) return false;
    const images = splitTopLevel(style.backgroundImage || "");
    if (!images.length) return false;
    const sizes = splitTopLevel(style.backgroundSize || "auto");
    const positions = splitTopLevel(style.backgroundPosition || "0% 0%");
    const repeats = splitTopLevel(style.backgroundRepeat || "repeat");
    let painted = false;
    for (let index = images.length - 1; index >= 0; index -= 1) {
      const image = images[index];
      if (!image || image === "none") continue;
      const size = sizes[index] || "auto";
      const position = positions[index] || "0% 0%";
      const repeat = repeats[index] || "repeat";
      // 图片层：编译器与运行时都能给出 url(...)，渐变解析器认不出它。
      // 三种写法分开处理：data URL 里常嵌另一种引号（svg 的 xmlns='…'）。
      const urlMatch = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]+))\s*\)/.exec(image);
      if (urlMatch) {
        const url = urlMatch[1] != null ? urlMatch[1] : (urlMatch[2] != null ? urlMatch[2] : urlMatch[3]);
        if (drawImageLayer(rect, radii, style, String(url || "").trim(), size, position, repeat)) painted = true;
        continue;
      }
      if (size === "auto" && position === "0% 0%" && repeat === "repeat") {
        // 默认铺满时渐变线仍属于 background-origin（padding box）：长度与相位都要按它算。
        // 绘制区域是 background-clip（border box），把中心差作为 u_tOrigin 传给着色器。
        const originRect = backgroundBoxRaw(rect, style, "backgroundOrigin");
        const spec = cachedGradientSpec(image, originRect[2], originRect[3]);
        if (spec) {
          const offset = [
            (originRect[0] + originRect[2] * 0.5) - (rect[0] + rect[2] * 0.5),
            (originRect[1] + originRect[3] * 0.5) - (rect[1] + rect[3] * 0.5)
          ];
          fillGradient(rect, radii, spec, offset);
          painted = true;
        }
        continue;
      }
      const originRect = backgroundBoxRaw(rect, style, "backgroundOrigin");
      const [tileW, tileH] = backgroundSize(size, originRect);
      const spec = cachedGradientSpec(image, tileW, tileH);
      if (!spec) continue;
      const tiles = backgroundTiles(originRect, size, position, repeat);
      setScissor(rect);
      for (const tile of tiles) {
        const same = tile[0] === rect[0] && tile[1] === rect[1] && tile[2] === rect[2] && tile[3] === rect[3];
        fillGradient(tile, same ? radii : ZERO_RADII, spec);
      }
      setScissor(null);
      painted = true;
    }
    return painted;
  };


  const drawBackgrounds = (rect, radii, style, force, entry = undefined) => {
    if (globalThis.__typoraDisableDrawStyleCache === true) return drawBackgroundsRaw(rect, radii, style, force);
    const data = backgroundDataForStyle(style, entry);
    if (!data) return drawBackgroundsRaw(rect, radii, style, force);
    if (!force && data.clipText) return false;
    const layers = data.layers;
    if (!layers.length) return false;
    let painted = false;
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      const layer = layers[index];
      const image = layer.image;
      if (!image || image === "none") continue;
      const size = layer.size;
      const position = layer.position;
      const repeat = layer.repeat;
      const urlMatch = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]+))\s*\)/.exec(image);
      if (urlMatch) {
        const url = urlMatch[1] != null ? urlMatch[1] : (urlMatch[2] != null ? urlMatch[2] : urlMatch[3]);
        if (drawImageLayer(rect, radii, style, String(url || "").trim(), size, position, repeat, entry)) painted = true;
        continue;
      }
      if (size === "auto" && position === "0% 0%" && repeat === "repeat") {
        const originRect = backgroundBoxFromData(rect, data, "backgroundOrigin");
        const spec = cachedGradientSpec(image, originRect[2], originRect[3]);
        if (spec) {
          const offset = [
            (originRect[0] + originRect[2] * 0.5) - (rect[0] + rect[2] * 0.5),
            (originRect[1] + originRect[3] * 0.5) - (rect[1] + rect[3] * 0.5)
          ];
          fillGradient(rect, radii, spec, offset);
          painted = true;
        }
        continue;
      }
      const originRect = backgroundBoxFromData(rect, data, "backgroundOrigin");
      const [tileW, tileH] = backgroundSize(size, originRect);
      const spec = cachedGradientSpec(image, tileW, tileH);
      if (!spec) continue;
      const tiles = backgroundTiles(originRect, size, position, repeat);
      setScissor(rect);
      for (const tile of tiles) {
        const same = tile[0] === rect[0] && tile[1] === rect[1] && tile[2] === rect[2] && tile[3] === rect[3];
        fillGradient(tile, same ? radii : ZERO_RADII, spec);
      }
      setScissor(null);
      painted = true;
    }
    return painted;
  };

  // range 的轨道/滑块没有独立节点：在 input 外盒的当前变换/组/裁剪里按各自
  // 伪元素样式画成普通盒（背景、圆角、边框、外阴影），再由 draw() 控制先轨道后滑块。
  const paintRangePart = (part) => {
    if (!part || !part.rect || !part.style) return false;
    const pr = part.rect;
    if (!(pr[2] > 0) || !(pr[3] > 0)) return false;
    const pstyle = part.style;
    const pEntry = globalThis.__typoraDisableDrawStyleCache === true ? null : styleEntryOf(pstyle);
    const prRadii = radiusOf(pstyle, pr, pEntry);
    const pShadows = shadowsForStyle(pstyle, pEntry);
    for (let index = pShadows.length - 1; index >= 0; index -= 1) {
      if (!pShadows[index].inset) drawShadow(pr, prRadii, pShadows[index]);
    }
    let paintedPart = false;
    const pTint = tintForStyle(pstyle, pEntry);
    if (pTint[3] > 0) {
      fill(pr, [pTint[0], pTint[1], pTint[2]], prRadii, pTint[3]);
      paintedPart = true;
    }
    if (drawBackgrounds(pr, prRadii, pstyle, undefined, pEntry)) paintedPart = true;
    border(pr, pstyle, pEntry);
    return paintedPart;
  };

  return {
    clear(color) {
      // 新帧从干净的主缓冲开始；上一帧若有未闭合的组，present() 已经合掉了。
      groups.length = 0;
      ownGroups.clear();
      ownGroupOrder.length = 0;
      drawTarget = mainTarget;
      lastClips = null;
      lastClipTarget = null;
      clipStencilReady = false;
      gl.bindFramebuffer(gl.FRAMEBUFFER, mainTarget.framebuffer);
      gl.viewport(0, 0, PW, PH);
      // 基线状态重置：直绘共用上下文时 three 帧末可能留下 colorMask 关闭 /
      // scissor 开启等状态，不重置会让整帧绘制被掩膜丢弃（FBO 全透明）。
      gl.colorMask(true, true, true, true);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(true);
      // three 帧末常留 CULL_FACE 开启：2D 矩形按其绕序会被整批剔除（直绘实测 FBO 全透明）。
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.STENCIL_TEST);
      gl.clearColor(color[0], color[1], color[2], directPresent ? (color[3] ?? 1) : 1);
      gpuWriteSerial += 1;
    clipStencilEpoch += 1; gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
      gl.enable(gl.BLEND);
      applyBlend();
    },
    fill,
    border,
    /**
     * 帧末把 sceneTarget 贴到默认帧缓冲。不贴就是一片黑：所有绘制都进了离屏 FBO。
     * 不透明度在这里不参与——FBO 里每像素 alpha 已是 1（clear 用不透明色）。
     */
    present() {
      // backdrop 同帧缓存到此失效（下一帧的快照/模糊重新计算）
      backdropGen += 1;
      // B5c：present 改变绑定与裁剪状态，下一帧 clear 前若调 setClip 不得按旧 stencil 快路径跳过。
      clipStencilEpoch += 1;
      // 帧末还没闭合的 opacity 组在这里一次性合回主缓冲。
      flushGroups();
      // 主缓冲与默认帧缓冲采样数相同，直接 blit：省掉「解析到纹理 + 全屏四边形」这一遍
      // 整帧 pass（headless/hardware 实测每帧约 20ms）。backdrop 快照仍走 resolveScene()。
      gl.disable(gl.BLEND);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.SCISSOR_TEST);
      gl.colorMask(true, true, true, true);
      // 判定出图用 alpha:false 的画布，默认帧缓冲格式与 RGBA8 渲染缓冲不兼容，
      // blit 会 INVALID_OPERATION（整幅黑）；那条路径保留「解析到纹理 + 贴四边形」。
      const directBlit = !directPresent && mainTarget !== sceneTarget && gl.getContextAttributes()?.alpha !== false;
      // 合成四边形要画到**默认帧缓冲**。GL2 里 resolveScene() 会把绑定切到 null，
      // GL1 没有 resolve 这一步，不显式绑定就会把四边形画回 sceneTarget（屏幕全黑）。
      if (!directBlit) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (directPresent) {
          // 直绘合成：默认帧缓冲里已有游戏画面，UI 以预乘混合叠加；
          // 视口须覆盖实际 backing store（three 按设备像素比设置画布尺寸，与逻辑宽高不同）。
          gl.viewport(0, 0, gl.drawingBufferWidth || width, gl.drawingBufferHeight || height);
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.disable(gl.DEPTH_TEST);
        } else {
          gl.viewport(0, 0, PW, PH);
        }
      }
      if (!directBlit) {
        // 单采样纹理不能 blit 到多重采样默认帧缓冲，仍贴全屏四边形。
        if (mainTarget !== sceneTarget) resolveScene();
        gl.useProgram(compositeProgram);
        gl.bindBuffer(gl.ARRAY_BUFFER, fullscreen);
        gl.enableVertexAttribArray(compositePos);
        gl.vertexAttribPointer(compositePos, 2, gl.FLOAT, false, 0, 0);
        gl.activeTexture(gl.TEXTURE0 + TEX_BASE);
        gl.bindTexture(gl.TEXTURE_2D, sceneTarget.texture);
        gl.uniform1i(compositeTex, TEX_BASE);
        gpuWriteSerial += 1; gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.disableVertexAttribArray(compositePos);
      } else {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, mainTarget.framebuffer);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
        gl.blitFramebuffer(0, 0, PW, PH, 0, 0, PW, PH, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, PW, PH);
      gl.enable(gl.BLEND);
      applyBlend();
    },
    setClip,
    backdropBlur,
    beginLayer,
    beginRunLayer,
    runLayerPoolInfo() {
      return [...runLayerPools.entries()]
        .map(([key, t]) => ({ key, tw: t._tw || PW, th: t._th || PH, msaa: !!t.msaa }))
        .sort((a, b) => (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0)));
    },
    backgroundTextureToken,
    endLayer,
    drawLayer,
    captureLayer,
    gpuBegin,
    gpuEnd,
    get gpuMs() { return lastGpuMs; },
    get backdropMs() { return backdropTotalMs; },
    texBase: TEX_BASE,
    setDirectPresent(value) { directPresent = !!value; },
    deleteTexture(texture) { if (texture) gl.deleteTexture(texture); },
    /** 同进程切换拆除：删掉本上下文记账的全部 GL 对象并还原方法，返回删除计数。 */
    dispose() { return disposeGlObjects(gl); },
    updateTexture,
    updateTextureRegion,
    setBackgroundImages,
    createTexture,
    // options.skipBox / skipText：分阶段绘制用（块背景一遍、行内层含文字一遍）。
    draw(rect, style, bitmap, content, transform, glyphs, options = {}) {
      const skipBox = options.skipBox === true;
      if (!rect || rect[2] <= 0 || rect[3] <= 0) return false;
      const savedActiveStyle = activeDrawStyle;
      activeDrawStyle = style;
      const styleEntry = globalThis.__typoraDisableDrawStyleCache === true ? null : styleEntryOf(style);
      const effect = effectForStyle(style, rect, styleEntry);
      const savedLayerMode = layerMode;
      // 每次元素绘制都会改变后续 backdrop 可采样的画面（背景、组合成、前一个玻璃层），
      // 帧内快照/模糊缓存必须按绘制推进失效；否则后续 backdrop 会采到首块之前的旧帧。
      backdropGen += 1;
      // backdrop-filter 半径：由 draw 在组链同步之后、背景之前绘制（CSS 合成顺序），
      // 模糊结果因此受元素自身/祖先 opacity 组与裁剪链约束。
      // 回退开关：__typoraDisableBackdropGroupOrder=true 恢复旧路径（组外、同步前先贴）。
      const backdropOption = Number(options.backdrop);
      const backdropRadius = Number.isFinite(backdropOption) && backdropOption > 0 ? backdropOption : 0;
      const legacyBackdrop = globalThis.__typoraDisableBackdropGroupOrder === true;
      const savedTransform = currentTransform;
      const savedOpacity = currentOpacity;
      currentTransform = transform && transform.matrix ? transform : IDENTITY_TRANSFORM;
      if (legacyBackdrop && backdropRadius > 0) backdropBlur(rect, backdropRadius, style);
      // ancestorOpacity 是**整组**：切到组 FBO 后组内图元不再乘 alpha，
      // 组的 alpha 在 compositeGroup 里一次性乘（自身 opacity 也一样，#65）。
      const ancestor = clampOpacity(options.ancestorOpacity === undefined ? 1 : options.ancestorOpacity);
      // 切组前先记下目标：组切换会清新 FBO 的模板，裁剪链必须重放进去（#104）。
      // 旧代码在 syncGroups 后捕获，切换已发生、比较恒等，重放永远不执行，
      // 组内第一个元素的盒在空模板上被 EQUAL 测试全灭（菜单第二关缺框）。
      const targetBeforeSync = drawTarget;
      // 场景路径给整条组链（opacity 级别 + mask 级别，按节点身份）；判定出图仍走旧 ancestorOpacity 口径。
      if (options.groupChain !== undefined) syncChain(options.groupChain);
      else syncGroups(ancestor);
      // 别人的绘制不能落进这个元素的组：组只在自己的文字趟 / 单趟结束时合回，
      // 或帧末由 present() 兜底。这样盒阶段与文字阶段共享同一个组，只乘一次 alpha。
      const baseTarget = drawTarget;
      const own = options.skipOwnOpacity ? 1 : clampOpacity(style.opacity);
      const ownKey = own < 1
        ? `${Math.round(rect[0] * 100)},${Math.round(rect[1] * 100)},${Math.round(rect[2] * 100)},${Math.round(rect[3] * 100)}|${own}`
        : null;
      let ownGroup = ownKey ? ownGroups.get(ownKey) : null;
      if (ownKey && !ownGroup) {
        const index = ownGroupOrder.length;
        const target = ownGroupPool[index] || (ownGroupPool[index] = makeGroupTarget());
        // 组纹理仍是全屏（UV 映射不变），但只清/只贴元素附近：每个半透明元素都做
        // 一遍全屏 clear+blend 是稳态 20ms/帧的来源。变换元素退化为全屏避免裁掉内容。
        const m = currentTransform.matrix;
        const axisAligned = m[1] === 0 && m[2] === 0 && m[0] === 1 && m[3] === 1;
        const margin = 48; // 容纳 spread / 模糊阴影与字形出挑
        const region = axisAligned ? [
          Math.max(0, Math.floor(rect[0] - margin)), Math.max(0, Math.floor(rect[1] - margin)),
          Math.min(width, Math.ceil(rect[0] + rect[2] + margin)), Math.min(height, Math.ceil(rect[1] + rect[3] + margin))
        ] : null;
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
        gl.viewport(0, 0, PW, PH);
        gl.clearColor(0, 0, 0, 0);
        if (region) {
          gl.enable(gl.SCISSOR_TEST);
          gl.scissor(region[0] * PS, PH - region[3] * PS, (region[2] - region[0]) * PS, (region[3] - region[1]) * PS);
        }
        gpuWriteSerial += 1;
    clipStencilEpoch += 1; gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        clipStencilReady = false;
        if (region) gl.disable(gl.SCISSOR_TEST);
        ownGroup = { key: ownKey, target, baseTarget, absolute: ancestor * own, baseAbsolute: ancestor, region };
        ownGroups.set(ownKey, ownGroup);
        ownGroupOrder.push(ownGroup);
      }
      if (ownGroup) drawTarget = ownGroup.target;
      else drawTarget = baseTarget;
      bindDrawTarget();
      currentOpacity = 1;
      if (drawTarget !== targetBeforeSync && lastClips && (lastClipTarget !== drawTarget || !clipStencilReady)) setClip(lastClips);
      let effectFramebuffer = null;
      let effectDest = null;
      if (effect) {
        effectDest = drawTarget;
        effectFramebuffer = ensureEffectTarget();
        gl.bindFramebuffer(gl.FRAMEBUFFER, effectFramebuffer.framebuffer);
        gl.viewport(0, 0, PW, PH);
        gl.disable(gl.SCISSOR_TEST);
        gl.disable(gl.STENCIL_TEST);
        gl.clearColor(0, 0, 0, 0);
        gpuWriteSerial += 1;
    clipStencilEpoch += 1; gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        drawTarget = effectFramebuffer;
        bindDrawTarget();
        clipStencilReady = false;
        if (lastClips) setClip(lastClips);
        layerMode = true;
        applyBlend();
      }
      let painted = false;
      if (!legacyBackdrop && backdropRadius > 0) {
        if (backdropBlur(rect, backdropRadius, style, null, baseTarget)) painted = true;
      }
      const radii = radiusOf(style, rect, styleEntry);
      const shadows = shadowsForStyle(style, styleEntry);
      // CSS 的阴影列表：先写的画在上面，所以倒序画。外阴影在背景之前。
      if (!skipBox) {
        for (let index = shadows.length - 1; index >= 0; index -= 1) {
          if (!shadows[index].inset) drawShadow(rect, radii, shadows[index]);
        }
      }
      // background-clip:text：背景不直接上屏，改画进 FBO 由字形遮罩取色。
      const clipText = Boolean(glyphs && glyphs.quads && glyphs.quads.length && String(style.backgroundClip || "").includes("text"));
      const paintRect = backgroundBox(rect, style, "backgroundClip", styleEntry);
      // background-clip 在多层背景时是**逗号列表**（"border-box, border-box"），
      // 判等会直接落空、把圆角清零（background-layers 因此是直角）。
      const clipList = String(style.backgroundClip || "border-box").split(",").map((value) => value.trim());
      const allBorderClip = clipList.every((value) => value === "" || value === "border-box");
      const paintRadii = allBorderClip ? radii : ZERO_RADII;
      const tint = tintForStyle(style, styleEntry);
      if (!skipBox && tint[3] > 0 && !clipText) {
        fill(paintRect, [tint[0], tint[1], tint[2]], paintRadii, tint[3]);
        painted = true;
      }
      // 背景图层：先写的在上，倒序画；每层自己处理 size / position / repeat。
      if (!skipBox && !clipText && drawBackgrounds(paintRect, paintRadii, style, undefined, styleEntry)) painted = true;
      // inset 阴影画在背景之上、边框之下；目前只支持带 spread 的环。
      for (let index = shadows.length - 1; index >= 0; index -= 1) {
        if (skipBox) break;
        const shadow = shadows[index];
        if (!shadow.inset) continue;
        const tint = shadow.tint || parseColorAlpha(shadow.color);
        if (tint[3] <= 0) continue;
        // Chrome 的内阴影从**边框外沿**开始画：孔 = 边框 + spread。只按 spread
        // 内缩时，2px 边框 + 2px 环会算成 2px（css-var 的环少了整整 2px）。
        const borderOf = (name) => {
          const value = Number.parseFloat(String(style[name] != null ? style[name] : style.borderWidth));
          return Number.isFinite(value) ? Math.max(0, value) : 0;
        };
        if (shadow.spread <= 0) {
          // 只带偏移的内阴影（inset 0 1px 0 rgba(255,255,255,.07)）：形状是内边盒平移 (ox, oy)，
          // 可见部分 = 内边盒减去平移后的自己 —— 上沿/下沿一道 1px 亮线。
          // 以前 spread <= 0 直接跳过，羊了个羊面板的这条高光线一条都没画
          // （判定集看不见：单像素行低于 pixelmatch 阈值，只有逐点数值比对能抓到，见 #90）。
          if (shadow.blur > 0) continue;
          const inner = [
            rect[0] + borderOf("borderLeftWidth"),
            rect[1] + borderOf("borderTopWidth"),
            Math.max(0, rect[2] - borderOf("borderLeftWidth") - borderOf("borderRightWidth")),
            Math.max(0, rect[3] - borderOf("borderTopWidth") - borderOf("borderBottomWidth"))
          ];
          const insetX = Math.max(borderOf("borderLeftWidth"), borderOf("borderRightWidth"));
          const insetY = Math.max(borderOf("borderTopWidth"), borderOf("borderBottomWidth"));
          const innerRadii = radii.map((radius) => [Math.max(0, radius[0] - insetX), Math.max(0, radius[1] - insetY)]);
          const hole = [
            inner[0] + shadow.ox,
            inner[1] + shadow.oy,
            inner[2],
            inner[3]
          ];
          gl.bindFramebuffer(gl.FRAMEBUFFER, targetA.framebuffer);
          gl.viewport(0, 0, PW, PH);
          gl.disable(gl.BLEND);
          gl.clearColor(0, 0, 0, 0);
          gpuWriteSerial += 1; gl.clear(gl.COLOR_BUFFER_BIT);
          // 与 drawShadow 一致：关着混合直写「直通 alpha」进 FBO，合成时再乘一次，
          // 开着 SRC_ALPHA 写会写成预乘形态、被 composite 又乘一次（30% 白只剩 3%）。
          fill(inner, [tint[0], tint[1], tint[2]], innerRadii, tint[3]);
          gl.enable(gl.BLEND);
          // 同 drawShadow：按覆盖率擦除（#28），半像素边界不再二值截断。
          gl.blendFuncSeparate(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
          const savedEraseOpacity = currentOpacity;
          currentOpacity = 1;
          coveragePow = 4;
          fill(hole, [0, 0, 0], innerRadii, 1);
          coveragePow = 1;
          currentOpacity = savedEraseOpacity;
          bindDrawTarget();
          composite(targetA.texture);
          continue;
        }
        insetFill(rect, tint, radii, {
          spread: shadow.spread,
          ox: shadow.ox,
          oy: shadow.oy,
          insets: {
            left: borderOf("borderLeftWidth") + shadow.spread,
            top: borderOf("borderTopWidth") + shadow.spread,
            right: borderOf("borderRightWidth") + shadow.spread,
            bottom: borderOf("borderBottomWidth") + shadow.spread
          }
        });
      }
      if (!skipBox && bitmap) {
        const box = objectBox(style, content || rect, bitmap.natural);
        fillTexture(box.rect, bitmap.texture, box.uv, { natural: bitmap.natural });
        painted = true;
      }
      if (!skipBox) border(rect, style, styleEntry);
      if (!skipBox && options.range) {
        paintRangePart(options.range.track);
        paintRangePart(options.range.thumb);
      }
      // 文字是内容层，画在背景与边框之上。字形块已由平台光栅化，这里只贴并着色。
      if (!options.skipText && glyphs && glyphs.quads && glyphs.quads.length) {
        // 文字属于内容层：要受本元素的 overflow 裁剪，背景与边框不受。
        // 场景在 drawItem 开头刚用同一裁剪链设过 stencil 时直接复用：重复 setClip 会
        // clear stencil + 逐层重画圆角遮罩，大量动态文本项每帧白付两遍。
        const glyphClipReusable = globalThis.__typoraDisableGlyphClipReuse !== true
          && clipStencilReady && lastClips === glyphs.clips && lastClipTarget === drawTarget;
        if (glyphs.clips && !glyphClipReusable) setClip(glyphs.clips);
        let paintTexture = null;
        if (clipText) {
          // 先把背景（颜色 + 渐变图层）画进离屏目标，再让字形按屏空间取色。
          gl.bindFramebuffer(gl.FRAMEBUFFER, textTarget.framebuffer);
          gl.viewport(0, 0, PW, PH);
          gl.clearColor(0, 0, 0, 0);
          gpuWriteSerial += 1; gl.clear(gl.COLOR_BUFFER_BIT);
          const savedTint = currentOpacity;
          currentOpacity = 1;
          if (tint[3] > 0) fill(paintRect, [tint[0], tint[1], tint[2]], paintRadii, tint[3]);
          drawBackgrounds(paintRect, paintRadii, style, true, styleEntry);
          currentOpacity = savedTint;
          bindDrawTarget();
          paintTexture = textTarget.texture;
        }
        if (Array.isArray(glyphs.shadows)) {
          // 阴影先贴，字形再盖上去：与 CSS 的 text-shadow 叠放顺序一致。
          // 图集 cell 已按阴影色光栅化，这里仍按世界矩阵贴同一张纹理。
          fillTextureQuads(glyphs.shadows, glyphs.texture);
        }
        if (paintTexture) {
          for (const quad of glyphs.quads) fillTextureClipped(quad.rect, glyphs.texture, quad.uv, paintTexture);
        } else {
          fillTextureQuads(glyphs.quads, glyphs.texture);
        }
        if (Array.isArray(glyphs.decorations)) {
          for (const mark of glyphs.decorations) {
            if (mark.alpha > 0) fill(mark.rect, mark.color, ZERO_RADII, mark.alpha);
          }
        }
        painted = true;
      }
      if (effect) {
        compositeEffect(effect, rect, effectFramebuffer, effectDest);
        drawTarget = effectDest;
        layerMode = savedLayerMode;
        bindDrawTarget();
        applyBlend();
      }
      if (ownGroup && (options.skipBox === true || (!options.skipBox && !options.skipText))) {
        sealOwnGroup(ownGroup);
      }
      // 未合的组留着等同一元素的文字趟，但别的元素必须画回基础缓冲。
      if (drawTarget !== baseTarget) { drawTarget = baseTarget; bindDrawTarget(); }
      currentTransform = savedTransform;
      currentOpacity = savedOpacity;
      activeDrawStyle = savedActiveStyle;
      return painted;
    }
  };
}

function objectOffset(token, free) {
  if (!token) return free * 0.5;
  if (token === "left" || token === "top") return 0;
  if (token === "center") return free * 0.5;
  if (token === "right" || token === "bottom") return free;
  if (token.endsWith("%")) return (free * (Number.parseFloat(token) || 0)) / 100;
  return Number.parseFloat(token) || 0;
}

export function objectBox(style, content, natural) {
  const [x, y, w, h] = content;
  const sourceW = (natural && natural[0]) || 1;
  const sourceH = (natural && natural[1]) || 1;
  const fit = String(style.objectFit || "fill");
  let drawW = w;
  let drawH = h;
  let uv = [0, 0, 1, 1];
  if (fit === "contain" || fit === "scale-down") {
    let scale = Math.min(w / sourceW, h / sourceH);
    if (fit === "scale-down") scale = Math.min(1, scale);
    drawW = sourceW * scale;
    drawH = sourceH * scale;
  } else if (fit === "none") {
    drawW = sourceW;
    drawH = sourceH;
  } else if (fit === "cover") {
    if (w / h > sourceW / sourceH) {
      const visible = (sourceW / sourceH) / (w / h);
      uv = [0, (1 - visible) / 2, 1, visible];
    } else {
      const visible = (w / h) / (sourceW / sourceH);
      uv = [(1 - visible) / 2, 0, visible, 1];
    }
  }
  const tokens = String(style.objectPosition || "50% 50%").trim().split(/\s+/);
  const offsetX = objectOffset(tokens[0], w - drawW);
  const offsetY = objectOffset(tokens[1] || tokens[0], h - drawH);
  return { rect: [x + offsetX, y + offsetY, drawW, drawH], uv };
}

// CSS 顺序：左上、右上、右下、左下；百分比按 border box 的宽/高解析。
// 圆角解析每帧、每个元素都要做一次（盒子 + 阴影 + 裁剪链），字符串解析占了不少 CPU。
// 开态由 drawStyleCache entry 的 radii 按「样式快照 + 尺寸」缓存并显式校验失效；
// 关态（__typoraDisableDrawStyleCache=true）逐次调用 parseRadiusUncached，不得复用按
// style 对象身份建立的 WeakMap 缓存（同一对象原地变异也必须读到新值）。
function parseRadiusUncached(style, w, h) {
  const names = ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius"];
  const radii = names.map((name) => {
    const raw = String(style[name] ?? style.borderRadius ?? "0px").trim().split(/\s+/)[0];
    if (raw.endsWith("%")) {
      const pct = (Number.parseFloat(raw) || 0) / 100;
      return [pct * w, pct * h];
    }
    const value = Number.parseFloat(raw) || 0;
    return [value, value];
  });
  // CSS 圆角溢出时要按同一比例缩放所有半径，而不是分别把 x/y 钳到半宽/半高。
  // 原来 6px 高、40px 半径的轨道被画成 rx=40/ry=15 的半椭圆；Chrome 是 r=15 的半圆。
  const sumsX = [radii[0][0] + radii[1][0], radii[3][0] + radii[2][0]];
  const sumsY = [radii[0][1] + radii[3][1], radii[1][1] + radii[2][1]];
  let scale = 1;
  for (const sum of sumsX) if (sum > 0) scale = Math.min(scale, w / sum);
  for (const sum of sumsY) if (sum > 0) scale = Math.min(scale, h / sum);
  return radii.map(([rx, ry]) => [rx * scale, ry * scale]);
}
function radiusOfLegacy(style, rect) {
  // 关态逐次解析：不复用任何按 style 对象身份的缓存，style 原地变异立即生效。
  return parseRadiusUncached(style, rect[2], rect[3]);
}
function radiusOf(style, rect, entry = undefined) {
  if (globalThis.__typoraDisableDrawStyleCache === true) {
    bumpDrawStyleProbe("bypass");
    return radiusOfLegacy(style, rect);
  }
  if (entry === undefined) entry = styleEntryOf(style);
  if (!entry) return parseRadiusUncached(style, rect[2], rect[3]);
  const w = rect[2];
  const h = rect[3];
  const sizeKey = Math.round(w * 100) + "x" + Math.round(h * 100);
  let sizes = entry.radii;
  const hit = sizes && sizes.get(sizeKey);
  if (hit) {
    bumpDrawStyleProbe("radiiHits");
    return hit;
  }
  const result = parseRadiusUncached(style, w, h);
  if (!sizes || sizes.size > 64) {
    sizes = new Map();
    entry.radii = sizes;
  }
  sizes.set(sizeKey, result);
  bumpDrawStyleProbe("radiiMisses");
  return result;
}
