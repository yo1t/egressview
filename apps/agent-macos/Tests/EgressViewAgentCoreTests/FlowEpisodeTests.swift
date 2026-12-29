import Foundation
import SQLite3
import XCTest
@testable import EgressViewAgentCore

// macOS reuses one flow id for a UDP socket that opens and closes again and
// again. Each time is its own connection with its own byte counts, and every
// report of one time carries the start the extension recorded for it.

private let flow = UUID(uuidString: "00000000-0000-0000-0000-0000000000f1")!
private let base = Date(timeIntervalSince1970: 1_800_000_000)

private func report(
    start: TimeInterval, end: TimeInterval, bytesOut: UInt64? = nil, flowID: UUID? = flow,
    name: String? = nil, localPort: UInt16 = 55_264, remoteAddress: String = "203.0.113.5", processID: Int32 = 4_201
) -> ConnectionObservation {
    ConnectionObservation(
        networkProtocol: .udp,
        localAddress: "192.0.2.10",
        localPort: localPort,
        remoteAddress: remoteAddress,
        remotePort: 52_217,
        processID: processID,
        processName: "rapportd",
        bundleID: nil,
        firstObservedAt: base.addingTimeInterval(start),
        lastObservedAt: base.addingTimeInterval(end),
        bytesIn: bytesOut.map { _ in 0 },
        bytesOut: bytesOut,
        collector: .networkExtension,
        confidence: .exact,
        remoteHostname: name,
        flowID: flowID
    )
}

