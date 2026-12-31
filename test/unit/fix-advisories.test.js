'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  advisoriesOf, changeId, compareVersions, exactPins, fixedVersion, inRange, lockChanges, pullRequestBody, raisePins,
} = require('../../scripts/fix-advisories');

const NOW = Date.parse('2026-12-31T03:00:00Z');
const daysAgo = (days) => new Date(NOW - days * 86_400_000).toISOString();
const advisory = (severity, range, extra = {}) => ({
  severity, range, title: 'made-up advisory', url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', ...extra,
});
const locked = (version, extra = {}) => ({
  version, resolved: `https://registry.npmjs.org/example/-/example-${version}.tgz`, integrity: `sha512-${version}`, ...extra,
});

describe('fix-advisories: 範囲の読み取り', () => {
  it('アドバイザリの範囲に入る版と入らない版を分ける', () => {
    assert.equal(inRange('8.23.3', '>=8.0.0 <8.23.4'), true);
    assert.equal(inRange('8.23.4', '>=8.0.0 <8.23.4'), false);
    assert.equal(inRange('7.5.15', '>= 8.0.0, < 8.23.4 || <7.5.16'.replace(',', '')), true);
    assert.equal(inRange('1.2.3', '<=1.2.3'), true);
    assert.equal(inRange('1.2.3', '=1.2.3'), true);
    assert.equal(inRange('1.2.3', '1.2.4'), false);
    assert.equal(inRange('1.2.3', '*'), true);
  });

  it('読めない範囲は、直っていると見なさずに止まる', () => {
    for (const range of ['^1.2.0', '1.x', '', '>=1.0.0 <2.0.0 || ', '1.0.0 - 2.0.0']) {
      assert.throws(() => inRange('5.0.0', range), /Unreadable advisory range/, range);
    }
  });

  it('版を数として比べ、プレリリースは正式版より前に置く', () => {
    assert.ok(compareVersions('1.10.0', '1.9.9') > 0);
    assert.ok(compareVersions('2.0.0-rc.1', '2.0.0') < 0);
    assert.throws(() => compareVersions('1.0', '1.0.0'), /Not a version/);
  });
});

describe('fix-advisories: 上げる版の選び方', () => {
  const times = {
    '8.23.1': daysAgo(60), '8.23.2': daysAgo(13), '8.23.4': daysAgo(12), '8.24.0-beta.1': daysAgo(11),
    '8.24.0': daysAgo(0.2), '9.0.0': daysAgo(30),
  };

  it('同じメジャーの中で、すべてのアドバイザリが直っている最も低い版を選ぶ', () => {
    const advisories = [advisory('high', '>=8.0.0 <8.23.2'), advisory('high', '>=8.0.0 <8.23.4')];
    assert.equal(fixedVersion({ current: '8.23.1', advisories, times, now: NOW }), '8.23.4');
  });

  it('highの修正はすぐ取り、moderateとlowは1日待つ', () => {
    const range = '<8.24.0';
    assert.equal(fixedVersion({ current: '8.23.4', advisories: [advisory('high', range)], times, now: NOW }), '8.24.0');
    assert.equal(fixedVersion({ current: '8.23.4', advisories: [advisory('moderate', range)], times, now: NOW }), null);
    assert.equal(fixedVersion({ current: '8.23.4', advisories: [advisory('low', range)], times, now: NOW + 86_400_000 }), '8.24.0');
  });

  it('新しいメジャーでしか直らないものは、人に任せる', () => {
    assert.equal(fixedVersion({ current: '8.23.4', advisories: [advisory('critical', '<9.0.0')], times, now: NOW }), null);
  });
});

