'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const root = path.join(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');
const ui = ['apps', 'agent-windows', 'src', 'EgressView.Agent.Ui'];
const about = read(...ui, 'AboutWindow.xaml.cs');

describe('About EgressView Agent for Windows', () => {
  it('names the same holder and years as the README', () => {
    for (const readme of ['README.md', 'README.ja.md']) assert.match(read(readme), /2024-2026 Yoichi Takizawa/);
    assert.match(about, /"Copyright © 2024-2026 Yoichi Takizawa"/);
    assert.doesNotMatch(about, /EgressView contributors/);
  });

  it('gives the license the package gives, and says that a commercial one exists', () => {
    assert.equal(JSON.parse(read('package.json')).license, 'AGPL-3.0-only');
    assert.match(about, /"GNU AGPL v3\.0"/);
    for (const [language, commercial] of [['en', 'A commercial license is available separately'], ['ja', '商用ライセンスは別途提供しています']]) {
      const strings = read(...ui, 'Resources', `Strings.${language}.xaml`);
      assert.doesNotMatch(strings, /or-later/);
      assert.ok(strings.includes(`<system:String x:Key="AboutCommercialLicense">${commercial}</system:String>`), language);
    }
  });

  it('links to sections that the READMEs have', () => {
    assert.match(read('README.md'), /^## License$/m);
    assert.match(read('README.ja.md'), /^## ライセンス$/m);
    assert.ok(about.includes('/blob/main/README.ja.md#' + encodeURIComponent('ライセンス')));
    assert.ok(about.includes('"#license"'));
  });
});
