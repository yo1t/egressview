import Foundation
import XCTest
@testable import EgressViewAgentCore

/// What a full queue has no room for waits beside it and is sent later. It
/// used to be deleted, and the Hub never heard of it.
final class AgentDeliverySpillTests: XCTestCase {
    private var directory: URL!
    private var url: URL { directory.appendingPathComponent("pending-ingest.json") }
    private var spillURL: URL { directory.appendingPathComponent("pending-ingest.spill.sqlite") }

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("egressview-spill-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws { try FileManager.default.removeItem(at: directory) }

    func test_長い停止のあと_古い順に_1件も失わず_二重にもせず送る() throws {
        var queue = try open()
        // A batch the Hub never answers holds the front of the queue.
        let flows = (0 ..< 300).map { _ in UUID() }
        try queue.enqueue([observation(flows[0], second: 0)])
        let stuck = try XCTUnwrap(prepare(queue))
        for index in 1 ..< flows.count {
            try queue.enqueue([observation(flows[index], second: index)], queuedAt: start.addingTimeInterval(Double(index)))
            // Every third one closes much later, when its opening has long
            // been set aside.
            if index > 60, index % 3 == 0 {
                try queue.enqueue(
                    [observation(flows[index - 60], second: index - 60, bytes: 7)],
                    queuedAt: start.addingTimeInterval(Double(index))
                )
            }
            if index % 41 == 0 { queue = try open() }
        }
        XCTAssertGreaterThan(queue.status().setAsideCount, 200)
        XCTAssertEqual(queue.status().queueOverflowCount, 0)

        var sent: [AgentIngestObservation] = []
        try queue.acknowledge(batchID: stuck.batchId)
        while let batch = try prepare(queue) {
            sent += batch.observations
            if sent.count % 3 == 0 { queue = try open() }
            try queue.acknowledge(batchID: batch.batchId)
        }
        XCTAssertEqual(Set(sent.map(\.observationId)).count, 299)
        XCTAssertEqual(sent.count, 299)
        XCTAssertEqual(sent.filter { $0.bytesIn == "7" }.count, (61 ..< 300).filter { $0 % 3 == 0 }.count)
        let order = sent.map(\.firstObservedAt)
        XCTAssertEqual(order.first, order.min())
        // Only those that closed late may be out of turn.
        let neverClosed = sent.filter { $0.bytesIn == nil }.map(\.firstObservedAt)
        XCTAssertTrue(neverClosed == neverClosed.sorted())
        XCTAssertEqual(queue.status().pendingCount, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: spillURL.path), "nothing is left on disk")
    }

    func test_件数と最も古い時刻には_別に保管した分も入る() throws {
        let queue = try open()
        for index in 0 ..< 25 {
            try queue.enqueue([observation(UUID(), second: index)], queuedAt: start.addingTimeInterval(Double(index)))
        }
        let status = queue.status()
        XCTAssertEqual(status.pendingCount, 25)
        XCTAssertEqual(status.setAsideCount, 15)
        XCTAssertEqual(status.oldestPendingAt, start)
        XCTAssertEqual(try open().status().pendingCount, 25)
    }

    func test_移す途中で止まっても_同じ記録を2度送らない() throws {
        let queue = try open()
        for index in 0 ..< 15 {
            try queue.enqueue([observation(UUID(), second: index)], queuedAt: start.addingTimeInterval(Double(index)))
        }
        // As if the app had stopped after saving the queue and before taking
        // the rows out of the file beside it.
        let before = try Data(contentsOf: spillURL)
        let wal = try Data(contentsOf: URL(fileURLWithPath: spillURL.path + "-wal"))
        let first = try XCTUnwrap(prepare(queue))
        try queue.acknowledge(batchID: first.batchId)
        let second = try XCTUnwrap(prepare(queue))
        for file in AgentDeliverySpill.files(for: spillURL) { try? FileManager.default.removeItem(at: file) }
        try before.write(to: spillURL)
        try wal.write(to: URL(fileURLWithPath: spillURL.path + "-wal"))

        let restarted = try open()
        try restarted.acknowledge(batchID: second.batchId)
        var ids = second.observations.map(\.observationId)
        while let batch = try prepare(restarted) {
            ids += batch.observations.map(\.observationId)
            try restarted.acknowledge(batchID: batch.batchId)
        }
        XCTAssertEqual(ids.count, Set(ids).count)
    }

