'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const { agentRoot } = require('../helpers/agent-macos-sources.js');

const read = (...parts) => fs.readFileSync(path.join(agentRoot, ...parts), 'utf8');
const sharing = read('Sources', 'EgressViewAgentCore', 'NotificationMuteSharing.swift');
const notifier = read('Xcode', 'Host', 'AgentUserNotifier.swift');

// The person's note about a mute is theirs (P3-216 C2-S). The request type
// has no field for one, and the sharing code never reads it.
describe('止めた通知をHubとそろえる（Mac）', () => {
  it('メモと止めた回数をHubへ送るコードがない', () => {
    assert.doesNotMatch(sharing, /\.note\b|\.held\b/);
    const sync = read('Sources', 'EgressViewAgentCore', 'NotificationMuteSync.swift');
    assert.doesNotMatch(sync, /\bnote\b/i);
  });

  it('初めはオフで、Hubへの送信がオフの間は送らない', () => {
    assert.match(sharing, /var isEnabled = false/);
    const controller = read('Xcode', 'Host', 'NotificationMuteSharingController.swift');
    assert.match(controller, /mayShare: \{ \[delivery\] in delivery\.isEnabled \}/);
  });

  it('止める・戻す操作は、その場で記録してから送る', () => {
    const tell = notifier.slice(notifier.indexOf('private func tellHub'));
    assert.match(tell.slice(0, 400), /noteChangesForHub[\s\S]*\.sync\(asks: false\)/);
    assert.equal(notifier.match(/tellHub\(\)/g).length, 3);
  });

  it('プライバシー文書に、送る項目がすべて載っている', () => {
    for (const file of ['agent-privacy.md', 'agent-privacy.ja.md']) {
      const text = fs.readFileSync(path.join(agentRoot, '..', '..', 'docs', file), 'utf8');
      for (const field of ['requestNumber', 'changeId', 'device', 'ports', 'changedAt', 'expiresAt', 'baseRevision']) {
        assert.ok(text.includes(`\`${field}\``), `${file}: ${field}`);
      }
    }
  });
});
