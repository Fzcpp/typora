#!/usr/bin/env node
/**
 * 定点 RGB / 计数断言门：绕过 render-golden 的边缘涂白与 pixelmatch 阈值，
 * 直接比较「原版 Chrome 参考截图」和「适配版出图」的指定像素 / 结构读数。
 *
 *   node tools/pixel-probes.mjs                 # 跑全部用例
 *   node tools/pixel-probes.mjs --case <id>     # 只跑一条
 *
 * 期望值来自 docs/分析报告/ 的实测数字（每条 probe 的 source 注释写明报告出处），
 * 同时校验 reference.png 在该点确实是报告里的值，避免量错位置还得到绿色。
 * 适配版出图缺失/过期时，自动跑 runtime-layout + render-golden 重新生成。
 *
 * 退出码：0 全 PASS；1 有 FAIL；2 用法 / 环境错误。
 * 不修改判定集阈值、不改 reference.png、不写游戏源码。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const requireFromTypora = createRequire(import.meta.url);
const { PNG } = requireFromTypora("pngjs");

const RGB_TOL = 2; // 定点 RGB 容差：报告 §5 普遍写 ±2（#65/#67 写 ±1，统一取更宽）
const pct = (n, ratio = 0.2) => Math.ceil(n * ratio); // 计数类容差：报告值 ±20%
const fmt = (v) => (Array.isArray(v) ? v.join(",") : String(v));
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const close = (got, expect, tol) =>
  Array.isArray(expect)
    ? Array.isArray(got) && got.length === expect.length && got.every((v, i) => near(v, expect[i], tol))
    : near(got, expect, tol);

// ---------- 像素小工具 ----------
const rgbAt = (png, x, y) => {
  const i = (png.width * y + x) * 4;
  return [png.data[i], png.data[i + 1], png.data[i + 2]];
};
const maxChannel = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

/** 矩形区域众数色：报告 #65 的文字核心色按「行众数」量，排除底色/边框后再取。 */
function regionModal(png, x0, x1, y0, y1, exclude = []) {
  const counts = new Map();
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (x < 0 || y < 0 || x >= png.width || y >= png.height) continue;
      const c = rgbAt(png, x, y);
      if (exclude.some((e) => maxChannel(c, e) <= 3)) continue;
      const key = c.join(",");
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  let best = null;
  for (const [key, n] of counts) {
    if (!best || n > best.n) best = { color: key.split(",").map(Number), n };
  }
  return best ? best.color : null;
}

/** 窗口众数色：报告 #65 给的 (160,33) 实际落在字形上，取附近 9×9 众数才是「底色平坦处」。 */
const modalColor = (png, cx, cy, radius = 4, exclude = []) =>
  regionModal(png, cx - radius, cx + radius, cy - radius, cy + radius, exclude);

/** 三通道色差和 > 40 视为墨迹（#93/#97 报告口径）。 */
const inkSum40 = (png, x, y, bg) => {
  const c = rgbAt(png, x, y);
  return Math.abs(c[0] - bg[0]) + Math.abs(c[1] - bg[1]) + Math.abs(c[2] - bg[2]) > 40;
};

/** 沿中线找蓝色虚线段起点/终点（#16 报告口径：B>120 且 B>R+60、G<160）。 */
function blueRuns(png, y) {
  const isBlue = (x) => {
    const [r, g, b] = rgbAt(png, x, y);
    return b > 120 && b > r + 60 && g < 160;
  };
  const runs = [];
  let start = -1;
  let total = 0;
  for (let x = 0; x < png.width; x += 1) {
    if (isBlue(x)) {
      total += 1;
      if (start < 0) start = x;
    } else if (start >= 0) {
      runs.push([start, x - 1]);
      start = -1;
    }
  }
  if (start >= 0) runs.push([start, png.width - 1]);
  return { runs, total };
}

/** 沿边中线取 R 通道 50% 灰度交点（#100 报告口径：阈值 27.5，线性插值到分数像素）。 */
function grayStarts(png, edge, threshold = 27.5) {
  const vals = [];
  for (let t = 0; t < 200; t += 1) {
    let x;
    let y;
    if (edge === "top") [x, y] = [t, 20];
    else if (edge === "bottom") [x, y] = [t, 138];
    else if (edge === "left") [x, y] = [20, t];
    else [x, y] = [131, t];
    vals.push(rgbAt(png, x, y)[0]);
  }
  const out = [];
  let wasBelow = vals[0] < threshold;
  for (let i = 1; i < vals.length; i += 1) {
    const isBelow = vals[i] < threshold;
    if (wasBelow && !isBelow) {
      const d = vals[i] - vals[i - 1];
      out.push(Number((i - 1 + (threshold - vals[i - 1]) / d).toFixed(2)));
    }
    wasBelow = isBelow;
  }
  return out;
}

