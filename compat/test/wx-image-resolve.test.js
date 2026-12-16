import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { resolveLocalImageSrc } from '../../src/page/wx-globals.js';
import { bytesToBase64, utf8ToBase64 } from '../../src/page/base64.js';

// 模拟 wx 的文件系统：按完整包内路径返回原始字节。
const wxWith = (files) => ({
  getFileSystemManager: () => ({
    readFileSync(file) {
      if (Object.prototype.hasOwnProperty.call(files, file)) return files[file];
      throw new Error('RET_NOT_EXISTS ' + file);
    }
  })
});

test('基础包内图片按 packageRoot 读出并转成 base64 data URL', () => {
  const png = Uint8Array.from([137, 80, 78, 71, 1, 2, 3, 4, 5]);
  const wx = wxWith({ 'games/clash-royale/assets/icons/knight.png': png });
  const out = resolveLocalImageSrc(wx, 'assets/icons/knight.png?v=7', 'games/clash-royale');
  assert.match(out, /^data:image\/png;base64,/);
  assert.deepEqual(Array.from(Buffer.from(out.split(',')[1], 'base64')), Array.from(png));
});

test('子包图片没命中时尝试 .gz，并保留原 MIME 名', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"></svg>';
  const wx = wxWith({ 'lobby/assets/hero.svg.gz': gzipSync(Buffer.from(svg, 'utf8')) });
  const out = resolveLocalImageSrc(wx, 'assets/hero.svg', 'lobby');
  assert.match(out, /^data:image\/svg\+xml;base64,/);
  assert.equal(Buffer.from(out.split(',')[1], 'base64').toString('utf8'), svg);
});

test('URL 编码的 SVG data URI 归一成 base64（wx.createImage 只认 base64 Data URI）', () => {
  const markup = '<svg viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';
  const urlEncoded = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup);
  const out = resolveLocalImageSrc(null, urlEncoded, '');
  assert.match(out, /^data:image\/svg\+xml;base64,/);
  assert.equal(Buffer.from(out.split(',')[1], 'base64').toString('utf8'), markup);
  const already = 'data:image/svg+xml;base64,PHN2Zy8+';
  assert.equal(resolveLocalImageSrc(null, already, ''), already);
});

test('网络 / 普通 data / wxfile 地址原样透传，找不到的相对路径退回带包前缀的路径', () => {
  const wx = wxWith({});
  assert.equal(resolveLocalImageSrc(wx, 'https://example.com/a.png', 'games/x'), 'https://example.com/a.png');
  assert.equal(resolveLocalImageSrc(wx, 'wxfile://tmp/a.png', 'games/x'), 'wxfile://tmp/a.png');
  assert.equal(resolveLocalImageSrc(wx, 'data:image/png;base64,AA==', 'games/x'), 'data:image/png;base64,AA==');
  assert.equal(resolveLocalImageSrc(wx, 'assets/missing.png', 'games/clash-royale'), 'games/clash-royale/assets/missing.png');
});

test('base64 助手对字节与含中文的 SVG 文本都正确', () => {
  assert.equal(bytesToBase64(Uint8Array.from([0, 1, 2, 3])), 'AAECAw==');
  const text = '<svg>皇室</svg>';
  assert.deepEqual(Array.from(Buffer.from(utf8ToBase64(text), 'base64')), Array.from(Buffer.from(text, 'utf8')));
});