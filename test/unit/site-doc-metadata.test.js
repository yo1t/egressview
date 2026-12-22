'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { DOC_METADATA, addDocMetadata } = require('../../scripts/site-doc-metadata');

const root = path.join(__dirname, '..', '..');
const documents = fs.readdirSync(path.join(root, 'docs')).filter(name => name.endsWith('.md'));

describe('公開する文書の検索結果向けの説明', () => {
  it('すべての文書に説明があり、無くなった文書の説明が残っていない', () => {
    assert.deepEqual(Object.keys(DOC_METADATA).sort(), [...documents].sort());
  });

  it('説明は文書ごとに違い、日本語の文書は日本語で書かれている', () => {
    const descriptions = Object.values(DOC_METADATA).map(entry => entry.description);
    assert.equal(new Set(descriptions).size, descriptions.length);
    for (const [name, { description }] of Object.entries(DOC_METADATA)) {
      assert.equal(/[ぁ-んァ-ヶ]/.test(description), name.endsWith('.ja.md'), name);
      // Longer text is cut off in a search result.
      assert.ok(description.length <= (name.endsWith('.ja.md') ? 100 : 160), `${name}: ${description.length}`);
    }
  });

  it('言語と説明をfront matterとして足し、本文は変えない', () => {
    const out = addDocMetadata('# 見出し\n', 'setup-yamaha.ja.md');
    assert.match(out, /^---\nlang: ja\ntitle: "Yamaha RTX/);
    assert.match(out, /\ndescription: "/);
    assert.ok(out.endsWith('\n---\n# 見出し\n'));
    assert.match(addDocMetadata('# x\n', 'setup-yamaha.md'), /^---\nlang: en\n/);
    assert.match(addDocMetadata('# x\n', 'README.md'), /\npermalink: \/docs\/\n/);
  });

  it('レイアウトは、ページの言語をhtml要素に書く', () => {
    const layout = fs.readFileSync(path.join(root, 'site', '_layouts', 'default.html'), 'utf8');
    assert.match(layout, /<html lang="\{\{ page\.lang \| default: site\.lang/);
  });

  it('ガイドを開いても、ほかのホストからスクリプトを読み込まない', () => {
    const layout = fs.readFileSync(path.join(root, 'site', '_layouts', 'default.html'), 'utf8');
    assert.doesNotMatch(layout, /<script[^>]+src=/);
  });
});