/** 逐行墨迹计数剖面，返回把 adapted 移回 reference 所需的最优位移（±3）。 */
function bestProfileShift(ref, act, x0, x1, y0, y1, bg) {
  const profile = (png) => {
    const rows = [];
    for (let y = y0; y <= y1; y += 1) {
      let n = 0;
      for (let x = x0; x <= x1; x += 1) if (inkSum40(png, x, y, bg)) n += 1;
      rows.push([y, n]);
    }
    return rows;
  };
  const a = profile(act);
  const e = profile(ref);
  let bestShift = 0;
  let bestCost = Infinity;
  for (let s = -3; s <= 3; s += 1) {
    let cost = 0;
    for (const [y, want] of e) {
      const row = a.find(([ay]) => ay === y - s);
      cost += row ? Math.abs(want - row[1]) : want;
    }
    if (cost < bestCost) {
      bestCost = cost;
      bestShift = s;
    }
  }
  return bestShift;
}

const countColor = (png, color, tol = 0) => {
  let n = 0;
  for (let i = 0; i < png.data.length; i += 4) {
    const c = [png.data[i], png.data[i + 1], png.data[i + 2]];
    if (maxChannel(c, color) <= tol) n += 1;
  }
  return n;
};

/** 报告 #67：晕 = 与底色 (11,15,20) 三通道差之和 ≥60，只扫圆点附近。 */
function haloBox(png, cy) {
  const bg = [11, 15, 20];
  let minx = Infinity;
  let maxx = -Infinity;
  let miny = Infinity;
  let maxy = -Infinity;
  for (let y = cy - 12; y <= cy + 12; y += 1) {
    for (let x = 8; x <= 32; x += 1) {
      const c = rgbAt(png, x, y);
      const sum = Math.abs(c[0] - bg[0]) + Math.abs(c[1] - bg[1]) + Math.abs(c[2] - bg[2]);
      if (sum >= 60) {
        minx = Math.min(minx, x);
        maxx = Math.max(maxx, x);
        miny = Math.min(miny, y);
        maxy = Math.max(maxy, y);
      }
    }
  }
  return [maxx - minx + 1, maxy - miny + 1];
}

// ---------- 探针表：数值出处见每条 source ----------
const PAGE_BG = [11, 15, 20];
const GREEN = [166, 225, 92]; // #a6e15c，#101/#83/#67
const ORANGE_CORE = [255, 176, 58]; // #ffb03a，#67
const BORDER_2PX = [42, 50, 64]; // #2a3240，#96
const FILL_3003 = [19, 23, 27]; // rgba(255,255,255,.03) 的 Chrome 8-bit 预乘值，#96

