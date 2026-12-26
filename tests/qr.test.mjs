// The QR encoder against reference symbols: version, mask choice and every
// module, made once with an independent encoder (node-qrcode 1.5, level M,
// byte mode) and kept as hashes; plus the known format bits of ISO/IEC 18004.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { qrMatrix, qrSvg } from '../webapp/qr.js';

// [text, version, mask, SHA-256 of the modules row by row as 0/1]
const VECTORS = [
 [
  "A",
  1,
  3,
  "2092585037e9da5651bc5530c31a5a1faebf5717f680e96bd47ad1394a60eeed"
 ],
 [
  "https://hub.example.com/#pair=0123-4567-89AB-CDEF-GHJK",
  4,
  2,
  "24d4e6cd9da9184e7c9aa9ee0c067e7f8f78a5a7848035bab81b167e1b5f9671"
 ],
 [
  "https://remote.some-longer-domain.example.org:8443/#pair=ZZZZ-YYYY-XXXX-WWWW-VVVV",
  5,
  1,
  "cae4733cfcbb74127d44c89ce3113266908169e850d972963e5c074f7eea716e"
 ],
 [
  "v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 v7 ",
  7,
  2,
  "77ba62ee75ea576a0b17e959aaf5662793ef845f4280143127c15bb65f56ff47"
 ],
 [
  "é中 é中 é中 é中 é中 é中 é中 é中 é中 é中 é中 é中 é中 é中 é中 é中 é中 é中 é中 é中 ",
  7,
  2,
  "2835738af76b81fede19653926fae65c01867f98f921d50d3832a6a312c9018c"
 ],
 [
  "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  10,
  0,
  "f673820bb5ccd3f0f6035d879c98fa30d6d1f03153cace0b9a23da4e0a681a53"
 ]
];

test('QR symbols match the reference encoder', () => {
  for (const [text, version, mask, hash] of VECTORS) {
    const g = qrMatrix(text);
    assert.equal(g.length, 17 + 4 * version, `version for ${text.slice(0, 20)}`);
    assert.equal(createHash('sha256').update(g.flat().join('')).digest('hex'), hash);
    assert.deepEqual(qrMatrix(text, { mask }), g);
  }
});

test('format information for level M, mask 5 is the published bit string', () => {
  const g = qrMatrix('A', { mask: 5 });
  // Row 8 left of the timing column, then up column 8: bits 14..0.
  const bits = [0, 1, 2, 3, 4, 5, 7, 8].map((c) => g[8][c]).concat([7, 5, 4, 3, 2, 1, 0].map((r) => g[r][8])).join('');
  assert.equal(bits, '100000011001110');
});

test('the SVG has a quiet zone and no outside text; too long input is refused', () => {
  const svg = qrSvg('https://x.example/#pair="><script>');
  assert.match(svg, /^<svg [^>]*viewBox="0 0 \d+ \d+"/);
  assert.ok(!svg.includes('script'));
  assert.throws(() => qrMatrix('x'.repeat(214)));
});
