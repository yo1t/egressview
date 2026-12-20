import EgressViewAgentCore
import EgressViewAgentUI
@testable import EgressViewNetworkExtension
import Foundation
import XCTest

final class AppTrafficTests: XCTestCase {
    private var clock: TimeInterval = 1_000

    private func header(
        local: UInt16, remote: String = "198.51.100.20", payload: Int, outbound: Bool
    ) -> PacketHeader {
        let tuple = PacketTuple(
            networkProtocol: .tcp, sourceAddress: "192.0.2.10", sourcePort: local,
            destinationAddress: remote, destinationPort: 443
        )
        return PacketHeader(
            tuple: outbound ? tuple : PacketByteLedger.reversed(tuple), payloadLength: payload, tcpFlags: 0x10
        )
    }

    private func flow(_ name: String, local: UInt16?, remote: String = "198.51.100.20") -> SocketFlowMetadata {
        SocketFlowMetadata(
            networkProtocol: .tcp, localAddress: local == nil ? "0.0.0.0" : "192.0.2.10", localPort: local ?? 0,
            remoteAddress: remote, remotePort: 443, processID: 7, processName: name
        )
    }

    func testEachSampleHoldsOnlyWhatCameSinceTheLastAndACloseLosesNothing() throws {
        let ledger = PacketByteLedger(now: { self.clock })
        ledger.record(header(local: 50_000, payload: 999, outbound: true), outbound: true)
        XCTAssertNil(ledger.takeSample(), "counting starts with the first call")

        ledger.record(header(local: 50_000, payload: 100, outbound: true), outbound: true)
        ledger.record(header(local: 50_000, payload: 1_000, outbound: false), outbound: false)
        let first = try XCTUnwrap(ledger.takeSample())
        XCTAssertEqual(Array(first.open.values), [TrafficCounts(bytesIn: 1_000, bytesOut: 100, packetsIn: 1, packetsOut: 1)])
        XCTAssertEqual(ledger.takeSample(), PacketByteLedger.Sample(), "nothing is handed over twice")

        ledger.record(header(local: 50_000, payload: 30, outbound: true), outbound: true)
        XCTAssertEqual(ledger.take(flow("curl", local: 50_000))?.outboundBytes, 1_129, "the closing total is unchanged")
        // The tuple is used again before the next sample.
        ledger.record(header(local: 50_000, payload: 5, outbound: true), outbound: true)
        let second = try XCTUnwrap(ledger.takeSample())
        XCTAssertEqual(second.closed, ["curl": TrafficCounts(bytesOut: 30, packetsOut: 1)])
        XCTAssertEqual(Array(second.open.values), [TrafficCounts(bytesOut: 5, packetsOut: 1)])
    }

    func testNothingPilesUpWhileNobodyAsks() throws {
        let ledger = PacketByteLedger(now: { self.clock })
        _ = ledger.takeSample()
        ledger.record(header(local: 50_000, payload: 100, outbound: true), outbound: true)
        clock += 31
        ledger.record(header(local: 50_000, payload: 100, outbound: true), outbound: true)
        XCTAssertNil(ledger.takeSample(), "the app was away: this starts counting again")
        ledger.record(header(local: 50_000, payload: 7, outbound: true), outbound: true)
        XCTAssertEqual(try XCTUnwrap(ledger.takeSample()).open.values.map(\.bytesOut), [7])
        XCTAssertEqual(ledger.take(flow("curl", local: 50_000))?.outboundBytes, 207)
    }

    func testAFlowWithoutALocalPortIsNamedOnlyWhenOneApplicationCanBeMeant() {
        func tuple(_ local: UInt16, _ remote: String) -> PacketTuple { PacketByteLedger.key(flow("", local: local, remote: remote)) }
        let one = TrafficCounts(bytesIn: 10, packetsIn: 1)
        let sample = PacketByteLedger.Sample(open: [
            tuple(1, "198.51.100.1"): one, tuple(2, "198.51.100.2"): one,
            tuple(3, "198.51.100.3"): one, tuple(4, "198.51.100.4"): one,
        ], closed: ["curl": one])
        let report = AppTrafficAttribution.report(sample, openFlows: [
            flow("Safari", local: 1, remote: "198.51.100.1"), flow("Mail", local: nil, remote: "198.51.100.1"),
            flow("Mail", local: nil, remote: "198.51.100.2"), flow("Mail", local: nil, remote: "198.51.100.2"),
            flow("Mail", local: nil, remote: "198.51.100.3"), flow("Slack", local: nil, remote: "198.51.100.3"),
        ])
        XCTAssertEqual(report.applications, ["curl": one, "Safari": one, "Mail": one])
        XCTAssertEqual(report.unattributed, TrafficCounts(bytesIn: 20, packetsIn: 2), "two candidates, and none")
    }