const CASES = [
  {
    id: "box-shadow-inset",
    report: "#28 §3.2 / §5",
    probes: [
      { type: "rgb", name: "橙环内沿半覆盖 x=51,y=220", x: 51, y: 220, expect: [144, 107, 54], source: "#28 §3.2 定点剖面（修复前 14,29,29）" },
      { type: "rgb", name: "橙环主体 x=51,y=218", x: 51, y: 218, expect: [170, 110, 53], source: "#28 §3.2" },
      { type: "rgb", name: "橙环主体 x=51,y=219", x: 51, y: 219, expect: [170, 110, 53], source: "#28 §3.2" },
      { type: "rgb", name: "部分覆盖 x=45,y=222", x: 45, y: 222, expect: [98, 98, 55], source: "#28 §3.2 第二列（修复前 15,41,32）" },
      {
        type: "custom", name: "环带通道差>10 像素数", expect: 0, tol: pct(172),
        source: "#28 §3.2 / §5：39≤r<42 从 172 → ≈0",
        measure: (ref, act) => {
          let n = 0;
          for (let y = 206; y <= 314; y += 1) {
            for (let x = 6; x <= 114; x += 1) {
              const r = Math.hypot(x + 0.5 - 60, y + 0.5 - 260);
              if (r < 39 || r >= 42) continue;
              if (maxChannel(rgbAt(act, x, y), rgbAt(ref, x, y)) > 10) n += 1;
            }
          }
          return { got: n, refGot: 0, detail: "修复前基线 172" };
        },
      },
    ],
  },
  {
    id: "half-pixel-rounded-border",
    report: "#101 §3.2 / §5",
    probes: [
      { type: "rgb", name: "上边框满色 x=300,y=18", x: 300, y: 18, expect: GREEN, source: "#101 §3.2（修复前 89,125,57）" },
      { type: "rgb", name: "内部无半行 x=300,y=54", x: 300, y: 54, expect: [12, 26, 22], source: "#101 §3.2（修复前 89,125,57）" },
      { type: "rgb", name: "下边框满色 x=300,y=55", x: 300, y: 55, expect: GREEN, source: "#101 §3.2（修复前 89,125,57）" },
      { type: "rgb", name: "整像素对照上 x=300,y=98", x: 300, y: 98, expect: GREEN, source: "#101 §3.2" },
      { type: "rgb", name: "整像素对照下 x=300,y=135", x: 300, y: 135, expect: GREEN, source: "#101 §3.2" },
    ],
  },
  {
    id: "border-shorthand-size",
    report: "#83 §3.2 / §5",
    probes: [
      { type: "rgb", name: "下边框外侧底色 x=100,y=78", x: 100, y: 78, expect: [11, 15, 20], source: "#83 §3.2（修复前 88,120,56）" },
      { type: "rgb", name: "下边框满色行 1 x=100,y=79", x: 100, y: 79, expect: GREEN, source: "#83 §3.2" },
      { type: "rgb", name: "下边框满色行 2 x=100,y=80", x: 100, y: 80, expect: GREEN, source: "#83 §3.2（修复前 88,120,56）" },
      { type: "rgb", name: "上边框整像素对照 x=100,y=30", x: 100, y: 30, expect: GREEN, source: "#83 §3.2" },
      {
        type: "custom", name: "下边框满色行数", expect: 2, tol: 0,
        source: "#83 §3.2：满色行数 1 → 2（整数行，要求精确）",
        measure: (ref, act) => {
          let n = 0;
          for (let y = 76; y <= 82; y += 1) if (maxChannel(rgbAt(act, 100, y), GREEN) <= 2) n += 1;
          let refN = 0;
          for (let y = 76; y <= 82; y += 1) if (maxChannel(rgbAt(ref, 100, y), GREEN) <= 2) refN += 1;
          return { got: n, refGot: refN };
        },
      },
    ],
  },
  {
    id: "flex-auto-margin",
    report: "#96 §3.2–3.5 / §5",
    probes: [
      { type: "rgb", name: "框内底色 x=300,y=40", x: 300, y: 40, expect: FILL_3003, tol: 1, source: "#96 §5：允许 ±1；修复前 18,22,27，必须抓到这 1 档" },
      { type: "rgb", name: "框内底色 x=250,y=103", x: 250, y: 103, expect: FILL_3003, tol: 1, source: "#96 §5：允许 ±1；修复前 18,22,27" },
      { type: "rgb", name: "下边框 x=300,y=60", x: 300, y: 60, expect: BORDER_2PX, source: "#96 §3.4（修复前 37,44,57）" },
      { type: "rgb", name: "上边框 x=300,y=81", x: 300, y: 81, expect: BORDER_2PX, source: "#96 §3.4（修复前 37,44,57）" },
      { type: "rgb", name: "下边框 x=300,y=120", x: 300, y: 120, expect: BORDER_2PX, source: "#96 §3.4（修复前 37,44,57）" },
      { type: "rgb", name: "内侧渗色 x=300,y=82", x: 300, y: 82, expect: FILL_3003, source: "#96 §3.4（修复前 23,28,34）" },
      { type: "rgb", name: "内侧渗色 x=300,y=119", x: 300, y: 119, expect: FILL_3003, source: "#96 §3.4（修复前 23,28,34）" },
      ...[
        { name: "文字核心 #7c8b9c", color: [124, 139, 156], reportN: 94 },
        { name: "文字核心 #ffb03a", color: [255, 176, 58], reportN: 64 },
        { name: "文字核心 #8a94a6", color: [138, 148, 166], reportN: 78 },
        { name: "文字核心 #c8ff57", color: [200, 255, 87], reportN: 61 },
      ].map(({ name, color, reportN }) => ({
        type: "custom", name,
        expect: null, // 期望值取 reference.png 的实际像素数（报告 §3.5 给出报告值作为注释）
        measure: (ref, act) => ({ got: countColor(act, color), refGot: countColor(ref, color), detail: `报告 ${reportN}px` }),
        tolRatio: 0.2,
        source: `#96 §3.5：核心色不得退化（报告 ${reportN}px）`,
      })),
    ],
  },
  {
    id: "attr-reflection",
    report: "#65 §3.2 / §5",
    probes: [
      {
        type: "modal", name: "禁用按钮底色众数 (160,33)", x: 160, y: 33, radius: 4, expect: [23, 48, 91],
        source: "#65 §3.2/§5：报告点落在字形上，取 9×9 众数才是「底色平坦处」",
      },
      { type: "rgb", name: "禁用按钮上边框 x=160,y=12", x: 160, y: 12, expect: [27, 34, 42], source: "#65 §3.2（修复前 35,55,88）" },
      {
        type: "custom", name: "禁用按钮边框色像素数", expect: null, tolRatio: 0.2,
        source: "#65 §3.2：边框 (27,34,42) 120px → 0（取整按钮，参考实测）",
        measure: (ref, act) => {
          const count = (png) => {
            let n = 0;
            for (let y = 12; y <= 54; y += 1) for (let x = 114; x <= 204; x += 1) if (maxChannel(rgbAt(png, x, y), [27, 34, 42]) <= 1) n += 1;
            return n;
          };
          return { got: count(act), refGot: count(ref) };
        },
      },
      {
        type: "custom", name: "禁用按钮文字众数色", expect: [90, 95, 101], tol: RGB_TOL,
        source: "#65 §3.2/§5（修复前 98,117,147）",
        measure: (ref, act) => ({
          got: regionModal(act, 130, 190, 27, 40, [[23, 48, 91], [27, 34, 42]]),
          refGot: regionModal(ref, 130, 190, 27, 40, [[23, 48, 91], [27, 34, 42]]),
          detail: "文字带 x=130–190,y=27–40 的笔画众数",
        }),
      },
      {
        type: "custom", name: "未禁用按钮文字众数色", expect: [238, 244, 251], tol: RGB_TOL,
        source: "#65 §3.2：不随修复变化，守住回归",
        measure: (ref, act) => ({
          got: regionModal(act, 20, 95, 25, 42, [[45, 108, 223], [23, 48, 91], [27, 34, 42]]),
          refGot: regionModal(ref, 20, 95, 25, 42, [[45, 108, 223], [23, 48, 91], [27, 34, 42]]),
          detail: "按钮 #on 文字带 x=20–95,y=25–42",
        }),
      },
    ],
  },
  {
    id: "current-color",
    report: "#67 §3.1 / §5",
    probes: [
      { type: "rgb", name: "橘核心中心 x=20,y=60", x: 20, y: 60, expect: ORANGE_CORE, source: "#67 §3.1" },
      { type: "rgb", name: "橘核心顶端 x=20,y=58", x: 20, y: 58, expect: ORANGE_CORE, source: "#67 §3.1：9 行满色（修复前 248,171,56）" },
      {
        type: "custom", name: "橘点 y=67 非橘", expect: 0, tol: 0,
        source: "#67 §3.1（修复前 243,168,56；1=仍有多出的一行橘）",
        measure: (ref, act) => {
          const orangeish = (p) => { const [r, g, b] = rgbAt(p, 20, 67); return r > 200 && g > 130 && b < 90 ? 1 : 0; };
          return { got: orangeish(act), refGot: orangeish(ref) };
        },
      },
      {
        type: "custom", name: "橘核心满色行数", expect: 9, tol: pct(9),
        source: "#67 §3.1：x=20,y=58–66 共 9 行",
        measure: (ref, act) => {
          const count = (p) => {
            let n = 0;
            for (let y = 56; y <= 70; y += 1) {
              const [r, g, b] = rgbAt(p, 20, y);
              if (r > 200 && g > 130 && b < 90) n += 1;
            }
            return n;
          };
          return { got: count(act), refGot: count(ref) };
        },
      },
      { type: "rgb", name: "绿核心中心 x=20,y=22", x: 20, y: 22, expect: GREEN, source: "#67 §3.1：绿点不得退化" },
      {
        type: "custom", name: "绿核心满色行数", expect: 9, tol: pct(9),
        source: "#67 §3.1：x=20,y=18–26 共 9 行",
        measure: (ref, act) => {
          const count = (p) => {
            let n = 0;
            for (let y = 16; y <= 29; y += 1) if (maxChannel(rgbAt(p, 20, y), GREEN) <= 2) n += 1;
            return n;
          };
          return { got: count(act), refGot: count(ref) };
        },
      },
      ...[
        { name: "绿晕包围盒", cy: 22, expect: [13, 13] },
        { name: "橘晕包围盒", cy: 62, expect: [13, 13] },
      ].map(({ name, cy, expect }) => ({
        type: "custom", name, expect, tol: 1, info: true,
        source: "#67 §3.1/§5：晕宽度属已知平台光栅化差距（三次盒式近似），报告 §4 明确保持现状；仅作信息项，不做门槛",
        measure: (ref, act) => ({ got: haloBox(act, cy), refGot: haloBox(ref, cy) }),
      })),
    ],
  },
  {
    id: "grid-row-span",
    report: "#93 §3.1 / §5",
    probes: [
      { type: "rgb", name: "左上弧 (44,37)", x: 44, y: 37, expect: [16, 23, 34], source: "#93 §3.1（修复前 71,74,78）" },
      { type: "rgb", name: "次外圈 (42,38)", x: 42, y: 38, expect: [15, 21, 32], source: "#93 §3.1（修复前 40,44,52）" },
      {
        type: "custom", name: "数字「3」墨迹宽", expect: 6, tol: pct(6),
        source: "#93 §3.1：参考 x94–99≈6px（修复前 5px）",
        measure: (ref, act) => {
          const width = (p) => {
            let n = 0;
            for (let x = 90; x <= 100; x += 1) {
              let hit = false;
              for (let y = 55; y <= 75; y += 1) if (inkSum40(p, x, y, [20, 27, 39])) hit = true;
              if (hit) n += 1;
            }
            return n;
          };
          return { got: width(act), refGot: width(ref) };
        },
      },
      {
        type: "custom", name: "数字「3」墨迹高", expect: 8, tol: pct(8),
        source: "#93 §3.1：参考 y61–68=8px（修复前 7px）",
        measure: (ref, act) => {
          const height = (p) => {
            let n = 0;
            for (let y = 55; y <= 75; y += 1) {
              let hit = false;
              for (let x = 90; x <= 100; x += 1) if (inkSum40(p, x, y, [20, 27, 39])) hit = true;
              if (hit) n += 1;
            }
            return n;
          };
          return { got: height(act), refGot: height(ref) };
        },
      },
      {
        type: "custom", name: "首字「条」起点 x", expect: 103, tol: 0,
        source: "#93 §3.1：参考 x≈103（修复前 102，整数起点要求精确）",
        measure: (ref, act) => {
          const start = (p) => {
            for (let x = 101; x <= 120; x += 1) {
              for (let y = 55; y <= 75; y += 1) if (inkSum40(p, x, y, [20, 27, 39])) return x;
            }
            return -1;
          };
          return { got: start(act), refGot: start(ref) };
        },
      },
    ],
  },
  {
    id: "whitespace-line-box",
    report: "#97 §1 / §6",
    probes: [
      ...[93, 94].map((y) => ({
        type: "custom", name: `y=${y}「仅参考有墨」像素数`, expect: 0, tol: pct(55), skipRefCheck: true,
        source: `#97 §1/§6：修复前 ${y} 行参考有 55px 墨、适配版 0（反向无差异）`,
        measure: (ref, act) => {
          let onlyRef = 0;
          let onlyAct = 0;
          let refInk = 0;
          for (let x = 0; x < ref.width; x += 1) {
            const a = inkSum40(ref, x, y, PAGE_BG);
            const b = inkSum40(act, x, y, PAGE_BG);
            if (a) refInk += 1;
            if (a && !b) onlyRef += 1;
            if (!a && b) onlyAct += 1;
          }
          return { got: onlyRef, refGot: refInk, detail: `参考墨 ${refInk}px，反向 ${onlyAct}px` };
        },
      })),
    ],
  },
  {
    id: "inline-flex-trim",
    report: "#19 §1 / §5 / §6",
    probes: [
      {
        type: "custom", name: "r1 x=40–150 墨迹剖面位移", expect: 0, tol: 0,
        source: "#19 §1/§5：参考峰值 y35–41、适配 y34–40，修复后应 0px",
        measure: (ref, act) => ({ got: bestProfileShift(ref, act, 40, 150, 25, 50, PAGE_BG), refGot: 0 }),
      },
      {
        type: "custom", name: "r2 x=233–370 对照位移", expect: 0, tol: 0,
        source: "#19 §1：无圆点行必须保持 0px（整数量，要求精确）",
        measure: (ref, act) => ({ got: bestProfileShift(ref, act, 233, 370, 25, 50, PAGE_BG), refGot: 0 }),
      },
    ],
  },
  {
    id: "border-sides",
    report: "#16 §3.1 / §6（虚线）",
    probes: [
      ...(() => {
        const measureRuns = (fn) => (ref, act) => {
          const e = blueRuns(ref, 204);
          const a = blueRuns(act, 204);
          return { got: fn(a, e), refGot: fn(e, e) };
        };
        return [
          { type: "custom", name: "首段起点", expect: 20, tol: 5, source: "#16 §3.1/§6：首段 20–25", measure: measureRuns((a) => a.runs[0][0]) },
          { type: "custom", name: "第 17 段起点", expect: 163, tol: 0, source: "#16 §3.1：适配版 164（相位 +1）", measure: measureRuns((a) => a.runs[16][0]) },
          { type: "custom", name: "第 59 段起点", expect: 540, tol: 0, source: "#16 §3.1：适配版 542（相位 +2）", measure: measureRuns((a) => a.runs[58][0]) },
          { type: "custom", name: "末段起点", expect: 774, tol: 0, source: "#16 §3.1：适配版 776–779（被裁到 4px）", measure: measureRuns((a) => a.runs[a.runs.length - 1][0]) },
          { type: "custom", name: "末段终点", expect: 779, tol: 0, source: "#16 §3.1：末段完整 774–779", measure: measureRuns((a) => a.runs[a.runs.length - 1][1]) },
          { type: "custom", name: "蓝色像素总数", expect: 532, tol: pct(532), source: "#16 §3.1：适配版 508", measure: measureRuns((a) => a.total) },
          { type: "custom", name: "段数", expect: 85, tol: pct(85), source: "#16 §3.1：85 段", measure: measureRuns((a) => a.runs.length) },
          {
            type: "custom", name: "段起点偏移最大值", expect: 0, tol: 0,
            source: "#16 §3.1/§6：偏移序列全 0（修复前 0×16 → +1×42 → +2×27）",
            measure: (ref, act) => {
              const e = blueRuns(ref, 204).runs;
              const a = blueRuns(act, 204).runs;
              let worst = 0;
              for (let i = 0; i < Math.min(e.length, a.length); i += 1) worst = Math.max(worst, Math.abs(a[i][0] - e[i][0]));
              if (e.length !== a.length) worst = Math.max(worst, 99);
              return { got: worst, refGot: 0 };
            },
          },
        ];
      })(),
    ],
  },
  {
    id: "radius-dashed-alpha-border",
    report: "#100 §3.1 / §6（虚线）",
    probes: [
      ...(() => {
        const startsOf = (p, edge, n = 5) => grayStarts(p, edge).slice(0, n);
        const edges = ["top", "bottom", "left", "right"];
        const refExpected = { top: 26.7, bottom: 26.0, left: 23.0, right: 18.0 };
        return [
          ...edges.map((edge) => ({
            type: "custom", name: `${edge} 首段起点`, expect: refExpected[edge], tol: 2,
            source: `#100 §3.1：${edge} 首段 ${refExpected[edge]}`,
            measure: (ref, act) => ({ got: startsOf(act, edge)[0], refGot: startsOf(ref, edge)[0] }),
          })),
          {
            type: "custom", name: "上边间距", expect: 7.5, tol: pct(7.5),
            source: "#100 §3.1：间距 7.3–7.5px（周期约 23.5px，段长 16px）",
            measure: (ref, act) => {
              const gaps = (p) => {
                const s = startsOf(p, "top", 6);
                const ds = [];
                for (let i = 1; i < s.length; i += 1) ds.push(s[i] - s[i - 1]);
                ds.sort((a, b) => a - b);
                return Number((ds[Math.floor(ds.length / 2)] - 16).toFixed(2));
              };
              return { got: gaps(act), refGot: gaps(ref) };
            },
          },
          {
            type: "custom", name: "四边首段相位跨度", expect: 8.6, tol: pct(8.6),
            source: "#100 §3.1：四边相位 26.7/26.0/23.0/18.0（跨角连续；修复前四边相同）",
            measure: (ref, act) => {
              const spread = (p) => {
                const v = edges.map((e) => startsOf(p, e)[0]);
                return Number((Math.max(...v) - Math.min(...v)).toFixed(2));
              };
              return { got: spread(act), refGot: spread(ref) };
            },
          },
          {
            type: "custom", name: "上/右边首段差（圆角半段）", expect: 8.6, tol: 2,
            source: "#100 §3.1：右边首段 18.0 是跨角半段，修复前与上边连体",
            measure: (ref, act) => {
              const diff = (p) => Number((startsOf(p, "top")[0] - startsOf(p, "right")[0]).toFixed(2));
              return { got: diff(act), refGot: diff(ref) };
            },
          },
          {
            type: "custom", name: "右边末段起点（跨角半段）", expect: 129.7, tol: 2,
            source: "#100 §3.1：右边末段 129.7（修复前 123.5，角区实心）",
            measure: (ref, act) => ({
              got: grayStarts(act, "right")[5] ?? -1,
              refGot: grayStarts(ref, "right")[5] ?? -1,
              detail: "-1 表示缺跨角半段",
            }),
          },
          {
            type: "custom", name: "上边前 5 段与参考最大偏差", expect: 0, tol: 2,
            source: "#100 §6：四边相位与原版一致，不再逐边归零",
            measure: (ref, act) => {
              const e = startsOf(ref, "top");
              const a = startsOf(act, "top");
              return { got: Number(Math.max(...a.map((v, i) => Math.abs(v - e[i]))).toFixed(2)), refGot: 0 };
            },
          },
        ];
      })(),
    ],
  },
  {
    id: "opacity-group-transform",
    report: "#128 §3.1/§3.2",
    probes: [
      { type: "rgb", name: "最内蓝块中心 x=86,y=82", x: 86, y: 82, expect: [52, 47, 70], source: "#128 §3.1 组隔离合成（修复前数值式组栈误弹父组 82,57,74）" },
      { type: "rgb", name: "橙卡中心 x=200,y=140", x: 200, y: 140, expect: [93, 42, 30], source: "#128 §3.1" },
      {
        type: "custom", name: "左半区与参考通道差>32 像素数", expect: 0, tol: 10,
        source: "#128 §3.2：组目标单采样硬台阶修复前 202px（组目标 MSAA 后 0）",
        measure: (ref, act) => {
          const count = (p) => {
            let n = 0;
            for (let y = 0; y < 270; y += 1) for (let x = 0; x < 345; x += 1) {
              if (maxChannel(rgbAt(p, x, y), rgbAt(ref, x, y)) > 32) n += 1;
            }
            return n;
          };
          return { got: count(act), refGot: count(ref), detail: "修复前基线 202" };
        },
      },
      {
        type: "custom", name: "左半区独立颜色数", expect: 13, tol: 5, skipRefCheck: true,
        source: "#128 §3.2：修复前组缓冲单采样仅 4 色（硬台阶无过渡色），组目标 MSAA 后应有边缘过渡色",
        measure: (ref, act) => {
          const uniq = (p) => {
            const set = new Set();
            for (let y = 0; y < 270; y += 1) for (let x = 0; x < 345; x += 1) set.add(rgbAt(p, x, y).join(","));
            return set.size;
          };
          return { got: uniq(act), refGot: uniq(ref), detail: "参考图 261 色为解析 AA、量级不同，只断言过渡色存在" };
        },
      },
    ],
  },
  {
    id: "text-fill-color",
    report: "#132 §1/§3",
    probes: [
      {
        type: "custom", name: "第二个 L 墨迹框高", expect: 20, tol: 0,
        source: "#132 §1：第二个 L 修复前 12x19（kern 归因误缩放 0.933），与第一个 L 同为 20",
        measure: (ref, act) => {
          const boxOf = (png, index) => {
            const ink = new Array(png.width).fill(false);
            for (let x = 0; x < png.width; x += 1) {
              for (let y = 30; y <= 61; y += 1) if (rgbAt(png, x, y)[0] > 120) { ink[x] = true; break; }
            }
            const segs = [];
            let s = -1;
            for (let x = 0; x <= png.width; x += 1) {
              if (ink[x] && s < 0) s = x;
              if (!ink[x] && s >= 0) { segs.push([s, x - 1]); s = -1; }
            }
            const seg = segs.filter(([a, b]) => b - a >= 1)[index] || [0, 0];
            let top = 999, bottom = -1;
            for (let x = seg[0]; x <= seg[1]; x += 1) for (let y = 30; y <= 61; y += 1) {
              if (rgbAt(png, x, y)[0] > 120) { top = Math.min(top, y); bottom = Math.max(bottom, y); }
            }
            return { top, height: bottom - top + 1 };
          };
          return { got: boxOf(act, 3).height, refGot: boxOf(ref, 3).height, detail: "修复前基线 19（y=37 顶行整行缺失）" };
        },
      },
      {
        type: "custom", name: "第二个 L 墨迹框顶边", expect: 37, tol: 0,
        source: "#132 §1：第二个 L 修复前顶边 y=38（锚基线等比缩），应与原版同在 y=37",
        measure: (ref, act) => {
          const topOf = (png) => {
            const ink = new Array(png.width).fill(false);
            for (let x = 0; x < png.width; x += 1) {
              for (let y = 30; y <= 61; y += 1) if (rgbAt(png, x, y)[0] > 120) { ink[x] = true; break; }
            }
            const segs = [];
            let s = -1;
            for (let x = 0; x <= png.width; x += 1) {
              if (ink[x] && s < 0) s = x;
              if (!ink[x] && s >= 0) { segs.push([s, x - 1]); s = -1; }
            }
            const seg = segs.filter(([a, b]) => b - a >= 1)[3] || [0, 0];
            let top = 999;
            for (let x = seg[0]; x <= seg[1]; x += 1) for (let y = 30; y <= 61; y += 1) {
              if (rgbAt(png, x, y)[0] > 120) top = Math.min(top, y);
            }
            return top;
          };
          return { got: topOf(act), refGot: topOf(ref), detail: "修复前基线 38" };
        },
      },
    ],
  },
];

