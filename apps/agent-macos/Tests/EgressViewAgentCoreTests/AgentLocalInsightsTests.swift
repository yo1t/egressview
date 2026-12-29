import XCTest
@testable import EgressViewAgentCore

final class AgentLocalInsightsTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_700_000_000)

    func testBuildsCurrentAndPreviousCountsWithoutRawObservations() throws {
        let snapshot = try AgentLocalInsightBuilder.build(
            current: [
                row(app: "Browser", destination: "example.com", sessions: 7, bytes: 900),
                row(app: "Browser", destination: "cdn.example.com", sessions: 3, bytes: 100),
                row(app: "Sync", destination: "sync.example", sessions: 2, bytes: 40, unknown: 1),
            ],
            previous: [row(app: "Browser", destination: "example.com", sessions: 4, bytes: 80)],
            periodStart: start,
            periodEnd: start.addingTimeInterval(3_600),
            generatedAt: start.addingTimeInterval(3_601)
        )

        XCTAssertEqual(snapshot.context.current.connections, 12)
        XCTAssertEqual(snapshot.context.current.applications, 2)
        XCTAssertEqual(snapshot.context.current.destinations, 3)
        XCTAssertEqual(snapshot.context.current.measuredBytes, 1_040)
        XCTAssertEqual(snapshot.context.current.connectionsWithoutBytes, 1)
        XCTAssertEqual(snapshot.context.previous?.connections, 4)
        XCTAssertEqual(snapshot.context.topApplications.first?.name, "Browser")
        XCTAssertGreaterThan(snapshot.previewSizeBytes, 0)

        let preview = String(decoding: try snapshot.context.encodedPreview(), as: UTF8.self)
        XCTAssertTrue(preview.contains("example.com"))
        XCTAssertFalse(preview.contains("remoteAddress"))
        XCTAssertFalse(preview.contains("processID"))
        XCTAssertFalse(preview.contains("credential"))
        XCTAssertFalse(preview.contains("memo"))
    }

    func testTellsTheAIWhichNamesHideTheRealDestination() throws {
        func preview(_ destination: String) throws -> String {
            let context = try AgentLocalInsightBuilder.build(
                current: [row(app: "Browser", destination: destination, sessions: 9, bytes: 1)], previous: [],
                periodStart: start, periodEnd: start.addingTimeInterval(3_600)
            ).context
            return String(decoding: try context.encodedPreview(), as: UTF8.self)
        }
        XCTAssertTrue(try preview("cloudflare-ech.com").contains("hiddenDestinationNames"))
        XCTAssertFalse(try preview("example.com").contains("hiddenDestinationNames"))
        XCTAssertTrue(AgentAIEvidenceReader.instruction.contains("`hiddenDestinationNames`"))
    }

    func testComparesOnlyWithAPeriodRecordedInFull() throws {
        let day: TimeInterval = 86_400
        func month(recordedFrom: Date?, days: Double = 30) throws -> AgentLocalInsightContext {
            try AgentLocalInsightBuilder.build(
                current: [row(app: "Browser", destination: "example.com", sessions: 9, bytes: 1)],
                previous: [row(app: "Browser", destination: "example.com", sessions: 1, bytes: 1)],
                periodStart: start, periodEnd: start.addingTimeInterval(days * day), recordedFrom: recordedFrom
            ).context
        }
        // As many days kept as the period has: all of it, nothing before it.
        let kept = try month(recordedFrom: start.addingTimeInterval(1_800))
        XCTAssertNil(kept.previous)
        XCTAssertNil(kept.recordedFrom, "less than an hour short")
        XCTAssertNil(kept.topApplications.first?.previousConnections)
        XCTAssertFalse(String(decoding: try kept.encodedPreview(), as: UTF8.self).contains("previous"))

        // Installed ten days ago, asked about seven.
        let week = try month(recordedFrom: start.addingTimeInterval(-3 * day), days: 7)
        XCTAssertNil(week.previous)
        XCTAssertNil(week.recordedFrom)

        // Installed during the period.
        let partial = try month(recordedFrom: start.addingTimeInterval(20 * day))
        XCTAssertNil(partial.previous)
        XCTAssertEqual(partial.recordedFrom, start.addingTimeInterval(20 * day))
        XCTAssertTrue(String(decoding: try partial.encodedPreview(), as: UTF8.self).contains("recordedFrom"))

        let whole = try month(recordedFrom: start.addingTimeInterval(-30 * day))
        XCTAssertEqual(whole.previous?.connections, 1)
        XCTAssertEqual(whole.topApplications.first?.previousConnections, 1)
        XCTAssertNil(whole.recordedFrom)

        XCTAssertNil(try month(recordedFrom: nil).previous, "no record, or it could not be read")
        // An hour's allowance would be all of a short period.
        XCTAssertNil(try month(recordedFrom: start.addingTimeInterval(-1_800), days: 1 / 24).previous)
    }

    func testPreviewBoundsApplicationsAndDestinations() throws {
        let rows = (0..<25).map {
            row(app: "app-\($0)", destination: "destination-\($0)", sessions: 25 - $0, bytes: 1)
        }
        let snapshot = try AgentLocalInsightBuilder.build(
            current: rows,
            previous: [],
            periodStart: start,
            periodEnd: start.addingTimeInterval(86_400)
        )

        XCTAssertEqual(snapshot.context.topApplications.count, AgentLocalInsightBuilder.itemLimit)
        XCTAssertEqual(snapshot.context.topDestinations.count, AgentLocalInsightBuilder.itemLimit)
        XCTAssertEqual(snapshot.context.topApplications.first?.name, "app-0")
        XCTAssertEqual(snapshot.context.topApplications.last?.name, "app-9")
    }

    func testMovementsCompareWithThePreviousPeriodAndTheAIContextCarriesTheComparison() throws {
        let snapshot = try AgentLocalInsightBuilder.build(
            current: [
                row(app: "Browser", destination: "example.com", sessions: 7, bytes: 9),
                row(app: "Browser", destination: "cdn.example.com", sessions: 3, bytes: 1),
                row(app: "Sync", destination: "sync.example", sessions: 2, bytes: 4),
            ],
            previous: [row(app: "Browser", destination: "example.com", sessions: 4, bytes: 8)],
            periodStart: start, periodEnd: start.addingTimeInterval(3_600)
        )

        XCTAssertEqual(snapshot.movements.map(\.id), [
            "application|Browser", "application|Sync",
            "destination|example.com", "destination|cdn.example.com", "destination|sync.example",
        ])
        XCTAssertEqual(snapshot.movements.map(\.percent), [150, nil, 75, nil, nil])
        XCTAssertEqual(snapshot.context.topApplications.map(\.previousConnections), [4, 0])
        XCTAssertEqual(snapshot.context.topDestinations.map(\.previousConnections), [4, 0, 0])
        XCTAssertEqual(try snapshot.replacingCandidates(nil).movements, snapshot.movements)
    }

    /// Whatever the Insights tab shows can be asked about.
    func testTheAIContextCarriesTodayAndTheHoneypots() throws {
        let calendar = Calendar.current
        let day = calendar.startOfDay(for: start)
        func unusual(_ name: String, _ hour: Int, _ bytes: UInt64) -> DailyChange {
            DailyChange(kind: .unusualHour, application: name, destination: nil, bytes: bytes, unmeasuredConnections: 1,
                        periodStart: day.addingTimeInterval(Double(hour) * 3_600),
                        periodEnd: day.addingTimeInterval(Double(hour + 1) * 3_600))
        }
        let review = DailyChangeReview(
            candidateState: .ready, hoursReady: true, monitoredShare: 0.5, dayStart: day, generatedAt: start,
            changes: [unusual("Backup", 2, 5 << 20), unusual("Backup", 3, 1 << 20)],
            smallerUnusualHours: (0..<30).map { unusual("Small\($0)", 5, UInt64($0)) }
        )
        let snapshot = try AgentLocalInsightBuilder.build(
            current: [], previous: [], periodStart: start, periodEnd: start.addingTimeInterval(3_600), today: review
        )
        let today = try XCTUnwrap(snapshot.context.today)
        XCTAssertEqual(today.unusualHourApplications, 31, "all are counted")
        XCTAssertEqual(today.unusualHours.count, AgentLocalInsightToday.entryLimit)
        XCTAssertEqual(today.unusualHours.first?.application, "Backup")
        XCTAssertEqual(today.unusualHours.first?.localHours, ["02:00-04:00"])
        XCTAssertEqual(today.unusualHours.first?.bytes, 6 << 20)
        XCTAssertEqual(today.unusualHours.first?.connectionsWithoutBytes, 2)

        let attempts = (0..<12).map {
            DecoyAttempt(at: start.addingTimeInterval(Double($0)), sourceAddress: "192.0.2.\($0)", ports: [23])
        }
        let complete = try snapshot.replacing {
            $0.honeypots = .init(watching: true, attempts: attempts, attemptsAreAtLeast: false)
        }
        XCTAssertEqual(complete.context.honeypots?.attemptsInPeriod, 12)
        XCTAssertEqual(complete.context.honeypots?.attempts.map(\.sourceAddress).prefix(2), ["192.0.2.11", "192.0.2.10"])
        XCTAssertEqual(complete.context.honeypots?.attempts.count, AgentLocalInsightHoneypots.entryLimit)
        XCTAssertGreaterThan(complete.previewSizeBytes, snapshot.previewSizeBytes)
    }

    func testSameApplicationIsCombinedBeforeRanking() throws {
        let snapshot = try AgentLocalInsightBuilder.build(
            current: [
                row(app: "Browser", destination: "one.example", sessions: 3, bytes: 20),
                row(app: "Browser", destination: "two.example", sessions: 4, bytes: 30),
            ],
            previous: [],
            periodStart: start,
            periodEnd: start.addingTimeInterval(3_600)
        )

        XCTAssertEqual(
            snapshot.context.topApplications,
            [AgentLocalInsightItem(name: "Browser", connections: 7, measuredBytes: 50, ref: "a1", connectionsWithoutBytes: 0)]
        )
    }

    func testPreviewSizeIsBoundedByItemAndNameLimits() throws {
        let longName = String(repeating: "長", count: 2_000)
        let rows = (0..<1_000).map {
            row(
                app: "\(longName)-app-\($0)",
                destination: "\(longName)-destination-\($0)",
                sessions: 1,
                bytes: 1
            )
        }
        let snapshot = try AgentLocalInsightBuilder.build(
            current: rows,
            previous: rows,
            periodStart: start,
            periodEnd: start.addingTimeInterval(604_800)
        )

        XCTAssertLessThanOrEqual(
            snapshot.context.topApplications.count,
            AgentLocalInsightBuilder.itemLimit
        )
        XCTAssertLessThanOrEqual(
            snapshot.context.topApplications[0].name.count,
            AgentLocalInsightBuilder.nameCharacterLimit
        )
        XCTAssertLessThan(snapshot.previewSizeBytes, 25_000)
    }

    private func row(
        app: String,
        destination: String,
        sessions: Int,
        bytes: UInt64,
        unknown: Int = 0
    ) -> AppDestinationTotal {
        AppDestinationTotal(
            processName: app,
            destination: destination,
            sessionCount: sessions,
            bytes: bytes,
            observationsWithoutBytes: unknown
        )
    }
}
