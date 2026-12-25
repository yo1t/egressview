import XCTest
@testable import EgressViewAgentCore

/// The window's reads are grouped in short stretches, so that SQLite does not
/// write a temporary file every few seconds while the window is open.
final class SlicedReadTests: XCTestCase {
    private var url: URL!
    private var store: ObservationStore!
    private let end = Date(timeIntervalSince1970: (Date().timeIntervalSince1970 / 3_600).rounded(.down) * 3_600 - 1_000)

    override func setUpWithError() throws {
        url = FileManager.default.temporaryDirectory.appendingPathComponent("sliced-\(UUID().uuidString)")
        store = try ObservationStore(fileURL: url.appendingPathComponent("o.sqlite"))
    }

    override func tearDownWithError() throws {
        store = nil
        try? FileManager.default.removeItem(at: url)
    }

    private func observation(_ index: Int, at: Date, bytes: UInt64? = 10) -> ConnectionObservation {
        ConnectionObservation(
            networkProtocol: .tcp, localAddress: "192.0.2.5", localPort: UInt16(1_024 + index % 60_000),
            remoteAddress: "203.0.113.\(index % 200)", remotePort: 443, processID: 1,
            processName: "Example \(index % 7)", bundleID: nil,
            firstObservedAt: at.addingTimeInterval(-5), lastObservedAt: at,
            bytesIn: bytes, bytesOut: bytes, collector: .networkExtension, confidence: .exact,
            remoteHostname: "host\(index % 200).a-rather-long-name-for-one-destination.example.net"
        )
    }

    /// Bytes this process has asked the system to write.
    private func logicalWrites() -> UInt64 {
        var info = rusage_info_v4()
        _ = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(getpid(), RUSAGE_INFO_V4, $0) }
        }
        return info.ri_logical_writes
    }

    func test区切って読んでも合計は元の行と一致する() throws {
        let from = end.addingTimeInterval(-3 * 86_400)
        // One each on the edges of the period and of a stretch, one outside.
        var rows = [
            observation(1, at: from), observation(1, at: from.addingTimeInterval(6 * 3_600)),
            observation(1, at: from.addingTimeInterval(6 * 3_600 - 0.001), bytes: nil),
            observation(1, at: end.addingTimeInterval(-0.001)), observation(1, at: from.addingTimeInterval(-0.001)),
        ]
        rows += (0..<2_000).map { observation($0, at: from.addingTimeInterval(Double($0) * 129)) }
        try store.append(rows)
        let inside = rows.filter { $0.lastObservedAt >= from && $0.lastObservedAt < end }

        // Before and after the hours have been folded: both sources are used.
        for folded in [false, true] {
            if folded { try store.foldCompletedHoursForCharts() }
            let totals = try store.appDestinationTotals(from: from, to: end)
            XCTAssertEqual(totals.reduce(0) { $0 + $1.sessionCount }, inside.count)
            XCTAssertEqual(totals.reduce(0) { $0 + $1.bytes }, UInt64(inside.count - 1) * 20)
            XCTAssertEqual(totals.reduce(0) { $0 + $1.observationsWithoutBytes }, 1)
            XCTAssertEqual(Set(totals.map { "\($0.processName)|\($0.destination)" }).count, totals.count)
            XCTAssertEqual(totals.map(\.sessionCount), totals.map(\.sessionCount).sorted(by: >))
            for buckets in [60, 24] {
                let timeline = try store.appTimeline(from: from, to: end, buckets: buckets)
                XCTAssertEqual(timeline.reduce(0) { $0 + $1.sessionCount }, inside.count)
                XCTAssertEqual(Set(timeline.map { "\($0.bucketIndex)|\($0.processName)" }).count, timeline.count)
            }
            let names = try store.destinationNameCoverage(from: from, to: end)
            XCTAssertEqual(names.connections, inside.count)
            XCTAssertEqual(names.total, 200)
        }
    }

    func test脅威リストとの照合は期間の終わりの行も含めてまとめる() throws {
        let from = end.addingTimeInterval(-86_400)
        try store.append([
            observation(1, at: from), observation(1, at: end), observation(1, at: end.addingTimeInterval(0.5)),
            observation(1, at: end.addingTimeInterval(-7_200), bytes: nil),
        ])
        let found = try store.destinationsForThreatMatching(from: from, to: end)
        XCTAssertEqual(found.count, 1)
        XCTAssertEqual(found[0].sessionCount, 3)
        XCTAssertEqual(found[0].bytes, 40)
        XCTAssertEqual(found[0].observationsWithoutBytes, 1)
        XCTAssertEqual(found[0].lastObservedAt, end)
        XCTAssertEqual(found[0].firstObservedAt, from.addingTimeInterval(-5))
    }

    func test画面のための読み取りはディスクに書かない() throws {
        let from = end.addingTimeInterval(-5 * 86_400)
        try store.append((0..<60_000).map { observation($0, at: from.addingTimeInterval(Double($0) * 7)) })
        let before = logicalWrites()
        _ = try store.destinationsForThreatMatching(from: from, to: end)
        _ = try store.appDestinationTotals(from: from, to: end)
        _ = try store.appTimeline(from: from, to: end, buckets: 60)
        _ = try store.destinationNameCoverage(from: from, to: end)
        _ = try store.destinationLocations(from: from, to: end)
        XCTAssertLessThan(logicalWrites() - before, 1_000_000)
    }
}