    func testTheHistoryRanksByTheChosenMeasureAndForgetsAfterHalfAnHour() {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        var history = AppTrafficHistory()
        history.record(AppTrafficReport(applications: [
            "big": TrafficCounts(bytesIn: 5_000, packetsIn: 4), "many": TrafficCounts(bytesIn: 100, packetsIn: 50),
        ]), at: start)
        history.record(AppTrafficReport(applications: ["many": TrafficCounts(bytesOut: 1, packetsOut: 1)]), at: start.addingTimeInterval(1))

        XCTAssertEqual(history.top(by: .bytes, at: start).map(\.application), ["big", "many"])
        XCTAssertEqual(history.top(by: .packets, at: start).map(\.application), ["many", "big"])
        XCTAssertEqual(history.top(1, by: .packets, at: start).first?.total.packets, 51)
        XCTAssertEqual(history.top(by: .bytes, at: start).first?.steps.map(\.bytes).max(), 0, "the step still filling is not drawn")

        let later = history.top(by: .bytes, at: start.addingTimeInterval(5))
        XCTAssertEqual(later.first?.steps.last?.bytes, 5_000)
        XCTAssertEqual(AppTrafficHistory.time(ofStep: (later.first?.steps.count ?? 0) - 1, at: start.addingTimeInterval(5)), start)
        XCTAssertEqual(history.top(by: .bytes, at: start.addingTimeInterval(1_795)).count, 2)
        XCTAssertTrue(history.top(by: .bytes, at: start.addingTimeInterval(1_800)).isEmpty)
    }

    func testAChosenApplicationStaysInTheListAlsoWithNothingLeft() {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        var history = AppTrafficHistory()
        history.record(AppTrafficReport(applications: [
            "big": TrafficCounts(bytesIn: 5_000, packetsIn: 4), "small": TrafficCounts(bytesIn: 100, packetsIn: 1),
        ]), at: start)

        let kept = history.top(1, by: .bytes, at: start.addingTimeInterval(5), keeping: "small")
        XCTAssertEqual(kept.map(\.application), ["big", "small"])
        XCTAssertEqual(kept.last?.steps.last?.bytes, 100, "with its own figures")
        XCTAssertEqual(history.top(by: .bytes, at: start, keeping: "small").map(\.application), ["big", "small"], "not twice")
        let gone = history.top(by: .bytes, at: start.addingTimeInterval(1_800), keeping: "small")
        XCTAssertEqual(gone.map(\.application), ["small"])
        XCTAssertEqual(gone.first?.total, TrafficCounts())
    }

    @MainActor
    func testItSaysWhyThereIsNothingAndWhenTheReportsStop() {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        let model = AgentAppTrafficModel(now: start)
        XCTAssertEqual(model.availability(at: start), .monitoringOff)
        model.update(monitoringActive: true, countingEnabled: false, now: start)
        XCTAssertEqual(model.availability(at: start), .countingOff)
        model.update(monitoringActive: true, countingEnabled: true, now: start)
        XCTAssertEqual(model.availability(at: start), .waiting)
        model.record(AppTrafficReport(), now: start)
        XCTAssertEqual(model.availability(at: start.addingTimeInterval(9)), .counting)
        XCTAssertEqual(model.availability(at: start.addingTimeInterval(11)), .waiting)
    }