    func test_保管の上限を超えたら_いちばん古いものから失い_数える() throws {
        let queue = try open(capacity: 5)
        for index in 0 ..< 20 {
            try queue.enqueue([observation(UUID(), second: index)], queuedAt: start.addingTimeInterval(Double(index)))
        }
        XCTAssertEqual(queue.status().pendingCount, 15)
        XCTAssertEqual(queue.status().queueOverflowCount, 5)
        XCTAssertEqual(queue.status().oldestPendingAt, start.addingTimeInterval(5))
    }

    func test_保管できないときは_これまでどおり数えて捨て_収集は続ける() throws {
        try FileManager.default.createDirectory(at: spillURL, withIntermediateDirectories: true)
        let queue = try open()
        for index in 0 ..< 14 { try queue.enqueue([observation(UUID(), second: index)]) }
        XCTAssertEqual(queue.status().pendingCount, 10)
        XCTAssertEqual(queue.status().queueOverflowCount, 4)
        XCTAssertNotNil(try prepare(queue))
    }

    func test_Hubが受け取らない古さになった分は_送らずに数える() throws {
        let queue = try open()
        for index in 0 ..< 14 { try queue.enqueue([observation(UUID(), second: index)]) }
        XCTAssertNil(try queue.prepareBatch(
            limit: 5, sentAt: Date().addingTimeInterval(8 * 86_400), metadata: metadata
        ))
        XCTAssertEqual(queue.status().pendingCount, 0)
        XCTAssertEqual(queue.status().contractRejectionReasons["outsideHubRetention"], 14)
        XCTAssertFalse(FileManager.default.fileExists(atPath: spillURL.path))
    }

    func test_ファイルは本人だけが読め_削除のときに一緒に消える() throws {
        let queue = try open()
        for index in 0 ..< 14 { try queue.enqueue([observation(UUID(), second: index)]) }
        let permissions = try FileManager.default.attributesOfItem(atPath: spillURL.path)[.posixPermissions]
        XCTAssertEqual((permissions as? NSNumber)?.intValue, 0o600)
        try Data("[]".utf8).write(to: directory.appendingPathComponent(AgentDeliveryOutageLog.fileName))
        try AgentDeliveryQueue.removePersistedQueue(at: url)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [])
    }

    private let start = Date(timeIntervalSince1970: (Date().timeIntervalSince1970 - 7_200).rounded())

    private func open(capacity: Int = 1_000) throws -> AgentDeliveryQueue {
        try AgentDeliveryQueue(fileURL: url, maximumPending: 10, spillCapacity: capacity)
    }

    private func prepare(_ queue: AgentDeliveryQueue) throws -> AgentIngestEnvelope? {
        try queue.prepareBatch(limit: 5, sentAt: Date(), metadata: metadata)
    }

    private let metadata = AgentIngestMetadata(
        hostName: "test-mac", platform: .macOS, osVersion: "27.0", agentVersion: "0.5.181"
    )

    private func observation(_ flow: UUID, second: Int, bytes: UInt64? = nil) -> ConnectionObservation {
        let first = start.addingTimeInterval(Double(second))
        return ConnectionObservation(
            networkProtocol: .tcp, localAddress: "192.0.2.10", localPort: 50_000,
            remoteAddress: "203.0.113.10", remotePort: 443, processID: 42, processName: "TestApp",
            firstObservedAt: first, lastObservedAt: first.addingTimeInterval(1),
            bytesIn: bytes, bytesOut: bytes, collector: .networkExtension, confidence: .exact, flowID: flow
        )
    }
}

/// When delivery stood still, for how long and why, kept after it works again.
final class AgentDeliveryOutageLogTests: XCTestCase {
    private final class Clock: @unchecked Sendable { var awake = 0.0 }
    private let clock = Clock()
    private let start = Date(timeIntervalSince1970: 1_798_000_000)
    private var url: URL!

