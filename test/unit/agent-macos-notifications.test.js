'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const root = path.join(__dirname, '..', '..');
const notifier = fs.readFileSync(
  path.join(root, 'apps/agent-macos/Xcode/Host/AgentUserNotifier.swift'),
  'utf8'
);
const planner = fs.readFileSync(
  path.join(root, 'apps/agent-macos/Sources/EgressViewAgentCore/ThreatNotificationPlanner.swift'),
  'utf8'
);
const settings = fs.readFileSync(
  path.join(root, 'apps/agent-macos/Xcode/Host/HubDeliveryController.swift'),
  'utf8'
);
const policy = fs.readFileSync(
  path.join(root, 'apps/agent-macos/Sources/EgressViewAgentCore/AgentNotificationPolicy.swift'),
  'utf8'
);
// Split across files in P3-40; this checks the window's code, not one file.
const mainWindow = [
  'ObservationWindowController.swift', 'AgentMainViewModel.swift',
].map((name) => fs.readFileSync(
  path.join(root, 'apps/agent-macos/Xcode/Host', name), 'utf8'
)).join('\n');

describe('macOS Agent notifications', () => {
  it('offers all notification categories in a dedicated settings screen', () => {
    assert.match(settings, /case notifications/);
    assert.match(settings, /case \.notifications: notificationSettings/);
    for (const key of [
      'threatDetectionsEnabled',
      'monitoringEnabled',
      'hubDeliveryEnabled',
      'threatIntelChangesEnabled',
      'outboundAnomaliesEnabled',
      'recoveryEnabled',
    ]) assert.match(settings, new RegExp(key));
  });

  it('shows local notification history in a dedicated main-window tab', () => {
    assert.match(mainWindow, /case notifications/);
    assert.match(mainWindow, /case \.notifications: return L\("Notification history"\)/);
    assert.match(mainWindow, /case \.notifications: notificationHistoryView/);
    assert.match(mainWindow, /ForEach\(notifications\.history\)/);
    assert.match(mainWindow, /entry\.deliveryText/);
    assert.match(notifier, /delivered \? L\("Sent to macOS"\) : L\("Not sent to macOS"\)/);
    assert.match(mainWindow, /L\("Notifications today"\)/);
  });

  it('records an explicit reason in notification messages', () => {
    assert.match(notifier, /func notificationExplanation\(reason:/);
    assert.match(notifier, /L\("Why: %@\\n%@"/);
    assert.match(notifier, /Network monitoring has not started because macOS approval/);
    assert.match(notifier, /Delivery to the configured Hub failed/);
    assert.match(notifier, /latest scan found %lld previously unnotified destinations/);
  });

  it('does not run connection-history queries for the notification tab', () => {
    assert.match(
      mainWindow,
      /if selectedTab == \.notifications \{[\s\S]{0,180}selectionChanged\(shouldRefresh: false\)[\s\S]{0,80}return[\s\S]{0,80}guard let store/
    );
  });

  it('uses selectable daily limits and exposes suppressed counts', () => {
    assert.match(policy, /case five = 5/);
    assert.match(policy, /case twelve = 12/);
    assert.match(policy, /case twentyFive = 25/);
    assert.match(policy, /case unlimited = 0/);
    assert.match(settings, /suppressedToday/);
    assert.match(notifier, /countsTowardDailyLimit: kind\.countsTowardDailyLimit/);
    assert.match(policy, /var countsTowardDailyLimit: Bool \{ self != \.monitoring && self != \.newVersion \}/);
    assert.match(policy, /dailyLimitCountToday/);
  });

  it('does not notify historical threats or duplicate Hub notifications', () => {
    assert.match(notifier, /lastThreatScanAt = Date\(\)/);
    assert.match(notifier, /guard hub\.notificationState != \.healthy/);
    assert.match(planner, /lastObservedAt >= since/);
  });

  it('keeps lock-screen threat notifications aggregate-only', () => {
    const scan = notifier.slice(notifier.indexOf('private func handleThreatReport'));
    assert.match(scan, /previously unnotified destinations that matched threat information/);
    assert.doesNotMatch(scan, /candidate\.address[^\n]*body:/);
    assert.doesNotMatch(scan, /candidate\.hostname[^\n]*body:/);
  });

  it('evaluates outbound anomalies locally on a bounded schedule', () => {
    assert.match(notifier, /anomalyTimer\.start\(every: 300, runNow: true\)/);
    assert.match(notifier, /captureOutboundTrafficWindow\(\)/);
    assert.match(notifier, /OutboundAnomalyDetector\(\)\.evaluate/);
    assert.match(notifier, /This is a behavioural anomaly, not a malware verdict/);
    assert.doesNotMatch(
      notifier.slice(notifier.indexOf('private func handleOutboundAnomaly')),
      /remoteAddress|remoteHostname/
    );
  });

  it('asks the mutes before every notice that can be muted, and before no other', () => {
    const body = (name, next) => notifier.slice(notifier.indexOf(name), notifier.indexOf(next));
    const threats = body('private func handleThreatReport', 'private static func threatBody');
    assert.match(threats, /threatPlanner\.notice\(report, since: since, now: now, mutes: mutes\)/);
    assert.match(threats, /if accepted \{ threatPlanner\.told\(notice, now: now\) \}/);
    const anomaly = body('private func handleOutboundAnomaly', 'private func handleThreatReport');
    assert.ok(anomaly.indexOf('mutes.explaining') < anomaly.indexOf('notifier.notify('));
    const decoys = body('func announceDecoyAttempts', 'private static func decoyBody');
    assert.match(decoys, /watch\.due\(now: now, mutes: self\.notifier\.mutes\)/);
    const own = body('func handleMonitoringStatus', 'func announceDecoyAttempts');
    assert.doesNotMatch(own, /mutes|\.hold\(/);
  });

  it('keeps a held notice in the history without spending the daily limit', () => {
    const hold = notifier.slice(notifier.indexOf('func hold('), notifier.indexOf('private func saveMutes'));
    assert.match(hold, /guard isEnabled\(kind\)/);
    assert.match(hold, /heldByMute: true/);
    assert.doesNotMatch(hold, /limiter/);
    assert.match(mainWindow, /AgentMutedNoticesPanel\(/);
    assert.match(mainWindow, /\.sheet\(item: \$mutingEntry\)[\s\S]{0,120}notifications\.muting\.sheet\(/);
  });

  it('says how to mute, and why a row of a mutable kind has no button', () => {
    assert.match(mainWindow, /You can mute one from its row below/);
    assert.match(mainWindow, /if let obstacle = entry\.muteObstacle/);
    assert.match(notifier, /AgentNotificationHistoryPolicy\.kept\(history, kind: \\\.kind\)/);
  });

  // While the Hub does the telling, neither kind reaches this Mac's history.
  it('offers muting where the Hub leaves nothing in the history', () => {
    const host = (file) => fs.readFileSync(path.join(root, 'apps/agent-macos/Xcode/Host', file), 'utf8');
    const threats = host('AgentThreatPanel.swift');
    assert.match(threats, /\.sheet\(item: \$asking\)/);
    assert.match(threats, /AgentMuteOffer\([\s\S]*?isTold: finding\.confidence == \.high/);
    assert.match(host('AgentInsightPanel.swift'), /AgentInsightMetrics\([\s\S]*?muting: notifications\.muting/);
  });

  it('uses macOS notifications without adding a remote notification credential', () => {
    assert.match(notifier, /UNUserNotificationCenter/);
    assert.doesNotMatch(notifier, /Slack|webhook|SMTP|email/i);
  });
});
