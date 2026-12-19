'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const table = require('../../src/data/cisco-kev-releases.json');
const { normalizeCiscoRelease } = require('../../src/cisco-releases');
const { affectedReleases, buildTable } = require('../../scripts/build-cisco-kev-releases');
const vulnMessages = require('../../src/vuln-messages');

const csaf = {
  product_tree: {
    branches: [{
      category: 'vendor', name: 'Cisco', branches: [
        {
          category: 'product_family', name: 'IOS', product: { product_id: 'F1', name: 'Cisco IOS ' },
          branches: [{ category: 'service_pack', name: '15.5(3)M9', product: { product_id: 'P1', name: '15.5(3)M9' } }],
        },
        {
          category: 'product_family', name: 'Cisco IOS XE Software',
          branches: [{ category: 'service_pack', name: '17.3.4a', product: { product_id: 'P2', name: '17.3.4a' } }],
        },
        {
          category: 'product_family', name: 'Cisco IOS XE Catalyst SD-WAN',
          branches: [{ category: 'service_pack', name: '16.9.1', product: { product_id: 'P3', name: '16.9.1' } }],
        },
      ],
    }],
  },
  vulnerabilities: [
    { cve: 'CVE-2025-20352', product_status: { known_affected: ['F1', 'P1', 'P2', 'P3', 'P9'] } },
    { cve: 'CVE-2099-1', product_status: { known_affected: ['F1'] } },
  ],
};

describe('cisco-kev-releases: 一覧の作成', () => {
  it('版が1つずつ書かれたものだけを、系列ごとに取り出す', () => {
    assert.deepEqual(affectedReleases(csaf, 'CVE-2025-20352'), { ios: ['15.5(3)M9'], iosXe: ['17.3.4a'] });
    assert.deepEqual(affectedReleases(csaf, 'CVE-2099-1'), { ios: [], iosXe: [] });
  });

  it('版の無い項目は入れず、修正版が対象の一覧にあれば止まる', () => {
    const row = (cve, ios) => ({ cve, name: 'n', advisory: 'cisco-sa-x', affected: { ios, iosXe: [] } });
    const meta = { checkedAt: '2026-12-19', kevCatalogVersion: '1' };
    const built = buildTable([row('CVE-2099-1', []), row('CVE-2025-20352', ['15.5(3)M9'])], meta);
    assert.deepEqual(built.entries.map(e => e.cve), ['CVE-2025-20352']);
    assert.deepEqual(built.releases.ios, { '15.5(3)M9': [0] });
    assert.throws(() => buildTable([row('CVE-2025-20352', ['15.9(3)M12'])], meta), /not the fixed release/);
  });

  it('版の書き方をそろえる', () => {
    for (const [from, to] of [['17.03.04a', '17.3.4a'], ['03.16.05.S', '3.16.5S'], ['16.12.10', '16.12.10'], ['15.5(3)M9', '15.5(3)M9']]) {
      assert.equal(normalizeCiscoRelease(from), to);
    }
  });
});

describe('cisco-kev-releases: 同梱の一覧', () => {
  it('添字・出典・版の書き方がそろっている', () => {
    for (const entry of table.entries) {
      assert.match(entry.cve, /^CVE-\d{4}-\d{4,}$/);
      assert.match(entry.url, /^https:\/\/sec\.cloudapps\.cisco\.com\/security\/center\/content\/CiscoSecurityAdvisory\/cisco-sa-/);
    }
    for (const [family, releases] of Object.entries(table.releases)) {
      for (const [release, indexes] of Object.entries(releases)) {
        assert.equal(normalizeCiscoRelease(release), release);
        for (const i of indexes) assert.ok(table.entries[i]?.families.includes(family), `${release} ${i}`);
      }
    }
  });
});

describe('cisco-kev-releases: 通知の文面', () => {
  const affected = [
    { id: 'CVE-2025-20352', condition: 'snmp', fixedIn: '15.9(3)M12', url: 'https://example.com/a' },
    { id: 'CVE-2018-0171', condition: null, fixedIn: null, url: 'https://example.com/b' },
  ];
  const input = { kind: 'cisco', name: 'c841m', firmware: { model: 'C841M', version: '15.5(3)M9' }, affected };

  it('条件と修正版を書き、ヤマハの案内を混ぜない', () => {
    const ja = vulnMessages.firmwareAffected(input, 'ja');
    assert.match(ja, /SNMPが有効な場合/);
    assert.match(ja, /15\.9\(3\)M12 で修正/);
    assert.match(ja, /条件は勧告を参照/);
    assert.doesNotMatch(ja, /ヤマハ|Rev\./);
    assert.match(vulnMessages.firmwareAffected(input, 'en'), /fixed in 15\.9\(3\)M12/);
  });

  it('多いときは10件までにし、残りの件数を書く', () => {
    const many = Array.from({ length: 13 }, (_, i) => ({ ...affected[1], id: `CVE-2018-${1000 + i}` }));
    assert.match(vulnMessages.firmwareAffected({ ...input, affected: many }, 'ja'), /ほか3件/);
  });
});
