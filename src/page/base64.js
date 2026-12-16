const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Encode a byte array (Uint8Array / Buffer / Array<number>) as base64. */
export function bytesToBase64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] & 255;
    const hasB = i + 1 < bytes.length;
    const hasC = i + 2 < bytes.length;
    const b = hasB ? (bytes[i + 1] & 255) : 0;
    const c = hasC ? (bytes[i + 2] & 255) : 0;
    out += B64[(a >> 2) & 63] + B64[((a & 3) << 4 | (b >> 4)) & 63];
    out += hasB ? B64[((b & 15) << 2 | (c >> 6)) & 63] : "=";
    out += hasC ? B64[c & 63] : "=";
  }
  return out;
}

/** Encode a JS string as UTF-8 then base64 (safe for CJK text in SVG markup). */
export function utf8ToBase64(text) {
  const source = String(text == null ? "" : text);
  const bytes = [];
  for (let i = 0; i < source.length; i += 1) {
    let code = source.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < source.length) {
      const next = source.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return bytesToBase64(bytes);
}