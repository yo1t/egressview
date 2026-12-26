'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const host = path.join(__dirname, '../../apps/agent-macos/Xcode/Host');
const read = (name) => fs.readFileSync(path.join(host, name), 'utf8');

describe('Mac Agentの新しい版のお知らせ', () => {
  it('答えるまでほかの処理を止めるダイアログではなく、通知で知らせる', () => {
    const source = read('AgentAppDelegate.swift');
    const start = source.indexOf('func notifyUpdateReady');
    assert.notEqual(start, -1);
    const body = source.slice(start, source.indexOf('\n    }\n', start));
    assert.match(body, /kind: \.newVersion/);
    assert.doesNotMatch(body, /NSAlert|runModal/);
    assert.match(source, /onUpdateReady: \{ \[weak self\] version in self\?\.notifyUpdateReady/);
  });

  it('通知を押すと画面を開く', () => {
    const source = read('AgentAppDelegate.swift');
    assert.match(source, /UNUserNotificationCenter\.current\(\)\.delegate = self/);
    assert.match(source, /didReceive response[\s\S]*openObservations\(\)/);
  });

  it('帯はすべてのタブの上に出し、閉じた版を覚える', () => {
    const view = read('ObservationWindowController.swift');
    assert.ok(view.indexOf('AgentUpdateBanner(') < view.indexOf('switch model.selectedTab'));
    assert.match(read('AgentUpdateController.swift'), /defaults\.set\(availableVersion, forKey: Self\.dismissedVersionKey\)/);
  });
});