    func testAClockSetBackDoesNotMixTimes() {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        let report = AppTrafficReport(applications: ["a": TrafficCounts(bytesIn: 1, packetsIn: 1)])
        var history = AppTrafficHistory()
        history.record(report, at: start)
        history.record(report, at: start.addingTimeInterval(-10))
        XCTAssertEqual(history.top(by: .bytes, at: start).first?.total.packets, 2)
        history.record(report, at: start.addingTimeInterval(-3_600))
        XCTAssertEqual(history.top(by: .bytes, at: start.addingTimeInterval(-3_600)).first?.total.packets, 1)
    }

    private func history(_ seconds: [TimeInterval], from start: Date, application: String = "a") -> AppTrafficHistory {
        var history = AppTrafficHistory()
        for second in seconds {
            history.record(AppTrafficReport(
                applications: [application: TrafficCounts(bytesIn: 7, bytesOut: 6, packetsIn: 5, packetsOut: 4)],
                unattributed: TrafficCounts(bytesIn: 3, bytesOut: 2, packetsIn: 1, packetsOut: 0)
            ), at: start.addingTimeInterval(second))
        }
        return history
    }

    func testTheHistoryReadBackIsTheOneSaved() throws {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        let before = history([0, 5, 10], from: start)
        let later = start.addingTimeInterval(600)
        let after = try XCTUnwrap(AppTrafficHistory(saved: XCTUnwrap(before.saved(at: later)), at: later))
        XCTAssertEqual(after.top(by: .bytes, at: later), before.top(by: .bytes, at: later))
        XCTAssertEqual(after.unattributed(at: later), before.unattributed(at: later))
        XCTAssertEqual(after.firstRecordedAt, start)
    }

    func testOnlyTheLastHalfHourIsReadBack() throws {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        let saved = try XCTUnwrap(history([0, 1_200], from: start).saved(at: start.addingTimeInterval(1_200)))
        let later = start.addingTimeInterval(1_900)
        XCTAssertEqual(AppTrafficHistory(saved: saved, at: later)?.top(by: .bytes, at: later).first?.total.packets, 9)
        XCTAssertNil(AppTrafficHistory(saved: saved, at: start.addingTimeInterval(3_100)), "all of it is too old")
        XCTAssertNil(AppTrafficHistory(saved: saved, at: start.addingTimeInterval(-60)), "the clock was set back")
        XCTAssertNil(AppTrafficHistory(saved: Data("{".utf8), at: later))
        XCTAssertNil(AppTrafficHistory().saved(at: start), "nothing counted leaves no file")
    }

    func testTimeNobodyCountedIsToldApartFromTimeWithoutTraffic() {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        // Counting to 20, a late report at 45, a stop, and on again at 300.
        let now = start.addingTimeInterval(310)
        let counted = history([0, 5, 10, 15, 20, 45, 300, 305, 310], from: start).counted(at: now)
        let last = counted.count
        func at(_ second: Int) -> Bool { counted[last - 62 + second / 5] }
        XCTAssertEqual(AppTrafficHistory.time(ofStep: last - 62, at: now), start)
        XCTAssertFalse(counted[last - 63], "before the beginning")
        XCTAssertTrue((0...9).allSatisfy { at($0 * 5) }, "a late report holds what came before it")
        XCTAssertTrue((10...59).allSatisfy { !at($0 * 5) })
        XCTAssertTrue(at(300) && at(305))
        XCTAssertEqual(AppTrafficHistory().counted(at: now).filter { $0 }.count, 0)
    }

    @MainActor
    func testTheChartIsKeptFromOneRunToTheNext() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("app-traffic-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        AgentAppTrafficModel(history: history([0, 5], from: start)).save(to: file, now: start.addingTimeInterval(5))
        let mode = try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? Int
        XCTAssertEqual(mode, 0o600)

        let next = AgentAppTrafficModel()
        next.restore(from: file, now: start.addingTimeInterval(60))
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path), "only there while the app is not running")
        XCTAssertEqual(next.history.firstRecordedAt, start)
        XCTAssertEqual(next.availability(at: start.addingTimeInterval(60)), .monitoringOff, "old figures are not a report")

        next.forget(before: start.addingTimeInterval(-1_801), now: start)
        XCTAssertNotNil(next.history.firstRecordedAt, "only records older than the chart were deleted")
        next.forget(before: nil)
        next.save(to: file, now: start.addingTimeInterval(60))
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path), "deleted figures are not written again")
    }
}
