'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const kev = require('../../src/kev-catalog');

function catalog(n, extra = []) {
  const vulnerabilities = Array.from({ length: n }, (_, i) => ({
    cveID: `CVE-2020-${String(10000 + i)}`, vendorProject: 'Example', product: 'Widget',
    vulnerabilityName: 'Example Widget flaw', dateAdded: '2020-01-01', knownRansomwareCampaignUse: 'Unknown',
  }));
  return { catalogVersion: '2026.12.15', dateReleased: '2026-12-15T15:00:00.000Z', vulnerabilities: [...vulnerabilities, ...extra] };
}

let dir;
beforeEach(() => {
  kev._resetForTest();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kev-'));
  kev.initDb(path.join(dir, 'kev.db'));
});
afterEach(() => {
  kev._resetForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('kev-catalog', () => {
  it('壊れた・ほとんど空の一覧は受け付けない', () => {
    assert.throws(() => kev.parseCatalog({}), /no vulnerabilities/);
    assert.throws(() => kev.parseCatalog(catalog(5)), /only 5/);
  });

  it('渡したCVE番号のうち、一覧にあるものだけを返す', () => {
    assert.equal(kev.knownAmong([]).size, 0);
    kev.storeCatalog(kev.parseCatalog(catalog(120)), 1000);
    assert.deepEqual([...kev.knownAmong(['CVE-2020-10003', 'CVE-1999-0001', 'CVE-2020-10003'])], ['CVE-2020-10003']);
  });

  it('CVE番号の形でない行やメーカー名の無い行は捨てる', () => {
    const parsed = kev.parseCatalog(catalog(100, [
      { cveID: 'not-a-cve', vendorProject: 'X', product: 'Y' },
      { cveID: 'CVE-2026-0001', product: 'Y' },
    ]));
    assert.equal(parsed.entries.length, 100);
  });

  it('初回の取得では何も「新しい」としない。2回目からは増えた項目だけ返す', () => {
    const first = kev.storeCatalog(kev.parseCatalog(catalog(120)), 1000);
    assert.deepEqual(first, [], '初回に1800件を新着として知らせない');
    const added = kev.storeCatalog(kev.parseCatalog(catalog(120, [
      { cveID: 'CVE-2026-0001', vendorProject: 'QNAP', product: 'QTS', dateAdded: '2026-12-16', knownRansomwareCampaignUse: 'Known' },
    ])), 2000);
    assert.deepEqual(added.map(e => e.cveID), ['CVE-2026-0001']);
    assert.equal(added[0].ransomware, 'Known');
    assert.equal(kev.getStats().count, 121);
    assert.equal(kev.findEntries({ vendorTest: v => v === 'QNAP' }).length, 1);
  });

  it('取得に成功したら24時間、失敗したら1時間は取りに行かない', async () => {
    kev._setHttp(async () => ({ data: JSON.stringify(catalog(120)) }));
    const t0 = Date.parse('2026-12-17T00:00:00Z');
    const H = 3600 * 1000;
    assert.deepEqual(await kev.refresh({ now: t0 }), []);
    assert.equal(kev.needsRefresh(t0 + 23 * H), false);
    assert.equal(kev.needsRefresh(t0 + 24 * H), true);

    kev._setHttp(async () => { const e = new Error('bad'); e.response = { status: 503 }; throw e; });
    const t = t0 + 25 * H;
    assert.deepEqual(await kev.refresh({ now: t }), []);
    assert.equal(kev.getStats().lastError, 'HTTP 503');
    assert.equal(kev.needsRefresh(t + 30 * 60 * 1000), false);
    assert.equal(kev.needsRefresh(t + 61 * 60 * 1000), true);
  });

  it('オフラインでは取りに行かない', async () => {
    let called = false;
    kev._setHttp(async () => { called = true; return { data: '{}' }; });
    kev.setOfflinePolicy({ allows: () => false });
    try {
      assert.deepEqual(await kev.refresh({ force: true }), []);
      assert.equal(called, false);
    } finally {
      kev.setOfflinePolicy(null);
    }
  });
});
