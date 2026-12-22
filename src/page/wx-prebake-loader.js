// PREBAKE-1 B1b：微信分包 prebake.bin.gz 运行期读取器（纯 JS，可在 Node 用 mock wx FS 单测）。
// 复用 wx-globals.js 的 readPackaged（分包多候选路径解析，不改其任何行为）与 inflate.js 的 inflateGzip；
// 返回与 prebake-table.js 控制器兼容的 fetch 形状 { ok, status, json(), text() }。
import { readPackaged, decodeUtf8 } from "./wx-globals.js";
import { inflateGzip } from "./inflate.js";

function toUint8Array(data) {
  if (data == null) return null;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

export function readWxPrebakeText(wxObj, url, packageRoot = "") {
  if (!wxObj || typeof url !== "string" || !url) return null;
  const raw = readPackaged(wxObj, url, true, packageRoot);
  if (raw == null) return null;
  if (typeof raw === "string") return raw; // 防御：mock/平台直接返回文本时直接用
  let bytes = toUint8Array(raw);
  if (!bytes || bytes.byteLength === 0) return null;
  // 直接请求 .gz 时 readPackaged 首段按原路径读到的是 gzip 原始字节（其内部透明解压只针对无 .gz 后缀请求）；
  // 按 gzip magic 0x1f 0x8b 自判解压，压缩/未压缩字节都安全。
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = inflateGzip(bytes);
  }
  return decodeUtf8(bytes);
}

export function createWxPrebakeFetchImpl({ wx, packageRoot = "" } = {}) {
  const wxObj = wx || (typeof globalThis !== "undefined" ? globalThis.wx : null);
  return async function wxPrebakeFetch(url) {
    try {
      const text = readWxPrebakeText(wxObj, String(url || ""), packageRoot);
      if (text == null) {
        return { ok: false, status: 404, json: async () => { throw new Error("[wx-prebake] file not found: " + url); } };
      }
      return {
        ok: true,
        status: 200,
        text: async () => text,
        json: async () => JSON.parse(text),
      };
    } catch {
      // 解压失败/解析失败按非 ok 响应返回（控制器归 http-missing/fetch-error 网络类可重试，不永久卡死）
      return { ok: false, status: 500, json: async () => { throw new Error("[wx-prebake] read/decode failed"); } };
    }
  };
}