final class FlowEpisodeStoreTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("egressview-episode-\(UUID().uuidString)")
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func store() throws -> ObservationStore {
        try ObservationStore(fileURL: directory.appendingPathComponent("h.sqlite"))
    }

    func test同じflowが開き直すたびに別の行になりバイト数を失わない() throws {
        let store = try store()
        for minute in 0..<3 {
            let start = TimeInterval(minute * 60)
            try store.append([report(start: start, end: start)])
            try store.append([report(start: start, end: start + 31, bytesOut: 288)])
        }
        let rows = try store.observations()
        XCTAssertEqual(rows.count, 3)
        XCTAssertEqual(rows.compactMap(\.bytesOut).reduce(0, +), 864)
    }

    func test一回の開始と終了は今までどおり一行にまとまる() throws {
        let store = try store()
        try store.append([report(start: 0, end: 0)])
        try store.append([report(start: 0, end: 30, bytesOut: 288)])
        let rows = try store.observations()
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows.first?.bytesOut, 288)
        XCTAssertEqual(rows.first?.lastObservedAt, base.addingTimeInterval(30))
    }

    /// The extension restarted while the flow was open, so its closing report
    /// says it started when it closed. It still ends the open row.
    func test開始時刻の分からない終了報告は開いたままの行を完成させる() throws {
        let store = try store()
        try store.append([report(start: 0, end: 0)])
        try store.append([report(start: 600, end: 600, bytesOut: 288)])
        let rows = try store.observations()
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows.first?.firstObservedAt, base)
        XCTAssertEqual(rows.first?.bytesOut, 288)
    }

    /// A socket that opened again only to receive makes no opening report
    /// for that time; its closing report, which knows when that time
    /// started, is its own row rather than the end of an older open one.
    func test開始時刻の分かる終了報告は古い開いたままの行にまとめない() throws {
        let store = try store()
        try store.append([report(start: 0, end: 0)])
        try store.append([report(start: 600, end: 631, bytesOut: 288)])
        let rows = try store.observations().sorted { $0.firstObservedAt < $1.firstObservedAt }
        XCTAssertEqual(rows.count, 2)
        XCTAssertNil(rows[0].bytesOut, "古い回を、別の回の終了で閉じてはいけない")
        XCTAssertEqual(rows[1].bytesOut, 288)
    }

    func test閉じた回の後の終了報告は閉じた行を書き換えない() throws {
        let store = try store()
        try store.append([report(start: 0, end: 0)])
        try store.append([report(start: 0, end: 30, bytesOut: 100)])
        try store.append([report(start: 600, end: 600, bytesOut: 288)])
        let rows = try store.observations().sorted { $0.firstObservedAt < $1.firstObservedAt }
        XCTAssertEqual(rows.map(\.bytesOut), [100, 288])
    }

    func test名前の後報告は同じ回の行に入る() throws {
        let store = try store()
        try store.append([report(start: 0, end: 0)])
        var named = report(start: 0, end: 5)
        named = ConnectionObservation(
            networkProtocol: named.networkProtocol, localAddress: named.localAddress,
            localPort: named.localPort, remoteAddress: named.remoteAddress,
            remotePort: named.remotePort, processID: named.processID,
            processName: named.processName, bundleID: nil,
            firstObservedAt: named.firstObservedAt, lastObservedAt: named.lastObservedAt,
            bytesIn: nil, bytesOut: nil, collector: .networkExtension, confidence: .exact,
            remoteHostname: "peer.example", flowID: flow
        )
        try store.append([named])
        let rows = try store.observations()
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows.first?.remoteHostname, "peer.example")
    }

    func testv15の履歴は行を失わずに移行され以後は回ごとに分かれる() throws {
        let url = directory.appendingPathComponent("h.sqlite")
        do {
            let store = try ObservationStore(fileURL: url)
            try store.append([report(start: 0, end: 30, bytesOut: 100)])
            try store.append([report(start: 0, end: 0, flowID: UUID())])
        }
        var database: OpaquePointer?
        XCTAssertEqual(sqlite3_open(url.path, &database), SQLITE_OK)
        let downgrade = """
        DROP INDEX observations_flow_episode;
        ALTER TABLE observations DROP COLUMN flow_episode;
        CREATE UNIQUE INDEX observations_flow_id ON observations(flow_id) WHERE flow_id IS NOT NULL;
        PRAGMA user_version=15;
        """
        XCTAssertEqual(sqlite3_exec(database, downgrade, nil, nil, nil), SQLITE_OK)
        sqlite3_close(database)

        let reopened = try ObservationStore(fileURL: url)
        XCTAssertEqual(reopened.schemaVersion(), ObservationStore.latestSchemaVersion)
        XCTAssertEqual(try reopened.statistics().rawCount, 2)
        // The existing row is still the one its closing report completes.
        try reopened.append([report(start: 0, end: 40, bytesOut: 120)])
        XCTAssertEqual(try reopened.statistics().rawCount, 2)
        // A later time the flow opened is a row of its own.
        try reopened.append([report(start: 60, end: 90, bytesOut: 288)])
        XCTAssertEqual(try reopened.statistics().rawCount, 3)
    }

    /// The index begins with the start of the flow, so new records go to its
    /// end. With the random flow id first, nearly every record wrote a page
    /// of its own (P3-211).
    func testv21の索引は書く順に並べ替わり行は変わらない() throws {
        let url = directory.appendingPathComponent("h.sqlite")
        do {
            let store = try ObservationStore(fileURL: url)
            try store.append([report(start: 0, end: 0)])
            try store.append([report(start: 0, end: 0, bytesOut: 5, flowID: UUID())])
        }
        try run("""
        DROP INDEX observations_flow_episode; DROP INDEX observations_open_flow;
        CREATE UNIQUE INDEX observations_flow_episode
        ON observations(flow_id, flow_episode) WHERE flow_id IS NOT NULL;
        PRAGMA user_version=21;
        """, at: url)

        let reopened = try ObservationStore(fileURL: url)
        XCTAssertEqual(reopened.schemaVersion(), ObservationStore.latestSchemaVersion)
        XCTAssertEqual(
            try query("SELECT name FROM pragma_index_info('observations_flow_episode')", at: url),
            ["flow_episode", "flow_id"]
        )
        // The open flow is still found by its id and closed in place.
        try reopened.append([report(start: 600, end: 600, bytesOut: 288)])
        XCTAssertEqual(try reopened.statistics().rawCount, 2)
    }

    // MARK: - The name of a flow that was open when the extension restarted

    private func carried(_ report: ConnectionObservation, by store: ObservationStore) throws -> String? {
        try XCTUnwrap(store.carryingNames(to: [report]).first).remoteHostname
    }

    func test再起動で開き直された接続は前の名前を引き継ぎ終了報告にも付く() throws {
        let store = try store()
        try store.append([report(start: 0, end: 0, name: "www.example.com")])
        // Restarted twice while it was open.
        for start in [600.0, 1_200] {
            let again = try store.carryingNames(to: [report(start: start, end: start)])
            XCTAssertEqual(again.map(\.remoteHostname), ["www.example.com"])
            XCTAssertEqual(again.first?.flowID, flow)
            try store.append(again)
        }
        let closing = try store.carryingNames(to: [report(start: 1_200, end: 1_300, bytesOut: 5)])
        XCTAssertEqual(closing.map(\.remoteHostname), ["www.example.com"])
        XCTAssertEqual(closing.map(\.bytesOut), [5])
        XCTAssertEqual(closing.map(\.lastObservedAt), [base.addingTimeInterval(1_300)])
        try store.append(closing)
        let rows = try store.observations()
        XCTAssertEqual(rows.count, 3)
        XCTAssertEqual(Set(rows.map(\.remoteHostname)), ["www.example.com"])
    }

    func test別の接続や閉じた接続や古い接続からは名前を引き継がない() throws {
        let store = try store()
        try store.append([report(start: 0, end: 0, name: "www.example.com")])
        XCTAssertEqual(try carried(report(start: 60, end: 60), by: store), "www.example.com")
        XCTAssertEqual(try carried(report(start: 60, end: 60, localPort: 0), by: store), "www.example.com")
        XCTAssertEqual(try carried(report(start: 60, end: 60, name: "other.example"), by: store), "other.example")
        XCTAssertNil(try carried(report(start: 60, end: 60, flowID: UUID()), by: store))
        XCTAssertNil(try carried(report(start: 60, end: 60, flowID: nil), by: store))
        XCTAssertNil(try carried(report(start: 60, end: 60, localPort: 55_265), by: store))
        XCTAssertNil(try carried(report(start: 60, end: 60, remoteAddress: "203.0.113.6"), by: store))
        XCTAssertNil(try carried(report(start: 60, end: 60, processID: 4_202), by: store))
        XCTAssertNil(try carried(report(start: 86_401, end: 86_401), by: store))
        XCTAssertNil(try carried(report(start: -1, end: -1), by: store))
        try store.append([report(start: 0, end: 30, bytesOut: 1, name: "www.example.com")])
        XCTAssertNil(try carried(report(start: 60, end: 60), by: store))
    }

    /// None of them may read the whole history: they run for every report.
    func test接続を探す問い合わせはどれも索引を使う() throws {
        let store = try store()
        try store.append([report(start: 0, end: 0)])
        let url = directory.appendingPathComponent("h.sqlite")
        for (sql, index) in [
            (ObservationStore.sameEpisodeSQL, "observations_flow_episode (flow_episode=? AND flow_id=?)"),
            (ObservationStore.latestOpenEpisodeSQL, "observations_open_flow (flow_id=?)"),
            (ObservationStore.openFlowNameSQL, "observations_open_flow (flow_id=?)"),
            (ObservationStore.recentFlowIDsSQL, "observations_flow_episode (flow_episode>?)"),
        ] {
            let plan = try query("EXPLAIN QUERY PLAN " + sql, at: url, column: 3).joined(separator: "\n")
            XCTAssertTrue(plan.contains(index), plan)
        }
    }

    func test国別の接続数は終了報告と使い回されたIDを数えない() throws {
        let store = try ObservationStore(
            fileURL: directory.appendingPathComponent("h.sqlite"), countrySummaryFlushInterval: 0
        )
        try store.replaceGeoLocations([
            GeoLocation(ip: "203.0.113.5", latitude: 1, longitude: 1, countryCode: "JP", city: nil),
        ])
        let long = UUID()
        try store.append([report(start: 0, end: 0), report(start: 0, end: 0, flowID: long)])
        try store.append([report(start: 0, end: 30, bytesOut: 1)])
        // The same socket again, within the hour.
        try store.append([report(start: 3_000, end: 3_010, bytesOut: 1)])
        // A flow open for two days closes, with its start known.
        try store.append([report(start: 0, end: 172_800, bytesOut: 1, flowID: long)])
        XCTAssertEqual(try store.countryVisitSummaries().map(\.connectionCount), [2])
        // One whose closing report does not know when it started.
        let another = UUID()
        try store.append([report(start: 200_000, end: 200_000, flowID: another)])
        try store.append([report(start: 400_000, end: 400_000, bytesOut: 1, flowID: another)])
        XCTAssertEqual(try store.countryVisitSummaries().map(\.connectionCount), [3])
    }

    private func run(_ sql: String, at url: URL) throws {
        var database: OpaquePointer?
        defer { sqlite3_close(database) }
        XCTAssertEqual(sqlite3_open(url.path, &database), SQLITE_OK)
        XCTAssertEqual(sqlite3_exec(database, sql, nil, nil, nil), SQLITE_OK, String(cString: sqlite3_errmsg(database)))
    }

    private func query(_ sql: String, at url: URL, column: Int32 = 0) throws -> [String] {
        var database: OpaquePointer?, statement: OpaquePointer?
        defer { sqlite3_finalize(statement); sqlite3_close(database) }
        XCTAssertEqual(sqlite3_open(url.path, &database), SQLITE_OK)
        XCTAssertEqual(
            sqlite3_prepare_v2(database, sql, -1, &statement, nil), SQLITE_OK,
            String(cString: sqlite3_errmsg(database))
        )
        var rows: [String] = []
        while sqlite3_step(statement) == SQLITE_ROW {
            if let text = sqlite3_column_text(statement, column) { rows.append(String(cString: text)) }
        }
        return rows
    }
}

