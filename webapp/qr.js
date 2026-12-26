// A small QR encoder (byte mode, error correction M, versions 1-10: up to 213
// bytes), so the pairing link never leaves this machine to become a picture.
// Follows ISO/IEC 18004; checked against reference symbols in tests/qr.test.mjs.
const M = [
  // [EC codewords per block, [blocks, data codewords], ...] for versions 1-10
  null,
  [10, [1, 16]], [16, [1, 28]], [26, [1, 44]], [18, [2, 32]], [24, [2, 43]],
  [16, [4, 27]], [18, [4, 31]], [22, [2, 38], [2, 39]], [22, [3, 36], [2, 37]], [26, [4, 43], [1, 44]],
];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x = x & 0x80 ? (x << 1) ^ 0x11d : x << 1;
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function ecCodewords(data, n) {
  let gen = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(gen.length + 1).fill(0);
    gen.forEach((g, j) => {
      next[j] ^= g;
      next[j + 1] ^= mul(g, EXP[i]);
    });
    gen = next;
  }
  const rem = [...data, ...new Array(n).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const f = rem[i];
    if (f) gen.forEach((g, j) => (rem[i + j] ^= mul(g, f)));
  }
  return rem.slice(data.length);
}

const dataCapacity = (v) => M[v].slice(1).reduce((n, [count, len]) => n + count * len, 0);

function codewords(bytes, v) {
  const bits = [];
  const put = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  put(4, 4);
  put(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const cap = dataCapacity(v) * 8;
  put(0, Math.min(4, cap - bits.length));
  while (bits.length % 8) bits.push(0);
  for (let pad = 0xec; bits.length < cap; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  const [ecLen, ...groups] = M[v];
  const blocks = [];
  let at = 0;
  for (const [count, len] of groups) for (let i = 0; i < count; i++) blocks.push(data.slice(at, (at += len)));
  const ecs = blocks.map((b) => ecCodewords(b, ecLen));
  const out = [];
  for (let i = 0; i < Math.max(...blocks.map((b) => b.length)); i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ecLen; i++) for (const e of ecs) out.push(e[i]);
  return out;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function bch(value, poly, degree) {
  let d = value << degree;
  for (let i = 31 - Math.clz32(d); i >= degree; i = 31 - Math.clz32(d)) d ^= poly << (i - degree);
  return (value << degree) | d;
}

function build(v, words, mask) {
  const n = 17 + 4 * v;
  const grid = Array.from({ length: n }, () => new Array(n).fill(null));
  const set = (r, c, on) => {
    if (r >= 0 && c >= 0 && r < n && c < n) grid[r][c] = on ? 1 : 0;
  };
  for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
        set(r0 + r, c0 + c, ring === 3 || ring <= 1);
      }
    }
  }
  for (const r of ALIGN[v]) {
    for (const c of ALIGN[v]) {
      if (grid[r][c] !== null) continue;
      for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) set(r + y, c + x, Math.max(Math.abs(y), Math.abs(x)) !== 1);
    }
  }
  for (let i = 8; i < n - 8; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // Format (EC level M = 00) and, from version 7, version information.
  const fmt = bch(mask, 0x537, 10) ^ 0x5412;
  for (let i = 0; i < 15; i++) {
    const on = (fmt >> i) & 1;
    set(i < 6 ? i : i < 8 ? i + 1 : n - 15 + i, 8, on);
    set(8, i < 8 ? n - 1 - i : i < 9 ? 7 : 14 - i, on);
  }
  set(n - 8, 8, 1);
  if (v >= 7) {
    const ver = bch(v, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      set(Math.floor(i / 3), n - 11 + (i % 3), (ver >> i) & 1);
      set(n - 11 + (i % 3), Math.floor(i / 3), (ver >> i) & 1);
    }
  }
  let bit = 0;
  for (let right = n - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) right--;
    for (let k = 0; k < n; k++) {
      const r = up ? n - 1 - k : k;
      for (const c of [right, right - 1]) {
        if (grid[r][c] !== null) continue;
        const on = bit < words.length * 8 ? (words[bit >> 3] >> (7 - (bit & 7))) & 1 : 0;
        bit++;
        grid[r][c] = on ^ (MASKS[mask](r, c) ? 1 : 0);
      }
    }
  }
  return grid;
}

function penalty(g) {
  const n = g.length;
  let score = 0;
  let dark = 0;
  const lines = [...g, ...g.map((_, c) => g.map((row) => row[c]))];
  for (const line of lines) {
    for (let i = 0, run = 1; i < n; i++) {
      if (i + 1 < n && line[i + 1] === line[i]) run++;
      else {
        if (run >= 5) score += run - 2;
        run = 1;
      }
    }
    const s = line.join('');
    for (let i = 0; i + 11 <= n; i++) {
      const w = s.slice(i, i + 11);
      if (w === '10111010000' || w === '00001011101') score += 40;
    }
  }
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      dark += g[r][c];
      if (r + 1 < n && c + 1 < n && g[r][c] === g[r][c + 1] && g[r][c] === g[r + 1][c] && g[r][c] === g[r + 1][c + 1]) score += 3;
    }
  }
  return score + Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
}

/** The QR symbol for `text` as rows of 0/1. `mask` is only for tests. */
export function qrMatrix(text, { mask = null } = {}) {
  const bytes = new TextEncoder().encode(text);
  let v = 1;
  while (v <= 10 && bytes.length + (v < 10 ? 2 : 3) > dataCapacity(v)) v++;
  if (v > 10) throw new Error('Too long for this QR encoder');
  const words = codewords(bytes, v);
  if (mask !== null) return build(v, words, mask);
  let best = null;
  for (let m = 0; m < 8; m++) {
    const g = build(v, words, m);
    const p = penalty(g);
    if (!best || p < best.p) best = { g, p };
  }
  return best.g;
}

/** An SVG string: dark modules on white with the 4-module quiet zone, in both themes. */
export function qrSvg(text) {
  const g = qrMatrix(text);
  const n = g.length + 8;
  let d = '';
  g.forEach((row, r) => row.forEach((on, c) => on && (d += `M${c + 4} ${r + 4}h1v1h-1z`)));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img" aria-label="Pairing QR code"><path fill="#fff" d="M0 0h${n}v${n}H0z"/><path fill="#000" d="${d}"/></svg>`;
}
