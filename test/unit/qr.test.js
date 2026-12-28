// Unit tests for public/js/qr.js (P3-226)
//
// The expected pictures were read back with an independent scanner (macOS
// CIDetector) for 13 lengths, versions 1 to 10, when the encoder was written.
// These hashes hold it to what was scanned.
'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'qr.js'), 'utf8');
const TEXT = 'otpauth://totp/EgressView%3Ahub.example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=EgressView-'.repeat(3);
const hash = grid => crypto.createHash('sha256')
  .update(grid.map(row => row.map(Number).join('')).join('\n')).digest('hex').slice(0, 16);

let qrModules;
before(async () => {
  ({ qrModules } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`));
});

describe('QRコード', () => {
  it('読み取りを確かめた図から変わっていない', () => {
    const expected = [
      [1, 21, 'fd01cf331dafb356'], // pragma: allowlist secret
      [20, 25, '2082d907314936c4'], // pragma: allowlist secret
      [40, 29, '2f8805ced47b9a23'], // pragma: allowlist secret
      [60, 33, '5dc8b1e79c12d81e'], // pragma: allowlist secret
      [80, 37, 'cf12e22a52cfbb53'], // pragma: allowlist secret
      [100, 41, '9075bbf99aa68589'], // pragma: allowlist secret
      [120, 45, '3e42b38504751b53'], // pragma: allowlist secret
      [150, 49, '5c7ab13196470b20'], // pragma: allowlist secret
      [175, 53, 'd8fa4b90edf272d2'], // pragma: allowlist secret
      [213, 57, '2afa28da835c0fb4'], // pragma: allowlist secret
    ];
    for (const [length, size, digest] of expected) {
      const grid = qrModules(TEXT.slice(0, length));
      assert.equal(grid.length, size, `${length} bytes`);
      assert.equal(hash(grid), digest, `${length} bytes`);
    }
  });

  it('入りきらない長さは断る', () => {
    assert.doesNotThrow(() => qrModules('a'.repeat(213)));
    assert.throws(() => qrModules('a'.repeat(214)), /Too long/);
  });
});