// ---------- 出图（缺失 / 过期才重跑） ----------
function newestMtime(target) {
  let newest = 0;
  const walk = (p) => {
    if (!existsSync(p)) return;
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const name of readdirSync(p)) walk(path.join(p, name));
    } else if (st.mtimeMs > newest) newest = st.mtimeMs;
  };
  walk(target);
  return newest;
}

function runNode(args, label) {
  const r = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: "utf8" });
  if (r.status !== 0) {
    const msg = (r.stderr || r.stdout || "").trim().split("\n").slice(-4).join(" | ");
    throw new Error(`${label} 失败（exit ${r.status}）：${msg}`);
  }
}

function prepareRender(id) {
  const runtime = path.join("out", "runtime", `${id}.json`);
  const render = path.join("out", "render", id, "render.png");
  // 只在缺表时补跑：已有运行表是 conformance 口径的一部分，
  // 并行开发中的 compat/src 变动不在这里擅自重算（会让 --case 单跑因布局差异退出 1）。
  if (!existsSync(runtime)) runNode(["tools/runtime-layout.mjs", "--case", id, "--emit-dir", "out/runtime"], "runtime-layout");

  const deps = [runtime, path.join("golden", `${id}.json`), "tools/render-golden.mjs", "src"];
  const renderStale = !existsSync(render) || deps.some((d) => newestMtime(d) > statSync(render).mtimeMs);
  if (renderStale) {
    const report = path.join(os.tmpdir(), `typora-pixel-probes-${id}.json`);
    runNode(["tools/render-golden.mjs", "--case", id, "--golden", runtime, "--text", "--report", report], "render-golden");
  }
  if (!existsSync(render)) throw new Error(`缺少出图 ${render}`);
  return render;
}

