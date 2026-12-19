import XCTest
@testable import EgressViewAgentCore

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
        log.record((1...30).map { summary("192.168.1.\($0)", ago: TimeInterval($0)) }, now: now)
        XCTAssertEqual(log.attempts.count, DecoyAttemptLog.capacity)
        XCTAssertEqual(log.attempts.first?.sourceAddress, "192.168.1.1")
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
    }
}
