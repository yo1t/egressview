// A small QR encoder (ISO/IEC 18004): byte mode, error correction level M,
// versions 1-10, which holds 213 bytes. Written here rather than fetched or
// added as a package because what it draws is the key to the second sign-in
// step: it must not leave the page.

// Per version: error-correction bytes per block, then [blocks, data bytes].
const BLOCKS = [
  null,
  [10, [1, 16]], [16, [1, 28]], [26, [1, 44]], [18, [2, 32]], [24, [2, 43]],
  [16, [4, 27]], [18, [4, 31]], [22, [2, 38], [2, 39]], [22, [3, 36], [2, 37]], [26, [4, 43], [1, 44]],
];
const ALIGNMENT = [
  null,
  [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
];
const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  r => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => (r * c) % 2 + (r * c) % 3 === 0,
  (r, c) => ((r * c) % 2 + (r * c) % 3) % 2 === 0,
  (r, c) => ((r + c) % 2 + (r * c) % 3) % 2 === 0,
];

// Multiplication in GF(256) with the QR polynomial 0x11d.
function multiply(a, b) {
  let product = 0;
  for (let bit = 7; bit >= 0; bit -= 1) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((b >>> bit) & 1) * a;
  }
  return product;
}

function correctionBytes(data, count) {
  const divisor = new Array(count).fill(0);
  divisor[count - 1] = 1;
  let root = 1;
  for (let i = 0; i < count; i += 1) {
    for (let j = 0; j < count; j += 1) {
      divisor[j] = multiply(divisor[j], root) ^ (divisor[j + 1] || 0);
    }
    root = multiply(root, 2);
  }
  const remainder = new Array(count).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder.shift();
    remainder.push(0);
    divisor.forEach((value, i) => { remainder[i] ^= multiply(value, factor); });
  }
  return remainder;
}

function dataCapacity(version) {
  return BLOCKS[version].slice(1).reduce((sum, [count, size]) => sum + count * size, 0);
}

function pickVersion(length) {
  for (let version = 1; version < BLOCKS.length; version += 1) {
    const countBits = version < 10 ? 8 : 16;
    if (4 + countBits + length * 8 <= dataCapacity(version) * 8) return version;
  }
  throw new Error('Too long for a QR code');
}

function codewords(bytes, version) {
  const bits = [];
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  push(4, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  bytes.forEach(byte => push(byte, 8));
  const capacity = dataCapacity(version);
  push(0, Math.min(4, capacity * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);

  const [correction, ...groups] = BLOCKS[version];
  const blocks = [];
  let offset = 0;
  for (const [count, size] of groups) {
    for (let i = 0; i < count; i += 1) {
      const block = data.slice(offset, offset + size);
      offset += size;
      blocks.push({ block, extra: correctionBytes(block, correction) });
    }
  }
  const out = [];
  const longest = Math.max(...blocks.map(({ block }) => block.length));
  for (let i = 0; i < longest; i += 1) {
    for (const { block } of blocks) if (i < block.length) out.push(block[i]);
  }
  for (let i = 0; i < correction; i += 1) blocks.forEach(({ extra }) => out.push(extra[i]));
  return out;
}

function checkBits(value, length, polynomial) {
  let rest = value;
  const degree = Math.floor(Math.log2(polynomial));
  for (let i = 0; i < degree; i += 1) rest = (rest << 1) ^ ((rest >>> (degree - 1)) * polynomial);
  return ((value << degree) | rest) & ((1 << length) - 1);
}

function penalty(grid) {
  const size = grid.length;
  let score = 0;
  const columns = grid.map((_row, c) => grid.map(row => row[c]));
  for (const line of [...grid, ...columns]) {
    let run = 1;
    for (let i = 1; i <= size; i += 1) {
      if (i < size && line[i] === line[i - 1]) { run += 1; continue; }
      if (run >= 5) score += run - 2;
      run = 1;
    }
    const text = line.map(Number).join('');
    for (const finder of ['10111010000', '00001011101']) {
      for (let at = text.indexOf(finder); at >= 0; at = text.indexOf(finder, at + 1)) score += 40;
    }
  }
  let dark = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (grid[r][c]) dark += 1;
      if (r && c && grid[r][c] === grid[r - 1][c] && grid[r][c] === grid[r][c - 1] &&
          grid[r][c] === grid[r - 1][c - 1]) score += 3;
    }
  }
  return score + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
}

