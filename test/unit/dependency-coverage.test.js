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

  // A listed directory with a solution covers the projects the solution names.
  function dependabotCovers(dir) {
    if (dependabot.includes(`- "${dir}"`)) return true;
    for (const [, listed] of dependabot.matchAll(/^\s*- "(\/apps\/[^"]+)"/gm)) {
      const abs = path.join(root, listed);
      if (!fs.existsSync(abs)) continue;
      for (const name of fs.readdirSync(abs).filter((n) => /\.slnx?$/.test(n))) {
        const solution = fs.readFileSync(path.join(abs, name), 'utf8');
        for (const [, project] of solution.matchAll(/Path="([^"]+\.csproj)"/g)) {
          if (`${listed}/${path.posix.dirname(project)}` === dir) return true;
        }
      }
    }
    return false;
  }

  it('NuGetの各プロジェクトはDependabotが更新し、毎日の監査が読む', () => {
    for (const file of lockFiles) {
      const dir = `/${path.posix.dirname(file)}`;
      assert.ok(dependabotCovers(dir), `${dir} is not covered by dependabot.yml`);
      assert.ok(audit.includes(`--lockfile=${file}`), `${file} is not scanned by dependency-audit.yml`);
    }
  });

  it('参照し合うプロジェクトは、ソリューションでまとめて更新する', () => {
    // Updating Core alone left dependents' lock files stale (NU1004, #1030).
    assert.ok(dependabot.includes('- "/apps/agent-windows"\n'));
    assert.ok(!dependabot.includes('- "/apps/agent-windows/src/EgressView.Agent.Core"'));
  });

  it('コンテナのベースイメージもDependabotが更新する', () => {
    assert.match(dependabot, /package-ecosystem: "docker"/);
  });
});
