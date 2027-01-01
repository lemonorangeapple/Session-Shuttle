// Minimal zero-dependency QR Code encoder (ISO/IEC 18004)
// Supports Byte mode, Error Correction Level L, Versions 1..10 (up to 271 UTF-8 bytes)

const VERSION_TABLE = [
  null,
  // v: [totalDataCodewords, ecCodewordsPerBlock, [[numBlocks, dataCodewordsPerBlock], ...], alignCenters]
  [19, 7, [[1, 19]], []],
  [34, 10, [[1, 34]], [6, 18]],
  [55, 15, [[1, 55]], [6, 22]],
  [80, 20, [[1, 80]], [6, 26]],
  [108, 26, [[1, 108]], [6, 30]],
  [136, 18, [[2, 68]], [6, 34]],
  [156, 20, [[2, 78]], [6, 22, 38]],
  [194, 24, [[2, 97]], [6, 24, 42]],
  [232, 30, [[2, 116]], [6, 26, 46]],
  [274, 18, [[2, 68], [2, 69]], [6, 28, 50]],
];

// GF(256) with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return Array.from(res);
}

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSION_TABLE.length; v++) {
    const totalData = VERSION_TABLE[v][0];
    const countBits = v <= 9 ? 8 : 16;
    const totalBits = totalData * 8;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= totalBits) return v;
  }
  throw new Error(`QR 编码内容过长（${byteLen} 字节），当前最大支持 271 字节`);
}

function pushBits(bits, value, length) {
  for (let i = length - 1; i >= 0; i--) {
    bits.push((value >>> i) & 1);
  }
}

function encodeDataCodewords(bytes, version) {
  const [totalDataCodewords] = VERSION_TABLE[version];
  const bits = [];
  // Byte mode indicator: 0100
  pushBits(bits, 0b0100, 4);
  const countBits = version <= 9 ? 8 : 16;
  pushBits(bits, bytes.length, countBits);
  for (const b of bytes) {
    pushBits(bits, b, 8);
  }
  const maxBits = totalDataCodewords * 8;
  const terminator = Math.min(4, maxBits - bits.length);
  pushBits(bits, 0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    codewords.push(val);
  }
  let padToggle = 0;
  while (codewords.length < totalDataCodewords) {
    codewords.push(padToggle % 2 === 0 ? 0xec : 0x11);
    padToggle++;
  }
  return codewords;
}

function buildFinalCodewords(dataCodewords, version) {
  const [, ecPerBlock, groups] = VERSION_TABLE[version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [numBlocks, dataLen] of groups) {
    for (let i = 0; i < numBlocks; i++) {
      const block = dataCodewords.slice(offset, offset + dataLen);
      offset += dataLen;
      dataBlocks.push(block);
      ecBlocks.push(rsRemainder(block, ecPerBlock));
    }
  }
  const result = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) result.push(block[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const block of ecBlocks) {
      result.push(block[i]);
    }
  }
  return result;
}

function createEmptyMatrix(size) {
  return Array.from({ length: size }, () => Array(size).fill(null));
}

function placeFinder(matrix, isFunc, top, left) {
  const size = matrix.length;
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      let dark = false;
      if (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) {
        if (dr === 0 || dr === 6 || dc === 0 || dc === 6) {
          dark = true;
        } else if (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4) {
          dark = true;
        }
      }
      matrix[r][c] = dark;
      isFunc[r][c] = true;
    }
  }
}

function placeAlignment(matrix, isFunc, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const r = centerR + dr;
      const c = centerC + dc;
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      matrix[r][c] = dist !== 1;
      isFunc[r][c] = true;
    }
  }
}

function bchFormatBits(ecBits, mask) {
  const data = (ecBits << 3) | mask;
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version) {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 12);
  }
  return (version << 12) | rem;
}

function placeFormatInfo(matrix, isFunc, mask) {
  const size = matrix.length;
  // Error correction level L = 01
  const bits = bchFormatBits(0b01, mask);
  for (let i = 0; i <= 5; i++) {
    matrix[8][i] = Boolean((bits >>> (14 - i)) & 1);
    isFunc[8][i] = true;
  }
  matrix[8][7] = Boolean((bits >>> 8) & 1);
  isFunc[8][7] = true;
  matrix[8][8] = Boolean((bits >>> 7) & 1);
  isFunc[8][8] = true;
  matrix[7][8] = Boolean((bits >>> 6) & 1);
  isFunc[7][8] = true;
  for (let i = 9; i <= 14; i++) {
    matrix[14 - i][8] = Boolean((bits >>> (14 - i)) & 1);
    isFunc[14 - i][8] = true;
  }

  for (let i = 0; i <= 7; i++) {
    matrix[size - 1 - i][8] = Boolean((bits >>> (14 - i)) & 1);
    isFunc[size - 1 - i][8] = true;
  }
  for (let i = 8; i <= 14; i++) {
    matrix[8][size - 15 + i] = Boolean((bits >>> (14 - i)) & 1);
    isFunc[8][size - 15 + i] = true;
  }
  // Dark module
  matrix[size - 8][8] = true;
  isFunc[size - 8][8] = true;
}

