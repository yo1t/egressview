'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { readAgentSource } = require('../helpers/agent-macos-sources.js');

const read = readAgentSource;
// The observation window is several files since P3-40; the assertions below
// are about the window's code, not about which file holds it.
const windowSources = [
  'ObservationWindowController.swift', 'AgentMainViewModel.swift',
  'AgentChartComponents.swift', 'AgentTimelineChart.swift',
  'AgentGlobeChart.swift', 'AgentSankeyChart.swift', 'AgentThreatPanel.swift',
];
const window = windowSources.map(read).join('\n');
const collector = read('FullMonitoringCollector.swift');
const appDelegate = read('AgentAppDelegate.swift');
const settings = read('HubDeliveryController.swift');

// Measured 2026-08-20: 41% CPU and 325 MB after a day, with no window open,
// back to 2% and 162 MB on restart. The hosting controller is held for the life
// of the app, so nothing tears the view down when the window closes -- whatever
// keeps working has to be told to stop.
describe('macOS Agent idle cost', () => {
  it('地球儀は画面に出ていないときは回らない', () => {
    // controlActiveState reports whether the *application* is active, not
    // whether this window is on screen, so it never stopped on close.
    assert.match(window, /let isOnScreen: Bool/);
    assert.match(window, /isAnimating: Bool \{\s*\n?\s*isOnScreen && isRunning/);
    assert.match(window, /isOnScreen: model\.isWindowVisible && model\.selectedTab == \.network/);
  });

  it('可視状態はビューへ伝わる', () => {
    // As a plain property the change reached the query throttle and never the
    // view, so the animation carried on regardless.
    assert.match(window, /@Published var isWindowVisible = true/);
  });

  it('ウィンドウを開き直したら可視状態が戻る', () => {
    const show = window.slice(window.indexOf('    func show() {'), window.indexOf('    func updateMonitoringStatus'));
    assert.match(show, /model\.isWindowVisible = true/);
  });

  it('観測到着ごとの画面集計を15秒周期へ集約する', () => {
    assert.doesNotMatch(appDelegate, /observationWindow\?\.noteObservationsAvailable\(\)/);
    assert.doesNotMatch(window, /func noteObservationsAvailable\(\)/);
    assert.match(window, /refreshTimer\.start\(every: 15\)/);
  });

  it('sankeyとタイムラインはNSViewでVoiceOverの要素を持つ', () => {
    // Found on a real Mac (2026-08-23) and fixed twice wrongly before this.
    // The globe is read aloud and these two were not, and the only difference
    // was that the globe is an NSViewRepresentable: the same SwiftUI
    // accessibility modifiers over a Canvas produced nothing VoiceOver would
    // land on. This copies the mechanism that works instead of guessing at
    // another modifier.
    assert.match(window, /struct AgentDrawingAccessibility: NSViewRepresentable/);
    assert.match(window, /override func isAccessibilityElement\(\) -> Bool \{ true \}/);
    assert.match(window, /accessibilityRole\(\) -> NSAccessibility\.Role\? \{ \.image \}/);
    // Behind the drawing, so it must not swallow clicks meant for it.
    assert.match(window, /override func hitTest\(_ point: NSPoint\) -> NSView\? \{ nil \}/);

    const backed = window.match(/\.background\(AgentDrawingAccessibility\(label: summary\)\)/g) || [];
    assert.equal(backed.length, 2, 'expected the sankey and the timeline');
  });

  it('XPC取得は前回の応答を待ち、返らなければ接続を張り直す', () => {
    assert.match(collector, /guard !isDraining else \{ return \}/);
    assert.match(collector, /drainTimeout/);
    // Every exit from a drain must clear the flag, or polling stops for good.
    assert.ok((collector.match(/isDraining = false/g) || []).length >= 4);
  });

  it('SwiftUIウィンドウは表示まで生成せず閉じたら解放する', () => {
    assert.match(appDelegate, /private var observationWindow: ObservationWindowController\?/);
    assert.match(appDelegate, /private var settingsWindow: SettingsWindowController\?/);
    assert.doesNotMatch(appDelegate, /private lazy var (observationWindow|settingsWindow)/);
    assert.match(appDelegate, /self\?\.observationWindow = nil/);
    assert.match(appDelegate, /self\?\.settingsWindow = nil/);
    assert.match(window, /func windowWillClose[\s\S]*?onClose\(\)/);
    assert.match(settings, /func windowWillClose[\s\S]*?onClose\(\)/);
  });

  it('ウィンドウを閉じる処理の中でコントローラを解放しない', () => {
    // AppKit is still closing the window when windowWillClose runs, and the
    // callback drops the last reference to the controller that owns it.
    const settings = read('HubDeliveryController.swift');
    for (const [name, source] of [['observation', window], ['settings', settings]]) {
      const close = source.slice(source.lastIndexOf('func windowWillClose'));
      assert.match(close, /DispatchQueue\.main\.async \{ \[onClose\] in onClose\(\) \}/, name);
    }
  });

  it('地球儀は設定可能な専用NSViewで非同期描画する', () => {
    assert.doesNotMatch(window, /TimelineView\(\.animation/);
    assert.match(window, /private struct AgentGlobeNativeView: NSViewRepresentable/);
    assert.match(window, /private final class AgentGlobeDrawingView: NSView/);
    assert.match(window, /layer\?\.drawsAsynchronously = true/);
    assert.match(window, /case energySaver = 3/);
    assert.match(window, /case low = 5/);
    assert.match(window, /case smooth = 15/);
    assert.match(window, /case standard = 30/);
    assert.match(window, /Timer\(timeInterval: interval, repeats: true\)/);
    assert.match(settings, /@AppStorage\(AgentGlobeFrameRate\.defaultsKey\)/);
    assert.match(settings, /Picker\(L\("Frame rate"\), selection: \$globeFrameRateRaw\)/);
  });

  it('地球儀の地図は1度だけ描き、回転はGPUに任せる', () => {
    const chart = read('AgentGlobeChart.swift');
    const renderer = read('AgentGlobeRenderer.swift');
    // Drawing every coastline for every frame cost about a fifth of a core.
    assert.match(chart, /guard map\?\.key != key else \{ return \}/);
    assert.match(chart, /DispatchQueue\.global\(qos: \.userInitiated\)\.async/);
    assert.match(renderer, /textureCubeDescriptor/);
    // Without Metal the card still shows a globe.
    assert.match(chart, /AgentGlobeCoreGraphics\.draw\(/);
    // A covered window must not wait for a surface to draw on.
    assert.match(chart, /occlusionState\.contains\(\.visible\)/);
  });

  it('長期表示は概要の重複走査をせず脅威候補を短時間キャッシュする', () => {
    assert.doesNotMatch(window, /let rollup = try store\.hourlyRollup/);
    assert.match(window, /sessionCount: pairs\.reduce/);
    assert.match(window, /threatCandidateCache\.candidates\(scale: selection\.scale\)/);
    assert.match(window, /if change == \.tab, selectedTab == \.threats \{/);
    assert.match(window, /threatCandidateCache\.invalidate\(\)/);
  });

  // Two behaviours users can see, fixed here so they are decisions rather than
  // side effects of a performance change.
  it('宛先数は「宛先の単位」設定に追従する', () => {
    // Counted from the same rows the sankey is drawn from, so the number beside
    // the diagram and the diagram itself cannot disagree. Switching the picker
    // between name and address changes this number, and that is intended: one
    // screen must not use "destination" in two senses.
    assert.match(window, /destinationCount: Set\(pairs\.map\(\\.destination\)\)\.count/);
    assert.doesNotMatch(window, /destinationCount: Set\(rollup\.map/);
  });

  it('脅威タブを開いたら候補キャッシュを捨てて集計し直す', () => {
    // The seven- and thirty-day threat count on the network tab can lag by up
    // to five minutes: the cache holds the observed destinations, not just the
    // indicators, so a newly seen dangerous destination waits for the TTL.
    // Opening the threat tab is an explicit request for current results.
    assert.match(
      window,
      /if change == \.tab, selectedTab == \.threats \{[\s\S]{0,100}threatCandidateCache\.invalidate\(\)/
    );
  });
});