describe('fix-advisories: overridesで固定した版', () => {
  it('入れ子の固定も見つけ、範囲指定には触らない', () => {
    const pins = exactPins({ hono: '4.13.16', parser: '>=4.2.7', client: { '.': '6.0.0', ws: '8.23.1' }, 'ws@7': '7.5.1', '@a/b@1': '1.0.0' });
    assert.deepEqual(pins.map((pin) => [pin.name, pin.version]), [
      ['hono', '4.13.16'], ['client', '6.0.0'], ['ws', '8.23.1'], ['ws', '7.5.1'], ['@a/b', '1.0.0'],
    ]);
  });

  it('該当する固定だけを上げる', () => {
    const manifest = { overrides: { hono: '4.13.16', client: { ws: '8.23.1' } } };
    const raised = raisePins({
      manifest,
      advisories: new Map([['ws', [advisory('high', '>=8.0.0 <8.23.4')]]]),
      timesOf: () => ({ '8.23.1': daysAgo(60), '8.23.4': daysAgo(12) }),
      now: NOW,
    });
    assert.deepEqual(raised, [{ name: 'ws', from: '8.23.1', to: '8.23.4' }]);
    assert.deepEqual(manifest, { overrides: { hono: '4.13.16', client: { ws: '8.23.4' } } });
  });
});

describe('fix-advisories: 変わったものの確認', () => {
  const lock = (packages) => ({ packages: { '': { name: 'root' }, ...packages } });

  it('変わったパッケージを並べ、同じ変更には同じ印を付ける', () => {
    const before = lock({ 'node_modules/a': locked('1.0.0'), 'node_modules/b/node_modules/a': locked('1.0.0'), 'node_modules/@s/c': locked('2.0.0') });
    const after = lock({ 'node_modules/a': locked('1.0.1'), 'node_modules/b/node_modules/a': locked('1.0.1') });
    const changes = lockChanges(before, after);
    assert.deepEqual(changes, [{ name: '@s/c', from: '2.0.0', to: null }, { name: 'a', from: '1.0.0', to: '1.0.1' }]);
    assert.equal(changeId(changes), changeId(lockChanges(before, after)));
    assert.notEqual(changeId(changes), changeId(changes.slice(1)));
  });

  it('npmのregistry以外から来るもの、checksumのないものは止める', () => {
    const before = lock({ 'node_modules/a': locked('1.0.0') });
    for (const extra of [{ resolved: 'https://example.net/a.tgz' }, { resolved: 'https://registry.npmjs.org.example.net/a.tgz' }, { integrity: undefined }]) {
      assert.throws(() => lockChanges(before, lock({ 'node_modules/a': locked('1.0.1', extra) })), /does not come from the npm registry/);
    }
  });

  it('版が同じで中身だけ変わったものは止める', () => {
    assert.throws(() => lockChanges(
      lock({ 'node_modules/a': locked('1.0.0') }),
      lock({ 'node_modules/a': locked('1.0.0', { integrity: 'sha512-other' }) }),
    ), /changed its contents/);
  });
});

describe('fix-advisories: PRの本文', () => {
  it('外から来た文字列で、人への通知やリンクを起こさない', () => {
    const found = advisoriesOf({
      vulnerabilities: {
        a: { via: [{ name: '@someone/a', ...advisory('high', '<2.0.0', { title: '`@someone` see [x](https://example.net)\n# heading', url: 'https://example.net/x' }) }, 'b'] },
      },
    });
    const body = pullRequestBody({
      found, remaining: new Map(), now: NOW,
      changes: [{ name: '@someone/a', from: '1.0.0', to: '2.0.1', published: daysAgo(3) }],
    });
    const outside = body.replace(/`[^`]*`/g, '');
    assert.ok(!outside.includes('@someone'));
    assert.ok(!outside.includes('example.net'));
    assert.match(body, /`2\.0\.1` \*\*\(major\)\*\* \| 2026-12-28 \(3 days ago\)/);
    assert.match(body, /read its release notes before merging/);
  });
});

describe('毎日の監査のworkflow', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'dependency-audit.yml'), 'utf8');
  const [auditJob, fixJob] = workflow.split(/^ {2}fix:$/m);

  it('修正のjobだけがpushとPRの権限を持ち、最後のstepまでtokenを渡さない', () => {
    assert.ok(!/contents: write|pull-requests: write/.test(auditJob));
    assert.match(fixJob, /persist-credentials: false/);
    assert.equal(fixJob.split('github.token').length, 2);
    assert.ok(fixJob.indexOf('github.token') > fixJob.indexOf('npm audit signatures'));
  });

  it('署名を確かめてからPRを出し、マージも反映もしない', () => {
    assert.ok(fixJob.indexOf('npm audit signatures') < fixJob.indexOf('gh pr create'));
    assert.ok(!/gh pr merge|--auto|deploy-/.test(fixJob));
  });
});
