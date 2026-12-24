import AppKit
import XCTest
@testable import EgressViewAgentCore
@testable import EgressViewAgentUI

final class DecoyWatchTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func summary(
        _ source: String = "192.168.1.77", ports: [UInt16] = [3389], ago: TimeInterval = 120,
        networkProtocol: InternetProtocol = .tcp
    ) -> InboundProbeSummary {
        InboundProbeSummary(
            windowStart: now.addingTimeInterval(-ago), windowSeconds: 120, localAddress: "192.168.1.20",
            sourceAddress: source, networkProtocol: networkProtocol, distinctPorts: ports.count,
            packets: ports.count, samplePorts: ports
        )
    }

    func testEveryDecoyPortBelongsToExactlyOneNamedService() {
        let listed = DecoyService.allCases.flatMap(\.ports)
        XCTAssertEqual(Set(listed), InboundProbeCounter.decoyPorts)
        XCTAssertEqual(listed.count, Set(listed).count)
        XCTAssertEqual(DecoyService(port: 5986), .windowsRemoteManagement)
        XCTAssertNil(DecoyService(port: 22))
    }

    func testOnlyTCPAttemptsOnDecoyPortsAreKept() {
        var log = DecoyAttemptLog()
        XCTAssertFalse(log.record([summary(ports: [80, 443]), summary(networkProtocol: .udp)], now: now))
        XCTAssertTrue(log.record([summary(ports: [22, 23, 3389])], now: now))
        XCTAssertEqual(log.attempts.map(\.ports), [[23, 3389]])
        XCTAssertFalse(log.record([summary(ports: [22, 23, 3389])], now: now), "the same window twice is one attempt")
    }

    func testKeepsTheNewestAndForgetsOldOnes() {
        var log = DecoyAttemptLog()
        log.record([summary("192.168.1.9", ago: DecoyAttemptLog.keptFor + 1)], now: now)
        XCTAssertTrue(log.attempts.isEmpty)
        let many = DecoyAttemptLog.capacity + 10
        log.record((1...many).map { summary("10.0.\($0 / 256).\($0 % 256)", ago: TimeInterval($0 * 120)) }, now: now)
        XCTAssertEqual(log.attempts.count, DecoyAttemptLog.capacity)
        XCTAssertEqual(log.attempts.first?.sourceAddress, "10.0.0.1")
    }

    func test期間内の試行だけを数え_上限で落ちたかもしれないときは分かる() {
        var log = DecoyAttemptLog()
        log.record([summary("192.168.1.2", ago: 600), summary("192.168.1.3", ago: 7_200)], now: now)
        XCTAssertEqual(log.attempts(from: now.addingTimeInterval(-3_600), to: now).map(\.sourceAddress), ["192.168.1.2"])
        XCTAssertEqual(log.attempts(from: now.addingTimeInterval(-86_400), to: now).count, 2)
        XCTAssertFalse(log.mayHaveDropped(from: now.addingTimeInterval(-86_400)))
        var full = DecoyAttemptLog()
        full.record((1...DecoyAttemptLog.capacity + 1).map { summary("10.1.\($0 / 256).\($0 % 256)", ago: TimeInterval($0 * 120)) }, now: now)
        XCTAssertTrue(full.mayHaveDropped(from: now.addingTimeInterval(-30 * 86_400)))
        XCTAssertFalse(full.mayHaveDropped(from: now.addingTimeInterval(-3_600)))
    }

    func testOneNoticePerDevicePerDay() {
        var log = DecoyAttemptLog()
        log.record([summary()], now: now)
        XCTAssertEqual(log.due(now: now).count, 1, "due until someone was told")
        log.settle(log.due(now: now), now: now)
        XCTAssertTrue(log.due(now: now).isEmpty)
        log.record([summary(ago: 0), summary("192.168.1.78", ago: 0)], now: now)
        XCTAssertEqual(log.due(now: now).map(\.sourceAddress), ["192.168.1.78"], "another device is news")

        let tomorrow = now.addingTimeInterval(DecoyAttemptLog.repeatAfter)
        XCTAssertTrue(log.due(now: tomorrow).isEmpty, "yesterday's attempt is not announced late")
        log.record([summary(ago: -DecoyAttemptLog.repeatAfter)], now: tomorrow)
        XCTAssertEqual(log.due(now: tomorrow).map(\.sourceAddress), ["192.168.1.77"])
    }

    func testAnAttemptStaysUnseenUntilItWasShown() throws {
        var log = DecoyAttemptLog()
        log.record([summary(ports: [23]), summary(ago: 400), summary("192.168.1.78")], now: now)
        XCTAssertEqual(log.unseen.count, 3)
        XCTAssertEqual(log.unseen.deviceCount, 2, "two attempts by one device are one device")

        let shown = log.unseen
        log.record([summary(ago: 0)], now: now)
        XCTAssertTrue(log.markSeen(shown))
        XCTAssertEqual(log.unseen.map(\.at), [now], "what arrived while it was being read is not seen")
        XCTAssertEqual(log.attempts.count, 4, "seen attempts stay in the list")
        XCTAssertFalse(log.markSeen(shown), "nothing left to change")

        // Told is not seen: the notice names no device.
        log.settle(log.due(now: now), now: now)
        XCTAssertEqual(log.unseen.count, 1)
        let restored = try JSONDecoder().decode(DecoyAttemptLog.self, from: JSONEncoder().encode(log))
        XCTAssertEqual(restored.unseen, log.unseen)
        log.markSeen(log.unseen)
        log.record([summary(ago: -300)], now: now)
        XCTAssertEqual(log.unseen.count, 1, "the same device trying again is news")
    }

    func testReadsALogWrittenBeforeAttemptsCouldBeSeen() throws {
        let old = #"{"attempts":[{"at":819389760,"sourceAddress":"192.168.1.77","ports":[5985]}],"settled":{"192.168.1.77":819389906}}"#
        let log = try JSONDecoder().decode(DecoyAttemptLog.self, from: Data(old.utf8))
        XCTAssertEqual(log.attempts.count, 1)
        XCTAssertEqual(log.unseen.count, 1)
    }

    func testSurvivesARestart() throws {
        var log = DecoyAttemptLog()
        log.record([summary()], now: now)
        log.settle(log.due(now: now), now: now)
        let restored = try JSONDecoder().decode(DecoyAttemptLog.self, from: JSONEncoder().encode(log))
        XCTAssertEqual(restored, log)
        XCTAssertTrue(restored.due(now: now).isEmpty)
    }

    func testOnlyARunningPacketFilterIsWatching() {
        func state(_ active: Bool, _ enabled: Bool, _ running: Bool?) -> DecoyWatchState {
            .evaluate(monitoringActive: active, countingEnabled: enabled, packetFilterRunning: running)
        }
        XCTAssertEqual(state(true, true, true), .watching)
        XCTAssertEqual(state(true, true, false), .notRunning)
        XCTAssertEqual(state(true, true, nil), .checking)
        XCTAssertEqual(state(true, false, true), .countingOff)
        XCTAssertEqual(state(false, true, true), .monitoringOff)
        XCTAssertEqual(
            DecoyWatchState.evaluate(isEnabled: false, monitoringActive: true, countingEnabled: true, packetFilterRunning: true),
            .switchedOff, "a watch the person turned off is never called working"
        )
    }

    @MainActor
    func testSwitchedOffKeepsTellsAndSendsNothing() throws {
        let suite = "decoy-watch-tests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let watch = AgentDecoyWatchModel(defaults: defaults)
        XCTAssertTrue(watch.isEnabled, "on until the person says otherwise")
        watch.record([summary()], now: now)
        watch.isEnabled = false
        XCTAssertEqual(watch.state, .switchedOff)
        XCTAssertTrue(watch.unseen.isEmpty && watch.due(now: now).isEmpty && watch.forHub([summary()]).isEmpty)
        watch.record([summary("192.168.1.78")], now: now)
        XCTAssertEqual(watch.log.attempts.map(\.sourceAddress), ["192.168.1.77"], "what was kept before stays")

        let restarted = AgentDecoyWatchModel(defaults: defaults)
        XCTAssertFalse(restarted.isEnabled)
        restarted.isEnabled = true
        XCTAssertEqual(restarted.unseen.count, 1)
        XCTAssertEqual(restarted.forHub([summary()]).count, 1)
    }

    @MainActor
    func testACountSaysWhetherAnythingWasWatched() throws {
        let suite = "decoy-watch-tests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let watch = AgentDecoyWatchModel(defaults: defaults)
        let hourAgo = now.addingTimeInterval(-3_600)
        XCTAssertEqual(watch.glance(from: hourAgo, to: now).count, "—", "not watched, so not zero")
        watch.update(monitoringActive: true, countingEnabled: true, now: now)
        watch.extensionAnswered(packetFilterRunning: true, now: now)
        XCTAssertEqual(watch.glance(from: hourAgo, to: now).count, "0")
        watch.record([summary(ago: 600), summary("192.168.1.3", ago: 7_200)], now: now)
        let glance = watch.glance(from: hourAgo, to: now)
        XCTAssertEqual(glance.count, "1")
        XCTAssertEqual(glance.attempts.count, 2, "the newest are listed whatever the period")
        XCTAssertNil(watch.glance(from: nil, to: nil).count)
    }

    func testSwitchedOffLeavesThePortProbesWithoutTheDecoys() {
        let probe = summary("192.168.1.78", ports: [22, 23, 80, 443, 3389, 8080])
        let udp = summary("192.168.1.79", ports: [23, 53, 67, 123, 161], networkProtocol: .udp)
        let onlyDecoys = summary("192.168.1.80", ports: [23, 2323, 3389, 5985, 5986])
        let left = [summary(), onlyDecoys, probe, udp].withoutDecoyPorts
        XCTAssertEqual(left.map(\.sourceAddress), ["192.168.1.78", "192.168.1.79"])
        XCTAssertEqual(left.first?.samplePorts, [22, 80, 443, 8080])
        XCTAssertEqual(left.first?.distinctPorts, 6, "the probe is as large as it was")
        XCTAssertEqual(left.last, udp, "a decoy port is a TCP port")
    }
}