function placeVersionInfo(matrix, isFunc, version) {
  if (version < 7) return;
  const size = matrix.length;
  const bits = bchVersionBits(version);
  for (let i = 0; i < 18; i++) {
    const bit = Boolean((bits >>> i) & 1);
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    matrix[b][a] = bit;
    isFunc[b][a] = true;
    matrix[a][b] = bit;
    isFunc[a][b] = true;
  }
}

function maskCondition(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function penaltyScore(matrix) {
  const n = matrix.length;
  let score = 0;

  // Rule 1: adjacent modules in row/col of same color
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (matrix[r][c] === matrix[r][c - 1]) {
        run++;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (matrix[r][c] === matrix[r - 1][c]) {
        run++;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = matrix[r][c];
      if (v === matrix[r][c + 1] && v === matrix[r + 1][c] && v === matrix[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  // Rule 4: balance of dark vs light
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) dark++;
    }
  }
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  const version = chooseVersion(bytes.length);
  const size = 17 + version * 4;
  const dataCodewords = encodeDataCodewords(bytes, version);
  const finalCodewords = buildFinalCodewords(dataCodewords, version);

  const dataBits = [];
  for (const cw of finalCodewords) {
    pushBits(dataBits, cw, 8);
  }

  const base = createEmptyMatrix(size);
  const isFunc = Array.from({ length: size }, () => Array(size).fill(false));

  placeFinder(base, isFunc, 0, 0);
  placeFinder(base, isFunc, 0, size - 7);
  placeFinder(base, isFunc, size - 7, 0);

  const centers = VERSION_TABLE[version][3];
  for (const r of centers) {
    for (const c of centers) {
      if (isFunc[r][c]) continue;
      placeAlignment(base, isFunc, r, c);
    }
  }

  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    if (!isFunc[6][i]) {
      base[6][i] = dark;
      isFunc[6][i] = true;
    }
    if (!isFunc[i][6]) {
      base[i][6] = dark;
      isFunc[i][6] = true;
    }
  }

  placeFormatInfo(base, isFunc, 0);
  placeVersionInfo(base, isFunc, version);

  // Place data bits in zigzag order
  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!isFunc[r][c]) {
          base[r][c] = bitIdx < dataBits.length ? Boolean(dataBits[bitIdx++]) : false;
        }
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 masks and pick the lowest penalty
  let bestMatrix = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row) => row.slice());
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskCondition(mask, r, c)) {
          candidate[r][c] = !candidate[r][c];
        }
      }
    }
    placeFormatInfo(candidate, isFunc, mask);
    const sc = penaltyScore(candidate);
    if (sc < bestScore) {
      bestScore = sc;
      bestMatrix = candidate;
    }
  }
  return bestMatrix;
}

export function renderQrAscii(text, quiet = 2) {
  const matrix = encodeQrMatrix(text);
  const n = matrix.length;
  const total = n + quiet * 2;
  const get = (r, c) => {
    const mr = r - quiet;
    const mc = c - quiet;
    if (mr < 0 || mr >= n || mc < 0 || mc >= n) return false;
    return matrix[mr][mc];
  };

  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = '';
    for (let c = 0; c < total; c++) {
      const top = get(r, c);
      const bottom = r + 1 < total ? get(r + 1, c) : false;
      if (top && bottom) line += '█';
      else if (top && !bottom) line += '▀';
      else if (!top && bottom) line += '▄';
      else line += ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

export function renderQrSvgDataUrl(text, scale = 4, quiet = 2) {
  const matrix = encodeQrMatrix(text);
  const n = matrix.length;
  const total = (n + quiet * 2) * scale;
  const rects = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) {
        rects.push(`<rect x="${(c + quiet) * scale}" y="${(r + quiet) * scale}" width="${scale}" height="${scale}"/>`);
      }
    }
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${total}" height="${total}">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<g fill="#000000">${rects.join('')}</g>` +
    `</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}