    override func setUpWithError() throws {
        url = FileManager.default.temporaryDirectory.appendingPathComponent("egressview-outages-\(UUID().uuidString).json")
    }

    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: url) }

    func test_数秒で直った失敗は残さない() {
        let log = open()
        log.failed(.noAnswer, at: at(0), queue: status(3))
        log.ended(at: at(33))
        XCTAssertEqual(log.outages, [])
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    }

    func test_止まった期間と_いちばん多い原因と_待った件数を残す() throws {
        let log = open()
        for minute in 0 ..< 60 { log.failed(.noAnswer, at: at(Double(minute * 60)), queue: status(minute * 20)) }
        XCTAssertNil(log.outages.last?.endedAt)
        // A Hub that is starting again answers with errors first.
        log.failed(.hubError, at: at(3_600), queue: status(1_200, overflow: 9))
        log.ended(at: at(3_660))
        let outage = try XCTUnwrap(log.outages.first)
        XCTAssertEqual(outage.startedAt, at(0))
        XCTAssertEqual(outage.duration(), 3_660)
        XCTAssertEqual(outage.cause, .noAnswer)
        XCTAssertEqual(outage.peakWaiting, 1_200)
        XCTAssertEqual(outage.lost, 9)
        XCTAssertFalse(outage.turnedOff)
        XCTAssertEqual(open().outages, log.outages)
    }

    func test_再送しない原因でも_記録が増えるうちに5分を過ぎれば残る() {
        let log = open()
        log.failed(.authorization, at: at(0), queue: status(1))
        log.waiting(at: at(200), queue: status(5))
        XCTAssertEqual(log.outages, [])
        log.waiting(at: at(301), queue: status(8))
        XCTAssertEqual(log.outages.map(\.cause), [.authorization])
    }

    func test_Macが眠っていた時間だけでは_停止にしない() {
        let log = open()
        log.failed(.noNetwork, at: at(0), queue: status(1))
        // Eight hours by the wall clock, ten seconds awake.
        clock.awake = 10
        log.ended(at: start.addingTimeInterval(28_800))
        XCTAssertEqual(log.outages, [])
    }

    func test_再起動をまたいだ停止は1つのまま続き_失った数も引き継ぐ() throws {
        let before = open()
        before.failed(.noAnswer, at: at(0), queue: status(10, overflow: 100))
        before.failed(.noAnswer, at: at(400), queue: status(50, overflow: 100))
        before.failed(.noAnswer, at: at(1_100), queue: status(90, overflow: 104))
        let after = open()
        XCTAssertNil(after.outages.last?.endedAt)
        after.failed(.noAnswer, at: at(2_000), queue: status(95, overflow: 107))
        after.ended(at: at(2_100))
        XCTAssertEqual(after.outages.count, 1)
        XCTAssertEqual(after.outages.first?.startedAt, at(0))
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(after.outages.first).lost, 4)
    }

    func test_新しいものから50件までにする() {
        let log = open()
        for index in 0 ..< 60 {
            log.failed(.noAnswer, at: at(Double(index) * 1_000), queue: status(1))
            log.ended(at: at(Double(index) * 1_000 + 400))
        }
        XCTAssertEqual(open().outages.count, 50)
        XCTAssertEqual(open().outages.last?.startedAt, at(59_000))
    }

    private func open() -> AgentDeliveryOutageLog {
        let clock = clock
        return AgentDeliveryOutageLog(fileURL: url, awakeTime: { clock.awake })
    }

    /// Moves both clocks, as when the Mac stays awake.
    private func at(_ seconds: Double) -> Date {
        clock.awake = max(clock.awake, seconds)
        return start.addingTimeInterval(seconds)
    }

    private func status(_ pending: Int, overflow: Int = 0) -> AgentDeliveryQueueStatus {
        AgentDeliveryQueueStatus(
            pendingCount: pending, contractRejectedCount: 0, queueOverflowCount: overflow,
            legacyUnclassifiedCount: 0, oldestPendingAt: nil, lastAcknowledgedAt: nil
        )
    }
}
