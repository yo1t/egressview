'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { readAgentSource } = require('../helpers/agent-macos-sources.js');

const delegate = readAgentSource('AgentAppDelegate.swift');
const presence = readAgentSource('AgentDockPresence.swift');
const guide = readAgentSource('ExtensionApprovalGuideWindow.swift');
const between = (source, from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `${from} … ${to}`);
  return source.slice(start, end);
};

describe('ウィンドウを開いている間だけDockに出る (P3-220)', () => {
  it('⌘Qはウィンドウを閉じるだけで、終了に付いていない', () => {
    assert.match(delegate, /item\(closeWindowsTitle, action: #selector\(closeAllWindows\), key: "q"\)/);
    assert.equal((delegate.match(/key: "q"/g) || []).length, 1);
    assert.match(delegate, /item\(L\("Quit EgressView Agent\.\.\."\), action: #selector\(quit\)\)\)/);
    const close = between(presence, 'func closeAllWindows', '\n    }\n');
    assert.doesNotMatch(close, /terminate/);
    assert.match(close, /attachedSheet/);
  });

  it('完全な終了は確認してから監視を止める', () => {
    const quit = between(delegate, '@objc private func quit()', '\n    }\n');
    assert.ok(quit.indexOf('runModal()') < quit.indexOf('controller.pause()'));
    assert.match(quit, /guard alert\.runModal\(\) == \.alertFirstButtonReturn else \{ return \}/);
  });

  // The installer and Homebrew ask the app to quit before they replace it.
  it('macOSやインストーラーからの終了は止めない', () => {
    assert.doesNotMatch(delegate, /applicationShouldTerminate\b/);
  });

  it('動いている間に開き直すと、ウィンドウがなければメイン画面を出す', () => {
    const reopen = between(delegate, 'func applicationShouldHandleReopen', '\n    }\n');
    assert.match(reopen, /guard !dockPresence\.hasOpenWindow else \{ return true \}\s+openObservations\(\)\s+return false/);
  });

  it('記録しているときだけ「記録は続く」と書く', () => {
    assert.match(delegate, /case \.fullActive, \.lightweight: return true\s+default: return false/);
    assert.match(delegate, /isRecording \? L\("Close All Windows \(Recording Continues\)"\) : L\("Close All Windows \(Keep Running\)"\)/);
    assert.match(delegate, /closeWindowsItem\?\.title = closeWindowsTitle/);
  });

  it('3種類のウィンドウを、手前に出す前に数える', () => {
    for (const name of ['openObservations', 'openSettings']) {
      const body = between(delegate, `@objc private func ${name}()`, '\n    }\n');
      assert.ok(body.indexOf('windowWillOpen(window)') > 0 && body.indexOf('windowWillOpen(window)') < body.indexOf('controller.show()'), name);
    }
    assert.ok(guide.indexOf('windowWillOpen(panel)') < guide.indexOf('NSApp.activate('));
    assert.match(guide, /orderOut\(nil\)\s+dockPresence\.windowWasRemoved\(panel\)/);
  });
});