final class FlowEpisodeQueueTests: XCTestCase {
    private func temporaryURL() -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("egressview-episode-queue-\(UUID().uuidString).json")
    }

    func test開き直した回は送信待ちで前の回にまとめない() throws {
        let queue = try AgentDeliveryQueue(fileURL: temporaryURL())
        try queue.enqueue([report(start: 0, end: 30, bytesOut: 288)])
        try queue.enqueue([report(start: 60, end: 60)])
        try queue.enqueue([report(start: 60, end: 90, bytesOut: 288)])
        XCTAssertEqual(queue.status().pendingCount, 2)
    }

    func test開始時刻の分からない終了報告は送信待ちの開始報告にまとまる() throws {
        let queue = try AgentDeliveryQueue(fileURL: temporaryURL())
        try queue.enqueue([report(start: 0, end: 0)])
        try queue.enqueue([report(start: 600, end: 600, bytesOut: 288)])
        XCTAssertEqual(queue.status().pendingCount, 1)
    }

    func test開始時刻の分かる終了報告は送信待ちの古い開始報告にまとめない() throws {
        let queue = try AgentDeliveryQueue(fileURL: temporaryURL())
        try queue.enqueue([report(start: 0, end: 0)])
        try queue.enqueue([report(start: 600, end: 631, bytesOut: 288)])
        XCTAssertEqual(queue.status().pendingCount, 2)
    }

    func test間引きは開き直した回を落とさない() {
        var sampler = ObservationPersistenceSampler(refreshInterval: 60)
        let at = base
        XCTAssertEqual(sampler.observationsToPersist([report(start: 0, end: 30, bytesOut: 288)], observedAt: at).count, 1)
        XCTAssertEqual(
            sampler.observationsToPersist([report(start: 40, end: 40)], observedAt: at.addingTimeInterval(40)).count, 1,
            "the next time the flow opened is not a repeat of the last"
        )
    }
}
