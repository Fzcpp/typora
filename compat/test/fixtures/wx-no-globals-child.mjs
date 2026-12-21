import assert from 'node:assert/strict';

const NativeEncoder = globalThis.TextEncoder;
const NativeDecoder = globalThis.TextDecoder;
assert.equal(typeof NativeEncoder, 'function', 'test oracle requires native TextEncoder');
assert.equal(typeof NativeDecoder, 'function', 'test oracle requires native TextDecoder');
// 预触发 Node 内置 undici 的懒全局（Headers/Request/Response/fetch）：否则删除 TextDecoder 后
// 安装 shim 时访问 typeof globalThis.Headers 会触发 undici 懒加载并因内部 TextDecoder 缺失报错（非产品路径）。
void globalThis.fetch; void globalThis.Headers; void globalThis.Request; void globalThis.Response;
delete globalThis.TextEncoder;
delete globalThis.TextDecoder;
delete globalThis.fetch; delete globalThis.Headers; delete globalThis.Request; delete globalThis.Response;
assert.equal(typeof globalThis.TextEncoder, 'undefined');
assert.equal(typeof globalThis.TextDecoder, 'undefined');

const wasmKernel = await import(process.env.A1_WX_WASM_URL);
const textRegistry = await import(process.env.A1_WX_REGISTRY_URL);
const wxGlobals = await import(process.env.A1_WX_GLOBALS_URL);
await import(process.env.A1_WX_BOOT_URL);

const samples = [
  '',
  'ASCII',
  '中文é',
  '😀𠮷🚀',
  'a' + String.fromCharCode(0xD800) + 'b',
  String.fromCharCode(0xDC00),
  String.fromCharCode(0xD800),
  '混合🚀中文' + String.fromCharCode(0xD83D)
];
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const nativeEnc = new NativeEncoder();
const nativeDec = new NativeDecoder('utf-8');
const bundle = { text: '中文😀' + String.fromCharCode(0xD800) + '🚀', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };
const preInstallBundleHex = hex(wasmKernel.encodeTextBundleBytes(bundle));

// 未安装任何 shim 前：懒包装器首次使用应回退纯 JS 编解码，不依赖 globalThis 构造器。
const fallbackEnc = wxGlobals.createLazyTextEncoder();
const fallbackDec = wxGlobals.createLazyTextDecoder('utf-8');
for (const sample of samples) {
  const expected = nativeEnc.encode(sample);
  const expectedHex = hex(expected);
  assert.equal(hex(fallbackEnc.encode(sample)), expectedHex, 'fallback encoder mismatch');
  assert.equal(hex(wxGlobals.encodeUtf8(sample)), expectedHex, 'encodeUtf8 fallback mismatch');
  assert.equal(fallbackDec.decode(expected), nativeDec.decode(expected), 'fallback decoder mismatch');
}

// 安装 wx shim 全局后：全局类与懒包装器均须与原生逐字节一致。
let responseData = '';
const fakeWx = {
  getSystemInfoSync: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 3 }),
  request(opts) { opts.success({ statusCode: 200, data: responseData }); }
};
const globals = wxGlobals.installWxGlobals(fakeWx);
assert.equal(typeof globalThis.TextEncoder, 'function');
assert.equal(typeof globalThis.TextDecoder, 'function');
const installedEnc = new globalThis.TextEncoder();
const installedDec = new globalThis.TextDecoder('utf-8');
const lazyEnc = wxGlobals.createLazyTextEncoder();
const lazyDec = wxGlobals.createLazyTextDecoder('utf-8');
for (const sample of samples) {
  const expected = nativeEnc.encode(sample);
  const expectedHex = hex(expected);
  assert.equal(hex(installedEnc.encode(sample)), expectedHex, 'installed shim encoder mismatch');
  assert.equal(hex(lazyEnc.encode(sample)), expectedHex, 'lazy shim encoder mismatch');
  assert.equal(hex(wxGlobals.encodeUtf8(sample)), expectedHex, 'encodeUtf8 shim mismatch');
  assert.equal(installedDec.decode(expected), nativeDec.decode(expected), 'installed shim decoder mismatch');
  assert.equal(lazyDec.decode(expected), nativeDec.decode(expected), 'lazy shim decoder mismatch');
  assert.equal(wxGlobals.decodeUtf8(expected), nativeDec.decode(expected), 'decodeUtf8 shim mismatch');

  const response = new globals.window.Response(sample, { status: 200 });
  assert.equal(hex(new Uint8Array(await response.arrayBuffer())), expectedHex, 'ResponseShim arrayBuffer mismatch');
  responseData = sample;
  const fetched = await globals.fetch('https://example.invalid/asset');
  assert.equal(hex(new Uint8Array(await fetched.arrayBuffer())), expectedHex, 'makeResponse arrayBuffer mismatch');
}

// wasm-kernel 顶层懒编码器实际路径（encodeTextBundleBytes 内 textEncoder.encode）。
const bundleHex = hex(wasmKernel.encodeTextBundleBytes(bundle));

// text-registry 顶层懒编码器实际路径（preload 统计 utf8Length）。
const vpBits = textRegistry.viewportBitsOf({ width: 320, height: 240 });
const styleKey = textRegistry.styleCompactKeyOf({ fontSize: '14px', lineHeight: '20px', fontFamily: 'Arial' });
const preload = textRegistry.createTextRegistry({ viewportBits: vpBits }).preload([{
  fontKey: 'font-key-a', styleCompactKey: styleKey, text: 'AB',
  variant: { numeric: '', features: '', kerning: '', key: '' },
  viewportBits: vpBits, metricsRev: 0,
  metrics: { width: 20, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, xHeight: 7, trimWidth: 20, chWidth: 8, spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20 },
  advances: [10, 10]
}]);

console.log(JSON.stringify({ ok: true, preInstallBundleHex, bundleHex, preload }));
