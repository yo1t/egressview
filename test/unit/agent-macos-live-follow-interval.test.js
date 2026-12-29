'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { readAgentSource } = require('../helpers/agent-macos-sources.js');

const scale = readAgentSource('VisualizationSelection.swift');
const viewModel = readAgentSource('AgentMainViewModel.swift');

// Measured 2026-09-18 against a copy of one Mac's store (596,535 observations,
// 186 MB), page cache warm: one network-tab refresh is 4.3 ms for an hour,
// 25.9 ms for a day and 151.7 ms for a week. One interval cannot be right for
// all three.
describe('ネットワーク状況の追従間隔は、期間に合わせる', () => {
  it('短い期間ほど速く追う', () => {
    assert.match(scale, /public var liveFollowInterval: TimeInterval \{/);
    assert.match(scale, /case \.hour: return 1/);
    assert.match(scale, /case \.sixHours, \.day: return 3/);
    assert.match(scale, /case \.week, \.month: return 5/);
  });

  it('どの期間でもCPUは1%程度に収まる', () => {
    // hour: 4.3 ms per second. day: 25.9 ms per 3 s. week: 151.7 ms per 5 s.
    const cost = { hour: 4.3, day: 25.9, week: 151.7 };
    const interval = { hour: 1, day: 3, week: 5 };
    for (const period of Object.keys(cost)) {
      const share = cost[period] / (interval[period] * 1000);
      assert.ok(
        share < 0.035,
        `${period}: 1コアの${(share * 100).toFixed(1)}%を使う見積もり`
      );
    }
  });

  it('期間を変えたら間隔も変わる', () => {
    // Without this the pacer keeps whatever interval it was built with, and a
    // week would be re-read every second.
    assert.match(viewModel, /if networkPacerScale != scale \{/);
    assert.match(viewModel, /networkPacer = LiveLogPacer\(interval: scale\.networkFollowInterval\)/);
  });

  it('30日の概要は30秒ごと。タイマーも通信の到着も、それより速く読まない', () => {
    assert.match(scale, /self == \.month \? 30 : liveFollowInterval/);
    assert.match(
      viewModel,
      /if self\.selectedTab == \.network \{\s*self\.matchNetworkPacerToScale\(\)\s*guard self\.networkPacer\.isTimerReadDue\(\) else \{ return \}/
    );
    assert.match(viewModel, /matchNetworkPacerToScale\(\)\s*networkPacer\.readElsewhere\(\)/);
    // The filtered log goes by what its last read took.
    assert.match(
      viewModel,
      /logFilter\.isActive\s*\? LiveLogPacer\.interval\(usual: scale\.liveFollowInterval, afterReadTaking: logReadSeconds\)\s*: LiveLogPacer\.defaultInterval/
    );
  });

  it('どの条件を変えても読み直し、期間全体から探す', () => {
    // Only the application used to be looked for beyond the newest 500, so a
    // destination that had been quiet for a while showed as none at all.
    assert.match(viewModel, /guard logFilter != oldValue, selectedTab == \.log, logEvidence == nil else \{ return \}/);
    assert.match(viewModel, /store\.observations\(since: from, limit: 500, filter: logFilter, grouping: grouping\)/);
    // Until that read is done, "none" would not be true yet.
    assert.match(readAgentSource('ObservationWindowController.swift'), /model\.isSearchingLog\s*\? L\("Searching this period…"\)/);
    // The country menu too: rows of one country would offer only that one.
    assert.match(viewModel, /if logEvidence == nil \{ keys\.formUnion\(periodCountryKeys\) \}/);
  });

  it('一時停止した通信ログは、タイマーでも読み直さない', () => {
    assert.match(viewModel, /guard !self\.logIsPaused, self\.liveLogPacer\.isTimerReadDue\(\) else \{ return \}/);
  });

  it('見ていない画面のためには読まない（回帰させない）', () => {
    // The reason the old interval was 15 seconds at all.
    assert.match(viewModel, /guard NSApp\.isActive else \{ return \}/);
    assert.match(viewModel, /guard let self, self\.isWindowVisible else \{ return \}/);
  });
});
