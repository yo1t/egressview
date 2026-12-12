'use strict';

// The semgrep rules ASH runs are pinned to a commit of semgrep-rules so CI
// results depend only on the commit being scanned (on 2026-12-12 registry
// rules changed under unchanged code and failed every pull request for hours).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const pin = JSON.parse(fs.readFileSync(path.join(root, '.ash', 'semgrep-pin.json'), 'utf8'));
const ashConfig = fs.readFileSync(path.join(root, '.ash', '.ash.yaml'), 'utf8');
const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');

describe('ASH semgrep pin', () => {
  it('ルールは特定のコミットとルールIDで固定されている', () => {
    assert.match(pin.commit, /^[0-9a-f]{40}$/);
    assert.equal(pin.repository, 'https://github.com/semgrep/semgrep-rules.git');
    assert.ok(pin.rules.length > 100);
    assert.equal(new Set(pin.rules).size, pin.rules.length);
  });

  it('ASHはregistryではなく組み立てたファイルを読み、CIはスキャン前に組み立てる', () => {
    assert.match(ashConfig, /config: \.ash\/semgrep\/owasp-top-ten\.yaml/);
    assert.doesNotMatch(ashConfig, /config: p\//);
    const build = ci.indexOf('python3 scripts/ash-semgrep-rules.py');
    const scan = ci.indexOf('ash --mode local');
    assert.ok(build > 0 && build < scan);
  });

  it('semgrepの抑止はファイルから読んだときのID（ash.semgrep.）で書かれている', () => {
    for (const [, id] of ashConfig.matchAll(/rule_id: '([^']+)'/g)) {
      if (/^(SECRET-|CKV)/.test(id)) continue;
      assert.match(id, /^ash\.semgrep\./, id);
      assert.ok(pin.rules.includes(id.slice('ash.semgrep.'.length)), `${id} is not a pinned rule`);
    }
  });

  it('組み立てたルール（再配布できない）はリポジトリに入らない', () => {
    const tracked = execFileSync('git', ['ls-files', '.ash'], { cwd: root, encoding: 'utf8' });
    assert.deepEqual(tracked.trim().split('\n').sort(), ['.ash/.ash.yaml', '.ash/semgrep-pin.json']);
  });
});
