import Foundation
import SQLite3
import XCTest
@testable import EgressViewAgentCore
@testable import EgressViewAgentUI
@testable import EgressViewNetworkExtension

/// How each destination name was learned (P3-227).
final class HostnameSourceTests: XCTestCase {
    private var directory: URL!
    private let start = Date(timeIntervalSince1970: 1_800_000_000)

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("egressview-name-source-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: directory) }

    private func report(
        _ name: String?, _ source: HostnameSource?, flowID: UUID? = nil, after: TimeInterval = 0,
        bytesOut: UInt64? = nil
    ) -> ConnectionObservation {
        ConnectionObservation(
            networkProtocol: .tcp, localAddress: "192.0.2.10", localPort: 50_000,
            remoteAddress: "203.0.113.5", remotePort: 443, processID: 77, processName: "Example",
            firstObservedAt: start, lastObservedAt: start.addingTimeInterval(after),
            bytesIn: bytesOut, bytesOut: bytesOut, collector: .networkExtension, confidence: .exact,
            remoteHostname: name, remoteHostnameSource: source, flowID: flowID
        )
    }

    private func store() throws -> ObservationStore {
        try ObservationStore(fileURL: directory.appendingPathComponent("h.sqlite"))
    }

    private func metadata(_ name: String?, _ source: HostnameSource?) -> SocketFlowMetadata {
        SocketFlowMetadata(
            networkProtocol: .tcp, localAddress: "192.0.2.10", localPort: 50_000,
            remoteAddress: "203.0.113.5", remotePort: 443, processID: 77, processName: "Example",
            remoteHostname: name, remoteHostnameSource: source
        )
    }

    func test接続から読んだ名前は接続からと記録しmacOSの名前は書き換えない() {
        var registry = OpenFlowRegistry()
        let read = UUID(), given = UUID()
        registry.register(flowID: read, metadata: metadata(nil, .system), startedAt: start)
        registry.register(flowID: given, metadata: metadata("system.example", .system), startedAt: start)
        registry.noteServerName("read.example", flowID: read)
        registry.noteServerName("other.example", flowID: given)

        let first = registry.openingObservation(flowID: read, observedAt: start)
        XCTAssertEqual(first?.remoteHostname, "read.example")
        XCTAssertEqual(first?.remoteHostnameSource, .connection)
        let second = registry.openingObservation(flowID: given, observedAt: start)
        XCTAssertEqual(second?.remoteHostname, "system.example")
        XCTAssertEqual(second?.remoteHostnameSource, .system)
        // Carried to the closing report, which has no name of its own.
        let closed = registry.complete(
            flowID: read, kind: .flowClosed, bytesIn: 1, bytesOut: 2, metadata: nil, reportedAt: start
        )
        XCTAssertEqual(closed?.remoteHostnameSource, .connection)
    }

    func test名前がなければ出どころもない() {
        XCTAssertNil(report(nil, .system).remoteHostnameSource)
        XCTAssertNil(report("a.example", .unknown).remoteHostnameSource, "not known is stored as empty")
    }

    func test保存して読み戻せる() throws {
        let store = try store()
        try store.append([report("a.example", .connection, flowID: UUID(), bytesOut: 5)])
        XCTAssertEqual(try store.observations().first?.remoteHostnameSource, .connection)
        try store.append([report("b.example", .system, flowID: UUID(), bytesOut: 5)])
        XCTAssertEqual(
            Set(try store.observations().map { "\($0.remoteHostname ?? "") \($0.remoteHostnameSource?.rawValue ?? "")" }),
            ["a.example connection", "b.example system"]
        )
    }

    /// Both ways a row is completed -- in the store and in memory -- keep the
    /// source that belongs to the name that is kept.
    func test出どころは残った名前のものになる() throws {
        let cases: [(ConnectionObservation, ConnectionObservation, String, HostnameSource?)] = [
            (report("a.example", .connection), report(nil, nil), "a.example", .connection),
            (report("a.example", .connection), report("a.example", nil), "a.example", .connection),
            (report("a.example", .connection), report("b.example", nil), "b.example", nil),
            (report("a.example", .connection), report("b.example", .system), "b.example", .system),
            (report(nil, nil), report("b.example", .connection), "b.example", .connection),
        ]
        for (index, (old, new, name, source)) in cases.enumerated() {
            let merged = old.merging(new)
            XCTAssertEqual(merged.remoteHostname, name, "case \(index)")
            XCTAssertEqual(merged.remoteHostnameSource, source, "case \(index)")

            let store = try ObservationStore(fileURL: directory.appendingPathComponent("case\(index).sqlite"))
            let flow = UUID()
            try store.append([report(old.remoteHostname, old.remoteHostnameSource, flowID: flow)])
            try store.append([report(new.remoteHostname, new.remoteHostnameSource, flowID: flow, after: 3, bytesOut: 9)])
            let rows = try store.observations()
            XCTAssertEqual(rows.count, 1)
            XCTAssertEqual(rows.first?.remoteHostname, name, "case \(index)")
            XCTAssertEqual(rows.first?.remoteHostnameSource, source, "case \(index)")
        }
    }

    func test調べる候補は名前ごとに出どころを全部集める() throws {
        let store = try store()
        try store.append([
            report("a.example", .connection, flowID: UUID(), bytesOut: 5),
            report("a.example", .system, flowID: UUID(), after: 1, bytesOut: 5),
            report("a.example", nil, flowID: UUID(), after: 2, bytesOut: 5),
            report("b.example", .system, flowID: UUID(), bytesOut: 1),
        ])
        let evidence = try store.outboundCandidateEvidence(for: OutboundCandidate(
            kind: .aboveUsual, at: start, application: nil, destination: nil, bytesOut: 16
        ))
        XCTAssertEqual(evidence.flows.map(\.hostname), ["a.example", "b.example"])
        XCTAssertEqual(evidence.flows.map(\.hostnameSources), [[.system, .connection, .unknown], [.system]])
    }

    func test再起動をまたいで引き継いだ名前は出どころも引き継ぐ() throws {
        let store = try store()
        let flow = UUID()
        try store.append([report("a.example", .connection, flowID: flow)])
        let carried = try store.carryingNames(to: [report(nil, nil, flowID: flow)])
        XCTAssertEqual(carried.first?.remoteHostname, "a.example")
        XCTAssertEqual(carried.first?.remoteHostnameSource, .connection)
    }

    /// Rows from before this was kept stay as they were and are not guessed.
    func testv23の履歴は行も名前も失わず出どころは空のまま() throws {
        let url = directory.appendingPathComponent("h.sqlite")
        do {
            let store = try ObservationStore(fileURL: url)
            try store.append([report("old.example", .connection, flowID: UUID(), bytesOut: 5)])
        }
        var database: OpaquePointer?
        XCTAssertEqual(sqlite3_open(url.path, &database), SQLITE_OK)
        XCTAssertEqual(sqlite3_exec(
            database, "ALTER TABLE observations DROP COLUMN remote_hostname_source; PRAGMA user_version=23;", nil, nil, nil
        ), SQLITE_OK)
        sqlite3_close(database)

        let reopened = try ObservationStore(fileURL: url)
        XCTAssertEqual(reopened.schemaVersion(), ObservationStore.latestSchemaVersion)
        let row = try XCTUnwrap(try reopened.observations().first)
        XCTAssertEqual(row.remoteHostname, "old.example")
        XCTAssertNil(row.remoteHostnameSource)
        try reopened.append([report("new.example", .system, flowID: UUID(), after: 1, bytesOut: 5)])
        XCTAssertEqual(try reopened.observations().first?.remoteHostnameSource, .system)
    }

    /// The extension and the app, and the delivery queue on disk, exchange
    /// these as JSON across versions.
    func test古い版の記録も知らない種類も読める() throws {
        let encoded = try JSONEncoder().encode(report("a.example", .connection))
        XCTAssertEqual(
            try JSONDecoder().decode(ConnectionObservation.self, from: encoded).remoteHostnameSource, .connection
        )
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        object["remoteHostnameSource"] = "something-newer"
        let newer = try JSONDecoder().decode(
            ConnectionObservation.self, from: JSONSerialization.data(withJSONObject: object)
        )
        XCTAssertEqual(newer.remoteHostname, "a.example")
        object["remoteHostnameSource"] = nil
        let older = try JSONDecoder().decode(
            ConnectionObservation.self, from: JSONSerialization.data(withJSONObject: object)
        )
        XCTAssertNil(older.remoteHostnameSource)
    }

    func testHubへの送信にもCSVにも入らない() throws {
        let observation = report("a.example", .connection, flowID: UUID(), bytesOut: 5)
        let sent = try JSONEncoder().encode(AgentIngestObservation(
            observationId: UUID(), observation: observation, includeHostname: true
        ))
        XCTAssertFalse(try XCTUnwrap(String(data: sent, encoding: .utf8)).contains("HostnameSource"))
        let other = report("a.example", .system, flowID: observation.flowID, bytesOut: 5)
        XCTAssertEqual(ObservationCSV.export([observation]), ObservationCSV.export([other]))
    }

    @MainActor
    func test画面の言葉は出どころごとに違い隠れた宛先では名乗らない() {
        let all = HostnameSource.allCases.map { AgentNameOriginText.sentences([$0], hostname: "a.example") }
        XCTAssertEqual(Set(all).count, 3)
        XCTAssertEqual(AgentNameOriginText.short([], hostname: nil), "—")
        XCTAssertEqual(AgentNameOriginText.short([.unknown, .system], hostname: "a.example").components(separatedBy: " · ").count, 2)
        XCTAssertEqual(
            AgentNameOriginText.sentences([.connection], hostname: "cloudflare-ech.com"),
            AgentHiddenDestinationNote.explanation
        )
        let one = report("a.example", .connection)
        XCTAssertTrue(AgentLogNameOriginLine(selected: [one]).text.hasPrefix("a.example · 203.0.113.5 — "))
        XCTAssertEqual(
            AgentLogNameOriginLine(selected: [one, one]).text, AgentLogNameOriginLine(selected: []).text
        )
    }
}
