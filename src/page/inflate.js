/**
 * 纯 JS inflate（gzip/zlib）：compiled.json.gz 与 gzip 入包的 assets 共用。
 * 从 boot.js 抽出供 wx-globals 的 fetch 透明解压与 boot 的 compiled 解压共用同一实现。
 */
/**
 * 纯 JS inflate（gzip/zlib）：微信包内 compiled 编码文本再 gzip 一层，
 * 运行时解压只需这一个几 KB 的解码器（共享 runtime 一次实现）。已对
 * level 0/1/6/9、空输入与随机数据做往返验证。
 */
export function inflateGzip(bytes) {
  let bytePos = 0;
  let bitBuf = 0;
  let bitCnt = 0;
  const readBit = () => {
    if (bitCnt === 0) { bitBuf = bytes[bytePos++]; bitCnt = 8; }
    const value = bitBuf & 1;
    bitBuf >>= 1;
    bitCnt--;
    return value;
  };
  const readBits = (count) => {
    let value = 0;
    for (let i = 0; i < count; i++) value |= readBit() << i;
    return value;
  };
  const buildTable = (lengths) => {
    const counts = new Array(16).fill(0);
    for (const len of lengths) if (len) counts[len]++;
    const offsets = new Array(16).fill(0);
    for (let len = 1; len < 15; len++) offsets[len + 1] = offsets[len] + counts[len];
    const symbols = new Array(lengths.length).fill(0);
    for (let sym = 0; sym < lengths.length; sym++) {
      const len = lengths[sym];
      if (len) symbols[offsets[len]++] = sym;
    }
    return { counts, symbols };
  };
  const decodeSymbol = (table) => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= 15; len++) {
      code |= readBit();
      const count = table.counts[len];
      if (code - first < count) return table.symbols[index + (code - first)];
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error('inflate: invalid huffman code');
  };
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const flg = bytes[3];
    bytePos = 10;
    if (flg & 4) { const xlen = bytes[bytePos] | (bytes[bytePos + 1] << 8); bytePos += 2 + xlen; }
    if (flg & 8) while (bytes[bytePos++]) { /* FNAME */ }
    if (flg & 16) while (bytes[bytePos++]) { /* FCOMMENT */ }
    if (flg & 2) bytePos += 2;
  } else if (bytes[0] === 0x78) {
    bytePos = 2;
  } else {
    throw new Error('inflate: unsupported container');
  }
  const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  const out = [];
  let lastBlock = false;
  while (!lastBlock) {
    lastBlock = readBit() === 1;
    const type = readBits(2);
    if (type === 0) {
      bitCnt = 0; bitBuf = 0;
      const len = bytes[bytePos] | (bytes[bytePos + 1] << 8);
      bytePos += 4;
      for (let i = 0; i < len; i++) out.push(bytes[bytePos++]);
      continue;
    }
    let litTable;
    let distTable;
    if (type === 1) {
      const litLengths = new Array(288).fill(8);
      for (let i = 144; i < 256; i++) litLengths[i] = 9;
      for (let i = 256; i < 280; i++) litLengths[i] = 7;
      litTable = buildTable(litLengths);
      distTable = buildTable(new Array(32).fill(5));
    } else if (type === 2) {
      const hlit = readBits(5) + 257;
      const hdist = readBits(5) + 1;
      const hclen = readBits(4) + 4;
      const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
      const codeLengths = new Array(19).fill(0);
      for (let i = 0; i < hclen; i++) codeLengths[order[i]] = readBits(3);
      const codeTable = buildTable(codeLengths);
      const lengths = new Array(hlit + hdist).fill(0);
      let idx = 0;
      while (idx < lengths.length) {
        const sym = decodeSymbol(codeTable);
        if (sym < 16) lengths[idx++] = sym;
        else if (sym === 16) {
          const prev = lengths[idx - 1];
          const repeat = 3 + readBits(2);
          for (let i = 0; i < repeat; i++) lengths[idx++] = prev;
        } else if (sym === 17) {
          idx += 3 + readBits(3);
        } else {
          idx += 11 + readBits(7);
        }
      }
      litTable = buildTable(lengths.slice(0, hlit));
      distTable = buildTable(lengths.slice(hlit));
    } else {
      throw new Error('inflate: reserved block type');
    }
    for (;;) {
      const sym = decodeSymbol(litTable);
      if (sym < 256) { out.push(sym); continue; }
      if (sym === 256) break;
      const lenIndex = sym - 257;
      const length = LEN_BASE[lenIndex] + readBits(LEN_EXTRA[lenIndex]);
      const distSym = decodeSymbol(distTable);
      const distance = DIST_BASE[distSym] + readBits(DIST_EXTRA[distSym]);
      const from = out.length - distance;
      for (let i = 0; i < length; i++) out.push(out[from + i]);
    }
  }
  return Uint8Array.from(out);
}
