'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { ownerFamily } = require('../../src/owner-families');

describe('owner-families', () => {
  it('同じ会社の別の名前を1つにまとめる', () => {
    for (const [family, names] of Object.entries({
      Amazon: ['Amazon.com, Inc.', 'Amazon Technologies Inc.', ' Amazon Data Services South Africa', 'AMAZON-AP-RESOURCES-JP',
        'A100 ROW GmbH', 'AWS Asia Pacific (Seoul) Region', 'AWS-TPE'],
      Google: ['Google LLC', 'Google International, LLC', 'MNT-GOOG-PROD', 'Google Asia Pacific Pte. Ltd. (GAPPL)'],
      Microsoft: ['Microsoft Corporation', 'MICROSOFT-MAINT', 'Microsoft Limited'],
      Akamai: ['Akamai Technologies, Inc.', 'Akamai International B.V.', 'AKAM1-RIPE-MNT'],
      Cloudflare: ['Cloudflare, Inc.', 'MNT-CLOUDFLARE', 'CLOUDFLARE_103_21_244_0'],
      Oracle: ['Oracle Corporation', 'Oracle Public Cloud', 'Oracle Svenska AB'],
      Fastly: ['Fastly, Inc.', 'FASTLY'],
      Apple: ['Apple Inc.', 'Apple South Asia Pte Ltd'],
      Meta: ['Meta Platforms, Inc.', 'Meta Platforms Ireland Limited', 'Facebook, Inc.'],
    })) for (const name of names) assert.equal(ownerFamily(name), family, name);
  });

  it('家庭用回線、だれでも借りられる小さなサーバーの会社、名前が似ているだけの会社はまとめない', () => {
    for (const name of ['Google Fiber Inc.', 'Linode, LLC', 'OVH SAS', 'OVH (NWK)', 'DigitalOcean, LLC', 'Alibaba Cloud LLC',
      'ACEVILLEPTELTD-SG', 'SFDC-AWS-BYOIP', 'Amazonas Telecom', 'AWS Truepower', 'Applesoft', 'Oracle Bone Hosting', 'Fastly Foods']) {
      assert.equal(ownerFamily(name), name);
    }
    assert.equal(ownerFamily(null), null);
    assert.equal(ownerFamily('  '), null);
  });
});