/**
 * @param {string} text
 * @returns {boolean[][]} rows of modules, true for dark; no quiet zone
 */
export function qrModules(text) {
  const bytes = [...new TextEncoder().encode(text)];
  const version = pickVersion(bytes.length);
  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => new Array(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    grid[r][c] = Boolean(dark);
    fixed[r][c] = true;
  };

  for (let i = 0; i < size; i += 1) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [row, column] of [[3, 3], [3, size - 4], [size - 4, 3]]) {
    for (let r = -4; r <= 4; r += 1) {
      for (let c = -4; c <= 4; c += 1) {
        const ring = Math.max(Math.abs(r), Math.abs(c));
        set(row + r, column + c, ring !== 2 && ring !== 4);
      }
    }
  }
  const centres = ALIGNMENT[version];
  const last = centres.length - 1;
  centres.forEach((row, i) => centres.forEach((column, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let r = -2; r <= 2; r += 1) {
      for (let c = -2; c <= 2; c += 1) set(row + r, column + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
    }
  }));
  if (version >= 7) {
    const bits = checkBits(version, 18, 0x1f25);
    for (let i = 0; i < 18; i += 1) {
      const long = size - 11 + (i % 3);
      const short = Math.floor(i / 3);
      set(short, long, (bits >>> i) & 1);
      set(long, short, (bits >>> i) & 1);
    }
  }
  const drawFormat = mask => {
    // Level M is 00, so the five data bits are the mask number alone.
    const bits = checkBits(mask, 15, 0x537) ^ 0x5412;
    const bit = i => (bits >>> i) & 1;
    for (let i = 0; i <= 5; i += 1) set(i, 8, bit(i));
    set(7, 8, bit(6));
    set(8, 8, bit(7));
    set(8, 7, bit(8));
    for (let i = 9; i < 15; i += 1) set(8, 14 - i, bit(i));
    for (let i = 0; i < 8; i += 1) set(8, size - 1 - i, bit(i));
    for (let i = 8; i < 15; i += 1) set(size - 15 + i, 8, bit(i));
    set(size - 8, 8, true);
  };
  drawFormat(0);

  const data = codewords(bytes, version);
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const upward = ((right + 1) & 2) === 0;
      const r = upward ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (fixed[r][c]) continue;
        grid[r][c] = index < data.length * 8 && ((data[index >>> 3] >>> (7 - (index & 7))) & 1) === 1;
        index += 1;
      }
    }
  }

  const flip = mask => grid.forEach((row, r) => row.forEach((_dark, c) => {
    if (!fixed[r][c] && MASKS[mask](r, c)) grid[r][c] = !grid[r][c];
  }));
  let best = { mask: 0, score: Infinity };
  for (let mask = 0; mask < MASKS.length; mask += 1) {
    flip(mask);
    drawFormat(mask);
    const score = penalty(grid);
    if (score < best.score) best = { mask, score };
    flip(mask);
  }
  flip(best.mask);
  drawFormat(best.mask);
  return grid;
}

/** The code as an SVG, dark on white with the quiet zone scanners need. */
export function qrSvg(text, label) {
  const modules = qrModules(text);
  const margin = 4;
  const edge = modules.length + margin * 2;
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('viewBox', `0 0 ${edge} ${edge}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  svg.setAttribute('shape-rendering', 'crispEdges');
  const back = document.createElementNS(namespace, 'rect');
  back.setAttribute('width', String(edge));
  back.setAttribute('height', String(edge));
  back.setAttribute('fill', '#fff');
  const dark = document.createElementNS(namespace, 'path');
  dark.setAttribute('fill', '#000');
  dark.setAttribute('d', modules.map((row, r) => row.map((on, c) => (
    on ? `M${c + margin} ${r + margin}h1v1h-1z` : ''
  )).join('')).join(''));
  svg.append(back, dark);
  return svg;
}