function loadPng(file) {
  if (!existsSync(file)) throw new Error(`缺少截图 ${file}`);
  return PNG.sync.read(readFileSync(file));
}

// ---------- 判定 ----------
function evaluate(probe, ref, act) {
  let got;
  let refGot;
  let detail = "";
  let expect = probe.expect;
  let tol = probe.tol ?? RGB_TOL;
  if (probe.tolRatio) tol = undefined;
  if (probe.type === "rgb") {
    got = rgbAt(act, probe.x, probe.y);
    refGot = rgbAt(ref, probe.x, probe.y);
  } else if (probe.type === "modal") {
    got = modalColor(act, probe.x, probe.y, probe.radius ?? 4);
    refGot = modalColor(ref, probe.x, probe.y, probe.radius ?? 4);
  } else {
    ({ got, refGot, detail = "" } = probe.measure(ref, act));
  }

  if (expect === null) {
    expect = refGot; // 颜色像素数 / 边框像素数：期望值直接取原版参考图
    tol = probe.tolRatio === 0.2 ? pct(Array.isArray(refGot) ? Math.max(...refGot) : refGot) : tol;
  }

  const okAct = close(got, expect, tol);
  const okRef = probe.skipRefCheck || refGot === null || refGot === undefined || close(refGot, expect, tol);
  const parts = [`got=${fmt(got)}`, `expect=${fmt(expect)}`];
  // 信息项：报告明确列为「已知平台差距、保持现状」的读数只打印，不做门槛。
  if (probe.info) {
    if (tol !== undefined) parts.push(`tol=${fmt(tol)}`);
    if (refGot !== undefined && refGot !== null) parts.push(`ref=${fmt(refGot)}`);
    if (detail) parts.push(detail);
    return { name: probe.name, info: true, line: parts.join("  "), source: probe.source };
  }
  if (tol !== undefined) parts.push(`tol=${fmt(tol)}`);
  if (refGot !== undefined && refGot !== null) parts.push(`ref=${fmt(refGot)}`);
  if (detail) parts.push(detail);
  if (!okRef) parts.push("参考图与报告期望不符（量错位置？）");
  return { name: probe.name, pass: okAct && okRef, line: parts.join("  "), source: probe.source };
}

