import Foundation
import XCTest
@testable import EgressViewAgentCore

/// The queue saves what changed, not everything it holds. Rewriting the whole
/// file at every change wrote 34 GB in 16 hours on a Mac in ordinary use.
final class AgentDeliveryQueueLogTests: XCTestCase {
    private var directory: URL!
    private var url: URL { directory.appendingPathComponent("pending-ingest.json") }
    private var logURL: URL { directory.appendingPathComponent("pending-ingest.json.log") }

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("egressview-queue-log-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: directory)
    }

    func test_何が起きても_再起動後は直前と同じ状態に戻る() throws {
        var random = SeededGenerator(seed: 20_261_220)
        // Small limits, so overflow and forgotten openings happen too.
        func open() throws -> AgentDeliveryQueue {
            let queue = try AgentDeliveryQueue(fileURL: url, maximumPending: 12, sentOpeningLimit: 8)
            queue.setHubCompletesObservations(true)
            return queue
        }
        var queue = try open()
        let flows = (0 ..< 20).map { _ in UUID() }
        let start = Date().addingTimeInterval(-3_600)
        var batch: UUID?
        for step in 0 ..< 600 {
            switch Int.random(in: 0 ..< 10, using: &random) {
            case 0 ... 3:
                try queue.enqueue((0 ..< Int.random(in: 1 ... 4, using: &random)).map { _ in
                    let closing = Bool.random(using: &random)
                    return observation(
                        flow: flows.randomElement(using: &random), at: start,
                        bytes: closing ? UInt64(step) : nil,
                        port: Int.random(in: 0 ..< 15, using: &random) == 0 ? 0 : 443
                    )
                })
            case 4 ... 5:
                batch = try queue.prepareBatch(
                    limit: 5, sentAt: Date(), metadata: metadata,
                    includeInboundProbes: Bool.random(using: &random)
                )?.batchId ?? batch
            case 6 ... 7:
                if let sent = batch { try? queue.acknowledge(batchID: sent); batch = nil }
            case 8:
                if let sent = batch { _ = try queue.recordRejection(batchID: sent); batch = nil }
            default:
                try queue.enqueueInboundProbes([InboundProbeSummary(
                    windowStart: start, windowSeconds: 60, localAddress: "192.0.2.10",
                    sourceAddress: "192.0.2.\(step % 200)", networkProtocol: .tcp,
                    distinctPorts: 1 + step % 30, packets: 30, samplePorts: [22]
                )])
            }
            let reopened = try open()
            XCTAssertNil(reopened.status().unreadableStateResetAt)
            // Through text, where a time is the millisecond it is saved as.
            XCTAssertEqual(
                String(decoding: try reopened.encodedState(), as: UTF8.self),
                String(decoding: try queue.encodedState(), as: UTF8.self), "step \(step)"
            )
            if step % 97 == 0 { queue = reopened }
        }
    }

    func test_小さな変更では_状態全体を書き直さない() throws {
        let queue = try AgentDeliveryQueue(fileURL: url)
        for _ in 0 ..< 21 {
            try queue.enqueue((0 ..< 200).map { _ in observation(flow: UUID()) })
            try deliver(queue)
        }
        // Folds what has been logged so far into the state file.
        let restarted = try AgentDeliveryQueue(fileURL: url)
        try restarted.enqueue([observation(flow: UUID())])
        let whole = try Data(contentsOf: url)
        XCTAssertGreaterThan(whole.count, 500_000)
        let logBefore = try Data(contentsOf: logURL).count

        for _ in 0 ..< 100 {
            try restarted.enqueue([observation(flow: UUID())])
            try deliver(restarted)
        }

        XCTAssertEqual(try Data(contentsOf: url), whole)
        // 300 saves. Rewriting the whole state each time wrote 180 MB.
        XCTAssertLessThan(try Data(contentsOf: logURL).count - logBefore, 200_000)
    }

    func test_変更の記録は大きくなったら状態のファイルにまとめる() throws {
        let queue = try AgentDeliveryQueue(fileURL: url)
        var largest = 0
        for _ in 0 ..< 40 {
            try queue.enqueue((0 ..< 200).map { _ in observation(flow: UUID()) })
            try deliver(queue)
            largest = max(largest, try Data(contentsOf: logURL).count)
        }
        XCTAssertLessThanOrEqual(largest, AgentDeliveryQueue.minimumLogBytesToFold)
        XCTAssertEqual(
            try AgentDeliveryQueue(fileURL: url).encodedState(), try queue.encodedState()
        )
    }

    func test_書きかけで終わった変更は捨て_その前までは残す() throws {
        let queue = try AgentDeliveryQueue(fileURL: url)
        for _ in 0 ..< 3 { try queue.enqueue([observation(flow: UUID())]) }
        let log = try Data(contentsOf: logURL)
        try log.dropLast(20).write(to: logURL)

        let restarted = try AgentDeliveryQueue(fileURL: url)
        XCTAssertEqual(restarted.status().pendingCount, 2)
        XCTAssertNil(restarted.status().unreadableStateResetAt)
        // What is saved next must not follow the broken line.
        try restarted.enqueue([observation(flow: UUID())])
        XCTAssertEqual(try AgentDeliveryQueue(fileURL: url).status().pendingCount, 3)
    }

    func test_別の状態ファイルに続く記録は当てはめない() throws {
        let queue = try AgentDeliveryQueue(fileURL: url)
        for _ in 0 ..< 3 { try queue.enqueue([observation(flow: UUID())]) }

        // An agent from before the log rewrites the file without its name.
        var stored = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
        )
        stored["logID"] = nil
        try JSONSerialization.data(withJSONObject: stored).write(to: url)
        XCTAssertEqual(try AgentDeliveryQueue(fileURL: url).status().pendingCount, 1)

        stored["logID"] = UUID().uuidString
        try JSONSerialization.data(withJSONObject: stored).write(to: url)
        XCTAssertEqual(try AgentDeliveryQueue(fileURL: url).status().pendingCount, 1)
    }

    func test_記録は本人だけが読め_削除のときに一緒に消える() throws {
        let queue = try AgentDeliveryQueue(fileURL: url)
        for _ in 0 ..< 2 { try queue.enqueue([observation(flow: UUID())]) }
        let permissions = try FileManager.default.attributesOfItem(atPath: logURL.path)[.posixPermissions]
        XCTAssertEqual((permissions as? NSNumber)?.intValue, 0o600)

        try AgentDeliveryQueue.removePersistedQueue(at: url)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [])
    }

    private func deliver(_ queue: AgentDeliveryQueue) throws {
        let batch = try XCTUnwrap(queue.prepareBatch(limit: 200, sentAt: Date(), metadata: metadata))
        try queue.acknowledge(batchID: batch.batchId)
    }

    private let metadata = AgentIngestMetadata(
        hostName: "test-mac", platform: .macOS, osVersion: "27.0", agentVersion: "0.5.158"
    )

    private func observation(
        flow: UUID?, at start: Date = Date().addingTimeInterval(-60), bytes: UInt64? = nil, port: UInt16 = 443
    ) -> ConnectionObservation {
        ConnectionObservation(
            networkProtocol: .tcp, localAddress: "192.0.2.10", localPort: 50_000,
            remoteAddress: "203.0.113.10", remotePort: port, processID: 42, processName: "TestApp",
            firstObservedAt: start, lastObservedAt: start.addingTimeInterval(1),
            bytesIn: bytes, bytesOut: bytes, collector: .networkExtension, confidence: .exact, flowID: flow
        )
    }
}

private struct SeededGenerator: RandomNumberGenerator {
    var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}
