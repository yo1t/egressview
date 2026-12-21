import XCTest
@testable import EgressViewAgentCore

final class ObservationDrainScheduleTests: XCTestCase {
    func test通信が届き始めたら5回に1回だけ受け取る() {
        var schedule = ObservationDrainSchedule(pollInterval: 1, drainInterval: 5)
        let asked = (0..<11).map { _ in schedule.poll(hasReceivedObservations: true) }
        XCTAssertEqual(asked, [true, false, false, false, false, true, false, false, false, false, true])
    }

    func test最初の通信が届くまでは毎回受け取りに行く() {
        var schedule = ObservationDrainSchedule(pollInterval: 1, drainInterval: 5)
        XCTAssertTrue(schedule.poll(hasReceivedObservations: false))
        XCTAssertTrue(schedule.poll(hasReceivedObservations: false))
        XCTAssertFalse(schedule.poll(hasReceivedObservations: true))
        // The connection was replaced: ask at once, not after the wait.
        XCTAssertTrue(schedule.poll(hasReceivedObservations: false))
    }

    func test既定の間隔は保存が5秒ごとで問い合わせは1秒ごと() {
        XCTAssertEqual(FullMonitoringXPC.pollInterval, 1)
        XCTAssertEqual(FullMonitoringXPC.drainInterval, 5)
    }

    /// The app stores a batch and goes away before saying so. The Extension
    /// hands the same batch to the next launch, along with what came since.
    func test保存した直後にアプリが落ちても失わず二重にも数えない() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("observations.sqlite")
        var handoff = ObservationHandoff(firstID: 1)
        for port in 1...3 { handoff.enqueue(observation(port: UInt16(port))) }

        do {
            let store = try ObservationStore(fileURL: file)
            let first = try XCTUnwrap(handoff.take(acknowledging: 0).batch)
            try store.append(first.observations)
        }
        handoff.enqueue(observation(port: 4))

        let store = try ObservationStore(fileURL: file)
        var receiver = ObservationHandoffReceiver()
        while let batch = handoff.take(acknowledging: receiver.acknowledgement).batch {
            XCTAssertEqual(receiver.decide(batch.id), .store)
            try store.append(batch.observations)
            receiver.stored(batch.id)
        }
        XCTAssertEqual(try store.storageSummary().rawObservationCount, 4)
    }

    private func observation(port: UInt16) -> ConnectionObservation {
        let at = Date(timeIntervalSince1970: 1_790_000_000)
        return ConnectionObservation(
            networkProtocol: .tcp, localAddress: "192.0.2.1", localPort: port,
            remoteAddress: "203.0.113.1", remotePort: 443, processID: 1, processName: "Test",
            bundleID: nil, firstObservedAt: at, lastObservedAt: at,
            bytesIn: 1, bytesOut: 1, collector: .networkExtension, confidence: .exact, flowID: UUID()
        )
    }
}
