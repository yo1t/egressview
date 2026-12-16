'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { canonicalVendor, isComponentMaker, vendorsMatch } = require('../../src/vendor-match');

describe('vendor-match（KEVのメーカー名とOUIのメーカー名）', () => {
  it('本番で見つかったメーカー名の組を同じと判定する', () => {
    const pairs = [
      ['Apple', 'Apple, Inc.'],
      ['ASUS', 'ASUSTek COMPUTER INC.'],
      ['Cisco', 'Cisco Systems, Inc'],
      ['QNAP', 'QNAP Systems, Inc.'],
      ['NETGEAR', 'NETGEAR'],
      ['Microsoft', 'Microsoft Corporation'],
      ['Samsung', 'Samsung Electronics Co.,Ltd'],
      ['TP-Link', 'TP-LINK TECHNOLOGIES CO.,LTD.'],
      ['D-Link', 'D-Link International'],
      ['Synology', 'Synology Incorporated'],
      ['Hikvision', 'Hangzhou Hikvision Digital Technology Co.,Ltd.'],
      ['Zyxel', 'Zyxel Communications Corporation'],
      ['Ubiquiti', 'Ubiquiti Inc'],
      ['Google', 'Google, Inc.'],
      ['Fortinet', 'Fortinet, Inc.'],
      ['LG', 'LG Electronics (Mobile Communications)'],
    ];
    for (const [kev, oui] of pairs) assert.ok(vendorsMatch(kev, oui), `${kev} ↔ ${oui}`);
  });

  it('HPとHPEは別のメーカーとして扱う', () => {
    assert.equal(canonicalVendor('Hewlett Packard Enterprise (HPE)'), 'hpe');
    assert.equal(canonicalVendor('HP Inc.'), 'hp');
    assert.ok(!vendorsMatch('Hewlett Packard Enterprise (HPE)', 'HP Inc.'));
  });

  it('部品メーカーや名前の一部だけの一致は当てない', () => {
    assert.ok(isComponentMaker('Espressif Inc.'));
    assert.ok(!vendorsMatch('Espressif', 'Espressif Inc.'), '部品メーカーは製品の作り手ではない');
    assert.ok(!vendorsMatch('LG', 'LG Innotek'));
    assert.ok(!vendorsMatch('Apple', 'Applied Materials'));
    assert.ok(!vendorsMatch('', 'Apple, Inc.'));
    assert.ok(!vendorsMatch('Apple', null));
  });
});