extension DecoyWatchTests {
    /// The first pair of yellows moved, and nobody could see it.
    func test_点滅の両端は見て分かるほど明るさが違い_黒い文字はどちらでも読める() throws {
        let strong = AgentAttentionColor.strong, dim = AgentAttentionColor.dim
        XCTAssertGreaterThan(try contrast(strong, dim), 2.4)
        for end in [strong, dim] {
            XCTAssertGreaterThan(try contrast(end, .black), 4.5)
        }
    }

    /// WCAG 2 contrast ratio.
    private func contrast(_ first: NSColor, _ second: NSColor) throws -> Double {
        let one = try luminance(first)
        let other = try luminance(second)
        return (max(one, other) + 0.05) / (min(one, other) + 0.05)
    }

    private func luminance(_ color: NSColor) throws -> Double {
        let rgb = try XCTUnwrap(color.usingColorSpace(.sRGB))
        let red: Double = 0.2126 * linear(Double(rgb.redComponent))
        let green: Double = 0.7152 * linear(Double(rgb.greenComponent))
        let blue: Double = 0.0722 * linear(Double(rgb.blueComponent))
        return red + green + blue
    }

    private func linear(_ value: Double) -> Double {
        if value <= 0.040_45 { return value / 12.92 }
        let base: Double = (value + 0.055) / 1.055
        return pow(base, 2.4)
    }
}