function main() {
  const args = process.argv.slice(2);
  let only = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--case") only = args[++i];
    else if (args[i] === "--help" || args[i] === "-h") {
      console.log("用法：node tools/pixel-probes.mjs [--case <id>]");
      return 0;
    } else {
      console.error(`[pixel-probes] 未知参数：${args[i]}`);
      return 2;
    }
  }
  if (only && !CASES.some((c) => c.id === only)) {
    console.error(`[pixel-probes] 未知用例：${only}`);
    return 2;
  }

  let pass = 0;
  let fail = 0;
  let caseFail = 0;
  for (const c of CASES) {
    if (only && c.id !== only) continue;
    console.log(`\n[pixel-probes] ${c.id}  ${c.report}`);
    let pngs;
    try {
      const render = prepareRender(c.id);
      const reference = path.join("verify-output", "conformance", c.id, "reference.png");
      pngs = [loadPng(reference), loadPng(render)];
    } catch (error) {
      console.log(`  FAIL 出图/取图失败：${error.message}`);
      fail += 1;
      caseFail += 1;
      continue;
    }
    let localPass = 0;
    for (const probe of c.probes) {
      let result;
      try {
        result = evaluate(probe, ...pngs);
      } catch (error) {
        result = { name: probe.name, pass: false, line: `断言异常：${error.message}`, source: probe.source };
      }
      const label = result.info ? "INFO" : result.pass ? "PASS" : "FAIL";
      console.log(`  ${label} ${result.name}  ${result.line}`);
      console.log(`       出处：${result.source}`);
      if (result.info) continue; // 信息项不计入门槛
      if (result.pass) {
        pass += 1;
        localPass += 1;
      } else fail += 1;
    }
    const counted = c.probes.filter((p) => !p.info).length;
    if (localPass !== counted) caseFail += 1;
    console.log(`  → ${c.id}: ${localPass}/${counted} PASS（信息项不计）`);
  }
  console.log(`\n[pixel-probes] 总计 ${pass}/${pass + fail} PASS，${caseFail} 条用例有 FAIL`);
  return fail === 0 ? 0 : 1;
}

process.exitCode = main();
