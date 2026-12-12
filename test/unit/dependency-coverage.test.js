'use strict';

// Every locked NuGet project must be both updated by Dependabot and scanned by
// the daily audit; a new project added without either would be silently
// unwatched, which is how the Windows Agent went unscanned between pull
// requests until 2026-12-12.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const dependabot = fs.readFileSync(path.join(root, '.github', 'dependabot.yml'), 'utf8');
const audit = fs.readFileSync(path.join(root, '.github', 'workflows', 'dependency-audit.yml'), 'utf8');
const lockFiles = execFileSync('git', ['ls-files', '*packages.lock.json'], { cwd: root, encoding: 'utf8' })
  .trim().split('\n').filter(Boolean);

describe('dependency coverage', () => {
  it('NuGetのlockファイルがある', () => {
    assert.ok(lockFiles.length >= 1);
  });

  it('NuGetの各プロジェクトはDependabotが更新し、毎日の監査が読む', () => {
    for (const file of lockFiles) {
      const dir = `/${path.posix.dirname(file)}`;
      assert.ok(dependabot.includes(`- "${dir}"`), `${dir} is not in dependabot.yml`);
      assert.ok(audit.includes(`--lockfile=${file}`), `${file} is not scanned by dependency-audit.yml`);
    }
  });

  it('コンテナのベースイメージもDependabotが更新する', () => {
    assert.match(dependabot, /package-ecosystem: "docker"/);
  });
});
